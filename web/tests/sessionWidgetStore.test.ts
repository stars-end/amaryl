/**
 * The Right Rail Stage reads the focused session's widget turns from
 * sessions/sessionWidgetStore.ts. A chat pane reports all its widget turns while on
 * screen, and the report has to survive a remount: opening the manual Artifact pane
 * beside a laptop session remounts the focused pane (the canvas goes solo), and if
 * that remount withdrew the report the Stage would empty and the layout would churn
 * in a loop. So a remount that has not loaded its transcript yet keeps the report;
 * only going off screen, loading a transcript without widgets, or the session
 * leaving the open slots (retain) withdraws it.
 */
import { beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { loadTsx } from './helpers/loadTsx.ts'

const { installDomGlobals } = await import('./helpers/installDom.ts')
installDomGlobals()
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React

type Turn = { messageId: string; text: string; widgets: unknown[] }

const mod = (await loadTsx('src/sessions/sessionWidgetStore.ts')) as {
  sessionWidgetStore: {
    report(key: string, turns: readonly Turn[] | null): void
    retain(keys: readonly string[]): void
    getTurns(key: string): readonly Turn[]
    get(key: string): Turn | null
    subscribe(keys: readonly string[], listener: () => void): () => void
    readonly size: number
  }
  useReportSessionWidgets: (sessionKey: string, messages: unknown[] | null, active: boolean) => void
  useSessionWidgetTurns: (sessionKey: string | null) => readonly Turn[]
  useSessionWidgetMessage: (sessionKey: string | null) => Turn | null
  useSessionsWithWidgets: (sessionKeys: readonly string[]) => string[]
}

const WIDGET = { index: 0, widget: { kind: 'choices', prompt: 'Ship it?', options: [{ label: 'Ship' }] } }
const withWidgets = (id: string) => [
  { id, role: 'assistant', text: 'Pick:\n\n```amaryl-widget\n{}\n```', widgets: [WIDGET] },
]
const plain = () => [{ id: 'm2', role: 'assistant', text: 'Just prose.', widgets: [] }]

type HarnessProps = { sessionKey: string; messages: unknown[] | null; active?: boolean }
function Harness({ sessionKey, messages, active = true }: HarnessProps) {
  mod.useReportSessionWidgets(sessionKey, messages, active)
  const turns = mod.useSessionWidgetTurns(sessionKey)
  const shown = mod.useSessionWidgetMessage(sessionKey)
  return createElement('div', {
    'data-shown': shown ? `${shown.messageId}:${shown.widgets.length}` : 'none',
    'data-turns': turns.map((t) => t.messageId).join(',') || 'none',
  })
}

function PresenceHarness({ keys }: { keys: readonly string[] }) {
  const present = mod.useSessionsWithWidgets(keys)
  return createElement('div', { 'data-present': present.join(',') || 'none' })
}

async function mount(props: HarnessProps) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const render = (p: HarnessProps) => act(async () => { root.render(createElement(Harness as never, p as never)) })
  await render(props)
  return {
    shown: () => host.querySelector('div')?.getAttribute('data-shown') ?? null,
    turns: () => host.querySelector('div')?.getAttribute('data-turns') ?? null,
    update: render,
    async close() {
      await act(async () => root.unmount())
      host.remove()
    },
  }
}

beforeEach(() => {
  mod.sessionWidgetStore.retain([])
})

