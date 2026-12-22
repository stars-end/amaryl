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
 * A larger synthetic screenshot for the annotation viewer's e2e: an 800x450
 * checkout-summary mock so pins, boxes and highlights can be drawn in it and
 * still read in a review PNG. Only this spec ingests it; the gallery's seeded
 * fixtures above keep their bytes exactly.
 */
export const ARTIFACT_ANNOTATE_PNG_BASE64 =
  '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'

export const ARTIFACT_ANNOTATE_PNG = Buffer.from(ARTIFACT_ANNOTATE_PNG_BASE64, 'base64')

/** Synthetic configured worktree root: `<worktree>/.amaryl-artifacts/annotate-dashboard.png`. */
export const ARTIFACT_ANNOTATE_FIXTURE_PATH = 'worktrees/lumen-park/.amaryl-artifacts/annotate-dashboard.png'

/**
 * A tiny real WebM clip for the video artifact e2e: 320x180, one second at
 * 10 fps, solid blue, VP8 (939 bytes). Small enough to commit as base64 and
 * still decodes in Chromium, so a paused frame can be captured to a real PNG.
 */
export const ARTIFACT_VIDEO_WEBM_BASE64 =
  'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAN7EU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEfTbuMU6uEHFO7a1OsggNl7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiECPQAAAAAAAFlSua8KuAQAAAAAAADnXgQFzxYjVm57vcR5XLJyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAX14QDgirCCAUC6gbSagQISVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjAuMTYuMTAwc3PWY8CLY8WI1Zue73EeVyxnyKFFo4dFTkNPREVSRIeUTGF2YzYwLjMxLjEwMiBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z1Qb/ngQCjQKOBAACA0A8AnQEqQAG0AABHCIWFiIWEiAICAnWqA/gD+gIGtqT3BoFkn2vbmyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eycuAP7p7P/+7CnunGf/7sL//I38fOjf+QyAo52BAGQAsQIAARAQABgAGFgv9AAIgAQzX61yT5WAAKOdgQDIALECAAEQEAAYABhYL/QACIAEM1+tck+VgACjnYEBLACxAgABEBAAGAAYWC/0AAiABDNfrXJPlYAAo52BAZAAsQIAARAQABgAGFgv9AAIgAQzX61yT5WAAKOdgQH0ALECAAEQEAAYABhYL/QACIAEM1+tck+VgACjnYECWACxAgABEBAAGAAYWC/0AAiABDNfrXJPlYAAo5yBArwAkQIAARAQFGAAYWC/0AAiABDNfrXJPlYAo52BAyAAsQIAARAQABgAGFgv9AAIgAQzX61yT5WAAKOdgQOEALECAAEQEAAYABhYL/QACIAEM1+tck+VgAAcU7trkbuPs4EAt4r3gQHxggGg8IED'

export const ARTIFACT_VIDEO_WEBM = Buffer.from(ARTIFACT_VIDEO_WEBM_BASE64, 'base64')

/** Synthetic configured worktree root: `<worktree>/.amaryl-artifacts/annotate-clip.webm`. */
export const ARTIFACT_VIDEO_FIXTURE_PATH = 'worktrees/lumen-park/.amaryl-artifacts/annotate-clip.webm'

/** A second synthetic video path (same tiny clip) for switching-video gates. */
export const ARTIFACT_VIDEO_SECOND_FIXTURE_PATH = 'worktrees/lumen-park/.amaryl-artifacts/second-clip.webm'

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

/**
 * Synthetic HTML fixture for the HTML annotation e2e: a small checkout panel
 * with unique ids so the shim's selector and the asserted draft are exact.
 * Its script marks only its own document on click, so a pick can prove the
 * shim swallowed the artifact's click handler.
 */
const ANNOTATE_DEEP_CHAIN =
  Array.from({ length: 12 }, (_, i) => `<div class="deep-layer-${String(i).padStart(2, '0')}">`).join('') +
  '<span class="deep-target">Deep target</span>' +
  '</div>'.repeat(12)

