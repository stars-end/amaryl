/**
 * AskView binding drafts (Group C): the card owns one binding draft per surface,
 * seeded from the artifact defaults and passed to the controlled blocks; a bound
 * option submits answerBodyForCard's [bindings] body and previews the exact
 * payload in the commitment bar and the passkey confirm dialog; an edited draft
 * counts as unsaved for the leave guard. These render the real AskView under
 * linkedom (no source regexes): the blocks are the real controlled blocks.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseHTML } from 'linkedom'
import { loadTsx } from './helpers/loadTsx.ts'
import { answerBodyForCard } from '../src/lib/decisionBindings.ts'
import { formatBindingsPayload, parseBindingsPayload } from '../src/lib/decisionLayout.ts'

// A minimal browser-like DOM for the real card. node:test runs each file in its
// own process, so these globals stay local to this file.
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
  // Radix's dialog focus scope walks the dialog with
  // `document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT, …)`. linkedom implements the
  // walker but does not expose the NodeFilter constants; these are their DOM values.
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
// React's ChangeEventPlugin probes `oninput` on `document`; linkedom leaves it undefined.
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

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React

const { AskView } = (await loadTsx('src/components/AskView.tsx')) as { AskView: (p: any) => any }

const ISSUE_ID = 'fx-gate-bind'

// The validator keeps at most ONE interactive binding artifact per card, so a real
// card carries either a param picker or an approval matrix. The default card here has
// the picker; the tests that exercise the matrix pass it explicitly.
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
const approvalArtifact = {
  id: 'appr',
  kind: 'approval_matrix',
  title: 'Approvals',
  bind_options: ['Approve'],
  items: [
    { key: 'security', label: 'Security', default: 'approve' },
    { key: 'ops', label: 'Ops', default: 'hold' },
  ],
}

const DEFAULT_PICK = { amount: 180, dry_run: false }
const DEFAULT_APPR = { security: 'approve', ops: 'hold' }
const PICKER_VIEW = () => decisionView([pickerArtifact])
const MATRIX_VIEW = () => decisionView([approvalArtifact])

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

function detailFor(view: unknown, issueId = ISSUE_ID): Record<string, unknown> {
  return { issue: { id: issueId, title: 'Cut the release budget?' }, comments: [], decision_view: view }
}

function decisionView(artifacts: unknown[]): Record<string, unknown> {
  return { layout: null, artifacts, resolved_live: {}, warnings: [] }
}

type Props = Record<string, unknown>

interface Mounted {
  container: HTMLElement
  /** Re-render with fresh props spread over the originals (a queue push, a new item). */
  rerender: (next: Props) => Promise<void>
  answers: Array<{ id: string; body: string; opts: unknown }>
  asked: Array<[string, string]>
  /** The parent actions the card was allowed to take (a guarded leave that went ahead). */
  actions: string[]
  /** The card's published leave guard: run an action through it as a rail row click would. */
  leaveGuard: () => (proceed: () => void) => void
}

const mounted: Array<{ handle: Mounted; root: { unmount: () => void } }> = []

