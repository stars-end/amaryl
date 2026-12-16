/**
 * Lazy Mermaid loader shared by the chat MermaidBlock and the decision card
 * diagram evidence. `securityLevel: 'strict'` disables clicks, scripts and
 * HTML labels in the rendered SVG; `sanitizeMermaidSvg` is the second layer.
 */
let mermaidPromise: Promise<typeof import('mermaid').default> | null = null
let mermaidInitialized = false

export async function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => m.default)
  }
  const mermaid = await mermaidPromise
  if (!mermaidInitialized) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      themeVariables: {
        darkMode: true,
        background: '#111015',
        primaryColor: '#29232d',
        primaryTextColor: '#f4f2f4',
        primaryBorderColor: '#8835df',
        lineColor: '#96909b',
        secondaryColor: '#222026',
        tertiaryColor: '#141116',
        textColor: '#f4f2f4',
        fontFamily: 'Inter, system-ui, sans-serif',
        fontSize: '13px',
      },
    })
    mermaidInitialized = true
  }
  return mermaid
}

const BLOCKED_SVG_ELEMENTS = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'audio', 'video', 'canvas'])
const URL_ATTRS = new Set(['href', 'xlink:href', 'src', 'action', 'formaction'])

function isSafeSvgUrl(value: string): boolean {
  const text = value.trim().toLowerCase()
  if (!text) return true
  if (text.startsWith('#')) return true // internal fragment
  if (text.startsWith('data:image/')) return true
  return /^https:\/\/\S*$/.test(text)
}

/**
 * Reduce a rendered SVG string to inert markup: drop script-like elements and
 * inline event handlers, and drop URLs that are not a fragment, an inline
 * raster image or an https URL. Returns '' when parsing fails.
 */
export function sanitizeMermaidSvg(svg: string): string {
  if (typeof DOMParser === 'undefined') return ''
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
  if (doc.querySelector('parsererror')) return ''
  const remove: Element[] = []
  for (const el of Array.from(doc.querySelectorAll('*'))) {
    const tag = el.tagName.toLowerCase()
    if (BLOCKED_SVG_ELEMENTS.has(tag)) {
      remove.push(el)
      continue
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase()
      if (name.startsWith('on') || (name.startsWith('xlink:') && name.startsWith('on', 6))) {
        el.removeAttribute(attr.name)
        continue
      }
      if (URL_ATTRS.has(name) && !isSafeSvgUrl(attr.value)) {
        if (tag === 'a') {
          remove.push(el)
        } else {
          el.removeAttribute(attr.name)
        }
      }
      if (name === 'style' && /(expression|javascript:|url\(\s*['"]?\s*(?!#|data:image\/|https:\/\/))/i.test(attr.value)) {
        el.removeAttribute(attr.name)
      }
    }
  }
  for (const el of remove) el.parentNode?.removeChild(el)
  return doc.documentElement.outerHTML
}
