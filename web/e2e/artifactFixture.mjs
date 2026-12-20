/**
 * Synthetic fixture for the Visual Artifacts Slice A e2e: a real 1x1 PNG that
 * stands in for an agent-written file under a configured `.amaryl-artifacts`
 * worktree root. Shared by fixture-server.mjs and artifacts.e2e.mjs so the
 * ingest and fetch sides assert the same bytes.
 */
export const ARTIFACT_FIXTURE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC'

export const ARTIFACT_FIXTURE_PNG = Buffer.from(ARTIFACT_FIXTURE_PNG_BASE64, 'base64')

/** Synthetic configured worktree root: `<worktree>/.amaryl-artifacts/fixture-shot.png`. */
export const ARTIFACT_FIXTURE_PATH = 'worktrees/lumen-park/.amaryl-artifacts/fixture-shot.png'

/**
 * Synthetic text fixtures for the artifact gallery's e2e, one per kind the viewer opens:
 * an HTML prototype and a Markdown spec. Inert by construction: the prototype's script only
 * writes into its own document, so the gallery gate can tell a frame that ran (sandboxed,
 * on its own srcDoc) from the host page, which must never contain that text.
 */
export const ARTIFACT_FIXTURE_HTML = Buffer.from(
  [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>Checkout flow</title>',
    '<style>body{font-family:sans-serif;padding:24px}button{padding:8px 16px}</style></head>',
    '<body>',
    '<h1>Checkout flow</h1>',
    '<p>Three steps: cart, address, payment.</p>',
    '<button id="pay">Pay</button>',
    // Built by concatenation so the closing tag needs no escaping inside this module.
    "<script>document.getElementById('pay').addEventListener('click', () => { document.body.dataset.paid = 'yes' })</" + 'script>',
    '</body></html>',
    '',
  ].join('\n'),
)

export const ARTIFACT_FIXTURE_MD = Buffer.from(
  `# Pricing spec

## Rules

- One price per product.
- Yearly billing is two months free.

## Open questions

1. Do trials round up or down?
`,
)

/** Synthetic configured worktree roots, by file name, for the gallery's two text fixtures. */
export const ARTIFACT_FIXTURE_TEXT_PATHS = {
  'checkout-flow.html': { path: 'worktrees/harbor-lane/.amaryl-artifacts/checkout-flow.html', body: ARTIFACT_FIXTURE_HTML, kind: 'html', mime: 'text/html' },
  'pricing-spec.md': { path: 'worktrees/lumen-park/.amaryl-artifacts/pricing-spec.md', body: ARTIFACT_FIXTURE_MD, kind: 'md', mime: 'text/markdown' },
}
