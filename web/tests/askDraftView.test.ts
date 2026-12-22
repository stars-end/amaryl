/**
 * keepDraft across refreshes: the real AskView restores note, choice and binding
 * edits from localStorage after a remount (page reload / full refresh), keeps
 * them per ask, and clears them on submit and on discard.
 */
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseHTML } from 'linkedom'
import { loadTsx } from './helpers/loadTsx.ts'
import { ASK_DRAFT_KEY, loadAskDraft, saveAskDraft } from '../src/lib/askDraft.ts'

const parsed = parseHTML('<html><body></body></html>')
const win = (parsed.window ?? parsed) as Record<string, any>
const doc = (win.document ?? parsed.document) as any
const globals: Record<string, unknown> = {
  document: doc,
  Element: win.Element,
  HTMLElement: win.HTMLElement,
  SVGElement: win.SVGElement,
  Node: win.Node,
  Text: win.Text,
  NodeList: win.NodeList,
  HTMLCollection: win.HTMLCollection,
  DocumentFragment: win.DocumentFragment,
  Event: win.Event,
  EventTarget: win.EventTarget,
  MessageEvent: win.MessageEvent,
  HTMLFormElement: win.HTMLFormElement,
  HTMLInputElement: win.HTMLInputElement,
  HTMLButtonElement: win.HTMLButtonElement,
  HTMLSelectElement: win.HTMLSelectElement,
  HTMLTextAreaElement: win.HTMLTextAreaElement,
  HTMLDivElement: win.HTMLDivElement,
  HTMLSpanElement: win.HTMLSpanElement,
  HTMLImageElement: win.HTMLImageElement,
  HTMLAnchorElement: win.HTMLAnchorElement,
  navigator: win.navigator,
  getComputedStyle: win.getComputedStyle,
  requestAnimationFrame: win.requestAnimationFrame,
  cancelAnimationFrame: win.cancelAnimationFrame,
  MutationObserver: win.MutationObserver,
  CustomEvent: win.CustomEvent,
  NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3, FILTER_REJECT: 2 },
}
for (const [key, value] of Object.entries(globals)) {
  if (value !== undefined) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
}
Object.defineProperty(globalThis, 'location', {
  value: { protocol: 'http:', href: 'http://localhost/', hostname: 'localhost', host: 'localhost', pathname: '/', search: '', hash: '' },
  configurable: true,
  writable: true,
})
Object.defineProperty(globalThis, 'history', {
  value: { pushState() {}, replaceState() {}, back() {}, forward() {}, go() {} },
  configurable: true,
  writable: true,
})
Object.defineProperty(globalThis, 'screen', { value: { width: 1024, height: 768 }, configurable: true, writable: true })
Object.defineProperty(globalThis, 'window', { value: globalThis, configurable: true, writable: true })
if (!('oninput' in doc)) doc.oninput = null
if (!('onchange' in doc)) doc.onchange = null
const g = globalThis as any
if (!g.addEventListener) g.addEventListener = () => {}
if (!g.removeEventListener) g.removeEventListener = () => {}
if (!g.dispatchEvent) g.dispatchEvent = () => true
if (!g.matchMedia) {
  g.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
}
if (!g.getComputedStyle) g.getComputedStyle = () => ({ getPropertyValue: () => '' })
if (!g.requestAnimationFrame) g.requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0)
if (!g.cancelAnimationFrame) g.cancelAnimationFrame = (id: any) => clearTimeout(id)
if (!g.ResizeObserver) {
  g.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}
g.IS_REACT_ACT_ENVIRONMENT = true

class FakeStorage {
  private map = new Map<string, string>()
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value))
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
  clear(): void {
    this.map.clear()
  }
  reset(): void {
    this.map.clear()
  }
}

const storage = new FakeStorage()
Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
Object.defineProperty(win, 'localStorage', { value: storage, configurable: true, writable: true })

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React

const { AskView } = (await loadTsx('src/components/AskView.tsx')) as { AskView: (p: any) => any }

const ISSUE_ID = 'fx-gate-bind'
const pickerArtifact = {
  id: 'pick',
  kind: 'param_picker',
  title: 'Budget',
  bind_options: ['Run once', 'Defer'],
  params: [
    { key: 'amount', label: 'Amount', type: 'int', min: 0, max: 500, step: 10, default: 180 },
    { key: 'dry_run', label: 'Dry run', type: 'bool', default: false },
  ],
}
function decisionView(artifacts: unknown[]) {
  return { layout: null, artifacts, resolved_live: {}, warnings: [] }
}
function gateItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ISSUE_ID,
    section: 'NEEDS YOU',
    needs_you: true,
    title: 'Cut the release budget?',
    subtitle: 'Cut the release budget?',
    detail: '',
    ask_source: 'structured',
    ask: 'Cut the release budget?',
    options: ['Run once', 'Defer', 'Approve'],
    rec_index: 0,
    updated_at: '2026-12-20T10:00:00Z',
    ...overrides,
  }
}
function detailFor(issueId = ISSUE_ID, view: unknown = decisionView([pickerArtifact])): Record<string, unknown> {
  return { issue: { id: issueId, title: 'Cut the release budget?' }, comments: [], decision_view: view }
}

