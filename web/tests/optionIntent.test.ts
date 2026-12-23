// Needs Decision: a listed option whose intent is `defer` or `stop` is a Hold. It must never
// look like the resume option it sits beside: a calm amber Hold style AND a text cue, so a
// fast tap cannot record "Not now" while reading as an approval. Never colour alone.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  OPTION_INTENTS,
  HOLD_CUES,
  holdCue,
  isHoldIntent,
  isHoldOption,
  optionIntentFor,
  parseOptionIntent,
  submitLabel,
} from '../src/lib/optionIntent.ts'
import { optionDetailFor } from '../src/lib/decisionCardModel.ts'
import { optionCardsFor } from '../src/lib/decisionBlocks.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const { OptionCardsBlock } = (await loadTsx('src/components/decision-blocks/DecisionBlocks.tsx')) as Record<
  string,
  (p: never) => unknown
>

const base = (label: string) => ({ label, consequence: '', tags: [] })

describe('option intents are typed, not guessed from the label', () => {
  it('accepts only the server contract values and drops everything else', () => {
    for (const value of ['resume', 'stop', 'defer', 'reroute']) {
      assert.equal(parseOptionIntent(value), value)
      assert.ok((OPTION_INTENTS as readonly string[]).includes(value))
    }
    for (const junk of ['approve', '', undefined, null, 'HOLD', 7, {}]) {
      assert.equal(parseOptionIntent(junk as never), '', `must reject ${JSON.stringify(junk)}`)
    }
  })

  it('reads the intent by exact option label and never infers it from words', () => {
    const details = [
      { label: 'Approve delete', consequence: '', tags: [], intent: 'stop' },
      { label: 'Keep index', consequence: '', tags: [], intent: 'defer' },
      { label: 'Hold the line', consequence: '', tags: [] },
    ]
    assert.equal(optionIntentFor(details, 'Approve delete'), 'stop')
    assert.equal(optionIntentFor(details, 'Keep index'), 'defer')
    // A label that merely says "Hold" carries no intent and is NOT a hold.
    assert.equal(optionIntentFor(details, 'Hold the line'), '')
    assert.equal(optionIntentFor(details, 'Missing'), '')
    assert.equal(optionIntentFor(undefined, 'Approve delete'), '')
  })

  it('optionDetailFor keeps the intent on the detail it returns', () => {
    const details = [
      { label: 'Approve delete', consequence: 'Stop the delete', tags: [], intent: 'stop' },
      { label: 'Keep index', consequence: '', tags: [], intent: 'defer' },
      { label: 'Ship it', consequence: 'Lower latency', tags: ['fast'] },
    ]
    assert.equal(optionDetailFor(details, 'Approve delete')?.intent, 'stop')
    // An intent alone is enough to make the option "detailed": the card must be able to show it.
    assert.deepEqual(optionDetailFor(details, 'Keep index'), { label: 'Keep index', consequence: '', tags: [], intent: 'defer' })
    // resume is a normal option: the server omits nothing, the client keeps what it was given.
    assert.equal(optionDetailFor(details, 'Ship it')?.intent, undefined)
  })

  it('treats defer and stop as holds; resume and reroute are not holds', () => {
    assert.equal(isHoldIntent('defer'), true)
    assert.equal(isHoldIntent('stop'), true)
    assert.equal(isHoldIntent('resume'), false)
    assert.equal(isHoldIntent('reroute'), false)
    assert.equal(isHoldIntent(''), false)
    assert.equal(isHoldOption({ label: 'Keep index', consequence: '', tags: [], intent: 'defer' }), true)
    assert.equal(isHoldOption({ label: 'Keep index', consequence: '', tags: [] }), false)
  })

  it('every hold has a short text cue that never says approve', () => {
    assert.equal(holdCue('defer'), HOLD_CUES.defer)
    assert.equal(holdCue('stop'), HOLD_CUES.stop)
    assert.equal(holdCue('resume'), '')
    assert.equal(holdCue(''), '')
    for (const cue of Object.values(HOLD_CUES)) {
      assert.ok(cue.length > 0 && cue.length <= 12, `cue ${JSON.stringify(cue)} stays short`)
      assert.doesNotMatch(cue, /approv/i)
    }
    assert.notEqual(HOLD_CUES.defer, HOLD_CUES.stop, 'defer and stop are told apart in words')
  })
})

