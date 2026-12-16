// Test helper: expose a linkedom DOM plus the geometry stubs Mermaid's renderer
// needs so `mermaid.render` works under node:test. The sanitizer itself only
// needs DOMParser; the stubs exist so a real diagram can be rendered and then
// sanitized in the same test.
import { parseHTML } from 'linkedom'

export function installDomGlobals(): void {
  if (typeof globalThis.DOMParser !== 'undefined') return
  const parsed = parseHTML('<html><body></body></html>')
  const win = (parsed.window ?? parsed) as Record<string, unknown>
  const keys = [
    'document', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'Text', 'NodeList', 'HTMLCollection',
    'DocumentFragment', 'MutationObserver', 'MutationRecord', 'NamedNodeMap', 'Attr', 'HTMLAnchorElement',
    'HTMLImageElement', 'Image', 'getComputedStyle', 'customElements', 'DOMParser', 'screen', 'location',
    'history', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'requestAnimationFrame',
    'cancelAnimationFrame', 'matchMedia', 'getBoundingClientRect', 'CSS',
  ]
  for (const key of keys) {
    if (win[key] !== undefined && !(key in globalThis)) {
      Object.defineProperty(globalThis, key, { value: win[key], configurable: true, writable: true })
    }
  }
  Object.defineProperty(globalThis, 'window', { value: globalThis, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'self', { value: globalThis, configurable: true, writable: true })
  globalThis.CSSStyleSheet = class {
    cssRules: unknown[] = []
    replaceSync() {}
    insertRule() {}
    addRule() {}
    deleteRule() {}
  }
  const doc = globalThis.document as { adoptedStyleSheets?: unknown[] }
  doc.adoptedStyleSheets = []
  const box = () => ({ x: 0, y: 0, width: 40, height: 20 })
  for (const C of [globalThis.SVGElement, globalThis.HTMLElement, globalThis.Element] as const) {
    if (C && !C.prototype.getBBox) C.prototype.getBBox = box
  }
  if (globalThis.SVGElement) {
    const proto = globalThis.SVGElement.prototype as Record<string, unknown>
    if (!proto.getComputedTextLength) proto.getComputedTextLength = () => 40
    if (!proto.getPointAtLength) proto.getPointAtLength = () => ({ x: 0, y: 0 })
  }
}
