// Shared interactive DOM setup for node:test component renders under linkedom.
// Installs the globals React/linkedom need, a fake localStorage and a mutable
// document visibility flag helper for the away-banner tests.
import { parseHTML } from 'linkedom'

export class FakeStorage {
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
}

export interface InteractiveDom {
  window: Record<string, any>
  document: any
  storage: FakeStorage
  setHidden: (hidden: boolean) => void
}

export function installInteractiveDom(): InteractiveDom {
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
    CustomEvent: win.CustomEvent ?? win.Event,
    EventTarget: win.EventTarget,
    StorageEvent: win.StorageEvent ?? win.Event,
    KeyboardEvent: win.KeyboardEvent ?? win.Event,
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
  for (const key of ['addEventListener', 'removeEventListener', 'dispatchEvent'] as const) {
    if (typeof win[key] === 'function') {
      Object.defineProperty(globalThis, key, { value: win[key].bind(win), configurable: true, writable: true })
    } else if (!g[key]) {
      g[key] = key === 'dispatchEvent' ? () => true : () => {}
    }
  }
  if (!g.matchMedia) {
    g.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
  }
  if (!g.getComputedStyle) g.getComputedStyle = () => ({ getPropertyValue: () => '' })
  if (!g.requestAnimationFrame) g.requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0)
  if (!g.cancelAnimationFrame) g.cancelAnimationFrame = (id: any) => clearTimeout(id)
  if (!g.scrollTo) g.scrollTo = () => {}
  if (!g.ResizeObserver) {
    g.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  g.IS_REACT_ACT_ENVIRONMENT = true

  const storage = new FakeStorage()
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  Object.defineProperty(win, 'localStorage', { value: storage, configurable: true, writable: true })

  let hidden = false
  Object.defineProperty(doc, 'hidden', { get: () => hidden, configurable: true })
  Object.defineProperty(doc, 'visibilityState', { get: () => (hidden ? 'hidden' : 'visible'), configurable: true })
  const setHidden = (next: boolean) => {
    hidden = next
    doc.dispatchEvent(new win.Event('visibilitychange'))
  }
  return { window: win, document: doc, storage, setHidden }
}

export async function flushMicrotasks(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve()
}