export const ARTIFACT_ANNOTATE_HTML = Buffer.from(
  [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>Annotate panel</title>',
    '<style>body{font-family:sans-serif;padding:24px}button{padding:8px 16px}#dark-panel{background:#0f172a;color:#f8fafc;padding:12px 16px;margin-top:16px;border-radius:6px}#dark-panel p{margin:0 0 8px}#dark-action{cursor:pointer;background:#f8fafc;color:#0f172a}#note-form{margin-top:16px;display:flex;gap:8px}</style></head>',
    '<body>',
    '<h1 id="heading">Checkout panel</h1>',
    '<p id="copy">Free returns within 30 days.</p>',
    '<button id="pay">Pay now</button>',
    '<div id="dark-panel"><p id="dark-copy">Dark surface</p><button id="dark-action">Dark action</button></div>',
    ANNOTATE_DEEP_CHAIN,
    '<form id="note-form" action="/submit"><input id="note-input" aria-label="Note"><button id="note-submit" type="submit">Submit</button></form>',
    '<script>',
    "  ['pointerdown','mousedown','mouseup','click','submit'].forEach(function(t){window.addEventListener(t,function(){document.body.dataset.leaked=(document.body.dataset.leaked?document.body.dataset.leaked+',':'')+t},true)});",
    "  window.addEventListener('focus',function(e){if(e.target&&e.target.tagName==='INPUT')document.body.dataset.focusleaked='yes'},true);",
    "  window.addEventListener('focusin',function(e){if(e.target&&e.target.tagName==='INPUT')document.body.dataset.focusin='yes'},true);",
    "  document.getElementById('pay').addEventListener('click',function(){document.body.dataset.paid='yes'});",
    "  document.getElementById('note-form').addEventListener('submit',function(){document.body.dataset.submitted='yes'});",
    '</script>',
    '</body></html>',
    '',
  ].join('\n'),
)

export const ARTIFACT_ANNOTATE_HTML_PATH = 'worktrees/lumen-park/.amaryl-artifacts/annotate-panel.html'

/**
 * Synthetic HTML fixture for the artifact-errors e2e: a prototype that fails the
 * four ways the parent-injected shim reports, so each kind can be gated in the
 * host. The fetch is to a host that does not exist and is blocked by the frame's
 * own Content Security Policy (`connect-src 'none'`) before any network is tried,
 * so the gate needs no network either. The script also leaves a marker so the
 * spec can tell a frame that ran from one that did not.
 *
 * FORGED_MESSAGE is what a hostile script would post to the top window to file a
 * fake error against an artifact; it names a sha that is not any real file's, so
 * the parent must drop it even if it were to arrive from the frame's window.
 */
export const ARTIFACT_ERRORS_HTML = Buffer.from(
  [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>Broken checkout</title>',
    '<style>body{font-family:sans-serif;padding:24px}button{padding:8px 16px}</style></head>',
    '<body>',
    '<h1>Broken checkout</h1>',
    '<p>This prototype fails on load. The host should say so.</p>',
    '<button id="pay">Pay</button>',
    '<script>',
    "  document.body.dataset.ran = 'yes';",
    "  console.error('Cart total is not a number');",
    "  Promise.reject(new Error('Coupon service did not answer'));",
    "  fetch('https://api.example.test/cart').catch(function () {});",
    "  setTimeout(function () { throw new TypeError(\"Cannot read properties of undefined (reading 'total')\") }, 0);",
    '</script>',
    '</body></html>',
    '',
  ].join('\n'),
)

export const ARTIFACT_ERRORS_HTML_PATH = 'worktrees/lumen-park/.amaryl-artifacts/broken-checkout.html'

/**
 * Synthetic HTML fixture for the 20-error phone gate: the channel keeps at most
 * 20 unique errors, and on a 390x844 phone that many rows must scroll inside
 * the list rather than squeeze the artifact frame out of the viewport. Each
 * message is long enough to wrap like a real error, so an unbounded list would
 * grow past the screen.
 */
export const ARTIFACT_ERRORS_20_HTML = Buffer.from(
  [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>Twenty errors</title>',
    '<style>body{font-family:sans-serif;padding:24px}button{padding:8px 16px}</style></head>',
    '<body>',
    '<h1>Twenty errors</h1>',
    '<p>This prototype raises twenty errors on load. The host should keep the frame visible.</p>',
    '<button id="pay">Pay</button>',
    '<script>',
    "  document.body.dataset.ran = 'yes';",
    "  for (var i = 1; i <= 20; i += 1) console.error('Artifact fixture error ' + i + ': the checkout summary could not render because a cart line item total was not a number');",
    '</script>',
    '</body></html>',
    '',
  ].join('\n'),
)

