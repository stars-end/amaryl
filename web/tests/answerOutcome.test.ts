// After the founder resolves a gate, the card says what happened downstream instead of a silent
// success: the answer was dispatched, or the work it unblocks is still held by a NAMED item from
// the Bead dependency graph. The strip is tied to the answered gate id, so it never lands on the
// next card the inbox advances to.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  outcomeFor,
  outcomeStripFor,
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
  state: 'dispatched',
  unblocks: [{ id: 'w-1', title: 'Ship the retry patch' }],
  blocked_by: [
    { id: 'g-77', title: 'Approve the migration plan' },
    { id: 't-9', title: 'Provision the fixture bucket' },
  ],
}

describe('the outcome is parsed from the server response, never trusted blindly', () => {
  it('accepts the server shape and normalises it', () => {
    assert.deepEqual(parseAnswerOutcome(dispatched), dispatched)
    assert.deepEqual(parseAnswerOutcome(blocked), blocked)
  })

  it('a response with a non-empty blocked_by is "blocked" whatever state the server claimed', () => {
    const stale = { ...dispatched, state: 'dispatched' as const, blocked_by: [{ id: 'g-2', title: '' }] }
    assert.equal(parseAnswerOutcome(stale)?.state, 'blocked')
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

describe('the strip copy names the blocker', () => {
  it('a dispatched answer says so and names the work it unblocks', () => {
    const s = outcomeFor(dispatched)
    assert.equal(s.tone, 'live')
    assert.equal(s.headline, 'Dispatched')
    assert.match(s.detail, /Ship the retry patch/)
    assert.doesNotMatch(s.detail, /blocked/i)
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

  it('a gate that unblocks nothing still reads as dispatched', () => {
    const s = outcomeFor({ state: 'dispatched', unblocks: [], blocked_by: [] })
    assert.equal(s.tone, 'live')
    assert.equal(s.headline, 'Dispatched')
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

  it('renders the dispatched state with live tone', () => {
    const html = renderToStaticMarkup(createElement(AnswerOutcomeStrip as never, { outcome: dispatched }))
    assert.match(html, /data-outcome="dispatched"/)
    assert.match(html, /Dispatched/)
    assert.match(html, /Ship the retry patch/)
    assert.doesNotMatch(html, /blocked/i)
  })

  it('renders nothing for a null outcome', () => {
    assert.equal(renderToStaticMarkup(createElement(AnswerOutcomeStrip as never, { outcome: null })), '')
  })
})