describe('session widget store reports', () => {
  it('reports all widget turns oldest first while the pane is on screen and follows the transcript', async () => {
    const h = await mount({ sessionKey: 'lumen-park:agy', messages: withWidgets('m1') })
    assert.equal(h.shown(), 'm1:1')
    assert.equal(h.turns(), 'm1')
    await h.update({ sessionKey: 'lumen-park:agy', messages: [...withWidgets('m1'), ...plain(), ...withWidgets('m3')] })
    assert.equal(h.shown(), 'm3:1')
    assert.equal(h.turns(), 'm1,m3')
    await h.close()
  })

  it('keeps the report across a remount that has not loaded its transcript yet (the laptop layout loop guard)', async () => {
    const key = 'lumen-park:agy'
    const first = await mount({ sessionKey: key, messages: withWidgets('m1') })
    assert.equal(first.shown(), 'm1:1')
    await first.close()
    assert.notEqual(mod.sessionWidgetStore.get(key), null, 'unmounting does not withdraw the report')

    const second = await mount({ sessionKey: key, messages: null })
    assert.equal(second.shown(), 'm1:1', 'a remounted pane still loading must not clear the report')
    assert.equal(second.turns(), 'm1')
    await second.update({ sessionKey: key, messages: withWidgets('m1') })
    assert.equal(second.shown(), 'm1:1')
    await second.close()
  })

  it('a loaded transcript with no widgets withdraws the report', async () => {
    const key = 'lumen-park:oc'
    const h = await mount({ sessionKey: key, messages: withWidgets('m1') })
    assert.equal(h.shown(), 'm1:1')
    await h.update({ sessionKey: key, messages: plain() })
    assert.equal(h.shown(), 'none')
    assert.equal(h.turns(), 'none')
    await h.close()
  })

  it('going off screen withdraws the report (its stream is paused)', async () => {
    const key = 'lumen-park:oc'
    const h = await mount({ sessionKey: key, messages: withWidgets('m1'), active: true })
    assert.equal(h.shown(), 'm1:1')
    await h.update({ sessionKey: key, messages: withWidgets('m1'), active: false })
    assert.equal(h.shown(), 'none')
    await h.close()
  })

  it('retain() drops the sessions that left the open slots and keeps the rest', async () => {
    const a = await mount({ sessionKey: 'a:agy', messages: withWidgets('a1') })
    const b = await mount({ sessionKey: 'b:agy', messages: withWidgets('b1') })
    assert.equal(a.shown(), 'a1:1')
    await act(async () => {
      mod.sessionWidgetStore.retain(['b:agy'])
    })
    assert.equal(a.shown(), 'none')
    assert.equal(b.shown(), 'b1:1')
    await a.close()
    await b.close()
  })

  it('re-reporting equal turns does not wake listeners; retain wakes the dropped session', () => {
    let wakes = 0
    const un = mod.sessionWidgetStore.subscribe(['k'], () => {
      wakes += 1
    })
    const turn = { messageId: 'm1', text: 't', widgets: [] }
    mod.sessionWidgetStore.report('k', [turn])
    assert.equal(wakes, 1)
    mod.sessionWidgetStore.report('k', [{ messageId: 'm1', text: 't', widgets: [] }])
    assert.equal(wakes, 1, 'equal turns are a no-op')
    mod.sessionWidgetStore.report('k', [turn, { messageId: 'm2', text: 'u', widgets: [] }])
    assert.equal(wakes, 2, 'a new turn wakes listeners')
    assert.deepEqual(mod.sessionWidgetStore.getTurns('k').map((t) => t.messageId), ['m1', 'm2'])
    assert.equal(mod.sessionWidgetStore.get('k')?.messageId, 'm2', 'get returns the latest turn')
    mod.sessionWidgetStore.retain([])
    assert.equal(wakes, 3)
    un()
  })

  it('useSessionsWithWidgets reports presence in input order and wakes only when presence changes', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const render = (keys: readonly string[]) => act(async () => { root.render(createElement(PresenceHarness as never, { keys } as never)) })
    const present = () => host.querySelector('div')?.getAttribute('data-present') ?? null
    mod.sessionWidgetStore.report('b:agy', [{ messageId: 'b1', text: '', widgets: [] }])
    await render(['a:agy', 'b:agy', 'c:agy'])
    assert.equal(present(), 'b:agy')
    mod.sessionWidgetStore.report('c:agy', [{ messageId: 'c1', text: '', widgets: [] }])
    await act(async () => {})
    assert.equal(present(), 'b:agy,c:agy')
    // Replacing a turn without changing presence does not alter the presence snapshot.
    mod.sessionWidgetStore.report('b:agy', [{ messageId: 'b2', text: '', widgets: [] }])
    await act(async () => {})
    assert.equal(present(), 'b:agy,c:agy')
    mod.sessionWidgetStore.retain([])
    await act(async () => {})
    assert.equal(present(), 'none')
    await act(async () => root.unmount())
    host.remove()
  })
})
