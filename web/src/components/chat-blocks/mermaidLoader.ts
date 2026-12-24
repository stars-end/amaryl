/**
 * Lazy Mermaid loader shared by the chat MermaidBlock and the decision card
 * diagram evidence. `securityLevel: 'strict'` disables clicks and scripts in
 * the rendered SVG; `sanitizeMermaidSvg` is the second layer. Labels are drawn as
 * SVG `<text>` (`htmlLabels: false`) so they survive that second layer, which
 * strips `<foreignObject>`.
 */
/**
 * Mermaid's `base` theme, read from the scheme tokens on :root so a diagram follows the active
 * scheme (no literal colour here; the tokens live in src/schemes/). Mermaid needs resolved
 * strings and bakes them into the config at `initialize`, so the theme is re-read whenever the
 * root's `data-scheme` changed since the last load: diagrams rendered after a scheme switch get
 * the new colours (the ones already on screen keep the old palette until they re-render).
 */
export function mermaidThemeVariables(root?: HTMLElement | null): Record<string, string | boolean> {
  const el = root ?? (typeof document !== 'undefined' ? document.documentElement : null)
  const read = (name: string, fallback: string) => {
    const v = el ? getComputedStyle(el).getPropertyValue(name).trim() : ''
    return v || fallback
  }
  const scheme = (el as HTMLElement | null)?.dataset?.scheme ?? ''
  return {
    darkMode: scheme !== 'light',
    background: read('--s2', 'transparent'),
    primaryColor: read('--s5', 'transparent'),
    primaryTextColor: read('--t1', 'inherit'),
    primaryBorderColor: read('--c-accent', 'currentColor'),
    lineColor: read('--t3', 'currentColor'),
    secondaryColor: read('--s4', 'transparent'),
    tertiaryColor: read('--s3', 'transparent'),
    textColor: read('--t1', 'inherit'),
    fontFamily: 'Inter, system-ui, sans-serif',
    fontSize: '13px',
  }
}

let mermaidPromise: Promise<typeof import('mermaid').default> | null = null
let mermaidInitialized = false
let mermaidScheme = ''
/** The scheme the theme was last read from: '' when not yet initialised. */
export const mermaidThemeScheme = () => mermaidScheme
/** Swap the lazy import for a stand-in and forget the last initialisation (tests only). */
export function resetMermaidThemeForTest(fake?: unknown): void {
  if (fake) mermaidPromise = Promise.resolve(fake as typeof import('mermaid').default)
  mermaidInitialized = false
  mermaidScheme = ''
}

/** The active scheme, from the root attribute (the default scheme is the one without one). */
const currentScheme = (root?: HTMLElement | null): string =>
  (root ?? (typeof document !== 'undefined' ? document.documentElement : null))?.dataset.scheme ?? ''

export async function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => m.default)
  }
  const mermaid = await mermaidPromise
  const scheme = currentScheme()
  if (!mermaidInitialized || scheme !== mermaidScheme) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      themeVariables: mermaidThemeVariables(),
      // Native SVG <text> labels, not the <foreignObject> HTML that is Mermaid's default: the
      // sanitizer must strip foreignObject (it can carry a whole HTML document), which would leave
      // every node an unlabelled box. Text drawn as SVG survives sanitizing. The flowchart key is
      // deprecated in favour of the root one but is set too, so a build that still reads it agrees.
      htmlLabels: false,
      flowchart: { htmlLabels: false },
    })
    mermaidInitialized = true
    mermaidScheme = scheme
  }
  return mermaid
}

