import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseHTML } from 'linkedom'
import { loadTsx } from './helpers/loadTsx.ts'

// A minimal browser-like DOM for controlled React components. node:test runs
// each file in its own process, so these globals stay local to this gate.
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
if (!(globalThis as any).addEventListener) (globalThis as any).addEventListener = () => {}
if (!(globalThis as any).removeEventListener) (globalThis as any).removeEventListener = () => {}
if (!(globalThis as any).dispatchEvent) (globalThis as any).dispatchEvent = () => true
if (!(globalThis as any).matchMedia) {
  ;(globalThis as any).matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
}
if (!(globalThis as any).getComputedStyle) {
  ;(globalThis as any).getComputedStyle = () => ({ getPropertyValue: () => '' })
}
if (!(globalThis as any).requestAnimationFrame) {
  ;(globalThis as any).requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0)
}
if (!(globalThis as any).cancelAnimationFrame) {
  ;(globalThis as any).cancelAnimationFrame = (id: any) => clearTimeout(id)
}
if (!(globalThis as any).ResizeObserver) {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React

const { ParamPickerBlock, ApprovalMatrixBlock, DecisionArtifactView } = (await loadTsx(
  'src/components/decision-blocks/DecisionArtifactView.tsx',
)) as Record<string, (p: any) => any>

const liveData = {
  quota_left: {
    status: 'ok',
    as_of: '2026-12-19T12:00:00Z',
    remaining: 20,
  },
}

const pickerArtifact = {
  id: 'pick',
  kind: 'param_picker',
  title: 'Budget',
  bind_options: ['Run once', 'Defer'],
  params: [
    { key: 'amount', label: 'Amount', type: 'int', min: 0, max: 500, step: 10, default: 180, unit: 'USD' },
    { key: 'dry_run', label: 'Dry run', type: 'bool', default: false },
    { key: 'mode', label: 'Mode', type: 'enum', choices: ['safe', 'fast'], default: 'safe' },
  ],
  derived: [
    {
      key: 'new_cap',
      label: 'New cap',
      format: 'usd',
      warn_above: 400,
      expr: { op: 'add', args: [{ ref: 'amount' }, { live_ref: 'quota_left.remaining' }] },
    },
    {
      key: 'doubled',
      label: 'Doubled',
      format: 'number',
      expr: { op: 'mul', args: [{ ref: 'amount' }, 2] },
    },
  ],
}

const matrixArtifact = {
  id: 'appr',
  kind: 'approval_matrix',
  title: 'Approvals',
  bind_options: ['Approve', 'Hold'],
  items: [
    { key: 'security', label: 'Security', detail: 'Reviewed the diff', default: 'approve' },
    { key: 'ops', label: 'Ops', default: 'hold' },
  ],
}

type Mounted = {
  container: HTMLElement
  unmount: () => Promise<void>
}

const mounted: Mounted[] = []

async function mount(element: any): Promise<Mounted> {
  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(element)
  })
  const handle: Mounted = {
    container,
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

afterEach(async () => {
  while (mounted.length > 0) {
    const handle = mounted.pop()!
    await handle.unmount()
  }
})

function dispatch(target: any, name: string, init: Record<string, unknown> = {}): void {
  const event = new (win.Event ?? Event)(name, { bubbles: true, cancelable: true, ...init })
  for (const [key, value] of Object.entries(init)) {
    if (key === 'bubbles' || key === 'cancelable') continue
    try {
      Object.defineProperty(event, key, { value, configurable: true })
    } catch {
      /* ignore read-only event fields */
    }
  }
  target.dispatchEvent(event)
}

function sliderValueOf(el: any): string | null {
  return el.getAttribute('aria-valuenow') ?? el.querySelector('[role="slider"]')?.getAttribute('aria-valuenow') ?? null
}

describe('ParamPickerBlock controlled interactions', () => {
  it('slider change updates derived values including a live_ref with zero network calls', async () => {
    let fetchCalls = 0
    const originalFetch = globalThis.fetch
    ;(globalThis as any).fetch = (..._args: unknown[]) => {
      fetchCalls += 1
      return Promise.reject(new Error('unexpected network call'))
    }
    try {
      const changes: Array<Record<string, unknown>> = []
      function Harness() {
        const [value, setValue] = React.useState<Record<string, unknown> | undefined>(undefined)
        return React.createElement(ParamPickerBlock, {
          artifact: pickerArtifact,
          value,
          liveData,
          onChange: (next: Record<string, unknown>) => {
            changes.push(next)
            setValue(next)
          },
        })
      }
      const { container } = await mount(React.createElement(Harness))
      assert.match(container.textContent, /New cap/)
      assert.match(container.textContent, /\$200\.00/)
      assert.match(container.textContent, /360/)

      const slider = container.querySelector('[data-testid="decision-param-slider-amount"]')
      assert.ok(slider, 'expected a slider for the bounded int param')
      assert.equal(sliderValueOf(slider), '180')

      await act(async () => {
        dispatch(slider, 'keydown', { key: 'ArrowRight' })
      })

      assert.ok(changes.length >= 1, 'slider change must call onChange')
      const last = changes[changes.length - 1]
      assert.equal(last.amount, 190)
      assert.match(container.textContent, /\$210\.00/)
      assert.match(container.textContent, /380/)
      assert.equal(sliderValueOf(container.querySelector('[data-testid="decision-param-slider-amount"]')), '190')
      assert.equal(fetchCalls, 0, 'slider interaction must make zero network calls')
    } finally {
      ;(globalThis as any).fetch = originalFetch
    }
  })

  it('drives bool, enum and unbounded number params and preserves sibling values', async () => {
    const changes: Array<Record<string, unknown>> = []
    const artifact = {
      ...pickerArtifact,
      params: [
        ...pickerArtifact.params,
        { key: 'ratio', label: 'Ratio', type: 'number', default: 2.5 },
      ],
    }
    function Harness() {
      const [value, setValue] = React.useState<Record<string, unknown> | undefined>(undefined)
      return React.createElement(ParamPickerBlock, {
        artifact,
        value,
        liveData,
        onChange: (next: Record<string, unknown>) => {
          changes.push(next)
          setValue(next)
        },
      })
    }
    const { container } = await mount(React.createElement(Harness))

    const bool = container.querySelector('[data-testid="decision-param-switch-dry_run"]')
    assert.ok(bool, 'expected a switch for a bool param')
    await act(async () => {
      bool.dispatchEvent(new win.Event('click', { bubbles: true }))
    })
    assert.equal(changes[changes.length - 1].dry_run, true)
    assert.equal(changes[changes.length - 1].amount, 180)

    const select = container.querySelector('[data-testid="decision-param-select-mode"]')
    assert.ok(select, 'expected a select for an enum param')
    const fastOption = select.querySelector('option[value="fast"]')
    assert.ok(fastOption, 'expected the enum choice option')
    fastOption.selected = true
    await act(async () => {
      dispatch(select, 'change')
    })
    assert.equal(changes[changes.length - 1].mode, 'fast')

    const numberInput = container.querySelector('[data-testid="decision-param-input-ratio"]')
    assert.ok(numberInput, 'expected a number input for an unbounded number param')
    const inputSetter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set
    if (inputSetter) inputSetter.call(numberInput, '3.5')
    else numberInput.setAttribute('value', '3.5')
    await act(async () => {
      dispatch(numberInput, 'input')
    })
    assert.equal(changes[changes.length - 1].ratio, 3.5)
  })
})

describe('ApprovalMatrixBlock controlled interactions', () => {
  it('toggles rows and emits the updated controlled value', async () => {
    const changes: Array<Record<string, unknown>> = []
    function Harness() {
      const [value, setValue] = React.useState<Record<string, unknown> | undefined>(undefined)
      return React.createElement(ApprovalMatrixBlock, {
        artifact: matrixArtifact,
        value,
        onChange: (next: Record<string, unknown>) => {
          changes.push(next)
          setValue(next)
        },
      })
    }
    const { container } = await mount(React.createElement(Harness))
    const toggle = container.querySelector('[data-testid="decision-approval-toggle-ops"]')
    assert.ok(toggle, 'expected a per-row toggle')
    assert.equal(toggle.getAttribute('aria-checked'), 'false')

    await act(async () => {
      toggle.dispatchEvent(new win.Event('click', { bubbles: true }))
    })
    assert.ok(changes.length >= 1, 'matrix toggle must call onChange')
    assert.deepEqual(changes[changes.length - 1], { security: 'approve', ops: 'approve' })
    assert.equal(container.querySelector('[data-testid="decision-approval-toggle-ops"]')?.getAttribute('aria-checked'), 'true')
    assert.match(container.textContent, /Ops/)
  })
})

describe('DecisionArtifactView binding wiring', () => {
  it('wires controlled value/onChange and view.resolved_live into both blocks', async () => {
    const view = {
      layout: null,
      warnings: [],
      resolved_live: liveData,
      artifacts: [
        { id: 'quota_left', kind: 'live_quota', title: 'Quota', providers: ['claude'] },
        pickerArtifact,
        matrixArtifact,
      ],
    }
    const changes: Array<[string, Record<string, unknown>]> = []
    function Harness() {
      const [value, setValue] = React.useState<Record<string, unknown>>({ pick: { amount: 180 } })
      return React.createElement(DecisionArtifactView, {
        view,
        value,
        onChange: (artifactId: string, next: Record<string, unknown>) => {
          changes.push([artifactId, next])
          setValue({ ...value, [artifactId]: next })
        },
      })
    }
    const { container } = await mount(React.createElement(Harness))
    assert.match(container.textContent, /\$200\.00/)

    const slider = container.querySelector('[data-testid="decision-param-slider-amount"]')
    assert.ok(slider)
    await act(async () => {
      dispatch(slider, 'keydown', { key: 'ArrowRight' })
    })
    assert.equal(changes[changes.length - 1][0], 'pick')
    assert.equal(changes[changes.length - 1][1].amount, 190)
    assert.match(container.textContent, /\$210\.00/)

    const toggle = container.querySelector('[data-testid="decision-approval-toggle-security"]')
    assert.ok(toggle)
    await act(async () => {
      toggle.dispatchEvent(new win.Event('click', { bubbles: true }))
    })
    assert.equal(changes[changes.length - 1][0], 'appr')
    assert.deepEqual(changes[changes.length - 1][1], { security: 'hold', ops: 'hold' })
  })
})

describe('decision binding authority and read-only fallback', () => {
  it('never renders submit-like buttons or calls /api/answer', async () => {
    const { container } = await mount(
      React.createElement(
        'div',
        null,
        React.createElement(ParamPickerBlock, {
          artifact: pickerArtifact,
          value: undefined,
          liveData,
          onChange: () => {},
        }),
        React.createElement(ApprovalMatrixBlock, {
          artifact: matrixArtifact,
          value: undefined,
          onChange: () => {},
        }),
      ),
    )
    const buttons = Array.from(container.querySelectorAll('button')) as any[]
    assert.ok(buttons.length > 0, 'interactive blocks render controls')
    for (const button of buttons) {
      assert.notEqual((button.getAttribute('type') || '').toLowerCase(), 'submit')
      const label = `${button.textContent || ''} ${button.getAttribute('aria-label') || ''}`
      assert.doesNotMatch(label, /\b(approve|send|submit)\b/i, `unexpected submit-like button: ${label}`)
    }
    assert.equal((container.querySelectorAll('form, [formaction], a[href*="/api/answer"]') as any[]).length, 0)
    assert.doesNotMatch(container.innerHTML, /\/api\/answer/)
  })

  it('stays read-only without an onChange handler', async () => {
    const picker = await mount(React.createElement(ParamPickerBlock, { artifact: pickerArtifact, liveData }))
    assert.match(picker.container.innerHTML, /data-testid="decision-artifact-passthrough"/)
    assert.match(picker.container.textContent, /Budget/)
    assert.match(picker.container.textContent, /New cap/)
    assert.equal(
      (picker.container.querySelectorAll('button, input, select, textarea, [role="slider"], [role="switch"]') as any[]).length,
      0,
    )

    const matrix = await mount(React.createElement(ApprovalMatrixBlock, { artifact: matrixArtifact }))
    assert.match(matrix.container.innerHTML, /data-testid="decision-artifact-passthrough"/)
    assert.match(matrix.container.textContent, /Approvals/)
    assert.match(matrix.container.textContent, /Security/)
    assert.equal(
      (matrix.container.querySelectorAll('button, input, select, textarea, [role="slider"], [role="switch"]') as any[]).length,
      0,
    )
  })
})