export const ARTIFACT_ERRORS_20_HTML_PATH = 'worktrees/lumen-park/.amaryl-artifacts/twenty-errors.html'

/**
 * Synthetic HTML fixture for the artifact-draft e2e: a small prototype whose
 * button hands text to `window.amaryl.sendDraft`, plus buttons that try
 * payloads the shim must refuse (blank text, an extra key). Its script only
 * touches its own document, so the host can tell the frame ran without the
 * artifact ever reaching the page.
 */
export const ARTIFACT_DRAFT_HTML = Buffer.from(
  [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>Draft prototype</title>',
    '<style>body{font-family:sans-serif;padding:24px}button{padding:8px 16px;margin:0 8px 8px 0}</style></head>',
    '<body>',
    '<h1>Draft prototype</h1>',
    '<p>This checkout panel can hand copy to the host composer. It never sends anything.</p>',
    '<button id="draft-valid">Draft checkout copy</button>',
    '<button id="draft-blank">Try blank draft</button>',
    '<button id="draft-extra">Try extra key</button>',
    '<p id="draft-result" data-testid="draft-result">No draft requested yet.</p>',
    '<script>',
    "  document.body.dataset.ran = 'yes';",
    '  function report(label, ok) {',
    "    document.getElementById('draft-result').textContent = label + ': ' + (ok ? 'accepted' : 'refused');",
    '  }',
    "  document.getElementById('draft-valid').addEventListener('click', function () {",
    "    var ok = window.amaryl.sendDraft({ title: 'Checkout copy', text: 'Your cart is saved for 24 hours.\\nReview the total before you pay.' });",
    "    report('valid', ok);",
    '  });',
    "  document.getElementById('draft-blank').addEventListener('click', function () {",
    "    report('blank', window.amaryl.sendDraft('   '));",
    '  });',
    "  document.getElementById('draft-extra').addEventListener('click', function () {",
    "    report('extra', window.amaryl.sendDraft({ text: 'hello', extra: true }));",
    '  });',
    '</script>',
    '</body></html>',
    '',
  ].join('\n'),
)

export const ARTIFACT_DRAFT_HTML_PATH = 'worktrees/lumen-park/.amaryl-artifacts/draft-prototype.html'

export const ARTIFACT_FIXTURE_TEXT_PATHS = {
  'checkout-flow.html': { path: 'worktrees/harbor-lane/.amaryl-artifacts/checkout-flow.html', body: ARTIFACT_FIXTURE_HTML, kind: 'html', mime: 'text/html' },
  'pricing-spec.md': { path: 'worktrees/lumen-park/.amaryl-artifacts/pricing-spec.md', body: ARTIFACT_FIXTURE_MD, kind: 'md', mime: 'text/markdown' },
  'annotate-panel.html': { path: ARTIFACT_ANNOTATE_HTML_PATH, body: ARTIFACT_ANNOTATE_HTML, kind: 'html', mime: 'text/html' },
  'broken-checkout.html': { path: ARTIFACT_ERRORS_HTML_PATH, body: ARTIFACT_ERRORS_HTML, kind: 'html', mime: 'text/html' },
  'twenty-errors.html': { path: ARTIFACT_ERRORS_20_HTML_PATH, body: ARTIFACT_ERRORS_20_HTML, kind: 'html', mime: 'text/html' },
  'draft-prototype.html': { path: ARTIFACT_DRAFT_HTML_PATH, body: ARTIFACT_DRAFT_HTML, kind: 'html', mime: 'text/html' },
}


/**
 * Synthetic editable `.diagram.json` fixture for the diagram viewer e2e: three
 * nodes in one row and two labelled edges. Coordinates are world units in the
 * viewer's 800x480 viewBox, so moving a node has an exact expected value.
 */
export const ARTIFACT_DIAGRAM_FIXTURE_JSON = {
  version: 1,
  nodes: [
    { id: 'cart', label: 'Cart', x: 70, y: 110, w: 150, h: 60 },
    { id: 'address', label: 'Address', x: 320, y: 110, w: 160, h: 60 },
    { id: 'pay', label: 'Payment', x: 580, y: 110, w: 140, h: 60 },
  ],
  edges: [
    { id: 'e1', from: 'cart', to: 'address', label: 'continue' },
    { id: 'e2', from: 'address', to: 'pay', label: 'checkout' },
  ],
}