const BLOCKED_SVG_ELEMENTS = new Set([
  'script', 'foreignobject', 'iframe', 'object', 'embed', 'audio', 'video', 'canvas',
  // SMIL animation can retarget href/xlink:href and event timings.
  'animate', 'set', 'animatetransform', 'animatemotion',
  'link', 'meta', 'base',
])
const URL_ATTRS = new Set(['href', 'xlink:href', 'src', 'action', 'formaction', 'poster', 'data', 'ping', 'codebase'])
// Attributes that make an element a navigable link; stripped from anchors so
// the anchor keeps its text but cannot navigate.
const LINK_ATTRS = new Set(['href', 'xlink:href', 'target', 'ping', 'rel', 'download'])
// CSS functions and at-rules that can run script or pull in a remote stylesheet.
const UNSAFE_CSS_SOURCE = /[^{};]*(?:expression\s*\(|-moz-binding|behaviou?r\s*:|@import)[^{};]*;?/gi

/** Scheme check after removing the whitespace and control chars browsers ignore. */
function isSafeSvgUrl(value: string): boolean {
  const text = value.replace(/[\s\u0000-\u001f\u007f]+/g, '').toLowerCase()
  if (!text) return true
  if (text.startsWith('#')) return true // internal fragment
  // Inline raster images only: an inline SVG can carry its own script.
  if (/^data:image\/(?:png|jpe?g|gif|webp|bmp|avif)[;,]/.test(text)) return true
  return /^https:\/\/\S*$/.test(text)
}

/** CSS url() targets: same-document fragments and inline raster images only. */
function isSafeCssUrl(value: string): boolean {
  const text = value.trim()
  return text.startsWith('#') || /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif)[;,]/i.test(text)
}

/** Rewrite every url() so anything but a fragment or inline raster image becomes the inert `none`. */
function neutralizeUrls(css: string): string {
  // Quoted targets may contain ')'; unquoted ones end at the first ')'.
  return css.replace(/url\(\s*(?:(['"])(.*?)\1|([^'")\s](?:[^()]|\([^()]*\))*?))\s*\)/gi, (_m, _q, quoted: string, bare: string) => {
    const target = (quoted || bare || '').trim()
    return isSafeCssUrl(target) ? `url(${target})` : 'none'
  })
}

/**
 * Drop declarations and at-rules that can execute or import, then rewrite
 * url() targets; keep the rest of the theme styling intact.
 */
export function neutralizeSvgCss(css: string): string {
  const withoutUnsafe = css.replace(UNSAFE_CSS_SOURCE, '')
  return neutralizeUrls(withoutUnsafe)
}

/**
 * Reduce a rendered SVG string to inert markup: drop script-like, animated and
 * document-level elements, inline event handlers, unsafe URLs and unsafe CSS,
 * and turn anchors into plain containers that keep their text but cannot
 * navigate. Style elements stay because Mermaid puts its theme CSS there; only
 * the unsafe parts of that CSS are removed. Returns '' when parsing fails.
 */
export function sanitizeMermaidSvg(svg: string): string {
  if (typeof DOMParser === 'undefined') return ''
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
  if (!doc.documentElement || doc.querySelector('parsererror')) return ''
  const remove: Element[] = []
  for (const el of Array.from(doc.querySelectorAll('*'))) {
    const tag = el.tagName.toLowerCase()
    if (BLOCKED_SVG_ELEMENTS.has(tag)) {
      remove.push(el)
      continue
    }
    if (tag === 'style') {
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === 3) node.nodeValue = neutralizeSvgCss(node.nodeValue ?? '')
      }
      continue
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase()
      if (name.startsWith('on') || (name.startsWith('xlink:') && name.startsWith('on', 6))) {
        el.removeAttribute(attr.name)
        continue
      }
      if (tag === 'a' && LINK_ATTRS.has(name)) {
        el.removeAttribute(attr.name)
        continue
      }
      if (URL_ATTRS.has(name) && !isSafeSvgUrl(attr.value)) {
        el.removeAttribute(attr.name)
        continue
      }
      // Style-bearing attributes (style=, fill=, marker-end=, ...) get the same
      // CSS neutralization as <style> text.
      if (name === 'style' || attr.value.toLowerCase().includes('url(')) {
        el.setAttribute(attr.name, neutralizeSvgCss(attr.value))
      }
    }
  }
  for (const el of remove) el.parentNode?.removeChild(el)
  return doc.documentElement.outerHTML
}
