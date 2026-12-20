/**
 * Guided code review: the pure data contract for a chaptered review.
 *
 * A guide is untrusted JSON authored by a model, so `validateGuide` enforces
 * an exact shape (unknown keys refused, non-empty capped strings, plain
 * objects, no `__proto__` key anywhere). `parseUnifiedDiff` turns a git
 * unified diff into per-file entries with flags and structured hunks and
 * rejects malformed input. `validateGuideAgainstPatch` then proves the guide
 * accounts for every patch file exactly once: anything left out is `missing`,
 * anything invented is `unknown`, and any file listed twice is `duplicate`.
 *
 * The fast-check properties pin the coverage contract: listing exactly the
 * patch files validates, dropping one fails naming it, adding one fails naming
 * it, and duplicating one fails naming it.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import {
  GUIDE_LIMITS,
  GuidedReviewValidationError,
  UnifiedDiffParseError,
  parseGuide,
  parseUnifiedDiff,
  validateGuide,
  validateGuideAgainstPatch,
  type GuidedReviewGuide,
  type UnifiedDiffFile,
} from '../src/lib/guidedReview.ts'

const guide = (over: Partial<GuidedReviewGuide> = {}): GuidedReviewGuide => ({
  title: 'Checkout flow',
  intent: 'Review the new checkout path end to end',
  sections: [
    {
      title: 'Server',
      overview: 'Route and persistence changes',
      diffs: [{ file: 'src/checkout.ts', summary: 'Adds the checkout handler' }],
    },
  ],
  unplacedFiles: ['src/types.ts'],
  ...over,
})

const MODIFIED_PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@',
  ' line one',
  '-old line',
  '+new line',
  '+extra',
  ' line three',
  '',
].join('\n')

const ADDED_PATCH = [
  'diff --git a/src/new.ts b/src/new.ts',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/src/new.ts',
  '@@ -0,0 +1,2 @@',
  '+alpha',
  '+beta',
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

const ALL_PATCH = MODIFIED_PATCH + ADDED_PATCH + DELETED_PATCH + RENAMED_PATCH + BINARY_PATCH

describe('parseUnifiedDiff: valid git unified diffs', () => {
  it('parses a modified file with hunk counts and structured lines', () => {
    const files = parseUnifiedDiff(MODIFIED_PATCH)
    assert.equal(files.length, 1)
    const [file] = files
    assert.equal(file.oldPath, 'src/app.ts')
    assert.equal(file.newPath, 'src/app.ts')
    assert.equal(file.path, 'src/app.ts')
    assert.equal(file.renamed, false)
    assert.equal(file.added, false)
    assert.equal(file.deleted, false)
    assert.equal(file.binary, false)
    assert.equal(file.hunks.length, 1)
    const [hunk] = file.hunks
    assert.equal(hunk.oldStart, 1)
    assert.equal(hunk.oldLines, 3)
    assert.equal(hunk.newStart, 1)
    assert.equal(hunk.newLines, 4)
    assert.equal(hunk.heading, '')
    assert.deepEqual(hunk.lines, [
      { kind: 'context', text: 'line one' },
      { kind: 'remove', text: 'old line' },
      { kind: 'add', text: 'new line' },
      { kind: 'add', text: 'extra' },
      { kind: 'context', text: 'line three' },
    ])
  })

  it('parses added, deleted, renamed, and binary entries in one patch', () => {
    const files = parseUnifiedDiff(ALL_PATCH)
    assert.equal(files.length, 5)

    const added = files[1]
    assert.equal(added.oldPath, null)
    assert.equal(added.newPath, 'src/new.ts')
    assert.equal(added.path, 'src/new.ts')
    assert.equal(added.added, true)
    assert.equal(added.deleted, false)
    assert.equal(added.renamed, false)
    assert.equal(added.binary, false)
    assert.equal(added.hunks.length, 1)
    assert.deepEqual(added.hunks[0].lines, [
      { kind: 'add', text: 'alpha' },
      { kind: 'add', text: 'beta' },
    ])

    const deleted = files[2]
    assert.equal(deleted.oldPath, 'src/old.ts')
    assert.equal(deleted.newPath, null)
    assert.equal(deleted.path, 'src/old.ts')
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.added, false)
    assert.equal(deleted.renamed, false)
    assert.equal(deleted.hunks[0].lines.length, 2)

    const renamed = files[3]
    assert.equal(renamed.oldPath, 'src/before.ts')
    assert.equal(renamed.newPath, 'src/after.ts')
    assert.equal(renamed.path, 'src/after.ts')
    assert.equal(renamed.renamed, true)
    assert.equal(renamed.added, false)
    assert.equal(renamed.deleted, false)
    assert.deepEqual(renamed.hunks, [])

    const binary = files[4]
    assert.equal(binary.path, 'assets/logo.png')
    assert.equal(binary.binary, true)
    assert.equal(binary.added, true)
    assert.deepEqual(binary.hunks, [])
  })

  it('reads hunk headings, omitted counts, and no-newline markers', () => {
    const patch = [
      'diff --git a/foo.txt b/foo.txt',
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -10 +10 @@ function foo() {',
      '-a',
      '\\ No newline at end of file',
      '+b',
      '\\ No newline at end of file',
      '@@ -20,2 +20,2 @@',
      ' keep',
      '-drop',
      '+add',
      '',
    ].join('\n')
    const files = parseUnifiedDiff(patch)
    assert.equal(files.length, 1)
    assert.equal(files[0].hunks.length, 2)
    const [first, second] = files[0].hunks
    assert.equal(first.oldStart, 10)
    assert.equal(first.oldLines, 1)
    assert.equal(first.newStart, 10)
    assert.equal(first.newLines, 1)
    assert.equal(first.heading, 'function foo() {')
    assert.deepEqual(first.lines, [
      { kind: 'remove', text: 'a' },
      { kind: 'add', text: 'b' },
    ])
    assert.equal(second.heading, '')
    assert.equal(second.lines.length, 3)
  })

  it('parses a plain unified diff without git diff headers', () => {
    const patch = ['--- a/plain.txt', '+++ b/plain.txt', '@@ -1 +1 @@', '-a', '+b', ''].join('\n')
    const files = parseUnifiedDiff(patch)
    assert.equal(files.length, 1)
    assert.equal(files[0].oldPath, 'plain.txt')
    assert.equal(files[0].newPath, 'plain.txt')
    assert.equal(files[0].hunks.length, 1)
  })

  it('accepts an empty patch as zero files', () => {
    assert.deepEqual(parseUnifiedDiff(''), [])
    assert.deepEqual(parseUnifiedDiff('\n'), [])
  })
})

describe('parseUnifiedDiff: malformed input is rejected', () => {
  const bad: Array<[string, unknown]> = [
    ['non-string', 42],
    ['garbage', 'hello world\n'],
    ['truncated git header', 'diff --git a/only\n'],
    ['hunk without file headers', 'diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b\n'],
    ['bad hunk header', 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -x +1 @@\n-a\n+b\n'],
    ['counts mismatch', 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n+b\n'],
    ['extra hunk body line', 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n+c\n'],
    ['bad body prefix', 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n?a\n'],
    ['old header without new header', 'diff --git a/x b/x\n--- a/x\n@@ -1 +1 @@\n-a\n+b\n'],
    ['unknown metadata', 'diff --git a/x b/x\nsurprise metadata\n'],
    ['stray plus line', '+stray\n'],
  ]
  for (const [name, patch] of bad) {
    it(`rejects ${name}`, () => {
      assert.throws(() => parseUnifiedDiff(patch as string), UnifiedDiffParseError, name)
    })
  }
})

describe('validateGuide: strict shape validation', () => {
  it('accepts a valid guide and returns a fresh copy', () => {
    const value = guide()
    const valid = validateGuide(value)
    assert.deepEqual(valid, value)
    assert.notEqual(valid, value)
    assert.notEqual(valid.sections, value.sections)
    assert.notEqual(valid.sections[0].diffs, value.sections[0].diffs)
    assert.deepEqual(parseGuide(value), value)
  })

  it('accepts strings at the exact caps and empty sections/unplaced arrays', () => {
    const value: GuidedReviewGuide = {
      title: 'x'.repeat(GUIDE_LIMITS.title),
      intent: 'x'.repeat(GUIDE_LIMITS.intent),
      sections: [
        {
          title: 'x'.repeat(GUIDE_LIMITS.sectionTitle),
          overview: 'x'.repeat(GUIDE_LIMITS.sectionOverview),
          diffs: [{ file: 'f', summary: 'x'.repeat(GUIDE_LIMITS.diffSummary) }],
        },
      ],
      unplacedFiles: [],
    }
    assert.deepEqual(validateGuide(value), value)
    assert.deepEqual(validateGuide({ title: 't', intent: 'i', sections: [], unplacedFiles: [] }), {
      title: 't',
      intent: 'i',
      sections: [],
      unplacedFiles: [],
    })
  })

  it('rejects wrong shapes, missing keys, extra keys, and wrong types', () => {
    const invalid: unknown[] = [
      null,
      undefined,
      'guide',
      42,
      [],
      {},
      { title: 't', intent: 'i', sections: [], unplacedFiles: [], extra: 1 },
      { title: 't', intent: 'i', sections: [] },
      { title: 't', intent: 'i', unplacedFiles: [] },
      { title: 1, intent: 'i', sections: [], unplacedFiles: [] },
      { title: 't', intent: null, sections: [], unplacedFiles: [] },
      { title: 't', intent: 'i', sections: {}, unplacedFiles: [] },
      { title: 't', intent: 'i', sections: [], unplacedFiles: 'x' },
      { title: 't', intent: 'i', sections: [null], unplacedFiles: [] },
      {
        title: 't',
        intent: 'i',
        sections: [{ title: 's', overview: 'o', diffs: [{ file: 'f', summary: 'x', extra: 1 }] }],
        unplacedFiles: [],
      },
      {
        title: 't',
        intent: 'i',
        sections: [{ title: 's', overview: 'o', diffs: [{ file: 1, summary: 'x' }] }],
        unplacedFiles: [],
      },
      { title: 't', intent: 'i', sections: [], unplacedFiles: [1] },
      { title: 't', intent: 'i', sections: [], unplacedFiles: [''] },
      { title: 't', intent: 'i', sections: [], unplacedFiles: ['  \n\t '] },
      { title: 't', intent: 'i', sections: [], unplacedFiles: ['a\nb'] },
      { title: 't', intent: 'i', sections: [], unplacedFiles: ['a\0b'] },
    ]
    for (const value of invalid) {
      assert.throws(() => validateGuide(value), GuidedReviewValidationError, JSON.stringify(value))
      assert.equal(parseGuide(value), null, JSON.stringify(value))
    }
  })

  it('rejects empty, whitespace-only, and over-cap strings at every level', () => {
    const invalid: unknown[] = [
      guide({ title: '' }),
      guide({ title: '   ' }),
      guide({ title: 'x'.repeat(GUIDE_LIMITS.title + 1) }),
      guide({ intent: '' }),
      guide({ intent: ' \t ' }),
      guide({ intent: 'x'.repeat(GUIDE_LIMITS.intent + 1) }),
      guide({ sections: [{ title: '', overview: 'o', diffs: [] }] }),
      guide({ sections: [{ title: 'x'.repeat(GUIDE_LIMITS.sectionTitle + 1), overview: 'o', diffs: [] }] }),
      guide({ sections: [{ title: 's', overview: '', diffs: [] }] }),
      guide({ sections: [{ title: 's', overview: 'x'.repeat(GUIDE_LIMITS.sectionOverview + 1), diffs: [] }] }),
      guide({ sections: [{ title: 's', overview: 'o', diffs: [{ file: '', summary: 'x' }] }] }),
      guide({ sections: [{ title: 's', overview: 'o', diffs: [{ file: 'f', summary: '  ' }] }] }),
      guide({
        sections: [
          { title: 's', overview: 'o', diffs: [{ file: 'f', summary: 'x'.repeat(GUIDE_LIMITS.diffSummary + 1) }] },
        ],
      }),
      guide({ unplacedFiles: ['x'.repeat(GUIDE_LIMITS.filePath + 1)] }),
    ]
    for (const value of invalid) {
      assert.throws(() => validateGuide(value), GuidedReviewValidationError, JSON.stringify(value))
      assert.equal(parseGuide(value), null, JSON.stringify(value))
    }
  })

  it('rejects exotic prototypes, symbol keys, and __proto__ keys at every level', () => {
    const exotic = Object.create({ title: 't' }) as Record<string, unknown>
    Object.assign(exotic, { title: 't', intent: 'i', sections: [], unplacedFiles: [] })
    assert.throws(() => validateGuide(exotic), GuidedReviewValidationError)

    const symbolKey = { ...guide(), [Symbol('s')]: 1 }
    assert.throws(() => validateGuide(symbolKey), GuidedReviewValidationError)

    const rootProto = JSON.parse(
      '{"__proto__":{"polluted":true},"title":"t","intent":"i","sections":[],"unplacedFiles":[]}',
    ) as Record<string, unknown>
    assert.ok(Object.prototype.hasOwnProperty.call(rootProto, '__proto__'))
    assert.throws(() => validateGuide(rootProto), /__proto__/)

    const sectionProto = JSON.parse(
      '{"__proto__":1,"title":"s","overview":"o","diffs":[]}',
    ) as Record<string, unknown>
    assert.throws(
      () => validateGuide({ title: 't', intent: 'i', sections: [sectionProto], unplacedFiles: [] }),
      /__proto__/,
    )

    const diffProto = JSON.parse('{"__proto__":1,"file":"f","summary":"s"}') as Record<string, unknown>
    assert.throws(
      () =>
        validateGuide({
          title: 't',
          intent: 'i',
          sections: [{ title: 's', overview: 'o', diffs: [diffProto] }],
          unplacedFiles: [],
        }),
      /__proto__/,
    )

    const definedProto: Record<string, unknown> = { ...guide() }
    Object.defineProperty(definedProto, '__proto__', { value: 'x', enumerable: false, configurable: true })
    assert.throws(() => validateGuide(definedProto), /__proto__/)
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
  })
})

describe('validateGuideAgainstPatch: exact file coverage', () => {
  const patch = ALL_PATCH
  const exactGuide = (): GuidedReviewGuide => ({
    title: 'All files',
    intent: 'Cover every patch entry',
    sections: [
      {
        title: 'Source',
        overview: 'Modified, added, deleted, and renamed sources',
        diffs: [
          { file: 'src/app.ts', summary: 'Edit' },
          { file: 'src/new.ts', summary: 'New' },
          { file: 'src/old.ts', summary: 'Deleted' },
        ],
      },
    ],
    unplacedFiles: ['src/after.ts', 'assets/logo.png'],
  })

  it('returns {ok:true} when every patch file is listed once across sections and unplacedFiles', () => {
    assert.deepEqual(validateGuideAgainstPatch(exactGuide(), patch), { ok: true })
    assert.deepEqual(validateGuideAgainstPatch(exactGuide(), parseUnifiedDiff(patch)), { ok: true })
  })

  it('names every missing file and invented file', () => {
    const value = exactGuide()
    value.sections[0].diffs = value.sections[0].diffs.filter((d) => d.file !== 'src/old.ts')
    value.unplacedFiles = value.unplacedFiles.filter((f) => f !== 'assets/logo.png')
    value.sections[0].diffs.push({ file: 'src/invented.ts', summary: 'Nope' })
    value.unplacedFiles.push('docs/ghost.md')
    assert.deepEqual(validateGuideAgainstPatch(value, patch), {
      ok: false,
      code: 'invalid_guide',
      missing: ['src/old.ts', 'assets/logo.png'],
      unknown: ['src/invented.ts', 'docs/ghost.md'],
      duplicate: [],
    })
  })

  it('names files listed more than once, whether across sections or inside unplacedFiles', () => {
    const value = exactGuide()
    value.sections[0].diffs.push({ file: 'src/app.ts', summary: 'Again' })
    value.unplacedFiles.push('src/new.ts')
    value.unplacedFiles.push('src/new.ts')
    assert.deepEqual(validateGuideAgainstPatch(value, patch), {
      ok: false,
      code: 'invalid_guide',
      missing: [],
      unknown: [],
      duplicate: ['src/app.ts', 'src/new.ts'],
    })
  })

  it('treats renames by new path and deletions by old path', () => {
    const renameGuide = guide({
      sections: [{ title: 'Rename', overview: 'Renamed', diffs: [{ file: 'src/after.ts', summary: 'Moved' }] }],
      unplacedFiles: [],
    })
    assert.deepEqual(validateGuideAgainstPatch(renameGuide, RENAMED_PATCH), { ok: true })
    const wrongRename = guide({
      sections: [{ title: 'Rename', overview: 'Renamed', diffs: [{ file: 'src/before.ts', summary: 'Moved' }] }],
      unplacedFiles: [],
    })
    assert.deepEqual(validateGuideAgainstPatch(wrongRename, RENAMED_PATCH), {
      ok: false,
      code: 'invalid_guide',
      missing: ['src/after.ts'],
      unknown: ['src/before.ts'],
      duplicate: [],
    })
    const deleteGuide = guide({
      sections: [{ title: 'Delete', overview: 'Gone', diffs: [{ file: 'src/old.ts', summary: 'Removed' }] }],
      unplacedFiles: [],
    })
    assert.deepEqual(validateGuideAgainstPatch(deleteGuide, DELETED_PATCH), { ok: true })
  })

  it('validates the guide shape strictly and rejects malformed patches', () => {
    assert.throws(
      () => validateGuideAgainstPatch({ ...exactGuide(), extra: true }, patch),
      GuidedReviewValidationError,
    )
    assert.throws(() => validateGuideAgainstPatch(exactGuide(), 'not a patch\n'), UnifiedDiffParseError)
  })
})

describe('guided review coverage (fast-check property)', () => {
  const tokenArb = fc
    .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789-_'.split('')), {
      minLength: 1,
      maxLength: 10,
    })
    .map((chars) => chars.join(''))
  const fileArb = fc
    .tuple(tokenArb, fc.constantFrom<'modified' | 'added' | 'deleted' | 'binary'>('modified', 'added', 'deleted', 'binary'))
    .map(([name, kind]) => ({ name, kind }))
  const patchSpecArb = fc.array(fileArb, { minLength: 1, maxLength: 8 })

  interface PatchFileSpec {
    path: string
    text: string
  }

  function buildPatch(specs: Array<{ name: string; kind: string }>): PatchFileSpec[] {
    return specs.map(({ name, kind }, index) => {
      const path = `src/${name}-${index}.ts`
      switch (kind) {
        case 'added':
          return {
            path,
            text: [
              `diff --git a/${path} b/${path}`,
              'new file mode 100644',
              'index 0000000..1111111',
              '--- /dev/null',
              `+++ b/${path}`,
              '@@ -0,0 +1 @@',
              '+added',
              '',
            ].join('\n'),
          }
        case 'deleted':
          return {
            path,
            text: [
              `diff --git a/${path} b/${path}`,
              'deleted file mode 100644',
              'index 1111111..0000000',
              `--- a/${path}`,
              '+++ /dev/null',
              '@@ -1 +0,0 @@',
              '-deleted',
              '',
            ].join('\n'),
          }
        case 'binary':
          return {
            path,
            text: [
              `diff --git a/${path} b/${path}`,
              'new file mode 100644',
              'index 0000000..2222222',
              `Binary files /dev/null and b/${path} differ`,
              '',
            ].join('\n'),
          }
        default:
          return {
            path,
            text: [
              `diff --git a/${path} b/${path}`,
              'index 1111111..2222222 100644',
              `--- a/${path}`,
              `+++ b/${path}`,
              '@@ -1,2 +1,2 @@',
              ' context',
              '-before',
              '+after',
              '',
            ].join('\n'),
          }
      }
    })
  }

  function guideFor(paths: string[], layout: boolean[], extra?: string): GuidedReviewGuide {
    const placed = paths.filter((_, i) => !layout[i])
    const unplaced = paths.filter((_, i) => layout[i])
    const diffs = placed.map((file) => ({ file, summary: `Review ${file}` }))
    if (extra) diffs.push({ file: extra, summary: 'Invented' })
    return {
      title: 'Property guide',
      intent: 'Cover exactly the patch files',
      sections: [{ title: 'Chapter', overview: 'Everything placed', diffs }],
      unplacedFiles: unplaced,
    }
  }

  it('a guide listing exactly the patch files validates', () => {
    fc.assert(
      fc.property(patchSpecArb, fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }), (specs, layout) => {
        const files = buildPatch(specs)
        const patch = files.map((f) => f.text).join('')
        const parsed = parseUnifiedDiff(patch)
        assert.deepEqual(
          parsed.map((f) => f.path),
          files.map((f) => f.path),
        )
        const value = guideFor(
          files.map((f) => f.path),
          layout.slice(0, files.length),
        )
        assert.deepEqual(validateGuide(value), value)
        assert.deepEqual(validateGuideAgainstPatch(value, patch), { ok: true })
      }),
      { numRuns: 200 },
    )
  })

  it('dropping one file fails and names it as missing', () => {
    fc.assert(
      fc.property(
        patchSpecArb,
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        fc.nat(),
        (specs, layout, pick) => {
          const files = buildPatch(specs)
          const patch = files.map((f) => f.text).join('')
          const paths = files.map((f) => f.path)
          const value = guideFor(paths, layout.slice(0, paths.length))
          const index = pick % paths.length
          const dropped = paths[index]
          const inSection = value.sections[0].diffs.some((d) => d.file === dropped)
          if (inSection) {
            value.sections[0].diffs = value.sections[0].diffs.filter((d) => d.file !== dropped)
          } else {
            value.unplacedFiles = value.unplacedFiles.filter((f) => f !== dropped)
          }
          assert.deepEqual(validateGuideAgainstPatch(value, patch), {
            ok: false,
            code: 'invalid_guide',
            missing: [dropped],
            unknown: [],
            duplicate: [],
          })
        },
      ),
      { numRuns: 200 },
    )
  })

  it('adding one invented file fails and names it as unknown', () => {
    fc.assert(
      fc.property(
        patchSpecArb,
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        tokenArb,
        (specs, layout, extraName) => {
          const files = buildPatch(specs)
          const patch = files.map((f) => f.text).join('')
          const paths = files.map((f) => f.path)
          const invented = `src/invented-${extraName}.ts`
          const value = guideFor(paths, layout.slice(0, paths.length), invented)
          assert.deepEqual(validateGuideAgainstPatch(value, patch), {
            ok: false,
            code: 'invalid_guide',
            missing: [],
            unknown: [invented],
            duplicate: [],
          })
        },
      ),
      { numRuns: 200 },
    )
  })

  it('listing one file twice fails and names it as duplicate', () => {
    fc.assert(
      fc.property(
        patchSpecArb,
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        fc.nat(),
        (specs, layout, pick) => {
          const files = buildPatch(specs)
          const patch = files.map((f) => f.text).join('')
          const paths = files.map((f) => f.path)
          const value = guideFor(paths, layout.slice(0, paths.length))
          const duplicated = paths[pick % paths.length]
          value.unplacedFiles.push(duplicated)
          assert.deepEqual(validateGuideAgainstPatch(value, patch), {
            ok: false,
            code: 'invalid_guide',
            missing: [],
            unknown: [],
            duplicate: [duplicated],
          })
        },
      ),
      { numRuns: 200 },
    )
  })
})

describe('UnifiedDiffFile public shape', () => {
  it('exports the per-file entry type with flags and hunks', () => {
    const entry: UnifiedDiffFile = parseUnifiedDiff(MODIFIED_PATCH)[0]
    assert.deepEqual(Object.keys(entry).sort(), [
      'added',
      'binary',
      'deleted',
      'hunks',
      'newPath',
      'oldPath',
      'path',
      'renamed',
    ])
  })
})
