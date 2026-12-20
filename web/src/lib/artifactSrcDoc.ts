/**
 * Pure builder for the offline HTML artifact srcDoc.
 *
 * The artifact HTML is untrusted agent output. We always assemble a fresh
 * document whose head starts with the strict CSP meta and then the theme
 * variables style; the artifact's own head/body content can only appear after
 * those, so a hostile `<meta>`/`<base>` can never precede the policy.
 */

export const ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"

export const ARTIFACT_THEME_VAR_NAMES = [
  '--foreground',
  '--muted-foreground',
  '--border',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--chart-5',
  '--font-sans',
] as const

export type ArtifactThemeVarName = (typeof ARTIFACT_THEME_VAR_NAMES)[number]
export type ArtifactThemeVars = Partial<Record<ArtifactThemeVarName, string>>

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`

const HTML_OPEN_RE = /<html(\s[^>]*)?>/i
const HEAD_OPEN_RE = /<head(?:\s[^>]*)?>/i
const HEAD_CLOSE_RE = /<\/head\s*>/i
const BODY_OPEN_RE = /<body(\s[^>]*)?>/i
const BODY_CLOSE_RE = /<\/body\s*>/i
const DOCUMENT_WRAPPER_RE = /<!doctype[^>]*>|<\/?html(?:\s[^>]*)?>/gi

function sanitizeThemeValue(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/</g, '\\3c ')
    .replace(/>/g, '\\3e ')
    .replace(/[;{}]/g, '')
    .trim()
}

function buildThemeStyle(themeVars: ArtifactThemeVars): string {
  const declarations = ARTIFACT_THEME_VAR_NAMES.flatMap((name) => {
    const raw = themeVars[name]
    if (typeof raw !== 'string') return []
    const value = sanitizeThemeValue(raw)
    return value ? [`${name}:${value}`] : []
  })
  return `<style>:root{${declarations.join(';')}}</style>`
}

interface ArtifactDocumentParts {
  htmlAttrs: string
  bodyAttrs: string
  head: string
  body: string
}

function splitArtifactDocument(input: string): ArtifactDocumentParts {
  let htmlAttrs = ''
  const htmlMatch = HTML_OPEN_RE.exec(input)
  if (htmlMatch?.[1]) htmlAttrs = htmlMatch[1].trim()

  let rest = input
  let head = ''
  const headOpen = HEAD_OPEN_RE.exec(rest)
  if (headOpen) {
    const afterOpen = rest.slice(headOpen.index + headOpen[0].length)
    const headClose = HEAD_CLOSE_RE.exec(afterOpen)
    if (headClose) {
      head = afterOpen.slice(0, headClose.index)
      rest = rest.slice(0, headOpen.index) + afterOpen.slice(headClose.index + headClose[0].length)
    }
  }

  let bodyAttrs = ''
  const bodyOpen = BODY_OPEN_RE.exec(rest)
  if (bodyOpen) {
    if (bodyOpen[1]) bodyAttrs = bodyOpen[1].trim()
    rest = rest.slice(0, bodyOpen.index) + rest.slice(bodyOpen.index + bodyOpen[0].length)
    const bodyClose = BODY_CLOSE_RE.exec(rest)
    if (bodyClose) {
      rest = rest.slice(0, bodyClose.index) + rest.slice(bodyClose.index + bodyClose[0].length)
    }
  }

  rest = rest.replace(DOCUMENT_WRAPPER_RE, '').trim()
  return { htmlAttrs, bodyAttrs, head, body: rest }
}

/**
 * Build the sandboxed `srcdoc` document for one HTML artifact.
 *
 * Only `html` and the allowlisted theme variables are embedded; no host
 * document chrome, URLs, or sibling artifact content crosses the boundary.
 */
export function buildArtifactSrcDoc(html: string, themeVars: ArtifactThemeVars = {}): string {
  const { htmlAttrs, bodyAttrs, head, body } = splitArtifactDocument(String(html ?? ''))
  const htmlOpen = htmlAttrs ? `<html ${htmlAttrs}>` : '<html>'
  const bodyOpen = bodyAttrs ? `<body ${bodyAttrs}>` : '<body>'
  const themeStyle = buildThemeStyle(themeVars)
  return `<!DOCTYPE html>${htmlOpen}<head>${CSP_META}${themeStyle}${head}</head>${bodyOpen}${body}</body></html>`
}