async function mountCard(props: Props = {}, view = PICKER_VIEW()): Promise<Mounted> {
  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const root = createRoot(container)
  const answers: Mounted['answers'] = []
  const asked: Mounted['asked'] = []
  const actions: string[] = []
  const navGuardRef = { current: null as ((proceed: () => void) => void) | null }
  const base: Props = {
    item: gateItem(),
    detail: detailFor(view),
    authMode: 'webauthn',
    submitting: false,
    feedback: null,
    onSubmitAnswer: async (id: string, body: string, opts?: unknown) => {
      answers.push({ id, body, opts })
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
    // The card publishes its guard on the ref App hands it; that is how a rail row
    // click (or Back) enters the guard.
    leaveGuard: () => {
      assert.equal(typeof navGuardRef.current, 'function', 'the card publishes its leave guard on navGuardRef')
      return navGuardRef.current as (proceed: () => void) => void
    },
  }
  mounted.push({ handle, root })
  return handle
}

/** Run an action through the card's leave guard, exactly as a rail row click does. */
async function guardedAction(handle: Mounted, label: string): Promise<void> {
  const guard = handle.leaveGuard()
  await act(async () => {
    guard(() => {
      handle.actions.push(label)
    })
  })
}

async function confirmDiscard(handle: Mounted): Promise<void> {
  const dialog = dialogOf('ask-note-guard')
  const discard = (Array.from(dialog.querySelectorAll('button')) as any[]).find((b) =>
    (b.textContent || '').includes('Discard'),
  )
  assert.equal(discard !== undefined, true, 'the guard offers a discard button')
  await click(discard)
}

afterEach(async () => {
  while (mounted.length > 0) {
    const { handle, root } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    handle.container.remove()
  }
  // Radix portals dialogs into document.body, outside the card's container.
  for (const leftover of Array.from(doc.body.children) as any[]) leftover.remove()
})

async function click(el: any): Promise<void> {
  assert.equal(el !== null && el !== undefined, true, 'expected an element to click')
  await act(async () => {
    el.dispatchEvent(new win.Event('click', { bubbles: true }))
  })
}

async function selectOption(container: HTMLElement, label: string): Promise<void> {
  const radio = (Array.from(container.querySelectorAll('[role="radio"]')) as any[]).find((b) =>
    (b.textContent || '').startsWith(label),
  )
  await click(radio)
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

/** Toggle one approval row (approve <-> hold). */
const toggleApproval = (container: HTMLElement, key: string) =>
  click(container.querySelector(`[data-testid="decision-approval-toggle-${key}"]`))

const setNote = (container: HTMLElement, value: string) =>
  setInputValue(container.querySelector('textarea'), win.HTMLTextAreaElement, value, 'input')

async function submit(container: HTMLElement): Promise<void> {
  const form = container.querySelector('form')
  assert.equal(form !== null, true, 'expected the decision form')
  await act(async () => {
    form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))
  })
}

function dialogOf(testId: string): any {
  const dialog = doc.querySelector(`[data-testid="${testId}"]`)
  assert.equal(dialog !== null, true, `expected the ${testId} dialog`)
  return dialog
}

/** The canonical payload a preview element carries, or null if there is no preview. */
function previewPayload(el: any): string | null {
  return el ? el.getAttribute('data-bindings') : null
}

const barPreview = (container: HTMLElement) =>
  container.querySelector('[data-testid="ask-actions"] [data-testid="ask-bindings-preview"]')

/**
 * Whether the commitment bar shows a binding preview. Always assert on this boolean, never
 * on the element: an element that reaches an assertion failure is printed by inspecting its
 * cyclic parent/child links, which never terminates under linkedom.
 */
const barHasPreview = (container: HTMLElement) => barPreview(container) !== null

const attr = (container: HTMLElement, testId: string, name: string): string | null =>
  container.querySelector(`[data-testid="${testId}"]`)?.getAttribute(name) ?? null

const RED_ZONE = { red_zone: 'Production budget' }

