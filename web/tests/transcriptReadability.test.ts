import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import {
  isStructuredMarkdown,
  parseMarkdown,
  tokenizeInline,
} from '../src/components/markdownParser.ts'
import {
  DEFAULT_TRANSCRIPT_SIZE,
  TRANSCRIPT_SIZE_OPTIONS,
  TRANSCRIPT_SIZE_STORAGE_KEY,
  applyTranscriptSizeToDom,
  loadTranscriptSize,
  normalizeTranscriptSize,
  saveTranscriptSize,
} from '../src/hooks/transcriptSize.ts'

describe('markdownParser heading hierarchy and structured blocks', () => {
  it('parses h1 through h6 headings, tables, blockquotes, lists, and code blocks', () => {
    const md = [
      '# Main Heading with `code`',
      '## Section Heading',
      '### Subsection Heading',
      '#### Detail Heading',
      '##### Minor Heading',
      '###### Micro Heading',
      '',
      '> Important quote with **bold** and [docs](https://example.com)',
      '',
      '- First item',
      '  - Nested item',
      '',
      '1. Step one',
      '2. Step two',
      '',
      '| Metric | Value |',
      '| --- | --- |',
      '| Latency | `12ms` |',
      '',
      '```ts',
      'const size = 15',
      '```',
      '',
      'Final paragraph with `snake_case_var`.',
    ].join('\n')

    const blocks = parseMarkdown(md)
    const headings = blocks.filter((b) => b.type === 'heading')
    assert.deepEqual(
      headings.map((h) => ({ level: h.level, text: h.text })),
      [
        { level: 1, text: 'Main Heading with `code`' },
        { level: 2, text: 'Section Heading' },
        { level: 3, text: 'Subsection Heading' },
        { level: 4, text: 'Detail Heading' },
        { level: 5, text: 'Minor Heading' },
        { level: 6, text: 'Micro Heading' },
      ],
    )

    assert.equal(blocks.some((b) => b.type === 'blockquote'), true)
    const ul = blocks.find((b) => b.type === 'list' && !b.ordered)
    assert.ok(ul && ul.type === 'list')
    assert.deepEqual(ul.items, [
      { text: 'First item', nested: false },
      { text: 'Nested item', nested: true },
    ])

    const ol = blocks.find((b) => b.type === 'list' && b.ordered)
    assert.ok(ol && ol.type === 'list')
    assert.equal(ol.items.length, 2)

    const table = blocks.find((b) => b.type === 'table')
    assert.ok(table && table.type === 'table')
    assert.deepEqual(table.headers, ['Metric', 'Value'])
    assert.deepEqual(table.rows, [['Latency', '`12ms`']])

    const code = blocks.find((b) => b.type === 'code')
    assert.ok(code && code.type === 'code')
    assert.equal(code.lang, 'ts')
    assert.equal(code.code, 'const size = 15')

    const para = blocks.find((b) => b.type === 'paragraph')
    assert.ok(para && para.type === 'paragraph')
    assert.deepEqual(tokenizeInline(para.text), [
      { type: 'text', value: 'Final paragraph with ' },
      { type: 'code', value: 'snake_case_var' },
      { type: 'text', value: '.' },
    ])
  })

  it('detects structured markdown including h4 headings, embedded headings, ordered lists, and tables', () => {
    assert.equal(isStructuredMarkdown('Plain single paragraph response.'), false)
    assert.equal(isStructuredMarkdown('#### Detail Heading\nBody text'), true)
    assert.equal(isStructuredMarkdown('Intro line\n\n## Embedded Heading'), true)
    assert.equal(isStructuredMarkdown('1. First step\n2. Second step'), true)
    assert.equal(isStructuredMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |'), true)
    assert.equal(isStructuredMarkdown('```json\n{"ok":true}\n```'), true)
  })

  it('parses inline code inside bold and italic while keeping snake_case underscores untouched', () => {
    const tokens = tokenizeInline(
      'Run `audit_public_tree.py` with **bold_flag** and [guide](https://example.com/docs) for my_file_name.',
    )
    assert.deepEqual(tokens, [
      { type: 'text', value: 'Run ' },
      { type: 'code', value: 'audit_public_tree.py' },
      { type: 'text', value: ' with ' },
      { type: 'strong', children: [{ type: 'text', value: 'bold_flag' }] },
      { type: 'text', value: ' and ' },
      { type: 'link', children: [{ type: 'text', value: 'guide' }], href: 'https://example.com/docs' },
      { type: 'text', value: ' for my_file_name.' },
    ])

    const nestedBoldCode = tokenizeInline('**Green `16/16` PR ready: `#3446`**')
    assert.deepEqual(nestedBoldCode, [
      {
        type: 'strong',
        children: [
          { type: 'text', value: 'Green ' },
          { type: 'code', value: '16/16' },
          { type: 'text', value: ' PR ready: ' },
          { type: 'code', value: '#3446' },
        ],
      },
    ])

    const nestedItalicAndMath = tokenizeInline('*italic `a*b` note* and 2 * 3 * 4 and ***both***')
    assert.deepEqual(nestedItalicAndMath, [
      {
        type: 'em',
        children: [
          { type: 'text', value: 'italic ' },
          { type: 'code', value: 'a*b' },
          { type: 'text', value: ' note' },
        ],
      },
      { type: 'text', value: ' and 2 * 3 * 4 and ' },
      {
        type: 'strong',
        children: [{ type: 'em', children: [{ type: 'text', value: 'both' }] }],
      },
    ])
  })
})

describe('transcriptSize preference persistence and DOM sync', () => {
  it('normalizes, saves, loads, and applies transcript sizes under amaryl:transcript-size', () => {
    assert.equal(TRANSCRIPT_SIZE_STORAGE_KEY, 'amaryl:transcript-size')
    assert.equal(DEFAULT_TRANSCRIPT_SIZE, 'm')
    assert.deepEqual(
      TRANSCRIPT_SIZE_OPTIONS.map((o) => [o.id, o.desktopPx, o.mobilePx]),
      [
        ['s', 13.5, 13.5],
        ['m', 15, 15.5],
        ['l', 17, 17],
      ],
    )

    assert.equal(normalizeTranscriptSize(null), 'm')
    assert.equal(normalizeTranscriptSize('XL'), 'm')
    assert.equal(normalizeTranscriptSize(' L '), 'l')
    assert.equal(normalizeTranscriptSize('s'), 's')

    const storeMap = new Map<string, string>()
    const mockStorage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storeMap.set(k, v)
      },
    }

    assert.equal(loadTranscriptSize(mockStorage), 'm')
    assert.equal(saveTranscriptSize('l', mockStorage), 'l')
    assert.equal(storeMap.get('amaryl:transcript-size'), 'l')
    assert.equal(loadTranscriptSize(mockStorage), 'l')

    const fakeRoot = { dataset: {} as DOMStringMap } as HTMLElement
    applyTranscriptSizeToDom('s', fakeRoot)
    assert.equal(fakeRoot.dataset.transcriptSize, 's')
  })

  it('wires shared typography tokens, multi-colored headers, and size toggle across OpenCode and Agy panes', () => {
    const srcRoot = path.resolve(import.meta.dirname, '../src')
    const tokensCss = readFileSync(path.join(srcRoot, 'tokens.css'), 'utf8') + readFileSync(path.join(srcRoot, 'schemes/surfaces.css'), 'utf8')
    const agyCss = readFileSync(path.join(srcRoot, 'components/agy-pane.css'), 'utf8')
    const primitivesSrc = readFileSync(path.join(srcRoot, 'components/sessionViewPrimitives.tsx'), 'utf8')
    const ocSrc = readFileSync(path.join(srcRoot, 'components/OpenCodeSessionPane.tsx'), 'utf8')
    const agySrc = readFileSync(path.join(srcRoot, 'components/AgySessionPane.tsx'), 'utf8')

    for (const token of [
      '--transcript-font-size: 15px;',
      '--transcript-font-size: 15.5px;',
      '--transcript-line-height: 1.65;',
      '--md-h1:',
      '--md-h2:',
      '--md-h3:',
      '--md-h4:',
      ":root[data-transcript-size='s']",
      ":root[data-transcript-size='m']",
      ":root[data-transcript-size='l']",
    ]) {
      assert.ok(tokensCss.includes(token), `tokens.css missing ${token}`)
    }

    assert.match(agyCss, /\.agy-md h1\s*\{[\s\S]*?font-size:\s*1\.36em;[\s\S]*?color:\s*var\(--md-h1\);/)
    assert.match(agyCss, /\.agy-md h2\s*\{[\s\S]*?font-size:\s*1\.2em;[\s\S]*?color:\s*var\(--md-h2\);/)
    assert.match(agyCss, /\.agy-md h3\s*\{[\s\S]*?font-size:\s*1\.08em;[\s\S]*?color:\s*var\(--md-h3\);/)
    assert.match(agyCss, /\.agy-md h4\s*\{[\s\S]*?font-size:\s*1em;[\s\S]*?color:\s*var\(--md-h4\);/)
    assert.match(agyCss, /\.agy-table-wrap\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?overflow-x:\s*auto;/)
    assert.match(agyCss, /\.agy-composer__input\s*\{[\s\S]*?font-size:\s*var\(--transcript-font-size\);/)

    assert.match(primitivesSrc, /case 4:\s*\n\s*return <h4/)
    assert.match(primitivesSrc, /data-testid="transcript-size-toggle"/)
    assert.match(ocSrc, /useTranscriptSize/)
    assert.match(ocSrc, /<TranscriptSizeToggle/)
    assert.match(agySrc, /useTranscriptSize/)
    assert.match(agySrc, /<TranscriptSizeToggle/)
  })
})
