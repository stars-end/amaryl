/**
 * Artifact annotations: pure coordinate and text-offset math for the viewer's
 * Annotate mode.
 *
 * Image gestures land in normalized 0..1 coordinates relative to the rendered
 * image content (after object-fit: contain), rounded to a 1e-4 grid so a click
 * or drag is reproducible in the payload. Text selections become source
 * offsets + quote measured against the exact source string, even when the
 * rendered text is split across highlight nodes.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  fittedImageRect,
  highlightFromOffsets,
  highlightFromSelection,
  highlightSegments,
  isAnnotatableFileKind,
  normalizeImageBox,
  normalizeImagePoint,
  quoteFromOffsets,
  textOffsetsFromNodes,
} from '../src/lib/annotationGeometry.ts'

describe('isAnnotatableFileKind', () => {
  it('admits PNG/WebP/JPEG and text artifacts, never HTML or GIF', () => {
    for (const kind of ['png', 'jpeg', 'webp', 'md', 'txt', 'mmd', 'dot', 'svg']) {
      assert.equal(isAnnotatableFileKind(kind), true, kind)
    }
    for (const kind of ['html', 'gif', 'file', '']) {
      assert.equal(isAnnotatableFileKind(kind), false, kind)
    }
  })
})

describe('fittedImageRect (object-fit: contain)', () => {
  it('keeps a matching aspect ratio exactly in the element box', () => {
    const box = { left: 10, top: 20, width: 400, height: 300 }
    assert.deepEqual(fittedImageRect(box, { width: 800, height: 600 }), box)
  })

  it('centers a letterboxed image inside a wider box, preserving aspect', () => {
    const rect = fittedImageRect({ left: 0, top: 0, width: 1000, height: 400 }, { width: 400, height: 400 })
    assert.deepEqual(rect, { left: 300, top: 0, width: 400, height: 400 })
  })

  it('pillarboxes a tall image inside a tall box', () => {
    const rect = fittedImageRect({ left: 5, top: 5, width: 200, height: 500 }, { width: 400, height: 200 })
    assert.deepEqual(rect, { left: 5, top: 205, width: 200, height: 100 })
  })

  it('falls back to the element box when intrinsic dimensions are missing', () => {
    const box = { left: 1, top: 2, width: 30, height: 40 }
    assert.deepEqual(fittedImageRect(box, null), box)
    assert.deepEqual(fittedImageRect(box, { width: 0, height: 100 }), box)
  })
})

describe('normalizeImagePoint', () => {
  const rect = { left: 100, top: 50, width: 400, height: 300 }

  it('maps a click to 0..1 relative to the rendered image, on a 1e-4 grid', () => {
    assert.deepEqual(normalizeImagePoint(rect, 100 + 100, 50 + 75), { x: 0.25, y: 0.25 })
    assert.deepEqual(normalizeImagePoint(rect, 100 + 200, 50 + 150), { x: 0.5, y: 0.5 })
    assert.deepEqual(normalizeImagePoint(rect, 100 + 0, 50 + 0), { x: 0, y: 0 })
    assert.deepEqual(normalizeImagePoint(rect, 100 + 400, 50 + 300), { x: 1, y: 1 })
    assert.deepEqual(normalizeImagePoint(rect, 100 + 133.333, 50 + 66.666), { x: 0.3333, y: 0.2222 })
  })

  it('clamps a point outside the image to the nearest edge', () => {
    assert.deepEqual(normalizeImagePoint(rect, -999, -999), { x: 0, y: 0 })
    assert.deepEqual(normalizeImagePoint(rect, 9999, 9999), { x: 1, y: 1 })
  })

  it('refuses a non-finite or zero-size rect', () => {
    assert.equal(normalizeImagePoint({ left: 0, top: 0, width: 0, height: 100 }, 10, 10), null)
    assert.equal(normalizeImagePoint({ left: 0, top: 0, width: 100, height: 0 }, 10, 10), null)
    assert.equal(normalizeImagePoint({ left: 0, top: 0, width: Number.NaN, height: 100 }, 10, 10), null)
    assert.equal(normalizeImagePoint(rect, Number.POSITIVE_INFINITY, 10), null)
  })
})

describe('normalizeImageBox', () => {
  const rect = { left: 100, top: 50, width: 400, height: 300 }

  it('maps a drag to normalized x, y, w, h relative to the rendered image', () => {
    assert.deepEqual(normalizeImageBox(rect, 100 + 40, 50 + 30, 100 + 200, 50 + 150), {
      x: 0.1,
      y: 0.1,
      w: 0.4,
      h: 0.4,
    })
  })

  it('accepts a drag in any direction and normalizes it to the same box', () => {
    const forward = normalizeImageBox(rect, 100 + 200, 50 + 150, 100 + 40, 50 + 30)
    const backward = normalizeImageBox(rect, 100 + 40, 50 + 30, 100 + 200, 50 + 150)
    assert.deepEqual(forward, backward)
    assert.deepEqual(forward, { x: 0.1, y: 0.1, w: 0.4, h: 0.4 })
  })

  it('clamps a drag that leaves the image, so x + w and y + h stay <= 1', () => {
    assert.deepEqual(normalizeImageBox(rect, -500, -500, 9999, 9999), { x: 0, y: 0, w: 1, h: 1 })
    const box = normalizeImageBox(rect, 100 + 350, 50 + 250, 9999, 9999)
    assert.deepEqual(box, { x: 0.875, y: 0.8333, w: 0.125, h: 0.1667 })
    assert.ok(box && box.x + box.w <= 1 && box.y + box.h <= 1)
  })

  it('rounds to a 1e-4 grid without breaking the edge invariant', () => {
    const box = normalizeImageBox(rect, 100 + 133.333, 50 + 10, 100 + 266.666, 50 + 200)
    assert.deepEqual(box, { x: 0.3333, y: 0.0333, w: 0.3334, h: 0.6334 })
    assert.ok(box && box.x + box.w <= 1 && box.y + box.h <= 1)
  })

  it('returns null for a zero-width or zero-height drag, or an invalid rect', () => {
    assert.equal(normalizeImageBox(rect, 200, 200, 200, 260), null)
    assert.equal(normalizeImageBox(rect, 200, 200, 260, 200), null)
    assert.equal(normalizeImageBox(rect, 200, 200, 200, 200), null)
    assert.equal(normalizeImageBox({ left: 0, top: 0, width: 0, height: 10 }, 0, 0, 10, 10), null)
    assert.equal(normalizeImageBox(rect, Number.NaN, 0, 10, 10), null)
  })
})

describe('text offset math', () => {
  it('computes offsets from a selection inside one text node', () => {
    assert.deepEqual(textOffsetsFromNodes(['hello annotation world'], 0, 6, 0, 16), {
      startOffset: 6,
      endOffset: 16,
    })
  })

  it('sums preceding text nodes so a selection across highlight segments stays source-relative', () => {
    const texts = ['hello ', 'annotation ', 'world']
    assert.deepEqual(textOffsetsFromNodes(texts, 0, 3, 1, 5), { startOffset: 3, endOffset: 11 })
    assert.deepEqual(textOffsetsFromNodes(texts, 1, 2, 2, 5), { startOffset: 8, endOffset: 22 })
  })

  it('orders reversed start/end endpoints and rejects a collapsed selection', () => {
    assert.deepEqual(textOffsetsFromNodes(['abcdef'], 0, 5, 0, 2), { startOffset: 2, endOffset: 5 })
    assert.equal(textOffsetsFromNodes(['abcdef'], 0, 2, 0, 2), null)
  })

  it('rejects out-of-range node indexes, offsets, and non-integers', () => {
    assert.equal(textOffsetsFromNodes([], 0, 0, 0, 1), null)
    assert.equal(textOffsetsFromNodes(['abc'], 1, 0, 1, 1), null)
    assert.equal(textOffsetsFromNodes(['abc'], 0, 4, 0, 5), null)
    assert.equal(textOffsetsFromNodes(['abc'], 0, -1, 0, 2), null)
    assert.equal(textOffsetsFromNodes(['abc'], 0, 0.5, 0, 2), null)
  })

  it('slices the quote against the source, using JS UTF-16 offsets', () => {
    const source = 'A 😀 annotation tail'
    // '😀' is two UTF-16 code units; the offsets are the same ones a DOM Range reports.
    const start = source.indexOf('annotation')
    const end = start + 'annotation'.length
    assert.equal(quoteFromOffsets(source, start, end), 'annotation')
    assert.equal(quoteFromOffsets(source, 2, 4), '😀')
    assert.equal(quoteFromOffsets(source, 0, 0), null)
    assert.equal(quoteFromOffsets(source, -1, 2), null)
    assert.equal(quoteFromOffsets(source, 0, source.length + 1), null)
  })

  it('builds a highlight from offsets and refuses an empty or out-of-range range', () => {
    const source = '# Pricing spec\n\n- One price per product.\n'
    const start = source.indexOf('One price')
    const end = start + 'One price per product.'.length
    assert.deepEqual(highlightFromOffsets(source, start, end), {
      startOffset: start,
      endOffset: end,
      quote: 'One price per product.',
    })
    assert.equal(highlightFromOffsets(source, 5, 5), null)
    assert.equal(highlightFromOffsets(source, 0, source.length + 1), null)
  })

  it('measures a selection against the source, not the rendered highlight splits', () => {
    const source = 'One price per product. One price per product.'
    const second = source.lastIndexOf('One price')
    const target = highlightFromSelection(source, ['One price ', 'per product. One price per product.'], 1, 13, 1, 22)
    assert.deepEqual(target, {
      startOffset: second,
      endOffset: second + 'One price'.length,
      quote: 'One price',
    })
    assert.equal(highlightFromSelection(source, ['not the source'], 0, 0, 0, 3), null)
    assert.equal(highlightFromSelection(source, [source], 0, 3, 0, 3), null)
  })
})

describe('highlightSegments', () => {
  it('splits source into marked and unmarked segments, merging overlaps, preserving text', () => {
    const source = '0123456789'
    const segments = highlightSegments(source, [
      { id: 'b', startOffset: 5, endOffset: 8 },
      { id: 'a', startOffset: 2, endOffset: 6 },
    ])
    assert.equal(segments.map((s) => s.text).join(''), source)
    assert.deepEqual(
      segments.map((s) => [s.startOffset, s.endOffset, s.ids.join('+')]),
      [
        [0, 2, ''],
        [2, 8, 'a+b'],
        [8, 10, ''],
      ],
    )
  })

  it('ignores invalid ranges and leaves plain text as one unmarked segment', () => {
    const segments = highlightSegments('abc', [{ id: 'x', startOffset: 4, endOffset: 9 }])
    assert.deepEqual(segments, [{ startOffset: 0, endOffset: 3, text: 'abc', ids: [] }])
    assert.deepEqual(highlightSegments('', []), [])
  })
})