describe('binding draft: seeded from artifact defaults', () => {
  it('hands a param picker a defaults-seeded draft so its block is interactive', async () => {
    const { container } = await mountCard()
    // Interactive, not the display-only passthrough a block renders without a handler.
    assert.equal(container.querySelectorAll('[data-testid="decision-artifact-passthrough"]').length, 0)
    assert.equal(container.querySelectorAll('[data-testid="decision-param-picker"]').length, 1)
    // Seeded from defaultParamValues.
    assert.equal(attr(container, 'decision-param-input-amount', 'value'), '180')
    assert.equal(attr(container, 'decision-param-switch-dry_run', 'aria-checked'), 'false')
  })

  it('hands an approval matrix a defaults-seeded draft so its block is interactive', async () => {
    const { container } = await mountCard({}, MATRIX_VIEW())
    assert.equal(container.querySelectorAll('[data-testid="decision-artifact-passthrough"]').length, 0)
    assert.equal(container.querySelectorAll('[data-testid="decision-approval-matrix"]').length, 1)
    // Seeded from defaultApprovalValues.
    assert.equal(attr(container, 'decision-approval-row-security', 'data-approval-state'), 'approve')
    assert.equal(attr(container, 'decision-approval-row-ops', 'data-approval-state'), 'hold')
  })

  it('makes zero network calls while the draft is edited', async () => {
    let fetches = 0
    const original = globalThis.fetch
    ;(globalThis as any).fetch = () => {
      fetches += 1
      return Promise.reject(new Error('unexpected network call'))
    }
    try {
      const { container } = await mountCard()
      await setAmount(container, '240')
      await click(container.querySelector('[data-testid="decision-param-switch-dry_run"]'))
      assert.equal(fetches, 0)
    } finally {
      globalThis.fetch = original
    }
  })

  it('keeps the Home card and the rail card on separate drafts', async () => {
    // Two AskView instances, as App mounts them: one for the main surface, one for the rail.
    const home = await mountCard()
    const rail = await mountCard()
    await setAmount(home.container, '240')
    assert.equal(attr(home.container, 'decision-param-input-amount', 'value'), '240')
    assert.equal(attr(rail.container, 'decision-param-input-amount', 'value'), '180')
  })

  it('resets an edited draft when the selected item changes', async () => {
    const { container, rerender } = await mountCard()
    await setAmount(container, '240')
    assert.equal(attr(container, 'decision-param-input-amount', 'value'), '240')
    await rerender({ item: gateItem({ id: 'fx-gate-next' }), detail: detailFor(PICKER_VIEW(), 'fx-gate-next') })
    assert.equal(attr(container, 'decision-param-input-amount', 'value'), '180')
  })

  it('keeps an edited draft through a queue push that re-renders the same view', async () => {
    // A refreshed queue row delivers a fresh `detail` object for the same ask: the
    // founder's edits must survive it.
    const { container, rerender } = await mountCard()
    await setAmount(container, '240')
    await rerender({ item: gateItem({ updated_at: '2026-12-20T10:05:00Z' }), detail: detailFor(PICKER_VIEW()) })
    assert.equal(attr(container, 'decision-param-input-amount', 'value'), '240')
  })

  it('falls back to display-only blocks on an answered gate', async () => {
    const { container, rerender } = await mountCard()
    await rerender({ item: gateItem({ needs_you: false, section: 'WAITING' }) })
    assert.equal(container.querySelectorAll('[data-testid="decision-param-picker"]').length, 0)
    assert.equal(container.querySelectorAll('[data-testid="decision-artifact-passthrough"]').length, 1)
  })

  it('renders nothing binding-related on a card without a Group C artifact', async () => {
    const { container } = await mountCard({}, decisionView([{ id: 't', kind: 'table', title: 'T', columns: [], rows: [] }]))
    assert.equal(container.querySelectorAll('[data-testid="decision-param-picker"]').length, 0)
    assert.equal(container.querySelectorAll('[data-testid="ask-bindings-preview"]').length, 0)
  })
})

