/**
 * Session widget `choices`: picking one option (optionally with a note) sends one
 * ordinary message to the owning session through the widget's send callback.
 * Nothing here touches the gate answer API; the widget only composes text.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement, type ReactElement } from 'react'
import { fileURLToPath } from 'node:url'
import { loadTsx } from './helpers/loadTsx.ts'

type ChoiceSelection = {
  widget: { kind: 'choices'; title?: string; prompt: string; options: Array<{ label: string; detail?: string }> }
  option: { label: string; detail?: string }
  note: string
}
type ChoiceHandler = (selection: ChoiceSelection) => void | Promise<void>

const { WidgetView, composeWidgetChoiceMessage } = (await loadTsx('src/inbox/WidgetView.tsx')) as {
  WidgetView: (props: { widget: unknown; onWidgetChoice?: ChoiceHandler }) => unknown
  composeWidgetChoiceMessage: (option: { label: string; detail?: string }, note?: string) => string
}

const widget = {
  kind: 'choices' as const,
  title: 'Cut over the read replica?',
  prompt: 'Pick one; your reply goes to the session as a normal message.',
  options: [
    { label: 'Cut over to the replica', detail: 'Unblocks both fixture workers' },
    { label: 'Wait for primary', detail: 'Zero risk, fixture lag stays' },
  ],
}

const { installDomGlobals } = await import('./helpers/installDom.ts')
installDomGlobals()
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React

async function mount(element: ReactElement) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(element)
  })
  return {
    host,
    root,
    async close() {
      await act(async () => root.unmount())
      host.remove()
    },
  }
}

const options = (host: HTMLElement) =>
  Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="widget-choice-option"]'))
const replyAgainButton = (host: HTMLElement) =>
  host.querySelector<HTMLButtonElement>('[data-testid="widget-choice-reply"]')
const noteBox = (host: HTMLElement) =>
  host.querySelector<HTMLTextAreaElement>('[data-testid="widget-choice-note"]')

async function typeNote(host: HTMLElement, value: string) {
  const box = noteBox(host)
  assert.ok(box, 'the choices widget offers a note box')
  const parsed = await import('linkedom')
  const { Event } = parsed.parseHTML('<html><body></body></html>').window
  await act(async () => {
    box.value = value
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('choices widget message composition', () => {
  it('composes a pick as the option label and a pick+note as "<label>: <note>"', () => {
    assert.equal(composeWidgetChoiceMessage(widget.options[0]), 'Cut over to the replica')
    assert.equal(composeWidgetChoiceMessage(widget.options[1], '  fixture lag is fine  '), 'Wait for primary: fixture lag is fine')
    assert.equal(composeWidgetChoiceMessage(widget.options[0], '   '), 'Cut over to the replica')
  })
})

describe('choices widget interaction', () => {
  it('a pick sends exactly one message, shows optimistic answered state, and Reply again re-opens', async () => {
    const calls: ChoiceSelection[] = []
    const view = await mount(
      createElement(WidgetView as never, {
        widget,
        onWidgetChoice: (selection: ChoiceSelection) => {
          calls.push(selection)
        },
      }),
    )
    try {
      assert.equal(options(view.host).length, 2, 'each option is a pick control')
      await act(async () => {
        options(view.host)[0]!.click()
      })
      assert.equal(calls.length, 1, 'one pick sends one message')
      assert.deepEqual(calls[0]!.option, widget.options[0])
      assert.equal(calls[0]!.note, '')
      assert.equal(composeWidgetChoiceMessage(calls[0]!.option, calls[0]!.note), 'Cut over to the replica')
      assert.ok(view.host.querySelector('[data-testid="widget-choice-answered"]'), 'answered state renders')
      assert.match(view.host.textContent ?? '', /Cut over to the replica/)
      assert.equal(options(view.host).length, 0, 'answered widget no longer offers the choices')
      // The first reply stays sent; the control offers a follow-up, so it is never
      // worded as an undo of the message that already went out.
      assert.equal(replyAgainButton(view.host)?.textContent?.trim(), 'Reply again')
      assert.doesNotMatch(view.host.textContent ?? '', /\bUndo\b/)

      await act(async () => {
        replyAgainButton(view.host)!.click()
      })
      assert.equal(view.host.querySelector('[data-testid="widget-choice-answered"]'), null, 'Reply again closes the answered state')
      assert.equal(options(view.host).length, 2, 'Reply again re-opens the choices')
      assert.equal(calls.length, 1, 'Reply again sends nothing')

      await act(async () => {
        options(view.host)[1]!.click()
      })
      assert.equal(calls.length, 2, 'a second pick sends one more message')
      assert.equal(composeWidgetChoiceMessage(calls[1]!.option, calls[1]!.note), 'Wait for primary')
    } finally {
      await view.close()
    }
  })

  it('pick+note sends exactly one message carrying the trimmed note, with no second call', async () => {
    const calls: ChoiceSelection[] = []
    const view = await mount(
      createElement(WidgetView as never, {
        widget,
        onWidgetChoice: (selection: ChoiceSelection) => {
          calls.push(selection)
        },
      }),
    )
    try {
      await typeNote(view.host, '  fixture lag is fine  ')
      await act(async () => {
        options(view.host)[1]!.click()
      })
      assert.equal(calls.length, 1, 'pick+note is still one message')
      assert.equal(calls[0]!.option.label, 'Wait for primary')
      assert.equal(calls[0]!.note, 'fixture lag is fine')
      assert.equal(composeWidgetChoiceMessage(calls[0]!.option, calls[0]!.note), 'Wait for primary: fixture lag is fine')
      assert.match(view.host.querySelector('[data-testid="widget-choice-answered"]')?.textContent ?? '', /fixture lag is fine/)
    } finally {
      await view.close()
    }
  })

  it('Reply again never carries the first reply\'s note over to the follow-up pick', async () => {
    // The note qualified the message that already went out. A follow-up is a new reply
    // to the session, so re-attaching it to a different option would read as a contradiction.
    const calls: ChoiceSelection[] = []
    const view = await mount(
      createElement(WidgetView as never, {
        widget,
        onWidgetChoice: (selection: ChoiceSelection) => {
          calls.push(selection)
        },
      }),
    )
    try {
      await typeNote(view.host, 'fixture lag is fine')
      await act(async () => {
        options(view.host)[1]!.click()
      })
      assert.equal(calls.length, 1)
      assert.equal(calls[0]!.note, 'fixture lag is fine')
      await act(async () => {
        replyAgainButton(view.host)!.click()
      })
      assert.equal(noteBox(view.host)?.defaultValue, '', 'the note box re-opens empty for the follow-up')
      await act(async () => {
        options(view.host)[0]!.click()
      })
      assert.equal(calls.length, 2)
      assert.equal(composeWidgetChoiceMessage(calls[1]!.option, calls[1]!.note), 'Cut over to the replica')
    } finally {
      await view.close()
    }
  })

  it('a failed send keeps the typed note so the same reply can be retried', async () => {
    const calls: ChoiceSelection[] = []
    let fail = true
    const view = await mount(
      createElement(WidgetView as never, {
        widget,
        onWidgetChoice: (selection: ChoiceSelection) => {
          calls.push(selection)
          return fail ? Promise.reject(new Error('Session is unreachable.')) : undefined
        },
      }),
    )
    try {
      await typeNote(view.host, 'fixture lag is fine')
      await act(async () => {
        options(view.host)[1]!.click()
        await Promise.resolve()
      })
      await act(async () => {
        await Promise.resolve()
      })
      assert.equal(calls.length, 1)
      // The widget keeps the note for the retry. (That the re-mounted note box shows it is a
      // browser behaviour the e2e covers; this DOM shims the value away, so assert what is sent.)
      assert.equal(noteBox(view.host)?.defaultValue, 'fixture lag is fine', 'the note survives the failed send')
      fail = false
      await act(async () => {
        options(view.host)[1]!.click()
      })
      assert.equal(calls.length, 2)
      assert.equal(composeWidgetChoiceMessage(calls[1]!.option, calls[1]!.note), 'Wait for primary: fixture lag is fine')
    } finally {
      await view.close()
    }
  })

  it('shows answered optimistically, and Reply again wins over a late send completion', async () => {
    let resolveSend!: () => void
    const calls: ChoiceSelection[] = []
    const view = await mount(
      createElement(WidgetView as never, {
        widget,
        onWidgetChoice: (selection: ChoiceSelection) => {
          calls.push(selection)
          return new Promise<void>((resolve) => {
            resolveSend = resolve
          })
        },
      }),
    )
    try {
      await act(async () => {
        options(view.host)[0]!.click()
      })
      assert.equal(calls.length, 1)
      assert.ok(view.host.querySelector('[data-testid="widget-choice-answered"]'), 'answered shows before the send resolves')
      await act(async () => {
        replyAgainButton(view.host)!.click()
      })
      assert.ok(options(view.host).length === 2, 'Reply again re-opens while pending')
      await act(async () => {
        resolveSend()
        await Promise.resolve()
      })
      assert.equal(options(view.host).length, 2, 'a late send completion does not re-close a widget the user replied again from')
    } finally {
      await view.close()
    }
  })

  it('a failed send restores the choices and shows the error', async () => {
    const calls: ChoiceSelection[] = []
    const view = await mount(
      createElement(WidgetView as never, {
        widget,
        onWidgetChoice: (selection: ChoiceSelection) => {
          calls.push(selection)
          return Promise.reject(new Error('Session is unreachable.'))
        },
      }),
    )
    try {
      await act(async () => {
        options(view.host)[0]!.click()
        await Promise.resolve()
      })
      await act(async () => {
        await Promise.resolve()
      })
      assert.equal(calls.length, 1)
      assert.equal(options(view.host).length, 2, 'failed send restores the choices')
      assert.equal(view.host.querySelector('[data-testid="widget-choice-answered"]'), null, 'failed send clears answered')
      const error = view.host.querySelector('[data-testid="widget-choice-error"]')
      assert.ok(error, 'failed send shows an error')
      assert.match(error.textContent ?? '', /Session is unreachable\./)
      assert.equal(error.getAttribute('role'), 'alert')
      assert.equal(noteBox(view.host)?.value, '', 'typed note is still empty on this pick')
    } finally {
      await view.close()
    }
  })

  it('keeps no controls when no send callback is wired (context outside the inbox)', async () => {
    const view = await mount(createElement(WidgetView as never, { widget }))
    try {
      assert.equal(view.host.querySelectorAll('button, textarea, input, [role="button"]').length, 0)
      assert.equal(view.host.querySelectorAll('[data-testid="widget-choice"]').length, 2)
    } finally {
      await view.close()
    }
  })
})

describe('inbox threading for widget choices', () => {
  const artifact = {
    kind: 'artifact' as const,
    key: 'artifact:repo-one:oc:m1',
    targetName: 'repo-one:oc',
    sessionId: 'fixture-session',
    harness: 'opencode' as const,
    repo: 'repo-one',
    label: 'A session',
    messageId: 'm1',
    text: 'hello',
    widgets: [{ index: 0, widget }],
    rejections: [],
  }

  it('UnifiedInboxPane binds the selected artifact when forwarding onWidgetChoice', async () => {
    const paneMod = (await loadTsx('src/inbox/UnifiedInboxPane.tsx')) as {
      UnifiedInboxPane: (props: Record<string, unknown>) => unknown
    }
    const received: Array<{ item: unknown; selection: ChoiceSelection }> = []
    const view = await mount(
      createElement(paneMod.UnifiedInboxPane as never, {
        selected: { kind: 'artifact', key: artifact.key, item: artifact },
        isNarrow: false,
        ask: null,
        onBack: () => {},
        onOpenSession: () => {},
        onDetail: () => {},
        onWidgetChoice: (item: unknown, selection: ChoiceSelection) => {
          received.push({ item, selection })
        },
      }),
    )
    try {
      const button = view.host.querySelector<HTMLButtonElement>('[data-testid="widget-choice-option"]')
      assert.ok(button, 'the artifact pane renders interactive choices')
      await act(async () => {
        button.click()
      })
      assert.equal(received.length, 1, 'one pick reaches the app callback once')
      assert.equal(received[0]!.item, artifact)
      assert.equal(received[0]!.selection.option.label, 'Cut over to the replica')
    } finally {
      await view.close()
    }
  })

  it('threads onWidgetChoice from App through UnifiedInboxView/InboxRail to the pane, via the session send paths only', () => {
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf-8')
    const view = read('inbox/UnifiedInboxView.tsx')
    const pane = read('inbox/UnifiedInboxPane.tsx')
    const rail = read('shell/InboxRail.tsx')
    const app = read('App.tsx')
    assert.match(view, /onWidgetChoice\?:/)
    assert.match(view, /onWidgetChoice=\{onWidgetChoice\}/)
    assert.match(pane, /onWidgetChoice\?:/)
    assert.match(pane, /onWidgetChoice=\{onWidgetChoice\}/)
    assert.match(rail, /onWidgetChoice\?:/)
    assert.match(rail, /onWidgetChoice=\{onWidgetChoice\}/)
    assert.match(app, /onWidgetChoice=\{handleWidgetChoice\}/)
    assert.match(app, /sendAgyPrompt/)
    assert.match(app, /sendOpenCodePrompt/)
    assert.doesNotMatch(app, /\/api\/answer/)
    const handlerStart = app.indexOf('const handleWidgetChoice')
    const handlerEnd = app.indexOf('const runBeadAction', handlerStart)
    assert.ok(handlerStart >= 0 && handlerEnd > handlerStart, 'App owns the widget-choice send handler')
    const handler = app.slice(handlerStart, handlerEnd)
    assert.match(handler, /sendOpenCodePrompt\(item\.sessionId, text\)/)
    assert.match(handler, /sendAgyPrompt\(item\.targetName, text\)/)
    assert.doesNotMatch(handler, /submitAnswer|askQuestion|resolveAlert|\/api\//, 'a widget pick never calls a gate or answer endpoint')
  })
})
