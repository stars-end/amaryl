/**
 * Quote-to-Reply (selection -> Markdown blockquote in the composer) and prompt
 * hopping (Previous / Next user turn), the pure parts.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  QUOTE_MAX,
  QUOTE_MIN,
  hopAvailability,
  hopScrollTop,
  hopTarget,
  insertQuote,
  isTypingTarget,
  promptHopKey,
  promptTurnsFromMeasurements,
  quotePlacement,
  selectableText,
  toBlockquote,
} from '../src/lib/transcriptQuote.ts'

describe('toBlockquote: a selection becomes a clean Markdown blockquote', () => {
  it('prefixes every line and collapses runs of whitespace inside a paragraph', () => {
    assert.equal(toBlockquote('the   quick\t brown\n  fox'), '> the quick brown\n> fox')
  })

  it('keeps paragraph breaks, with the blank line carrying no stray marker', () => {
    assert.equal(toBlockquote('first para\n\n\nsecond para'), '> first para\n>\n> second para')
  })

  it('trims the selection so leading and trailing blank lines leave no empty quote lines', () => {
    assert.equal(toBlockquote('\n\n  quoted line  \n\n'), '> quoted line')
  })

  it('does not double a marker the assistant already wrote, and preserves inline markdown', () => {
    // A selection of an assistant's own blockquote is quoted verbatim: the text is
    // the user's to edit, and rewriting it would misrepresent what was said.
    assert.equal(toBlockquote('> already quoted'), '> > already quoted')
    assert.equal(toBlockquote('use `code` and **bold**'), '> use `code` and **bold**')
  })

  it('returns an empty string for whitespace-only input', () => {
    assert.equal(toBlockquote('   \n\t '), '')
    assert.equal(toBlockquote(''), '')
  })

  it('never leaves a line without its marker, whatever the line endings', () => {
    for (const sep of ['\n', '\r\n', '\r']) {
      const out = toBlockquote(`a${sep}b${sep}c`)
      assert.ok(out.split('\n').every((l) => l.startsWith('>')), `${JSON.stringify(sep)}: ${JSON.stringify(out)}`)
    }
  })
})

describe('insertQuote: the quote joins the draft without eating it', () => {
  it('goes after existing text, separated by one blank line, and leaves room to reply', () => {
    assert.equal(insertQuote('what about', '> quoted'), 'what about\n\n> quoted\n\n')
    assert.equal(insertQuote('trailing spaces  \n ', '> quoted'), 'trailing spaces\n\n> quoted\n\n')
  })

  it('is the whole draft when the composer was empty', () => {
    assert.equal(insertQuote('', '> quoted'), '> quoted\n\n')
    assert.equal(insertQuote('   ', '> quoted'), '> quoted\n\n')
  })

  it('does not duplicate a quote that is already the tail of the draft', () => {
    const once = insertQuote('', '> quoted')
    assert.equal(insertQuote(once, '> quoted'), once)
  })
})

describe('selectableText: bounds on what is offered a Quote action', () => {
  it('accepts a selection between the minimum and maximum length', () => {
    assert.equal(selectableText('  abc  '), 'abc')
    assert.equal(selectableText('a'.repeat(QUOTE_MIN)), 'a'.repeat(QUOTE_MIN))
    assert.equal(selectableText('a'.repeat(QUOTE_MAX)).length, QUOTE_MAX)
  })

  it('refuses too-short, too-long and whitespace-only selections', () => {
    assert.equal(selectableText('ab'), '')
    assert.equal(selectableText('a'.repeat(QUOTE_MAX + 1)), '')
    assert.equal(selectableText('     '), '')
  })
})

describe('quotePlacement: the action stays inside the pane', () => {
  const pane = { top: 100, left: 200, width: 800, height: 600 }

  it('sits centred above the selection', () => {
    const p = quotePlacement({ top: 400, left: 500, width: 200, height: 20 }, pane)
    assert.deepEqual({ top: p.top, left: p.left }, { top: 262, left: 342 })
  })

  it('is never parked under the pane header', () => {
    const p = quotePlacement({ top: 100, left: 200, width: 200, height: 20 }, pane)
    assert.equal(p.top, 44)
  })

  it('clamps to the left and right edges on a narrow pane', () => {
    const narrow = { ...pane, width: 320 }
    const farLeft = quotePlacement({ top: 400, left: 200, width: 10, height: 20 }, narrow)
    assert.equal(farLeft.left, 16)
    const farRight = quotePlacement({ top: 400, left: 500, width: 10, height: 20 }, narrow)
    assert.equal(farRight.left, 320 - 116 - 16)
  })

  it('never goes negative on a pane narrower than the action', () => {
    const tiny = { ...pane, width: 80 }
    assert.ok(quotePlacement({ top: 400, left: 900, width: 10, height: 20 }, tiny).left >= 16)
  })
})

describe('hopTarget: Previous / Next land on user turns outside the viewport', () => {
  // Turns at 0, 500, 1000, 1500 px; the viewport is 400px tall.
  const turns = [0, 500, 1000, 1500].map((top, index) => ({ index, top, height: 100 }))

  it('from the top, Next is the first turn below the viewport and Previous is nowhere', () => {
    const v = { turns, scrollTop: 0, clientHeight: 400 }
    assert.equal(hopTarget(v, 'next'), 1, 'turn 0 is visible; the next is the one below')
    assert.equal(hopTarget(v, 'previous'), -1)
  })

  it('walks forward one turn per press, then stops at the end', () => {
    const at = (scrollTop: number) => ({ turns, scrollTop, clientHeight: 400 })
    assert.equal(hopTarget(at(12), 'next'), 1)
    assert.equal(hopTarget(at(488), 'next'), 2)
    assert.equal(hopTarget(at(988), 'next'), 3)
    assert.equal(hopTarget(at(1488), 'next'), -1, 'nothing below the last turn')
  })

  it('walks back one turn per press to the very first', () => {
    const at = (scrollTop: number) => ({ turns, scrollTop, clientHeight: 400 })
    assert.equal(hopTarget(at(1488), 'previous'), 2)
    assert.equal(hopTarget(at(988), 'previous'), 1)
    assert.equal(hopTarget(at(488), 'previous'), 0)
    assert.equal(hopTarget(at(12), 'previous'), 0, 'the first turn is on screen: it is where going back ends')
    assert.equal(hopTarget(at(0), 'previous'), -1, 'at the very top there is nothing above the first turn')
  })

  it('reports both directions at once', () => {
    assert.deepEqual(hopAvailability({ turns, scrollTop: 600, clientHeight: 400 }), { previous: true, next: true })
    assert.deepEqual(hopAvailability({ turns, scrollTop: 0, clientHeight: 400 }), { previous: false, next: true })
    assert.deepEqual(hopAvailability({ turns: [], scrollTop: 0, clientHeight: 400 }), { previous: false, next: false })
  })

  // In a real transcript a user turn and its reply are two rows, so the k-th user turn is not
  // the k-th message. `hopTarget` answers with the turn's PLACE among the user turns; a caller
  // that scrolls by message index has to go through `turns[place].index` (hooks/usePromptHop.ts).
  it('names a turn by its place among the user turns, not by its message index', () => {
    const roles = ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']
    const rows = roles.map((role, index) => ({ index, start: index * 300, size: 280 }))
    const turns = promptTurnsFromMeasurements(roles.map((role) => ({ role })), rows)
    assert.deepEqual(turns.map((t) => t.index), [0, 2, 4], 'user turns are messages 0, 2 and 4')
    assert.deepEqual(turns.map((t) => t.top), [0, 600, 1200])
    const place = hopTarget({ turns, scrollTop: 0, clientHeight: 500 }, 'next')
    assert.equal(place, 1, 'the second user turn (message 2) is the first one below the viewport')
    assert.equal(turns[place].index, 2, 'and its message index is 2, not 1')
  })

  it('shifts the scroll position into the virtualizer space before comparing', () => {
    // Turn tops come from the virtualizer, counted from the first row; `scrollTop` counts from
    // the feed's top edge, which sits above the rows by the content's padding. Compared raw, a
    // turn just below the visible bottom reads as on screen and Next goes dark one turn early.
    const turns = [0, 500, 1000, 1432].map((index, k) => ({ index: k * 2, top: index, height: 72 }))
    const raw = { turns, scrollTop: 716, clientHeight: 715 }
    const shifted = { turns, scrollTop: 716 - 13, clientHeight: 715 }
    assert.equal(hopTarget(raw, 'next'), -1, 'raw: 1432 is within 716 + 715 + 2, so wrongly "visible"')
    assert.equal(hopTarget(shifted, 'next'), 3, 'shifted: the last turn is below the visible bottom')
  })

  it('scrolls a turn to just below the feed edge, never to a negative offset', () => {
    assert.equal(hopScrollTop({ top: 500 }), 488)
    assert.equal(hopScrollTop({ top: 0 }), 0)
  })
})

describe('promptHopKey and isTypingTarget: the shortcut fires only when it should', () => {
  const key = (over: Partial<Parameters<typeof promptHopKey>[0]> = {}) => ({ key: ']', altKey: true, metaKey: false, ctrlKey: false, shiftKey: false, ...over })

  it('reads Alt+] as Next and Alt+[ as Previous', () => {
    assert.equal(promptHopKey(key()), 'next')
    assert.equal(promptHopKey(key({ key: '[' })), 'previous')
  })

  it('ignores the bare keys, other modifiers, and everything else', () => {
    assert.equal(promptHopKey(key({ altKey: false })), null, 'bare ] is not a shortcut')
    assert.equal(promptHopKey(key({ metaKey: true })), null)
    assert.equal(promptHopKey(key({ ctrlKey: true })), null)
    assert.equal(promptHopKey(key({ shiftKey: true })), null)
    assert.equal(promptHopKey(key({ key: 'p' })), null)
  })

  it('is typing in a field, a contenteditable, or nothing at all', () => {
    const el = (tag: string, extra: Record<string, unknown> = {}) => ({ tagName: tag, isContentEditable: false, ...extra }) as unknown as HTMLElement
    assert.equal(isTypingTarget(el('TEXTAREA')), true)
    assert.equal(isTypingTarget(el('INPUT')), true)
    assert.equal(isTypingTarget(el('SELECT')), true)
    assert.equal(isTypingTarget(el('DIV', { isContentEditable: true })), true)
    assert.equal(isTypingTarget(el('DIV')), false)
    assert.equal(isTypingTarget(el('BODY')), false)
    assert.equal(isTypingTarget(null), false)
    assert.equal(isTypingTarget({} as EventTarget), false)
  })
})