describe('binding draft: the submitted body', () => {
  it('submits answerBodyForCard with the card draft for a bound option', async () => {
    const { container, answers } = await mountCard()
    await setAmount(container, '240')
    await selectOption(container, 'Run once')
    await submit(container)
    assert.equal(answers.length, 1)
    assert.equal(answers[0].id, ISSUE_ID)
    assert.equal(
      answers[0].body,
      answerBodyForCard({
        option: 'Run once',
        bindOptions: pickerArtifact.bind_options,
        bindings: { amount: 240, dry_run: false },
        note: '',
        fallbackBody: 'Run once',
      }),
    )
    // The payload is the artifact's own keys, flat: what parseBindingsPayload reads back.
    assert.equal(answers[0].body, 'Run once\n[bindings]\n{"amount":240,"dry_run":false}\n[/bindings]')
    assert.deepEqual(parseBindingsPayload(answers[0].body), { amount: 240, dry_run: false })
    // The write path is unchanged: the same arguments the plain card always passed.
    assert.deepEqual(answers[0].opts, { expectedUpdatedAt: '2026-12-20T10:00:00Z', force: false })
  })

  it('submits the approval matrix draft, flat, for the option it binds', async () => {
    const { container, answers } = await mountCard({}, MATRIX_VIEW())
    await toggleApproval(container, 'ops')
    await selectOption(container, 'Approve')
    await submit(container)
    assert.equal(answers.length, 1)
    assert.equal(answers[0].body, 'Approve\n[bindings]\n{"ops":"approve","security":"approve"}\n[/bindings]')
    assert.deepEqual(parseBindingsPayload(answers[0].body), { security: 'approve', ops: 'approve' })
  })

  it('submits the existing body byte-for-byte for a non-bound option, even with an edited draft', async () => {
    const { container, answers } = await mountCard()
    await setAmount(container, '240')
    await selectOption(container, 'Something else')
    await setNote(container, 'Ship it next week')
    await submit(container)
    assert.equal(answers.length, 1)
    // A free answer has no decision line, so its body is the bare note, as it always was.
    assert.equal(answers[0].body, 'Ship it next week')
  })

  it('submits the existing body byte-for-byte for a card option no artifact binds', async () => {
    // The picker binds "Run once" and "Defer" only: a third card option stays unbound,
    // and the edited draft must not leak into its body.
    const { container, answers } = await mountCard({ item: gateItem({ options: ['Run once', 'Defer', 'Ship Friday'] }) })
    await setAmount(container, '240')
    await selectOption(container, 'Ship Friday')
    await setNote(container, 'after the freeze')
    await submit(container)
    assert.equal(answers[0]?.body, 'Ship Friday: after the freeze')
    assert.equal(barHasPreview(container), false)
  })

  it('keeps the founder-comment trailer and the note on a bound comment ask', async () => {
    const item = gateItem({
      ask_source: 'comment',
      ask_comment: { id: 'c-12345678-abcdef01', text: 'Cut the release budget?', author: 'lead:orchid' },
      options: ['Run once', 'Defer'],
    })
    const { container, answers } = await mountCard({ item })
    await selectOption(container, 'Run once')
    await setNote(container, 'Cap it at 200')
    await submit(container)
    assert.equal(answers.length, 1)
    assert.equal(
      answers[0].body,
      'Run once\n[bindings]\n{"amount":180,"dry_run":false}\n[/bindings]\n\nCap it at 200\n(Answers founder ask comment c-123456.)',
    )
  })

  it('keeps the founder-comment trailer on a bound comment ask with no note', async () => {
    const item = gateItem({
      ask_source: 'comment',
      ask_comment: { id: 'c-12345678-abcdef01', text: 'Cut the release budget?', author: 'lead:orchid' },
      options: ['Run once', 'Defer'],
    })
    const { container, answers } = await mountCard({ item })
    await selectOption(container, 'Run once')
    await submit(container)
    assert.equal(answers[0]?.body, 'Run once\n[bindings]\n{"amount":180,"dry_run":false}\n[/bindings]\n\n(Answers founder ask comment c-123456.)')
  })

  it('never sends bindings for "Need more information"', async () => {
    const { container, answers, asked } = await mountCard({
      onAskQuestion: async (id: string, body: string) => {
        asked.push([id, body])
      },
    })
    await setAmount(container, '240')
    await selectOption(container, 'Need more information')
    await setNote(container, 'Which region?')
    await submit(container)
    assert.deepEqual(asked, [[ISSUE_ID, 'Which region?']])
    assert.equal(answers.length, 0)
    assert.equal(doc.querySelectorAll('[data-testid="ask-bindings-preview"]').length, 0)
  })

  it('sends a bound option only after the passkey confirm dialog', async () => {
    const { container, answers } = await mountCard({ item: gateItem(RED_ZONE) })
    await selectOption(container, 'Run once')
    await submit(container)
    assert.equal(answers.length, 0, 'a consequential answer waits for the confirm dialog')
    const dialog = dialogOf('ask-confirm-dialog')
    assert.match(dialog.textContent, /\[bindings\]/)
    await click(dialog.querySelector('[data-testid="ask-confirm-send"]'))
    assert.equal(answers.length, 1)
    assert.equal(answers[0].body, 'Run once\n[bindings]\n{"amount":180,"dry_run":false}\n[/bindings]')
    assert.deepEqual(answers[0].opts, { expectedUpdatedAt: '2026-12-20T10:00:00Z', force: false })
  })
})

