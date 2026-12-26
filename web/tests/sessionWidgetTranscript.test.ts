/**
 * Raw `amaryl-widget` JSON never clutters a chat transcript.
 *
 * Both chat panes (AgySessionPane and OpenCodeSessionPane) render every turn
 * through SessionMessageItem, so this gates the one place that decides what a
 * turn shows. The server attached `widgets[]` for exactly the fences it
 * validated; those are left out of the markdown and rendered as widgets. A
 * block the server rejected is not in `widgets[]` and stays an ordinary code
 * block, per the protocol ("On rejection, nothing breaks").
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'

const { SessionMessageItem, SimpleMarkdown } = (await loadTsx('src/components/sessionViewPrimitives.tsx')) as {
  SessionMessageItem: (p: Record<string, unknown>) => unknown
  SimpleMarkdown: (p: Record<string, unknown>) => unknown
}

const block = (obj: unknown) => '```amaryl-widget\n' + JSON.stringify(obj) + '\n```'
const CHOICES = { kind: 'choices', title: 'Cut over?', prompt: 'Pick one', options: [{ label: 'Ship' }, { label: 'Hold' }] }
const KPI = { kind: 'kpi_strip', title: 'Pulse', items: [{ label: 'Deploy cost', value: 1234.5, unit: 'usd' }] }

const render = (msg: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(
    createElement(SessionMessageItem as never, {
      msg: { id: 'm1', role: 'assistant', ...msg },
      label: 'Assistant',
      noiseMode: 'compact',
      isLastMessage: false,
      isActiveTurn: false,
      isRecent: false,
      isTailRecent: false,
      ...extra,
    } as never),
  )

/** The text of every fenced code block the transcript rendered, in order. */
const codeBlocks = (html: string) => [...html.matchAll(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/g)].map((m) => m[1])

describe('a chat turn with a valid widget block', () => {
  const text = `Here is the choice.\n\n${block(CHOICES)}\n\nAnything else?`

  it('never shows the raw JSON fence; the prose around it stays and the widget renders', () => {
    const html = render({ text, widgets: [{ index: 0, widget: CHOICES }] })
    assert.doesNotMatch(html, /amaryl-widget/)
    assert.doesNotMatch(html, /&quot;kind&quot;|&quot;prompt&quot;/, 'no raw JSON reaches the page')
    assert.match(html, /Here is the choice\./)
    assert.match(html, /Anything else\?/)
    assert.match(html, /data-testid="session-inline-widgets"/)
    assert.match(html, /data-testid="widget-choices"/)
    assert.equal(codeBlocks(html).length, 0)
    assert.match(html, /data-session-widgets="1"/)
  })

  it('shows every widget of the message in document order after the prose', () => {
    const two = `Intro\n\n${block(CHOICES)}\n\n${block(KPI)}`
    const html = render({ text: two, widgets: [{ index: 0, widget: CHOICES }, { index: 1, widget: KPI }] })
    const choices = html.indexOf('data-testid="widget-choices"')
    const kpi = html.indexOf('data-testid="widget-kpi-strip"')
    const intro = html.indexOf('Intro')
    assert.ok(intro >= 0 && choices > intro && kpi > choices)
    assert.equal(codeBlocks(html).length, 0)
    assert.match(html, /data-session-widgets="2"/)
  })

  it('collapses to a one-line chip that opens the Stage while the rail is open on a desktop', () => {
    const html = render({ text, widgets: [{ index: 0, widget: CHOICES }] }, { widgetsPresentation: 'chip', onOpenStageWidgets: () => {} })
    assert.doesNotMatch(html, /amaryl-widget/)
    assert.doesNotMatch(html, /data-testid="session-inline-widgets"/)
    assert.match(html, /Here is the choice\./)
    assert.match(html, /Anything else\?/)
    const chip = /<button[^>]*data-testid="session-widget-chip"[^>]*>/.exec(html)
    assert.ok(chip, 'the turn renders the chip button')
    assert.match(chip[0], /data-message-id="m1"/)
    assert.match(chip[0], /data-widget-count="1"/)
    assert.match(html, /Cut over\?/, 'the chip names the widget by its own title')
    assert.match(html, /Open in Stage/)
    assert.doesNotMatch(html, /data-testid="widget-choices"/, 'the widget itself is only on the Stage, never twice')
  })

  it('shows the widget count on the chip when a turn carries more than one', () => {
    const two = `Intro\n\n${block(CHOICES)}\n\n${block(KPI)}`
    const html = render({ text: two, widgets: [{ index: 0, widget: CHOICES }, { index: 1, widget: KPI }] }, { widgetsPresentation: 'chip' })
    const chip = /<button[^>]*data-testid="session-widget-chip"[^>]*>/.exec(html)
    assert.ok(chip)
    assert.match(chip[0], /data-widget-count="2"/)
    assert.match(html, /\+1/)
    assert.doesNotMatch(html, /data-testid="session-inline-widgets"/)
  })

  it('keeps widgets inline when the rail is closed or on a phone (presentation inline)', () => {
    const html = render({ text, widgets: [{ index: 0, widget: CHOICES }] }, { widgetsPresentation: 'inline' })
    assert.match(html, /data-testid="session-inline-widgets"/)
    assert.match(html, /data-testid="widget-choices"/)
    assert.doesNotMatch(html, /data-testid="session-widget-chip"/)
    assert.doesNotMatch(html, /amaryl-widget/)
  })

  it('renders a widgets-only turn as just the widgets, with no empty prose card', () => {
    const html = render({ text: block(CHOICES), widgets: [{ index: 0, widget: CHOICES }] })
    assert.match(html, /data-testid="session-inline-widgets"/)
    assert.doesNotMatch(html, /<p><\/p>/)
    assert.doesNotMatch(html, /amaryl-widget/)
  })
})