export const ARTIFACT_DIAGRAM_FIXTURE = Buffer.from(JSON.stringify(ARTIFACT_DIAGRAM_FIXTURE_JSON), 'utf8')
export const ARTIFACT_DIAGRAM_FIXTURE_PATH = 'worktrees/lumen-park/.amaryl-artifacts/checkout-diagram.diagram.json'

/**
 * A schema-hostile `.diagram.json`: valid JSON with an own `__proto__` key on
 * a node. The server sniffs it as the diagram kind; the viewer must refuse it
 * with a readable error and render no SVG.
 */
export const ARTIFACT_DIAGRAM_HOSTILE = Buffer.from(
  '{"version":1,"nodes":[{"id":"a","label":"A","x":0,"y":0,"__proto__":{"polluted":true}}],"edges":[]}',
  'utf8',
)
export const ARTIFACT_DIAGRAM_HOSTILE_PATH = 'worktrees/lumen-park/.amaryl-artifacts/hostile.diagram.json'

/**
 * A valid JSON object larger than the viewer's 256 KiB cap but under the
 * server's 512 KiB text cap: the viewer must refuse it as too large before
 * parsing and render no SVG.
 */
export const ARTIFACT_DIAGRAM_OVERSIZED = Buffer.from(
  `{"version":1,"nodes":[{"id":"a","label":"A","x":0,"y":0}],"edges":[],"padding":"${'x'.repeat(300 * 1024)}"}`,
  'utf8',
)
export const ARTIFACT_DIAGRAM_OVERSIZED_PATH = 'worktrees/lumen-park/.amaryl-artifacts/oversized.diagram.json'

export const ARTIFACT_DIAGRAM_FIXTURE_PATHS = {
  diagram: { path: ARTIFACT_DIAGRAM_FIXTURE_PATH, body: ARTIFACT_DIAGRAM_FIXTURE, kind: 'diagramjson', mime: 'application/json' },
  hostile: { path: ARTIFACT_DIAGRAM_HOSTILE_PATH, body: ARTIFACT_DIAGRAM_HOSTILE, kind: 'diagramjson', mime: 'application/json' },
  oversized: { path: ARTIFACT_DIAGRAM_OVERSIZED_PATH, body: ARTIFACT_DIAGRAM_OVERSIZED, kind: 'diagramjson', mime: 'application/json' },
}

/**
 * Three revisions of one checkout-flow artifact series for the version stepper e2e.
 * Each version is its own artifact with its own HTML prototype and Markdown notes, so a
 * version switch has real content to show and artifact-scoped state (the picked file,
 * annotate mode) has something it could wrongly carry over. Titles differ only by the
 * version suffix the series model strips; the store still lists all three manifests.
 */
const seriesHtml = (version) =>
  Buffer.from(
    [
      '<!doctype html>',
      `<html><head><meta charset="utf-8"><title>Checkout flow v${version}</title>`,
      '<style>body{font-family:sans-serif;padding:24px}button{padding:8px 16px}</style></head>',
      `<body data-version="${version}">`,
      `<h1>Checkout flow v${version}</h1>`,
      `<p>Revision ${version} of the checkout flow.</p>`,
      `<button id="pay">Pay v${version}</button>`,
      "<script>document.getElementById('pay').addEventListener('click', () => { document.body.dataset.paid = 'yes' })</" + 'script>',
      '</body></html>',
      '',
    ].join('\n'),
  )

const seriesMd = (version) =>
  Buffer.from(`# Checkout notes v${version}\n\nRevision ${version} of the checkout notes.\n`)

export const ARTIFACT_SERIES_FIXTURES = [1, 2, 3].map((version) => ({
  version,
  title: `Checkout flow v${version}`,
  createdAt: `2026-06-0${version + 3}T10:00:00Z`,
  files: [
    {
      path: `worktrees/lumen-park/.amaryl-artifacts/checkout-flow-v${version}.html`,
      body: seriesHtml(version),
      kind: 'html',
      mime: 'text/html',
    },
    {
      path: `worktrees/lumen-park/.amaryl-artifacts/checkout-notes-v${version}.md`,
      body: seriesMd(version),
      kind: 'md',
      mime: 'text/markdown',
    },
  ],
}))
