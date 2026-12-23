// After the founder resolves a gate, the card says what happened downstream instead of a silent
// success: the work was unblocked for its owner, it is still held by a NAMED item from the Bead
// dependency graph, or the answer was a Hold that frees nothing. The strip is tied to the answered
// gate id, so it never lands on the next card the inbox advances to.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  TOAST_TITLE_MAX,
  outcomeFor,
  outcomeStripFor,
  outcomeToast,
  parseAnswerOutcome,
  type AnswerOutcome,
} from '../src/lib/answerOutcome.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const { AnswerOutcomeStrip } = (await loadTsx('src/components/AnswerOutcomeStrip.tsx')) as Record<
  string,
  (p: never) => unknown
>

const dispatched: AnswerOutcome = {
  state: 'dispatched',
  unblocks: [{ id: 'w-1', title: 'Ship the retry patch' }],
  blocked_by: [],
}
const blocked: AnswerOutcome = {
  state: 'blocked',
  unblocks: [{ id: 'w-1', title: 'Ship the retry patch' }],
  blocked_by: [
    { id: 'g-77', title: 'Approve the migration plan' },
    { id: 't-9', title: 'Provision the fixture bucket' },
  ],
}
const held: AnswerOutcome = { state: 'held', unblocks: [], blocked_by: [] }

describe('the outcome is parsed from the server response, never trusted blindly', () => {
  it('accepts the server shape and normalises it', () => {
    assert.deepEqual(parseAnswerOutcome(dispatched), dispatched)
    assert.deepEqual(parseAnswerOutcome(blocked), blocked)
    assert.deepEqual(parseAnswerOutcome(held), held)
  })

  it('a response with a non-empty blocked_by is "blocked" whatever state the server claimed', () => {
    const stale = { ...dispatched, state: 'dispatched' as const, blocked_by: [{ id: 'g-2', title: '' }] }
    assert.equal(parseAnswerOutcome(stale)?.state, 'blocked')
  })

  it('a held outcome never carries work it would name as freed', () => {
    assert.deepEqual(
      parseAnswerOutcome({ state: 'held', unblocks: [{ id: 'w-1', title: 'Held work' }], blocked_by: [{ id: 'g-2', title: '' }] }),
      held,
    )
  })

  it('drops rows without an id, trims titles, and ignores junk', () => {
    assert.deepEqual(
      parseAnswerOutcome({ state: 'blocked', unblocks: [{ id: ' w-1 ', title: '  Ship  it ' }, { title: 'no id' }], blocked_by: 'nope' }),
      { state: 'dispatched', unblocks: [{ id: 'w-1', title: 'Ship  it' }], blocked_by: [] },
    )
    for (const junk of [null, undefined, 'x', 7, {}, { state: 'launched' }]) {
      assert.equal(parseAnswerOutcome(junk as never), null, `must reject ${JSON.stringify(junk)}`)
    }
  })
})

