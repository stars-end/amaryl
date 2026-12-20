/**
 * Guided review: the viewer's pure model (chapters, file order, coverage errors)
 * and the safe line tokenizer that feeds syntax highlighting.
 *
 * The tokenizer is only a splitter: it never builds HTML, and concatenating its
 * token texts must reproduce the input line exactly, including malformed or
 * unterminated strings and comments. The viewer renders each token as a React
 * text node, so markup in a diff line is shown, never executed.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildReviewModel,
  describeGuideCoverageFailure,
  UNPLACED_TITLE,
} from '../src/lib/reviewViewerModel.ts'
import {
  languageForPath,
  tokenizeCodeLine,
  type SyntaxToken,
} from '../src/lib/reviewSyntax.ts'
import type { GuidedReviewGuide } from '../src/lib/guidedReview.ts'

const MODIFIED_PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,2 +1,3 @@',
  ' line one',
  '-old line',
  '+new line',
  '+extra',
  '',
].join('\n')

const DELETED_PATCH = [
  'diff --git a/src/old.ts b/src/old.ts',
  'deleted file mode 100644',
  'index 4444444..0000000',
  '--- a/src/old.ts',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-gone',
  '-away',
  '',
].join('\n')

const RENAMED_PATCH = [
  'diff --git a/src/before.ts b/src/after.ts',
  'similarity index 100%',
  'rename from src/before.ts',
  'rename to src/after.ts',
  '',
].join('\n')

const BINARY_PATCH = [
  'diff --git a/assets/logo.png b/assets/logo.png',
  'new file mode 100644',
  'index 0000000..5555555',
  'Binary files /dev/null and b/assets/logo.png differ',
  '',
].join('\n')

const ALL_PATCH = MODIFIED_PATCH + DELETED_PATCH + RENAMED_PATCH + BINARY_PATCH

const guide = (over: Partial<GuidedReviewGuide> = {}): GuidedReviewGuide => ({
  title: 'Checkout flow',
  intent: 'Review the checkout path in order',
  sections: [
    {
      title: 'Server',
      overview: 'Route changes',
      diffs: [
        { file: 'src/app.ts', summary: 'Adds the route' },
        { file: 'src/old.ts', summary: 'Retires the old path' },
      ],
    },
    {
      title: 'Client',
      overview: 'Rename only',
      diffs: [{ file: 'src/after.ts', summary: 'Renamed module' }],
    },
    {
      title: 'Assets',
      overview: 'Logo replacement',
      diffs: [{ file: 'assets/logo.png', summary: 'Binary asset' }],
    },
  ],
  unplacedFiles: [],
  ...over,
})

describe('reviewViewerModel: chapters and file order', () => {
  it('keeps guide section order, matches renames by new path and deletions by old path, and flags binary files', () => {
    const model = buildReviewModel(guide(), ALL_PATCH)
    assert.equal(model.ok, true)
    if (!model.ok) return
    assert.equal(model.title, 'Checkout flow')
    assert.equal(model.intent, 'Review the checkout path in order')
    assert.deepEqual(
      model.chapters.map((chapter) => chapter.title),
      ['Server', 'Client', 'Assets'],
    )
    assert.deepEqual(
      model.chapters.map((chapter) => chapter.files.map((entry) => entry.path)),
      [
        ['src/app.ts', 'src/old.ts'],
        ['src/after.ts'],
        ['assets/logo.png'],
      ],
    )
    assert.deepEqual(
      model.chapters.map((chapter) => chapter.files.map((entry) => entry.summary)),
      [
        ['Adds the route', 'Retires the old path'],
        ['Renamed module'],
        ['Binary asset'],
      ],
    )
    assert.deepEqual(
      model.allFiles.map((entry) => entry.file.path),
      ['src/app.ts', 'src/old.ts', 'src/after.ts', 'assets/logo.png'],
    )
    const renamed = model.chapters[1].files[0].file
    assert.equal(renamed.renamed, true)
    assert.equal(renamed.oldPath, 'src/before.ts')
    assert.equal(renamed.newPath, 'src/after.ts')
    const deleted = model.chapters[0].files[1].file
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.oldPath, 'src/old.ts')
    assert.equal(deleted.newPath, null)
    const binary = model.chapters[2].files[0].file
    assert.equal(binary.binary, true)
    assert.deepEqual(binary.hunks, [])
  })

  it('appends an unplacedFiles chapter last and keeps every patch file in the All files order', () => {
    const model = buildReviewModel(
      guide({ unplacedFiles: ['src/extra.ts'] }),
      ALL_PATCH +
        [
          'diff --git a/src/extra.ts b/src/extra.ts',
          'new file mode 100644',
          'index 0000000..6666666',
          '--- /dev/null',
          '+++ b/src/extra.ts',
          '@@ -0,0 +1,2 @@',
          '+one',
          '+two',
          '',
        ].join('\n'),
    )
    assert.equal(model.ok, true)
    if (!model.ok) return
    assert.equal(model.chapters.length, 4)
    const last = model.chapters[3]
    assert.equal(last.title, UNPLACED_TITLE)
    assert.equal(last.unplaced, true)
    assert.deepEqual(last.files.map((entry) => entry.path), ['src/extra.ts'])
    assert.equal(last.files[0].summary, '')
    assert.deepEqual(
      model.allFiles.map((entry) => entry.file.path),
      ['src/app.ts', 'src/old.ts', 'src/after.ts', 'assets/logo.png', 'src/extra.ts'],
    )
    assert.equal(model.allFiles[0].summary, 'Adds the route')
    assert.equal(model.allFiles[4].summary, null)
  })

  it('does not add an unplaced chapter when unplacedFiles is empty', () => {
    const model = buildReviewModel(guide(), ALL_PATCH)
    assert.equal(model.ok, true)
    if (!model.ok) return
    assert.equal(model.chapters.length, 3)
    assert.equal(model.chapters.some((chapter) => chapter.unplaced), false)
  })

  it('reports missing, unknown, and duplicate files from coverage validation', () => {
    const bad = guide({
      sections: [
        {
          title: 'Server',
          overview: 'Route changes',
          diffs: [
            { file: 'src/app.ts', summary: 'Adds the route' },
            { file: 'src/ghost.ts', summary: 'Not in the patch' },
          ],
        },
        {
          title: 'Duplicate',
          overview: 'Listed twice',
          diffs: [{ file: 'src/app.ts', summary: 'Again' }],
        },
      ],
      unplacedFiles: [],
    })
    const model = buildReviewModel(bad, ALL_PATCH)
    assert.equal(model.ok, false)
    if (model.ok) return
    assert.equal(model.kind, 'invalid_guide')
    if (model.kind !== 'invalid_guide') return
    assert.deepEqual(model.missing, ['src/old.ts', 'src/after.ts', 'assets/logo.png'])
    assert.deepEqual(model.unknown, ['src/ghost.ts'])
    assert.deepEqual(model.duplicate, ['src/app.ts'])
    for (const name of [...model.missing, ...model.unknown, ...model.duplicate]) {
      assert.match(model.message, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    }
    assert.match(model.message, /missing/i)
    assert.match(model.message, /unknown/i)
    assert.match(model.message, /duplicate/i)
  })

  it('describes every coverage category in one line', () => {
    const line = describeGuideCoverageFailure({
      ok: false,
      code: 'invalid_guide',
      missing: ['a.ts', 'b.ts'],
      unknown: ['x.ts'],
      duplicate: ['c.ts'],
    })
    assert.match(line, /missing/i)
    assert.match(line, /a\.ts, b\.ts/)
    assert.match(line, /unknown/i)
    assert.match(line, /x\.ts/)
    assert.match(line, /duplicate/i)
    assert.match(line, /c\.ts/)
  })

  it('returns malformed_guide for a guide that fails strict shape validation', () => {
    const model = buildReviewModel({ title: 'Missing everything else' }, ALL_PATCH)
    assert.equal(model.ok, false)
    if (model.ok) return
    assert.equal(model.kind, 'malformed_guide')
    assert.match(model.message, /guide\./)
  })

  it('returns malformed_patch for unparsable patch input', () => {
    const model = buildReviewModel(guide(), 'not a diff')
    assert.equal(model.ok, false)
    if (model.ok) return
    assert.equal(model.kind, 'malformed_patch')
    assert.match(model.message, /line 1/)
  })
})

const text = (tokens: SyntaxToken[]) => tokens.map((token) => token.text).join('')
const kinds = (tokens: SyntaxToken[]) => tokens.map((token) => token.kind)

describe('reviewSyntax: language detection and safe line tokenizing', () => {
  it('detects the language from the file extension', () => {
    assert.equal(languageForPath('src/app.ts'), 'js')
    assert.equal(languageForPath('src/app.tsx'), 'js')
    assert.equal(languageForPath('src/app.js'), 'js')
    assert.equal(languageForPath('scripts/run.mjs'), 'js')
    assert.equal(languageForPath('amaryl/server.py'), 'python')
    assert.equal(languageForPath('config.json'), 'json')
    assert.equal(languageForPath('web/src/styles.css'), 'css')
    assert.equal(languageForPath('deploy/run.sh'), 'shell')
    assert.equal(languageForPath('deploy/values.yaml'), 'yaml')
    assert.equal(languageForPath('migrations/001.sql'), 'sql')
    assert.equal(languageForPath('assets/logo.png'), 'plain')
    assert.equal(languageForPath('Makefile'), 'plain')
    assert.equal(languageForPath(null), 'plain')
  })

  it('always reproduces the exact input line, whatever the extension or malformed input', () => {
    const lines = [
      '',
      'const answer = "hello world" // a comment',
      'const broken = "unterminated',
      '/* open block comment',
      'return <div dangerouslySetInnerHTML={{ __html: "<b>x</b>" }} />',
      'def f(x: int) -> str:  # python comment',
      'x = "hash # inside string"',
      '{"ok": true, "n": 12.5, "s": "a\\"b"}',
      '.a { color: var(--foreground); /* note */ }',
      'if [ "$x" = "1" ]; then echo $x; fi',
      'SELECT id FROM users -- note',
      'plain <img src=x onerror=alert(1)> text',
    ]
    for (const path of ['src/app.ts', 'app.py', 'a.json', 'a.css', 'a.sh', 'a.sql', 'a.png']) {
      for (const line of lines) {
        const tokens = tokenizeCodeLine(line, path)
        assert.equal(text(tokens), line, `${path}: ${JSON.stringify(line)} must round-trip exactly`)
        assert.equal(tokens.some((token) => token.text.length === 0), false, 'no empty tokens')
      }
    }
  })

  it('classifies JavaScript keywords, strings, comments, numbers, and functions', () => {
    const tokens = tokenizeCodeLine('const total = add(1, "two") // sum', 'src/app.ts')
    assert.ok(tokens.some((token) => token.kind === 'keyword' && token.text === 'const'))
    assert.ok(tokens.some((token) => token.kind === 'function' && token.text === 'add'))
    assert.ok(tokens.some((token) => token.kind === 'number' && token.text === '1'))
    assert.ok(tokens.some((token) => token.kind === 'string' && token.text === '"two"'))
    assert.ok(tokens.some((token) => token.kind === 'comment' && token.text === '// sum'))
    assert.equal(text(tokens), 'const total = add(1, "two") // sum')
  })

  it('classifies Python comments and strings without treating a hash inside a string as a comment', () => {
    const commented = tokenizeCodeLine('def f(x):  # note', 'amaryl/x.py')
    assert.ok(kinds(commented).includes('keyword'))
    assert.ok(kinds(commented).includes('comment'))
    assert.equal(text(commented), 'def f(x):  # note')
    const inside = tokenizeCodeLine('label = "hash # not a comment"', 'amaryl/x.py')
    assert.ok(inside.some((token) => token.kind === 'string' && token.text === '"hash # not a comment"'))
    assert.equal(inside.some((token) => token.kind === 'comment'), false)
  })

  it('keeps markup as tokens/text, never HTML', () => {
    const line = 'const html = "<img src=x onerror=alert(1)>"'
    const tokens = tokenizeCodeLine(line, 'src/app.ts')
    assert.equal(text(tokens), line)
    assert.ok(tokens.some((token) => token.kind === 'string' && token.text === '"<img src=x onerror=alert(1)>"'))
  })
})