type Props = Record<string, unknown>
interface Mounted {
  container: HTMLElement
  rerender: (next: Props) => Promise<void>
  answers: Array<{ id: string; body: string; opts: unknown }>
  asked: Array<[string, string]>
  actions: string[]
  leaveGuard: () => (proceed: () => void) => void
  unmount: () => Promise<void>
}

async function mountCard(props: Props = {}): Promise<Mounted> {
  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const root = createRoot(container)
  const answers: Mounted['answers'] = []
  const asked: Mounted['asked'] = []
  const actions: string[] = []
  const navGuardRef = { current: null as ((proceed: () => void) => void) | null }
  const base: Props = {
    item: gateItem(),
    detail: detailFor(),
    authMode: 'webauthn',
    submitting: false,
    feedback: null,
    onSubmitAnswer: async (id: string, body: string, opts?: unknown) => {
      answers.push({ id, body, opts })
      return true
    },
    onAskQuestion: async (id: string, body: string) => {
      asked.push([id, body])
      return true
    },
    onOpenPark: () => actions.push('park'),
    onOpenDefer: () => actions.push('defer'),
    onOpenDetail: () => actions.push('detail'),
    onBackToBoard: () => actions.push('back'),
    onCopyId: () => {},
    onSelectAsk: () => actions.push('select-ask'),
    selectedOptionIndex: null,
    onSelectOption: () => {},
    navGuardRef,
  }
  const render = (next: Props) =>
    act(async () => {
      root.render(React.createElement(AskView, { ...base, ...props, ...next }))
    })
  await render({})
  const handle: Mounted = {
    container,
    rerender: render,
    answers,
    asked,
    actions,
    leaveGuard: () => {
      assert.equal(typeof navGuardRef.current, 'function', 'the card publishes its leave guard on navGuardRef')
      return navGuardRef.current as (proceed: () => void) => void
    },
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    },
  }
  mounted.push(handle)
  return handle
}

const mounted: Mounted[] = []

async function click(el: any): Promise<void> {
  assert.equal(el !== null && el !== undefined, true, 'expected an element to click')
  await act(async () => {
    el.dispatchEvent(new win.Event('click', { bubbles: true }))
  })
}

async function setInputValue(el: any, proto: any, value: string, event: string): Promise<void> {
  assert.equal(el !== null && el !== undefined, true, `expected an input to set to ${JSON.stringify(value)}`)
  const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value')?.set
  if (setter) setter.call(el, value)
  else el.setAttribute('value', value)
  await act(async () => {
    el.dispatchEvent(new win.Event(event, { bubbles: true }))
  })
}

const setAmount = (container: HTMLElement, value: string) =>
  setInputValue(container.querySelector('[data-testid="decision-param-input-amount"]'), win.HTMLInputElement, value, 'input')
const setNote = (container: HTMLElement, value: string) =>
  setInputValue(container.querySelector('textarea'), win.HTMLTextAreaElement, value, 'input')
async function selectOption(container: HTMLElement, label: string): Promise<void> {
  const radio = (Array.from(container.querySelectorAll('[role="radio"]')) as any[]).find((b) =>
    (b.textContent || '').startsWith(label),
  )
  await click(radio)
}
async function submit(container: HTMLElement): Promise<void> {
  const form = container.querySelector('form')
  assert.equal(form !== null, true, 'expected the decision form')
  await act(async () => {
    form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))
  })
}
const attr = (container: HTMLElement, testId: string, name: string): string | null =>
  container.querySelector(`[data-testid="${testId}"]`)?.getAttribute(name) ?? null

async function guardedAction(handle: Mounted, label: string): Promise<void> {
  const guard = handle.leaveGuard()
  await act(async () => {
    guard(() => {
      handle.actions.push(label)
    })
  })
}

async function confirmDiscard(): Promise<void> {
  const dialog = doc.querySelector('[data-testid="ask-note-guard"]')
  assert.equal(dialog !== null, true, 'expected the note guard dialog')
  const discard = (Array.from(dialog.querySelectorAll('button')) as any[]).find((b) =>
    (b.textContent || '').includes('Discard'),
  )
  assert.equal(discard !== undefined, true, 'the guard offers a discard button')
  await click(discard)
}

beforeEach(() => {
  storage.reset()
})

afterEach(async () => {
  while (mounted.length > 0) {
    const handle = mounted.pop()!
    await handle.unmount()
  }
  storage.reset()
  for (const leftover of Array.from(doc.body.children) as any[]) leftover.remove()
})