describe('a rejected or unpromoted block stays ordinary markdown', () => {
  it('keeps the raw fence for a block the server rejected (it is not in widgets[])', () => {
    const bad = { kind: 'choices', prompt: 'x', options: [{ label: 'a' }], extra: 1 }
    const text = `Pick:\n\n${block(bad)}\n\n${block(CHOICES)}`
    const html = render({ text, widgets: [{ index: 1, widget: CHOICES }], widget_rejections: [{ index: 0, reason: 'extra_field' }] })
    const blocks = codeBlocks(html)
    assert.equal(blocks.length, 1, 'exactly one code block: the rejected one')
    assert.match(blocks[0], /kind/)
    assert.match(html, /data-testid="widget-choices"/)
  })

  it('keeps the fence when the message carries no widgets[] at all (a preview, an older snapshot)', () => {
    const html = render({ text: `Look:\n\n${block(CHOICES)}` })
    assert.equal(codeBlocks(html).length, 1)
    assert.match(codeBlocks(html)[0], /Pick one/)
    assert.doesNotMatch(html, /data-testid="session-inline-widgets"/)
  })

  it('keeps the fence on a user message, whatever it carries: a user message is never promoted', () => {
    const html = render({ role: 'user', text: block(CHOICES), widgets: [{ index: 0, widget: CHOICES }] })
    assert.equal(codeBlocks(html).length, 1)
    assert.doesNotMatch(html, /data-testid="session-inline-widgets"/)
  })

  it('leaves other fenced languages alone', () => {
    const html = render({ text: '```python\nprint(1)\n```\n\n' + block(CHOICES), widgets: [{ index: 0, widget: CHOICES }] })
    assert.deepEqual(codeBlocks(html), ['print(1)'])
  })
})

describe('SimpleMarkdown with widgets', () => {
  it('hides the promoted fence and keeps the rest', () => {
    const html = renderToStaticMarkup(
      createElement(SimpleMarkdown as never, { text: `A\n\n${block(CHOICES)}\n\nB`, widgets: [{ index: 0, widget: CHOICES }], role: 'assistant' }),
    )
    assert.doesNotMatch(html, /amaryl-widget/)
    assert.match(html, /A/)
    assert.match(html, /B/)
  })

  it('without a role, trusts widgets[] (the carryover preview passes text alone and so shows the fence)', () => {
    const html = renderToStaticMarkup(createElement(SimpleMarkdown as never, { text: `A\n\n${block(CHOICES)}\n\nB` }))
    assert.equal(codeBlocks(html).length, 1)
  })
})