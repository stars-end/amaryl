/**
 * Annotation messages across the HTML artifact sandbox boundary.
 *
 * The sandboxed frame's shim is untrusted-by-position: anything in the page, or
 * another frame, can call postMessage. The parent treats a pick as untrusted
 * input and accepts it only from the frame's own contentWindow, then validates
 * the exact shape: exact keys, capped strings, 0..1 finite box coordinates, and
 * a plain CSS path with no script-like content. Anything else is dropped.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  ANNOTATE_PICK_TYPE,
  ANNOTATE_TOGGLE_TYPE,
  MAX_OUTER_TEXT_LENGTH,
  MAX_SELECTOR_LENGTH,
  parseAnnotatePickEvent,
  validateAnnotatePickMessage,
  validateAnnotateToggleMessage,
  type HtmlAnnotatePick,
} from '../src/lib/annotationMessages.ts'

const BOX = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }

function pick(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: ANNOTATE_PICK_TYPE,
    selector: 'button#pay',
    outerText: 'Pay',
    box: { ...BOX },
    ...over,
  }
}

describe('validateAnnotatePickMessage: valid picks', () => {
  it('accepts the exact pick shape and returns a fresh copy', () => {
    const value = pick()
    const parsed = validateAnnotatePickMessage(value)
    assert.deepEqual(parsed, value)
    assert.notEqual(parsed, value)
    assert.notEqual(parsed?.box, value.box)
  })

  it('accepts plain CSS paths and boundary boxes/strings', () => {
    const cases: Array<Partial<HtmlAnnotatePick>> = [
      { selector: 'body', outerText: '', box: { x: 0, y: 0, w: 1, h: 1 } },
      { selector: 'html > body > main > button.primary', outerText: 'x'.repeat(MAX_OUTER_TEXT_LENGTH) },
      { selector: 'div#app > section.card > p', outerText: 'Pay now' },
      { selector: '#pay', outerText: '' },
      { selector: 'a#main-link > span.label', outerText: 'line\nbreak' },
      { box: { x: 0, y: 0.8, w: 1, h: 0.2 } },
    ]
    for (const over of cases) {
      const value = pick(over)
      assert.deepEqual(validateAnnotatePickMessage(value), value, JSON.stringify(value))
    }
  })

  it('accepts a selector at the length cap', () => {
    const selector = `#${'a'.repeat(MAX_SELECTOR_LENGTH - 1)}`
    assert.equal(selector.length, MAX_SELECTOR_LENGTH)
    assert.ok(validateAnnotatePickMessage(pick({ selector })))
  })
})

describe('validateAnnotatePickMessage: strict rejection', () => {
  it('rejects non-objects, arrays, wrong type, missing and extra keys', () => {
    const invalid: unknown[] = [
      null,
      undefined,
      'pick',
      42,
      [],
      {},
      { ...pick(), type: 'other' },
      { ...pick(), type: ANNOTATE_TOGGLE_TYPE },
      { ...pick(), type: 7 },
      { ...pick(), extra: true },
      (() => {
        const { selector, ...rest } = pick()
        void selector
        return rest
      })(),
      (() => {
        const { outerText, ...rest } = pick()
        void outerText
        return rest
      })(),
      (() => {
        const { box, ...rest } = pick()
        void box
        return rest
      })(),
    ]
    for (const value of invalid) {
      assert.equal(validateAnnotatePickMessage(value), null, JSON.stringify(value))
    }
  })

  it('rejects __proto__ keys at every level', () => {
    const root = JSON.parse(JSON.stringify(pick())) as Record<string, unknown>
    Object.defineProperty(root, '__proto__', { value: { polluted: true }, enumerable: true })
    assert.equal(validateAnnotatePickMessage(root), null)

    const box = JSON.parse('{"__proto__":1,"x":0.1,"y":0.2,"w":0.3,"h":0.4}')
    assert.equal(validateAnnotatePickMessage(pick({ box })), null)

    const withSymbol = pick() as Record<PropertyKey, unknown>
    withSymbol[Symbol('x')] = 1
    assert.equal(validateAnnotatePickMessage(withSymbol), null)
  })

  it('rejects empty, long, script-like or non-CSS selectors', () => {
    const badSelectors: unknown[] = [
      '',
      '   ',
      null,
      12,
      'x'.repeat(MAX_SELECTOR_LENGTH + 1),
      ' button#pay',
      'button#pay ',
      '<script>alert(1)</script>',
      'script',
      'html > script',
      'button;alert(1)',
      'javascript:alert(1)',
      'button[onclick="alert(1)"]',
      'button[onclick=alert(1)]',
      'img onerror=alert(1)',
      'div > p:has(script)',
      'div\n.a',
      'a" onmouseover="x',
      'a`b',
      'a\\b',
      'div > .',
      '#',
      'div..a',
      'div > > p',
      'DIV',
    ]
    for (const selector of badSelectors) {
      assert.equal(validateAnnotatePickMessage(pick({ selector })), null, JSON.stringify(selector))
    }
  })

  it('rejects non-string and over-long outerText', () => {
    for (const outerText of [null, undefined, 12, true, {}, 'x'.repeat(MAX_OUTER_TEXT_LENGTH + 1)]) {
      assert.equal(validateAnnotatePickMessage(pick({ outerText })), null, JSON.stringify(outerText))
    }
  })

  it('rejects bad boxes: wrong shape, non-finite, out of range, zero size, past the edge', () => {
    const badBoxes: unknown[] = [
      null,
      [],
      'box',
      {},
      { x: 0, y: 0, w: 0.5 },
      { x: 0, y: 0, w: 0.5, h: 0.5, extra: 1 },
      { x: 0, y: 0, w: 0.5, h: 0.5, __proto__: { polluted: true } },
      { x: Number.NaN, y: 0, w: 0.5, h: 0.5 },
      { x: 0, y: Number.POSITIVE_INFINITY, w: 0.5, h: 0.5 },
      { x: 0, y: Number.NEGATIVE_INFINITY, w: 0.5, h: 0.5 },
      { x: -0.01, y: 0, w: 0.5, h: 0.5 },
      { x: 1.01, y: 0, w: 0.5, h: 0.5 },
      { x: 0, y: -0.01, w: 0.5, h: 0.5 },
      { x: 0, y: 1.01, w: 0.5, h: 0.5 },
      { x: 0, y: 0, w: 0, h: 0.5 },
      { x: 0, y: 0, w: 0.5, h: 0 },
      { x: 0, y: 0, w: -0.5, h: 0.5 },
      { x: 0, y: 0, w: 0.5, h: -0.5 },
      { x: 0, y: 0, w: 1.01, h: 0.5 },
      { x: 0, y: 0, w: 0.5, h: 1.01 },
      { x: 0.8, y: 0, w: 0.3, h: 0.5 },
      { x: 0, y: 0.8, w: 0.5, h: 0.3 },
      { x: '0.1', y: 0, w: 0.5, h: 0.5 },
      { x: 0, y: 0, w: 0.5, h: 0.5, toString: () => 1 },
    ]
    for (const box of badBoxes) {
      assert.equal(validateAnnotatePickMessage(pick({ box })), null, JSON.stringify(box))
    }
  })
})

describe('parseAnnotatePickEvent: only the frame itself is trusted', () => {
  const frameWindow = { name: 'the-frame' }

  it('accepts the frame\'s own message and drops a forged or missing source', () => {
    assert.ok(parseAnnotatePickEvent(frameWindow, pick(), frameWindow))
    assert.equal(parseAnnotatePickEvent({ name: 'window.top' }, pick(), frameWindow), null)
    assert.equal(parseAnnotatePickEvent({ name: 'second-iframe' }, pick(), frameWindow), null)
    assert.equal(parseAnnotatePickEvent(null, pick(), frameWindow), null)
    assert.equal(parseAnnotatePickEvent(undefined, pick(), frameWindow), null)
    assert.equal(parseAnnotatePickEvent(frameWindow, pick(), null), null)
    assert.equal(parseAnnotatePickEvent(frameWindow, pick({ type: 'forged' }), frameWindow), null)
    assert.equal(parseAnnotatePickEvent(frameWindow, pick({ box: { x: 2, y: 0, w: 0.1, h: 0.1 } }), frameWindow), null)
  })
})

describe('validateAnnotateToggleMessage', () => {
  it('accepts only the exact parent toggle shape', () => {
    assert.deepEqual(validateAnnotateToggleMessage({ type: ANNOTATE_TOGGLE_TYPE, on: true }), {
      type: ANNOTATE_TOGGLE_TYPE,
      on: true,
    })
    assert.deepEqual(validateAnnotateToggleMessage({ type: ANNOTATE_TOGGLE_TYPE, on: false }), {
      type: ANNOTATE_TOGGLE_TYPE,
      on: false,
    })
    for (const value of [
      null,
      {},
      { type: ANNOTATE_TOGGLE_TYPE },
      { type: ANNOTATE_TOGGLE_TYPE, on: 'true' },
      { type: ANNOTATE_TOGGLE_TYPE, on: 1 },
      { type: ANNOTATE_TOGGLE_TYPE, on: true, extra: 1 },
      { type: 'other', on: true },
    ]) {
      assert.equal(validateAnnotateToggleMessage(value), null, JSON.stringify(value))
    }
  })
})