describe('binding preview', () => {
  it('is shown for the preselected recommendation, because that is what Send will sign', async () => {
    // Design §4: the card opens on the owner's recommendation. The founder sees what the
    // default answer signs before touching anything.
    const { container } = await mountCard()
    assert.equal(barHasPreview(container), true)
    assert.equal(previewPayload(barPreview(container)), formatBindingsPayload(DEFAULT_PICK))
  })

  it('is absent until a bound option is chosen, and for a non-bound option', async () => {
    // No recommendation: nothing is chosen when the card opens.
    const { container } = await mountCard({ item: gateItem({ rec_index: -1 }) })
    assert.equal(barHasPreview(container), false)
    await selectOption(container, 'Something else')
    assert.equal(barHasPreview(container), false)
    assert.equal(doc.querySelectorAll('[data-testid="ask-bindings-preview"]').length, 0)
  })

  it('leaves when the founder moves to a non-bound option', async () => {
    const { container } = await mountCard()
    assert.equal(barHasPreview(container), true)
    await selectOption(container, 'Something else')
    assert.equal(barHasPreview(container), false)
    await selectOption(container, 'Defer')
    assert.equal(barHasPreview(container), true, '"Defer" is bound by the picker too')
  })

  for (const [label, option, payload, view] of [
    ['param picker', 'Run once', DEFAULT_PICK, PICKER_VIEW],
    ['approval matrix', 'Approve', DEFAULT_APPR, MATRIX_VIEW],
  ] as const) {
    it(`previews the exact ${label} payload in the bar and in the passkey dialog`, async () => {
      const { container, answers } = await mountCard({ item: gateItem(RED_ZONE) }, view())
      await selectOption(container, option)
      // Canonical JSON (keys sorted): the very line buildAnswerBody embeds in the body.
      const canonical = formatBindingsPayload(payload)
      assert.equal(previewPayload(barPreview(container)), canonical)
      assert.equal(doc.querySelectorAll('[data-testid="ask-bindings-preview"]').length, 1, 'only the bar previews until the dialog opens')
      await submit(container)
      const dialog = dialogOf('ask-confirm-dialog')
      assert.equal(previewPayload(dialog.querySelector('[data-testid="ask-bindings-preview"]')), canonical)
      // The dialog's recorded body carries the same [bindings] line the preview shows.
      assert.ok(dialog.textContent.includes(`[bindings]\n${canonical}\n[/bindings]`))
      assert.equal(answers.length, 0)
    })
  }

  it('follows the draft into the bar and the dialog, and signs what it previewed', async () => {
    const { container, answers } = await mountCard({ item: gateItem(RED_ZONE) })
    await selectOption(container, 'Run once')
    assert.equal(previewPayload(barPreview(container)), formatBindingsPayload(DEFAULT_PICK))
    await setAmount(container, '320')
    assert.equal(previewPayload(barPreview(container)), formatBindingsPayload({ amount: 320, dry_run: false }))
    // The dialog reads the live draft when it opens; it never shows a stale snapshot.
    await submit(container)
    const dialog = dialogOf('ask-confirm-dialog')
    assert.equal(previewPayload(dialog.querySelector('[data-testid="ask-bindings-preview"]')), formatBindingsPayload({ amount: 320, dry_run: false }))
    // The preview is the body's own [bindings] line, byte for byte.
    assert.ok(dialog.textContent.includes('[bindings]\n{"amount":320,"dry_run":false}\n[/bindings]'))
    await click(dialog.querySelector('[data-testid="ask-confirm-send"]'))
    assert.equal(answers[0].body, 'Run once\n[bindings]\n{"amount":320,"dry_run":false}\n[/bindings]')
  })

  it('lists every bound key and value as readable text, in the same order as the payload', async () => {
    // The attribute is the contract for machines; the founder reads the rows. A row must
    // never be blank, quoted or nested: the payload is flat key -> value. String values
    // (approval states, enum params) are where a mis-read payload shows, so use them.
    const { container } = await mountCard({}, MATRIX_VIEW())
    await toggleApproval(container, 'ops')
    await selectOption(container, 'Approve')
    const bar = barPreview(container)
    assert.equal(bar !== null, true, 'the bar previews a bound option')
    const terms = Array.from(bar.querySelectorAll('dt')).map((dt: any) => dt.textContent)
    const values = Array.from(bar.querySelectorAll('dd')).map((dd: any) => dd.textContent)
    assert.deepEqual(terms, ['ops', 'security'])
    assert.deepEqual(values, ['approve', 'approve'])
    // The rows are the payload: same pairs, same order.
    assert.deepEqual(
      terms.map((term: string, i: number) => [term, values[i]]),
      Object.entries(JSON.parse(bar.getAttribute('data-bindings'))).map(([k, v]) => [k, String(v)]),
    )
  })

  it('orders its rows exactly as the signed [bindings] line, even for integer-like keys', async () => {
    // A param key is plain text, so "9" is legal. JavaScript writes integer-like object
    // keys first whatever a sort says, so the signed line puts "9" before "amount". The
    // rows must follow the signed line, not a second sort.
    // Two integer-like keys plus a text key: a plain sort gives ["10","9","amount"],
    // the signed line gives ["9","10","amount"] (numeric order first).
    const numericKey = {
      id: 'nk',
      kind: 'param_picker',
      title: 'Limits',
      bind_options: ['Run once'],
      params: [
        { key: 'amount', label: 'Amount', type: 'int', min: 0, max: 500, step: 10, default: 180 },
        { key: '9', label: 'Retries', type: 'int', min: 0, max: 9, step: 1, default: 3 },
        { key: '10', label: 'Spares', type: 'int', min: 0, max: 9, step: 1, default: 1 },
      ],
    }
    const { container } = await mountCard({}, decisionView([numericKey]))
    assert.equal(barHasPreview(container), true)
    const bar = barPreview(container)
    const signedOrder = [...bar.getAttribute('data-bindings').matchAll(/"([^"]*)":/g)].map((m: any) => m[1])
    assert.deepEqual(signedOrder, ['9', '10', 'amount'])
    assert.deepEqual(
      Array.from(bar.querySelectorAll('dt')).map((dt: any) => dt.textContent),
      signedOrder,
      'the rows read top to bottom in the signed line\'s own order',
    )
  })

  it('previews the payload with sorted keys, exactly as it is signed', async () => {
    const { container } = await mountCard({ item: gateItem(RED_ZONE) }, MATRIX_VIEW())
    await selectOption(container, 'Approve')
    // Canonical JSON: keys sorted, no spaces. The dialog's body line and the preview agree.
    assert.equal(previewPayload(barPreview(container)), '{"ops":"hold","security":"approve"}')
    await submit(container)
    assert.ok(dialogOf('ask-confirm-dialog').textContent.includes('[bindings]\n{"ops":"hold","security":"approve"}\n[/bindings]'))
  })
})