describe('the strip copy names the result in the founder’s words', () => {
  it('an unblocked answer says so and names the work now ready for its owner', () => {
    const s = outcomeFor(dispatched)
    assert.equal(s.tone, 'live')
    assert.equal(s.headline, 'Unblocked')
    assert.equal(s.detail, 'Ready for owner: Ship the retry patch')
    assert.doesNotMatch(s.headline, /dispatched/i)
    assert.doesNotMatch(s.detail, /blocked/i)
  })

  it('several unblocked items keep the count beside the first title', () => {
    const s = outcomeFor({ ...dispatched, unblocks: [...dispatched.unblocks, { id: 'w-2', title: 'Second work' }] })
    assert.equal(s.headline, 'Unblocked')
    assert.equal(s.detail, 'Ready for owner: Ship the retry patch +1 more')
  })

  it('a still-held answer names the blocking item, with id and title', () => {
    const s = outcomeFor(blocked)
    assert.equal(s.tone, 'attn')
    assert.match(s.headline, /Still blocked/)
    assert.match(s.detail, /Approve the migration plan/)
    assert.match(s.detail, /g-77/)
    assert.match(s.detail, /\+1 more/)
  })

  it('one blocker reads as a single line with no "more" count', () => {
    const s = outcomeFor({ ...blocked, blocked_by: [blocked.blocked_by[0]] })
    assert.doesNotMatch(s.detail, /more/)
  })

  it('a hold is calm, frees nothing, and never names work as unblocked', () => {
    const s = outcomeFor(held)
    assert.equal(s.tone, 'calm')
    assert.equal(s.headline, 'Hold recorded')
    assert.doesNotMatch(s.headline, /unblocked|dispatched/i)
    assert.doesNotMatch(s.detail, /unblocked|dispatched|Ship the retry patch/i)
  })

  it('a gate that unblocks nothing still reads as unblocked, with no invented title', () => {
    const s = outcomeFor({ state: 'dispatched', unblocks: [], blocked_by: [] })
    assert.equal(s.tone, 'live')
    assert.equal(s.headline, 'Unblocked')
    assert.equal(s.detail, 'Ready for owner')
  })

  it('toasts carry the same words as the strip and name the blocker', () => {
    assert.equal(outcomeToast(dispatched), 'Decision saved · unblocked')
    assert.equal(outcomeToast(held), 'Decision saved · hold recorded')
    assert.equal(outcomeToast(blocked), 'Decision saved · still blocked by Approve the migration plan (g-77)')
  })

  it('a long blocker title is clipped in the toast, keeping its id', () => {
    const long = 'Approve the fixture migration plan for the burst quota rollout and the reader cutover'
    const id = 'fx-gate-migrate'
    const s = outcomeToast({ ...blocked, blocked_by: [{ id, title: long }] })
    // Clipped to the title limit: the first characters, trimmed, then an ellipsis.
    assert.equal(s, `Decision saved · still blocked by ${long.slice(0, TOAST_TITLE_MAX - 1).trimEnd()}… (${id})`)
    assert.ok(s.endsWith(`… (${id})`))
    assert.ok(s.length < `Decision saved · still blocked by ${long} (${id})`.length)
    assert.equal(TOAST_TITLE_MAX, 44)
    // A title exactly at the limit is left whole; one past it is clipped.
    const atLimit = 'x'.repeat(TOAST_TITLE_MAX)
    assert.equal(outcomeToast({ ...blocked, blocked_by: [{ id, title: atLimit }] }), `Decision saved · still blocked by ${atLimit} (${id})`)
    assert.equal(
      outcomeToast({ ...blocked, blocked_by: [{ id, title: `${atLimit}y` }] }),
      `Decision saved · still blocked by ${atLimit.slice(0, TOAST_TITLE_MAX - 1)}… (${id})`,
    )
  })

  it('a blocker with no title is named by its id alone', () => {
    assert.equal(outcomeToast({ ...blocked, blocked_by: [{ id: 'g-77', title: '' }] }), 'Decision saved · still blocked by g-77')
  })

  it('the strip and the toast name the same blocker', () => {
    const one = { ...blocked, blocked_by: [blocked.blocked_by[0]] }
    assert.equal(outcomeFor(one).detail, 'Approve the migration plan (g-77)')
    assert.equal(outcomeToast(one), 'Decision saved · still blocked by Approve the migration plan (g-77)')
  })
})

describe('the strip only renders for the gate that was just answered', () => {
  const pending = { issueId: 'g-1', outcome: blocked }

  it('matches the card by answered gate id', () => {
    assert.equal(outcomeStripFor(pending, 'g-1')?.headline, outcomeFor(blocked).headline)
    assert.equal(outcomeStripFor(pending, 'g-2'), null, 'never shows on another ask')
    assert.equal(outcomeStripFor(null, 'g-1'), null)
    assert.equal(outcomeStripFor({ issueId: 'g-1', outcome: null }, 'g-1'), null)
  })

  it('is not rendered on a card that is still waiting for a decision', () => {
    assert.equal(outcomeStripFor(pending, 'g-1', { needsYou: true }), null)
  })

  it('renders the blocked state with amber tone and the blocker as text', () => {
    const html = renderToStaticMarkup(createElement(AnswerOutcomeStrip as never, { outcome: blocked }))
    assert.match(html, /data-testid="ask-outcome"/)
    assert.match(html, /data-outcome="blocked"/)
    assert.match(html, /role="status"/)
    assert.match(html, /Still blocked/)
    assert.match(html, /Approve the migration plan/)
    assert.match(html, /g-77/)
    assert.match(html, /\+1 more/)
  })

  it('renders the unblocked state with live tone and the owner-ready detail', () => {
    const html = renderToStaticMarkup(createElement(AnswerOutcomeStrip as never, { outcome: dispatched }))
    assert.match(html, /data-outcome="dispatched"/)
    assert.match(html, /Unblocked/)
    assert.match(html, /Ready for owner: Ship the retry patch/)
    assert.doesNotMatch(html, /Dispatched/)
    assert.doesNotMatch(html, /\bStill blocked\b|\bblocked by\b/i)
  })

  it('renders a held outcome without the live-green strip or any work title', () => {
    const html = renderToStaticMarkup(createElement(AnswerOutcomeStrip as never, { outcome: held }))
    assert.match(html, /data-testid="ask-outcome"/)
    assert.match(html, /data-outcome="held"/)
    assert.match(html, /role="status"/)
    assert.match(html, /Hold recorded/)
    assert.doesNotMatch(html, /Unblocked|Dispatched/i)
    assert.doesNotMatch(html, /--live-bg/)
    assert.doesNotMatch(html, /Ship the retry patch/)
  })

  it('renders nothing for a null outcome', () => {
    assert.equal(renderToStaticMarkup(createElement(AnswerOutcomeStrip as never, { outcome: null })), '')
  })
})