describe('the primary button says what it will do', () => {
  it('keeps the approve wording for a resume option and plain asks', () => {
    assert.equal(submitLabel({ kind: 'option', intent: 'resume' }), 'Approve and send')
    assert.equal(submitLabel({ kind: 'option', intent: '' }), 'Approve and send')
    assert.equal(submitLabel({ kind: 'approve', intent: '' }), 'Approve and send')
    assert.equal(submitLabel({ kind: 'option', intent: 'resume', note: true }), 'Approve with Notes')
  })

  it('never says Approve for a defer or stop option', () => {
    assert.equal(submitLabel({ kind: 'option', intent: 'defer' }), 'Hold and send')
    assert.equal(submitLabel({ kind: 'option', intent: 'stop' }), 'Hold and send')
    assert.equal(submitLabel({ kind: 'option', intent: 'defer', note: true }), 'Hold with Notes')
    assert.equal(submitLabel({ kind: 'option', intent: 'stop', note: true }), 'Hold with Notes')
    assert.equal(submitLabel({ kind: 'option', intent: 'defer', submitting: true }), 'Sending…')
  })

  it('leaves the question path alone', () => {
    assert.equal(submitLabel({ kind: 'info', intent: '' }), 'Ask the owner')
  })
})

describe('option cards carry and show the intent', () => {
  const options = ['Approve delete', 'Keep index', 'Approve and continue']
  const details = [
    { label: 'Approve delete', consequence: 'Deletes the stale index', tags: ['final'], intent: 'stop' },
    { label: 'Keep index', consequence: 'Delays the cleanup by a day', tags: ['delay'], intent: 'defer' },
    { label: 'Approve and continue', consequence: 'Lower latency', tags: [] },
  ]

  it('optionCardsFor carries the intent per card', () => {
    const cards = optionCardsFor({ options, details, recIndex: 1 })
    assert.deepEqual(cards.map((c) => c.intent), ['stop', 'defer', undefined])
    assert.deepEqual(cards.map((c) => c.recommended), [false, true, false])
  })

  it('renders a Hold option with its text cue and a hold marker, selected or not', () => {
    const cards = optionCardsFor({ options, details, recIndex: 1 })
    const html = renderToStaticMarkup(createElement(OptionCardsBlock as never, { cards, selectedKey: 'opt:1', onSelect: () => {}, labelId: 'x' }))
    assert.match(html, /data-testid="ask-option-card"[^>]*data-intent="defer"/)
    assert.match(html, /data-testid="ask-option-card"[^>]*data-intent="stop"/)
    // An option with no stated intent (or a stated resume) is an ordinary card.
    assert.doesNotMatch(html, /data-testid="ask-option-card"[^>]*data-intent="resume"[^>]*data-hold/)
    const plain = html.match(/<button[^>]*>[^<]*<span[^>]*><span[^>]*><\/span><span class="min-w-0 flex-1"><span[^>]*><span[^>]*>Approve and continue<\/span><\/span>/)
    assert.ok(plain, 'the plain option renders without a cue between its label and its block end')
    assert.match(html, /Hold · Stop/)
    assert.match(html, /Hold · Not now/)
    assert.match(html, /data-hold="true"/)
    // The cue is text in the card, next to the label, so it is read and not only seen.
    assert.match(html, /data-testid="ask-option-cue">[^<]*Not now/)
    assert.match(html, /data-testid="ask-option-cue">[^<]*Stop/)
    // A recommended Hold is still marked recommended, but never styled or worded as an approval.
    assert.match(html, /data-recommended="true"[^>]*data-intent="defer"|data-intent="defer"[^>]*data-recommended="true"/)
    // A resume option shows no hold cue at all.
    const resume = renderToStaticMarkup(
      createElement(OptionCardsBlock as never, {
        cards: cards.filter((c) => !c.intent),
        selectedKey: null,
        onSelect: () => {},
        labelId: 'x',
      }),
    )
    assert.doesNotMatch(resume, /data-hold="true"|data-testid="ask-option-cue"/)
  })

  it('renders exactly one radiogroup with one checked card', () => {
    const cards = optionCardsFor({ options, details, recIndex: 1 })
    const html = renderToStaticMarkup(createElement(OptionCardsBlock as never, { cards, selectedKey: 'opt:1', onSelect: () => {}, labelId: 'x' }))
    assert.equal((html.match(/role="radiogroup"/g) || []).length, 1)
    assert.equal((html.match(/aria-checked="true"/g) || []).length, 1)
  })
})