describe('binding draft: the unsaved guard', () => {
  it('does not guard a draft still at its defaults', async () => {
    const handle = await mountCard()
    await selectOption(handle.container, 'Run once')
    await guardedAction(handle, 'switched')
    assert.deepEqual(handle.actions, ['switched'])
    assert.equal(doc.querySelector('[data-testid="ask-note-guard"]'), null)
  })

  it('guards a leave once the draft differs from its defaults', async () => {
    const handle = await mountCard()
    await setAmount(handle.container, '240')
    await guardedAction(handle, 'switched')
    assert.deepEqual(handle.actions, [], 'the leave is held until the founder decides')
    assert.match(dialogOf('ask-note-guard').textContent, /unsaved/i)
  })

  it('guards an edited approval draft too', async () => {
    const handle = await mountCard({}, MATRIX_VIEW())
    await toggleApproval(handle.container, 'ops')
    await guardedAction(handle, 'switched')
    assert.deepEqual(handle.actions, [])
    assert.ok(doc.querySelector('[data-testid="ask-note-guard"]'), 'a dirty draft opens the same leave guard')
  })

  it('words the guard for a draft-only leave, and keeps "Discard note and continue" for a note', async () => {
    const draftOnly = await mountCard()
    await setAmount(draftOnly.container, '240')
    await guardedAction(draftOnly, 'switched')
    const draftDialog = dialogOf('ask-note-guard')
    assert.match(draftDialog.textContent, /unsaved answer settings/i)
    assert.doesNotMatch(draftDialog.textContent, /unsent note/i, 'there is no note to speak of')
    await confirmDiscard(draftOnly)

    const withNote = await mountCard()
    await setNote(withNote.container, 'a note')
    await guardedAction(withNote, 'switched')
    const noteDialog = dialogOf('ask-note-guard')
    assert.match(noteDialog.textContent, /unsent note/i)
    assert.match(noteDialog.textContent, /Discard note and continue/)
  })

  it('names both the note and the binding edits when both are unsaved', async () => {
    const handle = await mountCard()
    await setAmount(handle.container, '240')
    await setNote(handle.container, 'a note with draft')
    await guardedAction(handle, 'switched')
    assert.deepEqual(handle.actions, [], 'the leave is held until the founder decides')
    const dialog = dialogOf('ask-note-guard')
    const title = dialog.querySelector('[data-slot="dialog-title"]')?.textContent || ''
    assert.match(title, /unsent note/i)
    assert.match(title, /unsaved answer settings/i)
    assert.match(dialog.textContent || '', /binding edits/i, 'the description names the binding edits being reset')
  })

  it('caps the bar preview list on phone and leaves the passkey dialog list uncapped', async () => {
    const { container } = await mountCard({ item: gateItem(RED_ZONE) })
    await selectOption(container, 'Run once')
    const barDl = barPreview(container)?.querySelector('dl') as any
    assert.ok(barDl, 'the bar carries a binding preview list')
    assert.match(barDl.getAttribute('class') || '', /\bmax-md:max-h-24\b/)
    assert.match(barDl.getAttribute('class') || '', /\bmax-md:overflow-y-auto\b/)
    await submit(container)
    const dialogDl = dialogOf('ask-confirm-dialog').querySelector('[data-testid="ask-bindings-preview"] dl') as any
    assert.ok(dialogDl, 'the passkey dialog carries a binding preview list')
    assert.doesNotMatch(dialogDl.getAttribute('class') || '', /\bmax-h-/)
  })

  it('"Keep editing" keeps the draft and the card where they are', async () => {
    const handle = await mountCard()
    await setAmount(handle.container, '240')
    await guardedAction(handle, 'switched')
    const keep = (Array.from(dialogOf('ask-note-guard').querySelectorAll('button')) as any[]).find((b) =>
      (b.textContent || '').includes('Keep editing'),
    )
    await click(keep)
    assert.equal(doc.querySelector('[data-testid="ask-note-guard"]'), null)
    assert.deepEqual(handle.actions, [])
    assert.equal(attr(handle.container, 'decision-param-input-amount', 'value'), '240')
  })

  it('"Discard" resets the draft to its defaults and lets the leave proceed', async () => {
    const handle = await mountCard()
    await setAmount(handle.container, '240')
    await setNote(handle.container, 'a note too')
    await guardedAction(handle, 'switched')
    await confirmDiscard(handle)
    assert.deepEqual(handle.actions, ['switched'])
    assert.equal(doc.querySelector('[data-testid="ask-note-guard"]'), null)
    assert.equal(attr(handle.container, 'decision-param-input-amount', 'value'), '180')
    assert.equal(handle.container.querySelector('textarea')?.value, '')
  })

  it('does not guard a draft that was edited and then returned to its defaults', async () => {
    const handle = await mountCard()
    await setAmount(handle.container, '240')
    await setAmount(handle.container, '180')
    await guardedAction(handle, 'switched')
    assert.deepEqual(handle.actions, ['switched'])
  })

  it('does not guard a draft-only leave while the card is submitting', async () => {
    const handle = await mountCard()
    await setAmount(handle.container, '240')
    await handle.rerender({ submitting: true })
    await guardedAction(handle, 'switched')
    assert.deepEqual(handle.actions, ['switched'])
  })
})
