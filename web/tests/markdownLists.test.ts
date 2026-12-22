/**
 * Ordered list numbering in session markdown: list start numbers survive paragraph,
 * blank-line, continuation, nested-bullet and fenced-code interruptions, and every
 * consumer renders <ol start={n}> so split lists never reset to 1.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseMarkdown } from '../src/components/markdownParser.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const SRC_ROOT = path.resolve(import.meta.dirname, '../src')
const { SimpleMarkdown, SessionMessageItem } = (await loadTsx('src/components/sessionViewPrimitives.tsx')) as {
  SimpleMarkdown: (p: { text: string }) => unknown
  SessionMessageItem: (p: Record<string, unknown>) => unknown
}

const orderedLists = (md: string) =>
  parseMarkdown(md).filter((b) => b.type === 'list' && b.ordered)

const messageProps = (role: string, text: string) => ({
  msg: { id: `${role}-m`, role, text },
  label: 'Assistant',
  noiseMode: 'compact',
  isLastMessage: false,
  isActiveTurn: false,
  isRecent: false,
  isTailRecent: false,
})

describe('ordered list numbering in markdownParser', () => {
  it('preserves 1., 2., 3. when a paragraph interrupts a numbered list', () => {
    const md = ['1. First step', '2. Second step', '', 'Interrupting paragraph.', '', '3. Third step'].join('\n')
    const blocks = parseMarkdown(md)
    const lists = orderedLists(md)
    assert.equal(lists.length, 2)
    assert.equal(lists[0].start, 1)
    assert.deepEqual(lists[0].items.map((i) => i.text), ['First step', 'Second step'])
    assert.equal(lists[1].start, 3)
    assert.deepEqual(lists[1].items.map((i) => i.text), ['Third step'])
    assert.equal(blocks.some((b) => b.type === 'paragraph' && b.text === 'Interrupting paragraph.'), true)
  })

  it('keeps continuation lines, indented paragraphs, nested bullets and fenced code inside the current item', () => {
    const md = [
      '1. First step',
      '   continuation detail',
      '',
      '2. Second step',
      '',
      '   Indented paragraph under step two.',
      '',
      '   - nested bullet',
      '',
      '   ```ts',
      '   const answer = 42',
      '   ```',
      '',
      '3. Third step',
    ].join('\n')
    const lists = orderedLists(md)
    assert.equal(lists.length, 1)
    assert.equal(lists[0].start, 1)
    assert.equal(lists[0].items.length, 3)
    assert.equal(lists[0].items[0].text, 'First step\ncontinuation detail')
    assert.match(lists[0].items[1].text, /Second step/)
    assert.match(lists[0].items[1].text, /Indented paragraph under step two\./)
    assert.deepEqual(lists[0].items[1].subItems?.map((s) => s.text), ['nested bullet'])
    assert.deepEqual(lists[0].items[1].codeBlocks, [{ lang: 'ts', code: 'const answer = 42' }])
    assert.equal(lists[0].items[2].text, 'Third step')
  })

  it('keeps a fenced code block between items inside the current item', () => {
    const md = ['1. One', '```js', 'run()', '```', '2. Two'].join('\n')
    const lists = orderedLists(md)
    assert.equal(lists.length, 1)
    assert.equal(lists[0].items.length, 2)
    assert.deepEqual(lists[0].items[0].codeBlocks, [{ lang: 'js', code: 'run()' }])
    assert.equal(lists[0].items[1].text, 'Two')
  })

  it('parses a multi-line numbered user prompt into one list with 1., 2., 3.', () => {
    const md = '1. foo\n2. Alerts\nline2\n3. bar'
    const blocks = parseMarkdown(md)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'list')
    assert.equal(blocks[0].ordered, true)
    assert.equal(blocks[0].start, 1)
    assert.deepEqual(blocks[0].items.map((i) => i.text), ['foo', 'Alerts\nline2', 'bar'])
  })

  it('captures start=4 for a list starting at 4. and keeps 1. lists identical', () => {
    const four = orderedLists('4. Fourth\n5. Fifth')
    assert.equal(four.length, 1)
    assert.equal(four[0].start, 4)
    assert.deepEqual(four[0].items.map((i) => i.text), ['Fourth', 'Fifth'])

    const consecutive = orderedLists('1. One\n2. Two\n3. Three')
    assert.equal(consecutive.length, 1)
    assert.equal(consecutive[0].start, 1)
    assert.deepEqual(consecutive[0].items.map((i) => i.text), ['One', 'Two', 'Three'])
  })

  it('keeps nested ordered lists starting at 1. parsing identically', () => {
    const md = ['1. One', '   1. Nested one', '   2. Nested two', '2. Two'].join('\n')
    const blocks = parseMarkdown(md)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'list')
    assert.equal(blocks[0].ordered, true)
    assert.equal(blocks[0].start, 1)
    assert.deepEqual(
      blocks[0].items.map((i) => ({ text: i.text, nested: i.nested })),
      [
        { text: 'One', nested: false },
        { text: 'Nested one', nested: true },
        { text: 'Nested two', nested: true },
        { text: 'Two', nested: false },
      ],
    )
  })
})

describe('ordered list rendering in session panes', () => {
  it('passes start to <ol> and offsets the CSS counter so split lists continue 1., 2., 3.', () => {
    const html = renderToStaticMarkup(
      createElement(SimpleMarkdown as never, {
        text: '1. One\n2. Two\n\nSeparator paragraph.\n\n3. Three',
      }),
    )
    const olTags = [...html.matchAll(/<ol\b[^>]*>/g)].map((m) => m[0])
    assert.equal(olTags.length, 2)
    assert.match(olTags[0], /start="1"/)
    assert.match(olTags[1], /start="3"/)
    assert.match(olTags[1], /counter-reset:agy-ol 2/)
  })

  it('renders a multi-line numbered user prompt as one ordered list with three items', () => {
    const html = renderToStaticMarkup(
      createElement(SessionMessageItem as never, messageProps('user', '1. foo\n2. Alerts\nline2\n3. bar')),
    )
    const ols = [...html.matchAll(/<ol\b[^>]*>[\s\S]*?<\/ol>/g)].map((m) => m[0])
    assert.equal(ols.length, 1)
    assert.match(ols[0], /start="1"/)
    assert.equal((ols[0].match(/<li\b/g) || []).length, 3)
    assert.match(ols[0], /Alerts/)
    assert.match(ols[0], /line2/)
    assert.doesNotMatch(ols[0], /<ol[^>]*start="1"[\s\S]*<ol/)
  })

  it('renders an interrupted assistant list with start=3 on the next <ol>', () => {
    const html = renderToStaticMarkup(
      createElement(
        SessionMessageItem as never,
        messageProps('assistant', '1. One\n2. Two\n\nBreak between steps.\n\n3. Three'),
      ),
    )
    const olTags = [...html.matchAll(/<ol\b[^>]*>/g)].map((m) => m[0])
    assert.equal(olTags.length, 2)
    assert.match(olTags[0], /start="1"/)
    assert.match(olTags[1], /start="3"/)
    assert.match(olTags[1], /counter-reset:agy-ol 2/)
  })

  it('renders nested bullets and fenced code inside an ordered item', () => {
    const md = ['1. Step one', '   - nested bullet', '   ```js', '   run()', '   ```', '2. Step two'].join('\n')
    const html = renderToStaticMarkup(createElement(SimpleMarkdown as never, { text: md }))
    assert.match(html, /<ol[^>]*start="1"[^>]*>[\s\S]*Step one[\s\S]*<ul>[\s\S]*nested bullet[\s\S]*<\/ul>[\s\S]*<pre><code>run\(\)<\/code><\/pre>[\s\S]*Step two/)
  })

  it('keeps the stylesheet counter reset start-aware', () => {
    const css = readFileSync(path.join(SRC_ROOT, 'components/agy-pane.css'), 'utf8')
    const primitives = readFileSync(path.join(SRC_ROOT, 'components/sessionViewPrimitives.tsx'), 'utf8')
    assert.match(css, /\.agy-md ol\s*\{\s*counter-reset:\s*agy-ol;/)
    assert.match(primitives, /<ol[^>]*start=\{block\.start\}/)
    assert.match(primitives, /counterReset:\s*`agy-ol \$\{start - 1\}`/)
  })
})
