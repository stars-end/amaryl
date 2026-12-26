/**
 * Session widget protocol v1, the display half (lib/sessionWidgets.ts).
 *
 * The server attaches `widgets[]` to an assistant message for exactly the
 * `amaryl-widget` fences it validated. The transcript hides those and leaves
 * everything else alone: a rejected block is not in `widgets[]` and stays an
 * ordinary code block (SPEC.md, "On rejection, nothing breaks").
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  hasSessionWidgets,
  latestSessionWidgets,
  sessionWidgetTurns,
  splitSessionWidgets,
  widgetFenceSpans,
} from '../src/lib/sessionWidgets.ts'

const block = (obj: unknown) => '```amaryl-widget\n' + JSON.stringify(obj) + '\n```'
const CHOICES = { kind: 'choices', prompt: 'Ship it?', options: [{ label: 'Ship' }, { label: 'Hold' }] }
const TABLE = { kind: 'table', columns: [{ label: 'Run' }], rows: [['a'], ['b']] }

const entry = (index: number, widget: unknown = CHOICES) => ({ index, widget })

describe('widget fence spans match the server scan', () => {
  it('finds complete widget fences in order and numbers them', () => {
    const text = ['intro', '', block(CHOICES), '', 'middle', '', block(TABLE), '', 'outro'].join('\n')
    assert.deepEqual(widgetFenceSpans(text), [
      { index: 0, start: 2, end: 5 },
      { index: 1, start: 8, end: 11 },
    ])
  })

  it('ignores other languages, longer fences, tilde fences and inline mentions', () => {
    const text = [
      '```python',
      "print('amaryl-widget')",
      '```',
      '````amaryl-widget',
      '{}',
      '````',
      '~~~amaryl-widget',
      '{}',
      '~~~',
      'text ```amaryl-widget',
      '```',
      '```amaryl-widget-extra',
      '{}',
      '```',
      '```AMARYL-WIDGET',
      '{}',
      '```',
    ].join('\n')
    assert.deepEqual(widgetFenceSpans(text), [])
  })

  it('does not number an unclosed fence, so the next one keeps its server index', () => {
    const text = ['```amaryl-widget', block(CHOICES), '', '```amaryl-widget', '{}'].join('\n')
    // The first fence closes on the inner opening line (three backticks start a closing line),
    // exactly as the server scans; the outer tail is then unclosed and gets no index.
    assert.deepEqual(widgetFenceSpans(text), [{ index: 0, start: 0, end: 2 }])
  })
})

describe('splitSessionWidgets hides exactly the promoted fences', () => {
  it('removes a promoted block and absorbs the blank line around it', () => {
    const text = ['Here you go.', '', block(CHOICES), '', 'Anything else?'].join('\n')
    const out = splitSessionWidgets(text, [entry(0)], 'assistant')
    assert.equal(out.text, 'Here you go.\n\nAnything else?')
    assert.deepEqual(out.widgets, [entry(0)])
  })

  it('hides only the promoted fences; a rejected one stays in the markdown', () => {
    const text = ['A', '', block(CHOICES), '', block({ kind: 'nope' }), '', block(TABLE), '', 'Z'].join('\n')
    const out = splitSessionWidgets(text, [entry(0), entry(2)], 'assistant')
    // Fence 1 (the rejected one) is still in the text, fences 0 and 2 are gone.
    assert.equal(out.text, ['A', '', block({ kind: 'nope' }), '', 'Z'].join('\n'))
    assert.deepEqual(out.widgets.map((w) => w.index), [0, 2])
  })

  it('collapses a leading or trailing block without leaving an empty paragraph', () => {
    assert.equal(splitSessionWidgets(`${block(CHOICES)}\n\nDone.`, [entry(0)]).text, 'Done.')
    assert.equal(splitSessionWidgets(`Done.\n\n${block(CHOICES)}`, [entry(0)]).text, 'Done.')
    assert.equal(splitSessionWidgets(block(CHOICES), [entry(0)]).text, '')
  })

  it('leaves the text untouched with no widgets, a malformed list, or a non-assistant message', () => {
    const text = `Intro\n\n${block(CHOICES)}\n\nOutro`
    assert.deepEqual(splitSessionWidgets(text, undefined), { text, widgets: [] })
    assert.deepEqual(splitSessionWidgets(text, []), { text, widgets: [] })
    assert.deepEqual(splitSessionWidgets(text, [null, 3, { widget: CHOICES }] as never), { text, widgets: [] })
    // A user message is never promoted, whatever a payload claims.
    assert.deepEqual(splitSessionWidgets(text, [entry(0)], 'user'), { text, widgets: [] })
    // An index with no fence behind it hides nothing.
    assert.deepEqual(splitSessionWidgets(text, [entry(7)]), { text, widgets: [] })
  })

  it('never touches an amaryl-widget mention inside another code fence', () => {
    const text = ['```markdown', block(CHOICES), '```', '', 'after'].join('\n')
    // The outer fence's closing line is the first line starting with three backticks after it:
    // the inner opening. The parser and the server agree on that, so the span is the odd one
    // they both compute; with nothing promoted the text is unchanged.
    assert.equal(splitSessionWidgets(text, undefined).text, text)
  })

  it('is a no-op for text without the fence language', () => {
    const out = splitSessionWidgets('just prose', [entry(0)])
    assert.equal(out.text, 'just prose')
    assert.deepEqual(out.widgets, [])
  })
})

describe('hasSessionWidgets and latestSessionWidgets', () => {
  const messages = [
    { id: 'm0', role: 'user', text: 'Question' },
    { id: 'm1', role: 'assistant', text: 'No widgets here' },
    { id: 'm2', role: 'assistant', text: `Older\n\n${block(TABLE)}`, widgets: [entry(0, TABLE)] },
    { id: 'm3', role: 'assistant', text: `Newer\n\n${block(CHOICES)}`, widgets: [entry(0)] },
    { id: 'm4', role: 'assistant', text: 'Latest, none' },
  ]

  it('reports whether an assistant message carries a promoted widget', () => {
    assert.equal(hasSessionWidgets([entry(0)], 'assistant'), true)
    assert.equal(hasSessionWidgets([entry(0)], 'user'), false)
    assert.equal(hasSessionWidgets([], 'assistant'), false)
    assert.equal(hasSessionWidgets(undefined), false)
  })

  it('picks the latest assistant message that carries widgets, prose with fences hidden', () => {
    const latest = latestSessionWidgets(messages)
    assert.equal(latest?.messageId, 'm3')
    assert.equal(latest?.text, 'Newer')
    assert.equal(latest?.widgets.length, 1)
  })

  it('is null when no assistant message carries widgets, and ignores a user message that claims some', () => {
    assert.equal(latestSessionWidgets([]), null)
    assert.equal(latestSessionWidgets([{ id: 'u', role: 'user', text: block(CHOICES), widgets: [entry(0)] }]), null)
  })

  it('lists every assistant widget turn oldest first, with prose stripped of promoted fences', () => {
    const turns = sessionWidgetTurns(messages)
    assert.deepEqual(turns.map((t) => t.messageId), ['m2', 'm3'])
    assert.equal(turns[0]?.text, 'Older')
    assert.equal(turns[1]?.text, 'Newer')
    assert.equal(turns[1]?.widgets[0]?.widget, CHOICES)
    // A user message that claims widgets is never a turn.
    assert.deepEqual(
      sessionWidgetTurns([
        { id: 'u', role: 'user', text: block(CHOICES), widgets: [entry(0)] },
        { id: 'a', role: 'assistant', text: block(TABLE), widgets: [entry(0, TABLE)] },
      ]).map((t) => t.messageId),
      ['a'],
    )
  })

  it('keeps a rejected fence in a turn\'s prose and drops turns with no promoted widgets', () => {
    const text = ['A', '', block(CHOICES), '', block({ kind: 'nope' })].join('\n')
    const turns = sessionWidgetTurns([{ id: 'm', role: 'assistant', text, widgets: [entry(0)] }])
    assert.equal(turns.length, 1)
    assert.match(turns[0]!.text, /nope/)
    assert.doesNotMatch(turns[0]!.text, /Ship it\?/)
    assert.deepEqual(sessionWidgetTurns([{ id: 'm', role: 'assistant', text: 'plain', widgets: [] }]), [])
  })
})