describe('AskView keepDraft across refreshes', () => {
  it('restores note, choice and binding edits from localStorage after a remount', async () => {
    const first = await mountCard()
    await setAmount(first.container, '240')
    await selectOption(first.container, 'Something else')
    await setNote(first.container, 'keep this draft across refresh')
    // The draft is written under the ask's own key.
    const saved = loadAskDraft(storage, ISSUE_ID)
    assert.equal(saved?.note, 'keep this draft across refresh')
    assert.equal(saved?.choiceKey, 'other')
    assert.deepEqual(saved?.bindings, { pick: { amount: 240, dry_run: false } })
    await first.unmount()

    const reloaded = await mountCard()
    assert.equal(reloaded.container.querySelector('textarea')?.value, 'keep this draft across refresh')
    assert.equal(attr(reloaded.container, 'decision-param-input-amount', 'value'), '240')
    const selected = (Array.from(reloaded.container.querySelectorAll('[role="radio"]')) as any[]).find(
      (b) => b.getAttribute('aria-checked') === 'true',
    )
    assert.match(selected?.textContent || '', /Something else/)
  })

  it('keeps drafts per ask and never leaks one into another', async () => {
    const first = await mountCard()
    await setAmount(first.container, '240')
    await setNote(first.container, 'only for the first ask')
    await first.rerender({
      item: gateItem({ id: 'fx-gate-next', options: ['Run once', 'Defer'], rec_index: 0 }),
      detail: detailFor('fx-gate-next'),
    })
    assert.equal(first.container.querySelector('textarea')?.value, '')
    assert.equal(attr(first.container, 'decision-param-input-amount', 'value'), '180')
    assert.equal(loadAskDraft(storage, 'fx-gate-next'), null)

    // Returning to the first ask restores only its own draft.
    await first.rerender({ item: gateItem(), detail: detailFor() })
    assert.equal(first.container.querySelector('textarea')?.value, 'only for the first ask')
    assert.equal(attr(first.container, 'decision-param-input-amount', 'value'), '240')
  })

  it('clears the stored draft on submit so a refresh cannot replay it', async () => {
    const handle = await mountCard()
    await setAmount(handle.container, '240')
    await setNote(handle.container, 'answer once')
    await submit(handle.container)
    assert.equal(handle.answers.length, 1)
    assert.equal(loadAskDraft(storage, ISSUE_ID), null)
    await handle.unmount()

    const reloaded = await mountCard()
    assert.equal(reloaded.container.querySelector('textarea')?.value, '')
    assert.equal(attr(reloaded.container, 'decision-param-input-amount', 'value'), '180')
  })

  it('clears the stored draft on discard and resets the card to defaults', async () => {
    const handle = await mountCard()
    await setAmount(handle.container, '240')
    await setNote(handle.container, 'discard me')
    await guardedAction(handle, 'switched')
    await confirmDiscard()
    assert.deepEqual(handle.actions, ['switched'])
    assert.equal(loadAskDraft(storage, ISSUE_ID), null)
    assert.equal(attr(handle.container, 'decision-param-input-amount', 'value'), '180')
    assert.equal(handle.container.querySelector('textarea')?.value, '')
  })

  it('clears the stored note when a question is sent, and keeps the card open', async () => {
    const handle = await mountCard()
    await selectOption(handle.container, 'Need more information')
    await setNote(handle.container, 'which region?')
    await submit(handle.container)
    assert.deepEqual(handle.asked, [[ISSUE_ID, 'which region?']])
    assert.equal(handle.container.querySelector('textarea')?.value, '')
    assert.equal(loadAskDraft(storage, ISSUE_ID)?.note ?? '', '')
    await handle.unmount()

    const reloaded = await mountCard()
    assert.equal(reloaded.container.querySelector('textarea')?.value, '')
  })

  it('ignores malformed storage and still renders the default card', async () => {
    storage.setItem(ASK_DRAFT_KEY, '{broken json')
    const handle = await mountCard()
    assert.equal(handle.container.querySelector('textarea')?.value, '')
    assert.equal(attr(handle.container, 'decision-param-input-amount', 'value'), '180')
  })

  it('restores a valid stored draft written by an earlier session', async () => {
    saveAskDraft(storage, ISSUE_ID, {
      note: 'stored earlier',
      choiceKey: 'other',
      bindings: { pick: { amount: 320, dry_run: true } },
    })
    const handle = await mountCard()
    assert.equal(handle.container.querySelector('textarea')?.value, 'stored earlier')
    assert.equal(attr(handle.container, 'decision-param-input-amount', 'value'), '320')
    assert.equal(attr(handle.container, 'decision-param-switch-dry_run', 'aria-checked'), 'true')
  })

  it('keeps a binding-only stored draft while the detail is still loading after a reload', async () => {
    // A reload mounts the card from the queue row before its detail (and decision
    // artifacts) lands. The persist effect must not treat the not-yet-hydrated empty
    // binding draft as "back to defaults" and wipe the stored binding edit.
    saveAskDraft(storage, ISSUE_ID, {
      note: '',
      choiceKey: 'opt:0',
      bindings: { pick: { amount: 240, dry_run: true } },
    })
    const handle = await mountCard({ detail: null })
    assert.ok(loadAskDraft(storage, ISSUE_ID), 'the stored draft survives the first render without detail')
    await handle.rerender({ detail: detailFor() })
    assert.equal(attr(handle.container, 'decision-param-input-amount', 'value'), '240')
    assert.equal(attr(handle.container, 'decision-param-switch-dry_run', 'aria-checked'), 'true')
    assert.deepEqual(loadAskDraft(storage, ISSUE_ID)?.bindings, { pick: { amount: 240, dry_run: true } })
  })
})
