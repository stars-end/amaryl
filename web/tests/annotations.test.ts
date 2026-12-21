/**
 * Artifact annotations: the pure payload model and the Markdown draft a
 * Send-to-draft queues into the owning session's composer.
 *
 * The payload is untrusted input (a later viewer and a pasted draft both feed
 * it), so every shape is checked here: exact keys, finite 0..1 coordinates, a
 * 64-hex artifact id, a non-empty comment, and no `__proto__` key anywhere.
 * The serializer emits one compact Markdown block: a heading, one line per
 * annotation, then a fenced `amaryl-annotations` JSON block in canonical key
 * order. The fast-check property pins serialize -> parse as a round-trip.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import fc from 'fast-check'
import {
  ANNOTATION_KINDS,
  AnnotationValidationError,
  canonicalAnnotationsJson,
  parseAnnotationsDraft,
  parseAnnotationsPayload,
  serializeAnnotationsDraft,
  validateAnnotation,
  validateAnnotationsPayload,
  type Annotation,
  type AnnotationPayload,
} from '../src/lib/annotations.ts'

const ID = 'a'.repeat(64)
const REV = 'rev-1'

const pin = (over: Partial<Annotation> = {}): Annotation => ({
  id: 'a1',
  kind: 'image_pin',
  target: { x: 0.25, y: 0.5 },
  comment: 'Move the CTA up',
  createdAt: '2026-12-20T10:00:00Z',
  ...over,
})

const box = (): Annotation => ({
  id: 'a2',
  kind: 'image_box',
  target: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
  comment: 'Crop the header',
  createdAt: '2026-12-20T10:01:00Z',
})

const md = (): Annotation => ({
  id: 'a3',
  kind: 'md_highlight',
  target: { startOffset: 12, endOffset: 24, quote: 'const x = 1' },
  comment: 'This is stale',
  createdAt: '2026-12-20T10:02:00Z',
})

const html = (): Annotation => ({
  id: 'a4',
  kind: 'html_element',
  target: { selector: 'button.primary', outerText: 'Submit', box: { x: 0, y: 0.5, w: 0.25, h: 0.1 } },
  comment: 'Contrast is low',
  createdAt: '2026-12-20T10:03:00Z',
})

const frameFile = `${'b'.repeat(64)}.png`
const video = (): Annotation => ({
  id: 'a5',
  kind: 'video_frame',
  target: { timeSec: 1.25, frameFile },
  comment: 'This frame flickers',
  createdAt: '2026-12-20T10:04:00Z',
})

const codeLine = (over: Partial<Annotation> = {}): Annotation => ({
  id: 'a6',
  kind: 'code_line',
  target: { file: 'src/server/checkout.ts', line: 14, side: 'new', quote: '  const total = applyTax(subtotal)' },
  comment: 'Call the shared tax helper here.',
  createdAt: '2026-12-20T10:05:00Z',
  ...over,
})

const reviewGlobal = (over: Partial<Annotation> = {}): Annotation => ({
  id: 'a7',
  kind: 'review_global',
  target: {},
  comment: 'Overall the split reads cleanly.',
  createdAt: '2026-12-20T10:06:00Z',
  ...over,
})

const payload = (annotations: Annotation[] = [pin()], over: Partial<AnnotationPayload> = {}): AnnotationPayload => ({
  artifact_id: ID,
  revision: REV,
  annotations,
  ...over,
})

describe('validateAnnotationsPayload: valid shapes', () => {
  it('accepts a payload carrying each annotation kind and preserves every field', () => {
    const value = payload([pin(), box(), md(), html(), video(), codeLine(), reviewGlobal()])
    assert.deepEqual(validateAnnotationsPayload(value), value)
    assert.deepEqual(parseAnnotationsPayload(value), value)
    assert.ok(ANNOTATION_KINDS.includes('code_line'))
    assert.ok(ANNOTATION_KINDS.includes('review_global'))
  })

  it('accepts boundary normalized coordinates and offsets', () => {
    const edge = payload([
      pin({ id: 'p0', target: { x: 0, y: 0 } }),
      pin({ id: 'p1', target: { x: 1, y: 1 } }),
      {
        id: 'b0',
        kind: 'image_box',
        target: { x: 0, y: 0, w: 1, h: 1 },
        comment: 'whole image',
        createdAt: '2026-12-20T10:00:00Z',
      },
      {
        id: 'b1',
        kind: 'image_box',
        target: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
        comment: 'bottom right',
        createdAt: '2026-12-20T10:00:00Z',
      },
      {
        id: 'm0',
        kind: 'md_highlight',
        target: { startOffset: 0, endOffset: 1, quote: 'x' },
        comment: 'first char',
        createdAt: '2026-12-20T10:00:00Z',
      },
      {
        id: 'h0',
        kind: 'html_element',
        target: { selector: 'body', outerText: '', box: { x: 0, y: 0, w: 1, h: 1 } },
        comment: 'empty outer text is still a shape',
        createdAt: '2026-12-20T10:00:00Z',
      },
    ])
    assert.deepEqual(validateAnnotationsPayload(edge), edge)
  })

  it('validates a single annotation directly', () => {
    assert.deepEqual(validateAnnotation(pin()), pin())
  })
})

describe('validateAnnotationsPayload: strict rejection', () => {
  it('rejects non-object and wrongly shaped payloads', () => {
    const invalid: unknown[] = [
      null,
      undefined,
      'payload',
      42,
      [],
      {},
      { artifact_id: ID, revision: REV },
      { artifact_id: ID, revision: REV, annotations: 'nope' },
      { artifact_id: ID, annotations: [pin()] },
      { artifact_id: ID, revision: '', annotations: [pin()] },
      { artifact_id: ID, revision: '   ', annotations: [pin()] },
      { artifact_id: ID, revision: 7, annotations: [pin()] },
      { artifact_id: ID, revision: REV, annotations: [] },
      { artifact_id: ID, revision: REV, annotations: [pin()], extra: true },
      { artifact_id: ID, revision: REV, annotations: [pin({ id: '' })] },
      { artifact_id: ID, revision: REV, annotations: [pin({ id: '   ' })] },
      { artifact_id: ID, revision: REV, annotations: [pin(), pin()] },
      { artifact_id: ID, revision: REV, annotations: [{ ...pin(), kind: 'unknown' }] },
      { artifact_id: ID, revision: REV, annotations: [{ ...pin(), target: [0.1, 0.2] }] },
      { artifact_id: ID, revision: REV, annotations: [{ ...pin(), comment: 1 }] },
      { artifact_id: ID, revision: REV, annotations: [{ ...pin(), comment: '' }] },
      { artifact_id: ID, revision: REV, annotations: [{ ...pin(), comment: '  \n\t ' }] },
      { artifact_id: ID, revision: REV, annotations: [{ ...pin(), createdAt: 123 }] },
      { artifact_id: ID, revision: REV, annotations: [{ ...pin(), createdAt: '' }] },
      { artifact_id: ID, revision: REV, annotations: [{ ...pin(), extra: 1 }] },
    ]
    for (const value of invalid) {
      assert.throws(() => validateAnnotationsPayload(value), AnnotationValidationError, JSON.stringify(value))
      assert.equal(parseAnnotationsPayload(value), null, JSON.stringify(value))
    }
  })

  it('rejects artifact ids that are not the store\'s 64 lowercase hex shape', () => {
    for (const artifact_id of [
      '',
      'a'.repeat(63),
      'a'.repeat(65),
      'A'.repeat(64),
      'g'.repeat(64),
      'a'.repeat(63) + '/',
      '../' + 'a'.repeat(61),
      123,
      null,
      undefined,
    ]) {
      assert.throws(() => validateAnnotationsPayload({ artifact_id, revision: REV, annotations: [pin()] }), AnnotationValidationError, String(artifact_id))
      assert.equal(parseAnnotationsPayload({ artifact_id, revision: REV, annotations: [pin()] }), null, String(artifact_id))
    }
  })

  it('rejects image_pin coordinates outside 0..1 or non-finite', () => {
    for (const target of [
      { x: -0.01, y: 0.5 },
      { x: 1.01, y: 0.5 },
      { x: 0.5, y: -1 },
      { x: 0.5, y: 2 },
      { x: Number.NaN, y: 0.5 },
      { x: 0.5, y: Number.POSITIVE_INFINITY },
      { x: 0.5, y: Number.NEGATIVE_INFINITY },
      { x: 0.5, y: 0.5, w: 0.1 },
      { x: 0.5 },
      {},
    ]) {
      assert.throws(
        () => validateAnnotationsPayload(payload([{ ...pin(), target: target as never }])),
        AnnotationValidationError,
        JSON.stringify(target),
      )
    }
  })

  it('rejects image_box coordinates out of range, non-positive sizes, or extending past the edge', () => {
    for (const target of [
      { x: -0.01, y: 0, w: 0.5, h: 0.5 },
      { x: 0, y: -0.01, w: 0.5, h: 0.5 },
      { x: 0, y: 0, w: 0, h: 0.5 },
      { x: 0, y: 0, w: 0.5, h: 0 },
      { x: 0, y: 0, w: -0.5, h: 0.5 },
      { x: 0, y: 0, w: 0.5, h: -0.5 },
      { x: 0.8, y: 0, w: 0.3, h: 0.5 },
      { x: 0, y: 0.8, w: 0.5, h: 0.3 },
      { x: 0, y: 0, w: 1.01, h: 0.5 },
      { x: 0, y: 0, w: 0.5, h: Number.NaN },
    ]) {
      assert.throws(
        () => validateAnnotationsPayload(payload([{ ...box(), target: target as never }])),
        AnnotationValidationError,
        JSON.stringify(target),
      )
    }
  })

  it('rejects md_highlight bad offsets, reversed/empty ranges, and empty or non-string quotes', () => {
    for (const target of [
      { startOffset: -1, endOffset: 2, quote: 'ab' },
      { startOffset: 2, endOffset: 2, quote: 'a' },
      { startOffset: 3, endOffset: 2, quote: 'a' },
      { startOffset: 0.5, endOffset: 2, quote: 'ab' },
      { startOffset: 0, endOffset: 2.5, quote: 'ab' },
      { startOffset: 0, endOffset: 2, quote: '' },
      { startOffset: 0, endOffset: 2, quote: 12 },
      { startOffset: 0, endOffset: 2 },
    ]) {
      assert.throws(
        () => validateAnnotationsPayload(payload([{ ...md(), target: target as never }])),
        AnnotationValidationError,
        JSON.stringify(target),
      )
    }
  })

  it('rejects html_element bad selector, outerText, or box', () => {
    for (const target of [
      { selector: '', outerText: 'x', box: { x: 0, y: 0, w: 0.1, h: 0.1 } },
      { selector: '   ', outerText: 'x', box: { x: 0, y: 0, w: 0.1, h: 0.1 } },
      { selector: 42, outerText: 'x', box: { x: 0, y: 0, w: 0.1, h: 0.1 } },
      { selector: 'a', outerText: null, box: { x: 0, y: 0, w: 0.1, h: 0.1 } },
      { selector: 'a', outerText: 'x', box: { x: 0.9, y: 0, w: 0.2, h: 0.1 } },
      { selector: 'a', outerText: 'x', box: { x: 0, y: 0, w: 0, h: 0.1 } },
      { selector: 'a', outerText: 'x' },
    ]) {
      assert.throws(
        () => validateAnnotationsPayload(payload([{ ...html(), target: target as never }])),
        AnnotationValidationError,
        JSON.stringify(target),
      )
    }
  })

  it('rejects __proto__ keys at every level instead of dropping or polluting', () => {
    const rootProto = JSON.parse(`{"__proto__":{"polluted":true},"artifact_id":"${ID}","revision":"${REV}","annotations":[]}`) as Record<string, unknown>
    assert.ok(Object.prototype.hasOwnProperty.call(rootProto, '__proto__'))
    assert.throws(() => validateAnnotationsPayload(rootProto), /__proto__/)
    assert.equal(parseAnnotationsPayload(rootProto), null)

    const annotationProto = JSON.parse(
      `{"__proto__":1,"id":"a1","kind":"image_pin","target":{"x":0.1,"y":0.2},"comment":"x","createdAt":"t"}`,
    ) as Record<string, unknown>
    assert.throws(() => validateAnnotationsPayload(payload([annotationProto as never])), /__proto__/)

    const targetProto = JSON.parse('{"__proto__":1,"x":0.1,"y":0.2}') as Record<string, unknown>
    assert.throws(() => validateAnnotationsPayload(payload([{ ...pin(), target: targetProto as never }])), /__proto__/)

    const boxProto = JSON.parse('{"__proto__":1,"x":0,"y":0,"w":0.1,"h":0.1}') as Record<string, unknown>
    assert.throws(
      () => validateAnnotationsPayload(payload([{ ...html(), target: { ...html().target, box: boxProto as never } }])),
      /__proto__/,
    )

    const definedProto: Record<string, unknown> = { ...pin() }
    Object.defineProperty(definedProto, '__proto__', { value: 'x', enumerable: false, configurable: true })
    assert.throws(() => validateAnnotation(definedProto), /__proto__/)
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
  })
})

describe('canonicalAnnotationsJson', () => {
  it('writes compact JSON with object keys sorted at every level', () => {
    const value = payload([pin(), box(), md(), html(), codeLine(), reviewGlobal()])
    const text = canonicalAnnotationsJson(value)
    assert.equal(text, JSON.stringify(JSON.parse(text)))
    assert.deepEqual(JSON.parse(text), value)
    assert.match(text, /^\{"annotations":\[/)
    assert.match(text, /"artifact_id":"a{64}","revision":"rev-1"\}$/)
    const first = JSON.parse(text).annotations[0]
    assert.deepEqual(Object.keys(first), ['comment', 'createdAt', 'id', 'kind', 'target'])
    assert.deepEqual(Object.keys(first.target), ['x', 'y'])
    assert.deepEqual(Object.keys(JSON.parse(text).annotations[1].target), ['h', 'w', 'x', 'y'])
    assert.deepEqual(Object.keys(JSON.parse(text).annotations[2].target), ['endOffset', 'quote', 'startOffset'])
    assert.deepEqual(Object.keys(JSON.parse(text).annotations[3].target), ['box', 'outerText', 'selector'])
    assert.deepEqual(Object.keys(JSON.parse(text).annotations[3].target.box), ['h', 'w', 'x', 'y'])
    assert.deepEqual(Object.keys(JSON.parse(text).annotations[4].target), ['file', 'line', 'quote', 'side'])
    assert.deepEqual(JSON.parse(text).annotations[5].target, {})
  })

  it('validates before serializing', () => {
    assert.throws(() => canonicalAnnotationsJson({ ...payload(), artifact_id: 'bad' }), AnnotationValidationError)
  })
})

describe('serializeAnnotationsDraft', () => {
  it('emits the heading, one line per annotation, then the fenced canonical JSON', () => {
    const value = payload([pin(), box(), md(), html()])
    const draft = serializeAnnotationsDraft(value, 'Checkout flow')
    const lines = draft.split('\n')
    assert.equal(lines[0], '## Annotation feedback · Checkout flow')
    assert.equal(lines[1], '- **image_pin** (0.25, 0.5): Move the CTA up')
    assert.equal(lines[2], '- **image_box** (0.1, 0.2, 0.3, 0.4): Crop the header')
    assert.equal(lines[3], '- **md_highlight** 12–24 "const x = 1": This is stale')
    assert.equal(lines[4], '- **html_element** "button.primary" "Submit": Contrast is low')
    assert.equal(lines[5], '```amaryl-annotations')
    assert.equal(lines[6], canonicalAnnotationsJson(value))
    assert.equal(lines[7], '```')
    assert.equal(lines.length, 8)
  })

  it('keeps every annotation on one line even when the title, comment, quote, or selector carries newlines', () => {
    const value = payload([
      {
        id: 'a1',
        kind: 'md_highlight',
        target: { startOffset: 0, endOffset: 6, quote: 'line 1\nline 2' },
        comment: 'first line\nsecond line\r\nthird',
        createdAt: '2026-12-20T10:00:00Z',
      },
      {
        id: 'a2',
        kind: 'html_element',
        target: { selector: 'div\n.a', outerText: 'Hello\nworld', box: { x: 0, y: 0, w: 1, h: 1 } },
        comment: 'ok',
        createdAt: '2026-12-20T10:00:00Z',
      },
    ])
    const draft = serializeAnnotationsDraft(value, '  Title\nwith\tspace  ')
    const lines = draft.split('\n')
    assert.equal(lines[0], '## Annotation feedback · Title with space')
    assert.equal(lines.length, 6)
    assert.equal(lines[1], '- **md_highlight** 0–6 "line 1 line 2": first line second line third')
    assert.equal(lines[2], '- **html_element** "div .a" "Hello world": ok')
    assert.deepEqual(parseAnnotationsDraft(draft), value)
  })

  it('cuts a very long title and names an untitled artifact rather than emitting a blank heading', () => {
    const long = serializeAnnotationsDraft(payload(), 'x'.repeat(400))
    assert.equal(long.split('\n')[0], `## Annotation feedback · ${'x'.repeat(119)}…`)
    assert.equal(serializeAnnotationsDraft(payload(), '   ').split('\n')[0], '## Annotation feedback · Untitled artifact')
  })

  it('rounds only the human-readable coordinates, never the JSON payload', () => {
    const value = payload([pin({ target: { x: 0.123456789, y: 0.987654321 } })])
    const draft = serializeAnnotationsDraft(value, 'Precision')
    assert.equal(draft.split('\n')[1], '- **image_pin** (0.1235, 0.9877): Move the CTA up')
    assert.deepEqual(parseAnnotationsDraft(draft), value)
  })

  it('does not let a comment containing a fence break the JSON block', () => {
    const value = payload([pin({ comment: '```amaryl-annotations\n{"fake":true}\n```' })])
    const draft = serializeAnnotationsDraft(value, 'Fence')
    assert.deepEqual(parseAnnotationsDraft(draft), value)
  })

  it('throws AnnotationValidationError for an invalid payload instead of emitting one', () => {
    assert.throws(() => serializeAnnotationsDraft(payload([pin({ comment: '   ' })]), 'x'), AnnotationValidationError)
    assert.throws(() => serializeAnnotationsDraft({ ...payload(), artifact_id: 'nope' }, 'x'), AnnotationValidationError)
  })
})

describe('parseAnnotationsDraft', () => {
  it('extracts and validates the fenced amaryl-annotations JSON from a surrounding draft', () => {
    const value = payload([pin()])
    const markdown = [
      'Some notes before',
      '',
      '```amaryl-annotations',
      JSON.stringify(value),
      '```',
      '',
      'after',
    ].join('\r\n')
    assert.deepEqual(parseAnnotationsDraft(markdown), value)
  })

  it('returns null without a well-formed fenced block or when the JSON does not validate', () => {
    const value = payload([pin()])
    const bad: string[] = [
      '',
      '## Annotation feedback · x',
      '```json\n' + JSON.stringify(value) + '\n```',
      '```amaryl-annotations\n' + JSON.stringify(value),
      '```amaryl-annotations\nnot json\n```',
      '```amaryl-annotations\n[]\n```',
      '```amaryl-annotations\n' + JSON.stringify({ ...value, artifact_id: 'bad' }) + '\n```',
      '```amaryl-annotations\n' + JSON.stringify({ ...value, annotations: [{ ...pin(), comment: ' ' }] }) + '\n```',
      '```amaryl-annotations\n' +
        '{"__proto__":{"polluted":true},"annotations":[],"artifact_id":"' +
        ID +
        '","revision":"' +
        REV +
        '"}'
        + '\n```',
    ]
    for (const markdown of bad) assert.equal(parseAnnotationsDraft(markdown), null, JSON.stringify(markdown))
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
  })
})

describe('annotations round-trip (fast-check property)', () => {
  const nonBlank = (s: string) => (s.trim().length > 0 ? s : 'note')
  const nonBlankArb = fc.string({ minLength: 1, maxLength: 60 }).map(nonBlank)
  const hexChar = fc.constantFrom(...'0123456789abcdef'.split(''))
  const hexArb = fc.array(hexChar, { minLength: 64, maxLength: 64 }).map((chars) => chars.join(''))
  const grid = fc.integer({ min: 0, max: 1000 })
  const pinArb = fc.tuple(grid, grid).map(([x, y]) => ({ x: x / 1000, y: y / 1000 }))
  const boxArb = fc
    .tuple(fc.integer({ min: 0, max: 999 }), fc.integer({ min: 0, max: 999 }))
    .chain(([xi, yi]) =>
      fc
        .tuple(fc.integer({ min: 1, max: 1000 - xi }), fc.integer({ min: 1, max: 1000 - yi }))
        .map(([wi, hi]) => ({ x: xi / 1000, y: yi / 1000, w: wi / 1000, h: hi / 1000 })),
    )
  const mdArb = fc
    .tuple(fc.integer({ min: 0, max: 100000 }), fc.integer({ min: 1, max: 1000 }), nonBlankArb)
    .map(([startOffset, span, quote]) => ({ startOffset, endOffset: startOffset + span, quote }))
  const htmlArb = fc
    .record({ selector: nonBlankArb, outerText: fc.string({ maxLength: 60 }), box: boxArb })
  const videoArb = fc
    .tuple(
      fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 10_000_000 }).map((ms) => ms / 1000)),
      hexArb.map((hex) => `${hex}.png`),
    )
    .map(([timeSec, frameFile]) => ({ timeSec, frameFile }))
  const codeLineArb = fc.record({
    file: nonBlankArb,
    line: fc.integer({ min: 1, max: 1_000_000 }),
    side: fc.constantFrom('old' as const, 'new' as const),
    quote: fc.string({ maxLength: 120 }),
  })
  const reviewGlobalArb = fc.constant({})
  const isoArb = fc.integer({ min: 0, max: 4102444800000 }).map((ms) => new Date(ms).toISOString())
  const bodyArb = fc.oneof(
    fc.record({ kind: fc.constant('image_pin' as const), target: pinArb }),
    fc.record({ kind: fc.constant('image_box' as const), target: boxArb }),
    fc.record({ kind: fc.constant('md_highlight' as const), target: mdArb }),
    fc.record({ kind: fc.constant('html_element' as const), target: htmlArb }),
    fc.record({ kind: fc.constant('video_frame' as const), target: videoArb }),
    fc.record({ kind: fc.constant('code_line' as const), target: codeLineArb }),
    fc.record({ kind: fc.constant('review_global' as const), target: reviewGlobalArb }),
  )
  const annotationArb = bodyArb.chain(({ kind, target }) =>
    fc.record({
      id: nonBlankArb,
      kind: fc.constant(kind),
      target: fc.constant(target),
      comment: nonBlankArb,
      createdAt: isoArb,
    }),
  )
  const payloadArb: fc.Arbitrary<AnnotationPayload> = fc
    .record({
      artifact_id: hexArb,
      revision: nonBlankArb,
      annotations: fc.array(annotationArb, { minLength: 1, maxLength: 6 }),
    })
    .map((value) => ({
      ...value,
      annotations: value.annotations.map((annotation, index) => ({ ...annotation, id: `${annotation.id}-${index}` })),
    })) as fc.Arbitrary<AnnotationPayload>

  it('serialize then parse the fenced JSON gives an equal payload', () => {
    fc.assert(
      fc.property(payloadArb, fc.string({ maxLength: 120 }), (value, title) => {
        const draft = serializeAnnotationsDraft(value, title)
        assert.deepEqual(parseAnnotationsDraft(draft), value)
        const fence = draft.slice(draft.indexOf('```amaryl-annotations\n') + '```amaryl-annotations\n'.length, draft.lastIndexOf('\n```'))
        assert.deepEqual(JSON.parse(fence), value, 'the JSON block round-trips too')
      }),
      { numRuns: 250 },
    )
  })
})

describe('App onSendAnnotations path', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const sliceCallback = (name: string): string => {
    const start = app.indexOf(`const ${name} = useCallback(`)
    assert.ok(start >= 0, `${name} is defined in App.tsx`)
    const end = app.indexOf('\n  )', start)
    assert.ok(end > start, `${name} has a closing useCallback`)
    return app.slice(start, end + 4)
  }

  it('queues an annotation draft through the carousel Pick’s queue and never sends', () => {
    assert.match(app, /import\s*\{[^}]*serializeAnnotationsDraft[^}]*\}\s*from\s*'\.\/lib\/annotations'/)
    const handler = sliceCallback('onSendAnnotations')
    assert.match(handler, /queueArtifactDraft/)
    assert.match(handler, /serializeAnnotationsDraft/)
    assert.doesNotMatch(handler, /sendAgyPrompt|sendOpenCodePrompt|pendingAutoSubmitByTarget/)
    assert.match(app, /onSendAnnotations=\{onSendAnnotations\}/)
  })

  it('shares the pendingDraftByTarget queue with pickArtifact and resolves the owner through pickDraftTarget', () => {
    const queue = sliceCallback('queueArtifactDraft')
    assert.match(queue, /pickDraftTarget\(manifest, targets\)/)
    assert.match(queue, /setPendingDraftByTarget/)
    assert.doesNotMatch(queue, /sendAgyPrompt|sendOpenCodePrompt|pendingAutoSubmitByTarget/)
    const picker = sliceCallback('pickArtifact')
    assert.match(picker, /queueArtifactDraft/)
    const sender = sliceCallback('onSendAnnotations')
    assert.match(sender, /queueArtifactDraft/)
  })
})

describe('video_frame annotations', () => {
  it('accepts a finite non-negative timeSec and a 64-hex .png frameFile, and round-trips the draft', () => {
    const value = payload([video()])
    assert.deepEqual(validateAnnotation(video()), video())
    assert.deepEqual(validateAnnotationsPayload(value), value)
    const draft = serializeAnnotationsDraft(value, 'Clip title')
    assert.match(draft, new RegExp(`^- \\*\\*video_frame\\*\\* 1\\.25s ${frameFile}: This frame flickers$`, 'm'))
    assert.deepEqual(parseAnnotationsDraft(draft), value)
    assert.deepEqual(JSON.parse(canonicalAnnotationsJson(value)).annotations[0].target, { frameFile, timeSec: 1.25 })
  })

  it('accepts timeSec 0 and rejects negative, non-finite or non-numeric timeSec', () => {
    assert.deepEqual(validateAnnotation({ ...video(), target: { timeSec: 0, frameFile } }).target, { timeSec: 0, frameFile })
    for (const timeSec of [
      -0.001,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '1.25',
      null,
      undefined,
      true,
    ]) {
      assert.throws(
        () => validateAnnotation({ ...video(), target: { timeSec, frameFile } }),
        AnnotationValidationError,
        String(timeSec),
      )
      assert.equal(parseAnnotationsPayload(payload([{ ...video(), target: { timeSec, frameFile } } as never])), null, String(timeSec))
    }
  })

  it('rejects frameFile names that are not exactly 64 lowercase hex + .png', () => {
    for (const bad of [
      '',
      'b'.repeat(64),
      `${'b'.repeat(64)}.jpg`,
      `${'b'.repeat(64)}.png.png`,
      `${'b'.repeat(63)}.png`,
      `${'b'.repeat(65)}.png`,
      `${'B'.repeat(64)}.png`,
      `${'g'.repeat(64)}.png`,
      `../${'b'.repeat(61)}.png`,
      `${'b'.repeat(32)}/${'b'.repeat(31)}.png`,
      `${'b'.repeat(32)}\\${'b'.repeat(31)}.png`,
      `${'b'.repeat(64)}.png `,
      ` ${'b'.repeat(64)}.png`,
      123,
      null,
      undefined,
    ]) {
      assert.throws(
        () => validateAnnotation({ ...video(), target: { timeSec: 1, frameFile: bad } }),
        AnnotationValidationError,
        String(bad),
      )
      assert.equal(parseAnnotationsPayload(payload([{ ...video(), target: { timeSec: 1, frameFile: bad } } as never])), null, String(bad))
    }
  })

  it('rejects missing, extra, symbol and __proto__ keys on a video_frame target', () => {
    const badTargets: unknown[] = [
      { timeSec: 1 },
      { frameFile },
      { timeSec: 1, frameFile, extra: true },
      [1, frameFile],
      'nope',
      null,
      JSON.parse(`{"timeSec":1,"frameFile":${JSON.stringify(frameFile)},"__proto__":{"polluted":true}}`),
    ]
    for (const target of badTargets) {
      assert.throws(() => validateAnnotation({ ...video(), target }), AnnotationValidationError, JSON.stringify(target))
    }
    const symbolTarget: Record<PropertyKey, unknown> = { timeSec: 1, frameFile }
    symbolTarget[Symbol('x')] = true
    assert.throws(() => validateAnnotation({ ...video(), target: symbolTarget }), AnnotationValidationError)
  })

  it('rejects an unknown video_frame with a kind mismatch', () => {
    assert.throws(() => validateAnnotation({ ...video(), kind: 'video_comment' }), AnnotationValidationError)
  })
})

describe('code_line and review_global annotations', () => {
  it('serializes a line comment with its file, line, side, and quote, and a global comment without a target', () => {
    const value = payload([codeLine(), reviewGlobal()])
    const draft = serializeAnnotationsDraft(value, 'Checkout flow review')
    const lines = draft.split('\n')
    assert.equal(lines[0], '## Annotation feedback · Checkout flow review')
    assert.equal(
      lines[1],
      '- **code_line** src/server/checkout.ts:14 (new) "const total = applyTax(subtotal)": Call the shared tax helper here.',
    )
    assert.equal(lines[2], '- **review_global**: Overall the split reads cleanly.')
    assert.equal(lines[3], '```amaryl-annotations')
    assert.deepEqual(parseAnnotationsDraft(draft), value)
  })

  it('collapses newlines in the file, quote, and comment so each comment stays one line', () => {
    const flat = payload([
      codeLine({
        target: { file: 'src/a b.ts', line: 1, side: 'old', quote: 'one\ntwo' },
        comment: 'first\nsecond',
      }),
      reviewGlobal({ comment: 'whole\nreview' }),
    ])
    const lines = serializeAnnotationsDraft(flat, 'Title').split('\n')
    assert.equal(lines[1], '- **code_line** src/a b.ts:1 (old) "one two": first second')
    assert.equal(lines[2], '- **review_global**: whole review')
  })

  it('rejects malformed code_line targets', () => {
    for (const target of [
      { file: '', line: 1, side: 'new', quote: 'x' },
      { file: '   ', line: 1, side: 'new', quote: 'x' },
      { file: 7, line: 1, side: 'new', quote: 'x' },
      { file: 'a', line: 0, side: 'new', quote: 'x' },
      { file: 'a', line: -1, side: 'new', quote: 'x' },
      { file: 'a', line: 1.5, side: 'new', quote: 'x' },
      { file: 'a', line: Number.NaN, side: 'new', quote: 'x' },
      { file: 'a', line: Number.POSITIVE_INFINITY, side: 'new', quote: 'x' },
      { file: 'a', line: '1', side: 'new', quote: 'x' },
      { file: 'a', line: 1, side: 'both', quote: 'x' },
      { file: 'a', line: 1, side: 'OLD', quote: 'x' },
      { file: 'a', line: 1, side: 1, quote: 'x' },
      { file: 'a', line: 1, side: 'new', quote: 12 },
      { file: 'a', line: 1, side: 'new', quote: null },
      { file: 'a', line: 1, side: 'new' },
      { file: 'a', line: 1, side: 'new', quote: 'x', extra: true },
      { file: 'a', line: 1, side: 'new', quote: 'x', __proto__: { polluted: true } },
      [1, 'new'],
      'nope',
      null,
    ]) {
      assert.throws(
        () => validateAnnotationsPayload(payload([{ ...codeLine(), target: target as never }])),
        AnnotationValidationError,
        JSON.stringify(target),
      )
      assert.equal(parseAnnotationsPayload(payload([{ ...codeLine(), target: target as never }])), null)
    }
  })

  it('rejects any key on a review_global target and non-object targets', () => {
    for (const target of [{ file: 'a' }, { line: 1 }, [], 'x', null, 7, JSON.parse('{"__proto__":{"polluted":true}}')]) {
      assert.throws(
        () => validateAnnotationsPayload(payload([{ ...reviewGlobal(), target: target as never }])),
        AnnotationValidationError,
        JSON.stringify(target),
      )
      assert.equal(parseAnnotationsPayload(payload([{ ...reviewGlobal(), target: target as never }])), null)
    }
    assert.deepEqual(validateAnnotation(reviewGlobal()), reviewGlobal())
  })
})
