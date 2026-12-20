/**
 * Binding behavioural gate for the artifact viewer's Annotate mode.
 *
 *   node e2e/artifactsAnnotate.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. an image artifact opens Interact | Annotate; Annotate is keyboard
 *      reachable; a click adds a normalized image_pin and a drag adds a
 *      normalized image_box relative to the rendered image (object-fit:
 *      contain); each opens a comment field; delete removes one; Send to
 *      draft is disabled until every annotation has a comment.
 *   2. Send to draft queues the exact canonical Markdown draft (heading, one
 *      line per annotation, fenced canonical JSON) into the owning session's
 *      composer and makes no POST: nothing is sent;
 *   3. a Markdown artifact's Annotate mode selects text, records a
 *      md_highlight with source offsets + quote, comments it, and drafts the
 *      exact payload into the owning composer, again with no POST;
 *   4. the image surface is usable from the keyboard: arrows move the cursor,
 *      Enter pins, B boxes;
 *   5. review PNGs at 3440x1440 (dpr 1), 1440x900 (dpr 2) and 390x844 into
 *      SHOTS_DIR (`artifacts-annotate-*.png`), with no overflow and a header
 *      that holds one row on the phone.
 *   6. an HTML prototype's Annotate mode drives the parent-owned srcDoc shim:
 *      the sandbox stays `allow-scripts` only, a status strip warns that clicks
 *      are paused, a click picks an element and drafts an exact html_element
 *      payload, the hover outline is dual-contrast with a crosshair cursor,
 *      pointer/mouse/submit events are swallowed and focus cannot move into an
 *      input, and forged postMessages (from window.top, from a second iframe,
 *      or a bad shape from the frame itself) create no annotation.
 *   7. an HTML pick at 3440x1440 keeps its trimmed selector under the 200-char
 *      cap, and its PNG is written.
 *   8. at 390x844 the painted html_element box still matches the live element
 *      after the Annotations panel settles, and the phone PNG is written.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs), which
 * seeds the gallery with made-up repositories and artifacts only: no real
 * session, path or host.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import {
  ARTIFACT_ANNOTATE_FIXTURE_PATH,
  ARTIFACT_ANNOTATE_HTML_PATH,
  ARTIFACT_FIXTURE_MD,
} from './artifactFixture.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const browser = await chromium.launch()
const errors = []

const GALLERY = '[data-testid="artifacts-gallery"]'
const ROW = '[data-testid="gallery-row"]'
const VIEWER = '[data-testid="artifact-viewer"]'
const IMAGE_STAGE = '[data-testid="artifact-annotate-image-stage"]'
const TEXT_STAGE = '[data-testid="artifact-annotate-text-stage"]'
const OVERLAY = '[data-testid="artifact-annotate-overlay"]'
const MODE_ANNOTATE = '[data-testid="artifact-viewer-mode-annotate"]'
const MODE_INTERACT = '[data-testid="artifact-viewer-mode-interact"]'
const SEND = '[data-testid="annotations-send-draft"]'
const FRAME = '[data-testid="sandboxed-artifact-frame"] iframe'
const HTML_STAGE = '[data-testid="artifact-annotate-html-stage"]'
const ANNOTATE_TITLE = 'Annotate dashboard'
const PRICING_TITLE = 'Pricing spec'
const HTML_ANNOTATE_TITLE = 'Annotate prototype'

async function newPage(viewport, deviceScaleFactor = 1) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `artifacts-annotate-${name}.png`) }) : Promise.resolve())
const attr = (el, name) => el.getAttribute(name)

/** Every request the page makes from here on, with its method. Cleared per gate. */
function recordRequests(page) {
  const seen = []
  const onRequest = (req) => seen.push({ method: req.method(), url: req.url() })
  page.on('request', onRequest)
  return { seen, stop: () => page.off('request', onRequest) }
}

/** Reset the fixture store to its seeded gallery, then add the larger annotation screenshot. */
async function resetAndSeed() {
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`fixture: reset answered ${reset.status}`)
  const ingest = await fetch(`${BASE}/api/artifacts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repo: 'lumen-park',
      title: ANNOTATE_TITLE,
      ownerTarget: 'lumen-park:oc',
      ownerHarness: 'opencode',
      files: [ARTIFACT_ANNOTATE_FIXTURE_PATH],
    }),
  })
  if (!ingest.ok) {
    fail(`fixture: annotation image ingest answered ${ingest.status()} (${await ingest.text()})`)
    return null
  }
  const annotate = await ingest.json()
  const htmlIngest = await fetch(`${BASE}/api/artifacts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repo: 'lumen-park',
      title: HTML_ANNOTATE_TITLE,
      ownerTarget: 'lumen-park:oc',
      ownerHarness: 'opencode',
      files: [ARTIFACT_ANNOTATE_HTML_PATH],
    }),
  })
  if (!htmlIngest.ok) {
    fail(`fixture: annotation HTML ingest answered ${htmlIngest.status} (${await htmlIngest.text()})`)
    return null
  }
  const htmlArtifact = await htmlIngest.json()
  const listing = await (await fetch(`${BASE}/api/artifacts`)).json()
  const pricing = (listing.artifacts || []).find((a) => a.title === PRICING_TITLE)
  if (!annotate?.id || !annotate?.files?.[0] || !htmlArtifact?.id || !htmlArtifact?.files?.[0] || !pricing) {
    fail('fixture: seeded manifests are missing')
    return null
  }
  return {
    annotate: { manifest: annotate, sha256: annotate.files[0].sha256 },
    pricing: { manifest: pricing, sha256: pricing.files.find((f) => f.name === 'pricing-spec.md')?.sha256 ?? '' },
    html: { manifest: htmlArtifact, sha256: htmlArtifact.files[0].sha256 },
  }
}

async function openGallery(page) {
  await page.goto(`${BASE}/#/artifacts`)
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(250)
}

async function openAnnotatable(page, title) {
  await page.locator(ROW, { hasText: title }).click()
  await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 })
}

/** The rendered image content rect under object-fit: contain, plus the overlay's own box. */
async function imageGeometry(page) {
  return page.evaluate(() => {
    const img = document.querySelector('[data-testid="artifact-annotate-image-stage"] [data-testid="artifact-viewer-image"]')
    const overlay = document.querySelector('[data-testid="artifact-annotate-overlay"]')
    if (!img || !overlay) return null
    const r = img.getBoundingClientRect()
    const nw = img.naturalWidth
    const nh = img.naturalHeight
    if (!nw || !nh || r.width <= 0 || r.height <= 0) return null
    const scale = Math.min(r.width / nw, r.height / nh)
    const width = nw * scale
    const height = nh * scale
    const fitted = {
      left: r.left + (r.width - width) / 2,
      top: r.top + (r.height - height) / 2,
      width,
      height,
    }
    const o = overlay.getBoundingClientRect()
    return {
      fitted,
      overlay: { left: o.left, top: o.top, width: o.width, height: o.height },
      natural: { width: nw, height: nh },
    }
  })
}

const GRID = 10_000
const clamp01 = (v) => (v <= 0 ? 0 : v >= 1 ? 1 : v)
const grid = (v) => Math.round(clamp01(v) * GRID)

function expectedPin(fitted, x, y) {
  return {
    x: grid((x - fitted.left) / fitted.width) / GRID,
    y: grid((y - fitted.top) / fitted.height) / GRID,
  }
}

function expectedBox(fitted, start, end) {
  const x1 = grid((start.x - fitted.left) / fitted.width)
  const x2 = grid((end.x - fitted.left) / fitted.width)
  const y1 = grid((start.y - fitted.top) / fitted.height)
  const y2 = grid((end.y - fitted.top) / fitted.height)
  const left = Math.min(x1, x2)
  const right = Math.max(x1, x2)
  const top = Math.min(y1, y2)
  const bottom = Math.max(y1, y2)
  return { x: left / GRID, y: top / GRID, w: (right - left) / GRID, h: (bottom - top) / GRID }
}

async function openAnnotate(page) {
  await page.locator(MODE_ANNOTATE).waitFor({ state: 'visible', timeout: 5000 })
  await page.locator(MODE_ANNOTATE).click()
  await page.locator('[data-testid="artifact-annotator"]').waitFor({ state: 'visible', timeout: 5000 })
}

async function assertOverlayAligned(page, label) {
  const geom = await imageGeometry(page)
  if (!geom) {
    fail(`${label}: the image geometry could not be measured after annotations`)
    return null
  }
  const dx = Math.abs(geom.overlay.left - geom.fitted.left)
  const dy = Math.abs(geom.overlay.top - geom.fitted.top)
  const dw = Math.abs(geom.overlay.width - geom.fitted.width)
  const dh = Math.abs(geom.overlay.height - geom.fitted.height)
  if (dx > 1 || dy > 1 || dw > 1 || dh > 1) {
    fail(
      `${label}: overlay drifted from the rendered image after annotations (overlay ${JSON.stringify(geom.overlay)}, fitted ${JSON.stringify(geom.fitted)})`,
    )
  } else {
    log(`${label}: the overlay still covers the rendered image after annotations (${Math.round(geom.fitted.width)}x${Math.round(geom.fitted.height)})`)
  }
  return geom
}

async function assertToggleSettled(page, label) {
  const state = await page.evaluate(() => {
    const annotate = document.querySelector('[data-testid="artifact-viewer-mode-annotate"]')
    const interact = document.querySelector('[data-testid="artifact-viewer-mode-interact"]')
    if (!annotate || !interact) return null
    const a = getComputedStyle(annotate)
    const i = getComputedStyle(interact)
    return {
      pressed: annotate.getAttribute('aria-pressed'),
      annotateBg: a.backgroundColor,
      interactBg: i.backgroundColor,
      annotateTransition: a.transitionDuration,
    }
  })
  if (!state || state.pressed !== 'true' || state.annotateBg === state.interactBg) {
    fail(`${label}: Annotate does not paint as the active pill (${JSON.stringify(state)})`)
    return
  }
  if (!state.annotateTransition.split(',').every((d) => d.trim() === '0s')) {
    fail(`${label}: Annotate still transitions its colours; shots can catch it mid-fade (${JSON.stringify(state)})`)
    return
  }
  log(`${label}: the mode toggle paints Annotate active with no colour transition`)
}

async function assertOverlayCoversFitted(page, label) {
  const geom = await imageGeometry(page)
  if (!geom) {
    fail(`${label}: the image geometry could not be measured`)
    return null
  }
  if (geom.natural.width !== 800 || geom.natural.height !== 450) {
    fail(`${label}: fixture image natural size is ${geom.natural.width}x${geom.natural.height}, expected 800x450`)
  }
  const dx = Math.abs(geom.overlay.left - geom.fitted.left)
  const dy = Math.abs(geom.overlay.top - geom.fitted.top)
  const dw = Math.abs(geom.overlay.width - geom.fitted.width)
  const dh = Math.abs(geom.overlay.height - geom.fitted.height)
  if (dx > 1 || dy > 1 || dw > 1 || dh > 1) {
    fail(`${label}: overlay does not cover the rendered image content (overlay ${JSON.stringify(geom.overlay)}, fitted ${JSON.stringify(geom.fitted)})`)
  } else {
    log(`${label}: the overlay covers the rendered image content (${Math.round(geom.fitted.width)}x${Math.round(geom.fitted.height)})`)
  }
  return geom
}

async function waitForAnnotatorImage(page) {
  await page.locator(IMAGE_STAGE).waitFor({ state: 'visible', timeout: 5000 })
  await page.locator(OVERLAY).waitFor({ state: 'visible', timeout: 8000 })
  await page.waitForFunction(
    () => {
      const img = document.querySelector('[data-testid="artifact-annotate-image-stage"] [data-testid="artifact-viewer-image"]')
      return Boolean(img && img.complete && img.naturalWidth > 0)
    },
    null,
    { timeout: 8000 },
  )
  return assertOverlayCoversFitted(page, 'annotate')
}

async function assertFullyOnScreen(page, selector, label) {
  const rect = await page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return null
    const b = el.getBoundingClientRect()
    return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: innerWidth, height: innerHeight }
  }, selector)
  if (
    !rect ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    rect.left < -1 ||
    rect.top < -1 ||
    rect.right > rect.width + 1 ||
    rect.bottom > rect.height + 1
  ) {
    fail(`${label}: ${selector} is not fully on screen for the review PNG (${JSON.stringify(rect)})`)
    return false
  }
  log(`${label}: ${selector} is fully on screen for the review PNG`)
  return true
}

async function selectTextQuote(page, needle, label) {
  const rects = await page.evaluate((text) => {
    const pre = document.querySelector('[data-testid="artifact-viewer-text"]')
    if (!pre) return null
    const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = (node.nodeValue || '').indexOf(text)
      if (index < 0) continue
      const range = document.createRange()
      range.setStart(node, index)
      range.setEnd(node, index + text.length)
      return [...range.getClientRects()].map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }))
    }
    return null
  }, needle)
  if (!rects || rects.length === 0) {
    fail(`${label}: could not locate the quote in the rendered text`)
    return false
  }
  // A real mouse selection from the left edge of the first character to the right edge
  // of the last; the component captures it on mouseup.
  const first = rects[0]
  const last = rects[rects.length - 1]
  const y = (first.top + first.bottom) / 2
  await page.mouse.move(first.left + 1, y)
  await page.mouse.down()
  await page.mouse.move(last.right - 1, y, { steps: 8 })
  await page.mouse.up()
  return true
}

async function collectAnnotations(page) {
  return page.locator('[data-testid="annotation-item"]').evaluateAll((items) =>
    items.map((el) => ({
      id: el.getAttribute('data-annotation-id'),
      kind: el.getAttribute('data-kind'),
      createdAt: el.getAttribute('data-created-at'),
      comment: el.querySelector('[data-testid="annotation-comment-input"]')?.value ?? '',
    })),
  )
}

const oneLine = (raw) => raw.replace(/\s+/g, ' ').trim()
const displayCoordinate = (value) => String(Number(value.toFixed(4)))

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key])
    return out
  }
  return value
}

function annotationLine(annotation) {
  const comment = oneLine(annotation.comment)
  if (annotation.kind === 'image_pin') {
    const { x, y } = annotation.target
    return `- **image_pin** (${displayCoordinate(x)}, ${displayCoordinate(y)}): ${comment}`
  }
  if (annotation.kind === 'image_box') {
    const { x, y, w, h } = annotation.target
    return `- **image_box** (${displayCoordinate(x)}, ${displayCoordinate(y)}, ${displayCoordinate(w)}, ${displayCoordinate(h)}): ${comment}`
  }
  if (annotation.kind === 'html_element') {
    const { selector, outerText } = annotation.target
    return `- **html_element** ${JSON.stringify(oneLine(selector))} ${JSON.stringify(oneLine(outerText))}: ${comment}`
  }
  const { startOffset, endOffset, quote } = annotation.target
  return `- **md_highlight** ${startOffset}–${endOffset} ${JSON.stringify(oneLine(quote))}: ${comment}`
}

/** The exact bytes `serializeAnnotationsDraft` produces, built independently here. */
function expectedDraft(manifest, revision, annotations) {
  const payload = { artifact_id: manifest.id, revision, annotations }
  return [
    `## Annotation feedback · ${manifest.title}`,
    ...annotations.map(annotationLine),
    '```amaryl-annotations',
    JSON.stringify(canonicalize(payload)),
    '```',
  ].join('\n')
}

async function sendToDraft(page, expected, label) {
  const requests = recordRequests(page)
  await page.locator(SEND).click()
  await page.locator('[data-route="session"]').waitFor({ state: 'attached', timeout: 5000 }).catch(() => fail(`${label}: Send to draft did not open the owning session`))
  const composer = page.locator('textarea').first()
  await composer.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: no composer on screen after Send to draft`))
  await page
    .waitForFunction((el) => el.value.trim() !== '', await composer.elementHandle(), { timeout: 5000 })
    .catch(() => fail(`${label}: the composer stayed empty after Send to draft`))
  const draft = await composer.inputValue().catch(() => '')
  await page.waitForTimeout(700)
  requests.stop()
  const writes = requests.seen.filter((r) => r.method !== 'GET')
  if (writes.length) {
    fail(`${label}: Send to draft made ${writes.length} non-GET request(s); annotations must only draft:\n    ${writes.map((r) => `${r.method} ${r.url}`).join('\n    ')}`)
  } else {
    log(`${label}: Send to draft made no POST — everything stayed a draft`)
  }
  if (draft !== expected) {
    fail(`${label}: composer draft differs from the exact expected Markdown\n--- expected ---\n${expected}\n--- actual ---\n${draft}`)
  } else {
    log(`${label}: the composer holds the exact canonical annotation draft (${draft.length} chars)`)
  }
  const owned = await page.locator('[data-session="lumen-park:oc"]').count()
  if (owned === 0) fail(`${label}: the draft did not open the owning session lumen-park:oc`)
  else log(`${label}: the draft went to the owning session (lumen-park:oc)`)
  const focused = await page.evaluate(() => document.activeElement?.tagName ?? null)
  if (focused !== 'TEXTAREA') fail(`${label}: focus is on ${focused}, expected the composer`)
  else log(`${label}: the composer has focus, Send is the founder's next key`)
  return draft
}

async function fillComment(page, index, comment) {
  const input = page.locator('[data-testid="annotation-item"]').nth(index).locator('[data-testid="annotation-comment-input"]')
  await input.fill(comment)
}

/** The sandboxed artifact frame's document handle, once its fixture is visible. */
async function artifactFrame(page, selector = '#pay') {
  await page.locator(FRAME).waitFor({ state: 'attached', timeout: 8000 })
  await page.frameLocator(FRAME).locator(selector).waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  const handle = await page.locator(FRAME).elementHandle()
  const frame = handle ? await handle.contentFrame() : null
  if (!frame) fail(`html: the sandboxed frame is not reachable`)
  return frame
}

/**
 * Measure one element inside the sandboxed frame exactly as the shim does:
 * its clipped rect normalized to the frame viewport on the 1e-4 grid.
 */
async function measureHtmlElement(page, selector) {
  const frame = await artifactFrame(page, selector)
  if (!frame) return null
  return frame.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return null
    const r = el.getBoundingClientRect()
    const vw = window.innerWidth || document.documentElement.clientWidth || 0
    const vh = window.innerHeight || document.documentElement.clientHeight || 0
    if (vw <= 0 || vh <= 0 || r.width <= 0 || r.height <= 0) return null
    if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return null
    const GRID = 10000
    const gx = (v) => Math.round((v <= 0 ? 0 : v >= vw ? 1 : v / vw) * GRID)
    const gy = (v) => Math.round((v <= 0 ? 0 : v >= vh ? 1 : v / vh) * GRID)
    let l = gx(r.left)
    let rr = gx(r.right)
    let t = gy(r.top)
    let b = gy(r.bottom)
    if (rr <= l) rr = Math.min(GRID, l + 1)
    if (rr <= l) l = Math.max(0, rr - 1)
    if (b <= t) b = Math.min(GRID, t + 1)
    if (b <= t) t = Math.max(0, b - 1)
    if (rr <= l || b <= t) return null
    return {
      box: { x: l / GRID, y: t / GRID, w: (rr - l) / GRID, h: (b - t) / GRID },
      outerText: String(el.outerText != null ? el.outerText : el.textContent || '').slice(0, 200),
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
    }
  }, selector)
}

const annotationCount = (page) => page.locator('[data-testid="annotation-item"]').count()

const HTML_STATUS_TEXT = 'Annotate mode · prototype clicks are paused — click any element to anchor a note'

/** Move the mouse over an element inside the sandboxed frame and read the outline/cursor. */
async function hoverOutlineStyle(page, frame, selector) {
  const measured = await measureHtmlElement(page, selector)
  const frameBox = await page.locator(FRAME).boundingBox()
  if (!measured || !frameBox) return null
  await page.mouse.move(
    frameBox.x + measured.rect.x + measured.rect.width / 2,
    frameBox.y + measured.rect.y + measured.rect.height / 2,
  )
  await page.waitForTimeout(120)
  return frame.evaluate((sel) => {
    const overlay = document.querySelector('[data-amaryl-annotate-outline]')
    const target = document.querySelector(sel)
    if (!overlay || !target) return null
    const outline = getComputedStyle(overlay)
    return {
      display: outline.display,
      borderWidth: outline.borderTopWidth,
      borderColor: outline.borderTopColor,
      boxShadow: outline.boxShadow,
      backgroundColor: outline.backgroundColor,
      cursor: getComputedStyle(target).cursor,
    }
  }, selector)
}

function isDualContrastOutline(style) {
  if (!style) return false
  const hasLightRing = /(white|255,\s*255,\s*255)/i.test(style.boxShadow)
  const hasDarkRing = /(black|0,\s*0,\s*0)/i.test(style.boxShadow)
  const hasFill = style.backgroundColor !== 'transparent' && style.backgroundColor !== 'rgba(0, 0, 0, 0)'
  const hasBorder = style.borderColor !== 'transparent' && style.borderColor !== 'rgba(0, 0, 0, 0)'
  return style.display === 'block' && parseFloat(style.borderWidth) > 0 && hasBorder && hasLightRing && hasDarkRing && hasFill
}

async function assertDualContrastHover(page, frame, selector, label) {
  const style = await hoverOutlineStyle(page, frame, selector)
  if (!isDualContrastOutline(style)) {
    fail(`${label}: hover outline on ${selector} is not dual-contrast (${JSON.stringify(style)})`)
    return false
  }
  if (style.cursor !== 'crosshair') {
    fail(`${label}: hover cursor on ${selector} is ${JSON.stringify(style.cursor)}, expected crosshair`)
    return false
  }
  log(`${label}: hover outline on ${selector} is dual-contrast with a crosshair cursor`)
  return true
}

/** A second sandboxed iframe posts a valid-looking pick to the parent; wait until it reaches the host. */
async function forgeFromSecondIframe(page) {
  const delivered = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const forged = document.createElement('iframe')
        forged.setAttribute('sandbox', 'allow-scripts')
        forged.setAttribute('title', 'forged second frame')
        forged.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:10px;height:10px'
        forged.srcdoc =
          '<!doctype html><script>parent.postMessage({type:"amaryl-annotate-pick",selector:"#forged-second",outerText:"Forged second",box:{x:0,y:0,w:0.25,h:0.25}},"*")</' +
          'script>'
        const onMessage = (event) => {
          if (event.data && event.data.selector === '#forged-second') {
            window.removeEventListener('message', onMessage)
            forged.remove()
            resolve(true)
          }
        }
        window.addEventListener('message', onMessage)
        document.body.appendChild(forged)
        setTimeout(() => {
          window.removeEventListener('message', onMessage)
          forged.remove()
          resolve(false)
        }, 2000)
      }),
  )
  if (!delivered) fail('html-1440: the second-iframe forgery never posted to the parent')
}

// ---- 1–2. Image: pin, box, delete, comments, exact draft, no POST (1440x900, dpr 2) ----
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 2)
  const seeded = await resetAndSeed()
  await openGallery(page)
  await openAnnotatable(page, ANNOTATE_TITLE)
  await page.waitForFunction(
    () => {
      const img = document.querySelector('[data-testid="artifact-viewer-image"]')
      return Boolean(img && img.complete && img.naturalWidth > 0)
    },
    null,
    { timeout: 8000 },
  )
  const interact = page.locator(MODE_INTERACT)
  const annotate = page.locator(MODE_ANNOTATE)
  if ((await interact.getAttribute('aria-pressed')) !== 'true' || (await annotate.getAttribute('aria-pressed')) !== 'false') {
    fail('annotate-1440: Interact is not the default view')
  } else if ((await page.locator('[data-testid="artifact-annotator"]').count()) !== 0) {
    fail('annotate-1440: the annotator mounted before Annotate was chosen')
  } else {
    log('annotate-1440: Interact is the default view; the annotator waits for Annotate')
  }
  await page.waitForTimeout(800)
  const requests = recordRequests(page)

  // Keyboard activation of the mode toggle.
  await annotate.focus()
  await page.keyboard.press('Enter')
  await page.locator('[data-testid="artifact-annotator"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-1440: Enter on Annotate did not open the annotator'))
  if ((await annotate.getAttribute('aria-pressed')) === 'true') log('annotate-1440: Annotate opens from the keyboard')
  else fail('annotate-1440: Annotate is not marked pressed after keyboard activation')
  await assertToggleSettled(page, 'annotate-1440')

  const geom = await waitForAnnotatorImage(page)
  if (!geom) {
    await ctx.close()
  } else {
    const fitted = geom.fitted
    // A click adds a pin, opening its comment field.
    const pinAt = { x: Math.round(fitted.left + fitted.width * 0.25), y: Math.round(fitted.top + fitted.height * 0.25) }
    await page.mouse.click(pinAt.x, pinAt.y)
    await page.locator('[data-testid="annotation-pin"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-1440: clicking the image added no pin'))
    const pin = await page.locator('[data-testid="annotation-pin"]').first().evaluate((el) => ({
      x: Number(el.getAttribute('data-x')),
      y: Number(el.getAttribute('data-y')),
    }))
    const wantPin = expectedPin(fitted, pinAt.x, pinAt.y)
    if (pin.x !== wantPin.x || pin.y !== wantPin.y) {
      fail(`annotate-1440: pin coordinates are (${pin.x}, ${pin.y}), expected (${wantPin.x}, ${wantPin.y})`)
    } else {
      log(`annotate-1440: a click adds an image_pin at the normalized point (${pin.x}, ${pin.y})`)
    }
    await page
      .waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'annotation-comment-input', null, { timeout: 3000 })
      .then(() => log('annotate-1440: adding a pin opens and focuses its comment field'))
      .catch(() => fail('annotate-1440: adding a pin did not focus a comment field'))
    if (!(await page.locator(SEND).isDisabled())) fail('annotate-1440: Send to draft is enabled while the pin has no comment')
    await fillComment(page, 0, 'Move this card up')

    // A drag adds a normalized box.
    const dragStart = { x: Math.round(fitted.left + fitted.width * 0.5), y: Math.round(fitted.top + fitted.height * 0.5) }
    const dragEnd = { x: Math.round(fitted.left + fitted.width * 0.75), y: Math.round(fitted.top + fitted.height * 0.75) }
    await page.mouse.move(dragStart.x, dragStart.y)
    await page.mouse.down()
    await page.mouse.move(dragEnd.x, dragEnd.y, { steps: 10 })
    await page.mouse.up()
    await page.locator('[data-testid="annotation-box"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-1440: dragging the image added no box'))
    const box = await page.locator('[data-testid="annotation-box"]').first().evaluate((el) => ({
      x: Number(el.getAttribute('data-x')),
      y: Number(el.getAttribute('data-y')),
      w: Number(el.getAttribute('data-w')),
      h: Number(el.getAttribute('data-h')),
    }))
    const wantBox = expectedBox(fitted, dragStart, dragEnd)
    if (box.x !== wantBox.x || box.y !== wantBox.y || box.w !== wantBox.w || box.h !== wantBox.h) {
      fail(`annotate-1440: box is ${JSON.stringify(box)}, expected ${JSON.stringify(wantBox)}`)
    } else {
      log(`annotate-1440: a drag adds an image_box at ${JSON.stringify(box)}`)
    }
    await fillComment(page, 1, 'Crop this table')
    // The panel grew with the annotations; the overlay must still sit on the rendered image.
    await page.waitForTimeout(250)
    await assertOverlayAligned(page, 'annotate-1440')

    // Delete removes one annotation and its overlay.
    const extraAt = { x: Math.round(fitted.left + fitted.width * 0.25), y: Math.round(fitted.top + fitted.height * 0.75) }
    await page.mouse.click(extraAt.x, extraAt.y)
    await page.locator('[data-testid="annotation-item"]').nth(2).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-1440: the third pin was not listed'))
    if ((await page.locator('[data-testid="annotation-pin"]').count()) !== 2) fail('annotate-1440: expected two pins with the temporary one')
    await page.locator('[data-testid="annotation-item"]').nth(2).locator('[data-testid="annotation-delete"]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="annotation-item"]').length === 2, null, { timeout: 3000 }).catch(() => fail('annotate-1440: Delete did not remove the annotation'))
    if ((await page.locator('[data-testid="annotation-pin"]').count()) !== 1) fail('annotate-1440: Delete left the deleted pin on the image')
    else log('annotate-1440: Delete removes the annotation from the list and the image')
    if (await page.locator(SEND).isDisabled()) fail('annotate-1440: Send to draft is still disabled after every annotation has a comment')
    else log('annotate-1440: Send to draft enables once every annotation has a comment')

    const items = await collectAnnotations(page)
    if (items.length !== 2 || items[0].kind !== 'image_pin' || items[1].kind !== 'image_box') {
      fail(`annotate-1440: unexpected annotation list ${JSON.stringify(items)}`)
    }
    if (!items.every((item) => /^ann-\d+$/.test(item.id || '') && /^\d{4}-\d{2}-\d{2}T/.test(item.createdAt || ''))) {
      fail(`annotate-1440: annotation ids/createdAt are not well-formed: ${JSON.stringify(items)}`)
    }
    const payloadAnnotations = [
      { id: items[0].id, kind: 'image_pin', target: wantPin, comment: 'Move this card up', createdAt: items[0].createdAt },
      { id: items[1].id, kind: 'image_box', target: wantBox, comment: 'Crop this table', createdAt: items[1].createdAt },
    ]
    const expected = expectedDraft(seeded.annotate.manifest, seeded.annotate.sha256, payloadAnnotations)
    await shot(page, '1440x900')
    await sendToDraft(page, expected, 'annotate-1440')
    await shot(page, 'draft-1440x900')
    requests.stop()
    if (!(await noHorizontalOverflow(page))) fail('annotate-1440: horizontal overflow')
    await ctx.close()
  }
}

// ---- 3. Markdown: select text, highlight with source offsets, comment, exact draft, no POST ----
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  const seeded = await resetAndSeed()
  await openGallery(page)
  await openAnnotatable(page, PRICING_TITLE)
  await page
    .waitForFunction(
      () => (document.querySelector('[data-testid="artifact-viewer-text"]')?.textContent || '').includes('One price per product.'),
      null,
      { timeout: 8000 },
    )
    .catch(() => fail('annotate-text: the pricing spec text did not load'))
  await page.waitForTimeout(800)
  const requests = recordRequests(page)
  await openAnnotate(page)
  await page.locator(TEXT_STAGE).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-text: no text annotation surface'))

  const source = ARTIFACT_FIXTURE_MD.toString()
  const quote = 'One price per product.'
  const startOffset = source.indexOf(quote)
  const endOffset = startOffset + quote.length
  if (startOffset < 0) fail('annotate-text: the quote is missing from the source fixture')

  await assertToggleSettled(page, 'annotate-text')
  await selectTextQuote(page, quote, 'annotate-text')
  const mark = page.locator('[data-testid="artifact-viewer-md-highlight"]').first()
  await mark.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-text: selecting text and releasing added no md_highlight'))
  if ((await mark.count()) > 0) {
    const highlighted = await mark.evaluate((el) => ({
      text: el.textContent || '',
      start: Number(el.getAttribute('data-start-offset')),
      end: Number(el.getAttribute('data-end-offset')),
    }))
    if (highlighted.text !== quote || highlighted.start !== startOffset || highlighted.end !== endOffset) {
      fail(`annotate-text: highlight is ${JSON.stringify(highlighted)}, expected ${JSON.stringify({ text: quote, start: startOffset, end: endOffset })}`)
    } else {
      log(`annotate-text: the selection became an md_highlight at source offsets ${startOffset}–${endOffset} with the exact quote`)
    }
  }
  await page
    .waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'annotation-comment-input', null, { timeout: 3000 })
    .then(() => log('annotate-text: the highlight opens and focuses its comment field'))
    .catch(() => fail('annotate-text: the highlight did not focus a comment field'))
  await fillComment(page, 0, 'Clarify the rounding rule')
  if (await page.locator(SEND).isDisabled()) fail('annotate-text: Send to draft is disabled after the highlight has a comment')
  const items = await collectAnnotations(page)
  if (items.length !== 1 || items[0].kind !== 'md_highlight') {
    fail(`annotate-text: unexpected annotation list ${JSON.stringify(items)}`)
  }
  const payloadAnnotations = [
    {
      id: items[0].id,
      kind: 'md_highlight',
      target: { startOffset, endOffset, quote },
      comment: 'Clarify the rounding rule',
      createdAt: items[0].createdAt,
    },
  ]
  const expected = expectedDraft(seeded.pricing.manifest, seeded.pricing.sha256, payloadAnnotations)
  // Before Send to draft: the rendered <mark> and its comment card are visible.
  if ((await page.locator('[data-testid="annotation-item"] [data-testid="annotation-comment-input"]').inputValue().catch(() => '')) !== 'Clarify the rounding rule') {
    fail('annotate-text: the comment card does not hold the highlight comment before the shot')
  }
  await assertFullyOnScreen(page, '[data-testid="artifact-viewer-md-highlight"]', 'annotate-text')
  await assertFullyOnScreen(page, '[data-testid="annotation-item"] [data-testid="annotation-comment-input"]', 'annotate-text')
  await shot(page, 'text-1440x900')
  await sendToDraft(page, expected, 'annotate-text')
  requests.stop()
  await ctx.close()
}

// ---- 4. Keyboard image annotations + 3440x1440 dpr 1 PNG ----
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 }, 1)
  await resetAndSeed()
  await openGallery(page)
  await openAnnotatable(page, ANNOTATE_TITLE)
  await openAnnotate(page)
  const geom = await waitForAnnotatorImage(page)
  if (geom) {
    const stage = page.locator(IMAGE_STAGE)
    await stage.focus()
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.locator('[data-testid="annotation-pin"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-3440: Enter on the image surface added no keyboard pin'))
    const pin = await page.locator('[data-testid="annotation-pin"]').first().evaluate((el) => ({
      x: Number(el.getAttribute('data-x')),
      y: Number(el.getAttribute('data-y')),
    }))
    if (pin.x !== 0.52 || pin.y !== 0.51) fail(`annotate-3440: keyboard cursor pin is (${pin.x}, ${pin.y}), expected (0.52, 0.51)`)
    else log('annotate-3440: arrow keys move the keyboard cursor and Enter pins (0.52, 0.51)')
    await fillComment(page, 0, 'Keyboard pin')
    await stage.focus()
    await page.keyboard.press('b')
    await page.locator('[data-testid="annotation-box"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-3440: B on the image surface added no keyboard box'))
    const box = (await page.locator('[data-testid="annotation-box"]').count()) > 0
      ? await page.locator('[data-testid="annotation-box"]').first().evaluate((el) => ({
          x: Number(el.getAttribute('data-x')),
          y: Number(el.getAttribute('data-y')),
          w: Number(el.getAttribute('data-w')),
          h: Number(el.getAttribute('data-h')),
        }))
      : null
    if (!box || box.x !== 0.42 || box.y !== 0.41 || box.w !== 0.2 || box.h !== 0.2) {
      fail(`annotate-3440: keyboard box is ${JSON.stringify(box)}, expected {x:0.42,y:0.41,w:0.2,h:0.2}`)
    } else {
      log('annotate-3440: B adds a 0.2x0.2 keyboard box around the cursor')
    }
    await fillComment(page, 1, 'Keyboard box')
    if (!(await noHorizontalOverflow(page))) fail('annotate-3440: horizontal overflow')
    else log('annotate-3440: no horizontal overflow')
    await shot(page, '3440x1440')
  }
  await ctx.close()
}

// ---- 5. Phone 390x844: image + text annotate, header fits, no overflow, PNG ----
{
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await resetAndSeed()
  await openGallery(page)
  await openAnnotatable(page, ANNOTATE_TITLE)
  await openAnnotate(page)
  const geom = await waitForAnnotatorImage(page)
  if (geom) {
    const fitted = geom.fitted
    const pinAt = { x: Math.round(fitted.left + fitted.width * 0.25), y: Math.round(fitted.top + fitted.height * 0.25) }
    await page.mouse.click(pinAt.x, pinAt.y)
    await page.locator('[data-testid="annotation-pin"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-390: the phone tap added no pin'))
    await fillComment(page, 0, 'Phone pin')
    const dragStart = { x: Math.round(fitted.left + fitted.width * 0.5), y: Math.round(fitted.top + fitted.height * 0.5) }
    const dragEnd = { x: Math.round(fitted.left + fitted.width * 0.75), y: Math.round(fitted.top + fitted.height * 0.75) }
    await page.mouse.move(dragStart.x, dragStart.y)
    await page.mouse.down()
    await page.mouse.move(dragEnd.x, dragEnd.y, { steps: 8 })
    await page.mouse.up()
    await page.locator('[data-testid="annotation-box"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-390: the phone drag added no box'))
    await fillComment(page, 1, 'Phone box')
    if ((await page.locator(SEND).isDisabled())) fail('annotate-390: Send to draft is disabled with commented annotations')
    // The panel grew with the annotations; re-measure after both the pin and the box.
    await page.waitForTimeout(250)
    const settled = await assertOverlayAligned(page, 'annotate-390')
    if (settled) {
      const pinBox = await page.locator('[data-testid="annotation-pin"]').first().evaluate((el) => {
        const r = el.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })
      const expectedPinCenter = {
        x: settled.fitted.left + 0.25 * settled.fitted.width,
        y: settled.fitted.top + 0.25 * settled.fitted.height,
      }
      if (Math.abs(pinBox.x - expectedPinCenter.x) > 3 || Math.abs(pinBox.y - expectedPinCenter.y) > 3) {
        fail(`annotate-390: the pin sits at (${pinBox.x.toFixed(1)}, ${pinBox.y.toFixed(1)}), expected its normalized point on the rendered image (${expectedPinCenter.x.toFixed(1)}, ${expectedPinCenter.y.toFixed(1)})`)
      } else {
        log('annotate-390: the pin still sits on its normalized point on the rendered image')
      }
    }
    if (!(await noHorizontalOverflow(page))) fail('annotate-390: horizontal overflow on image annotate')
    else log('annotate-390: the phone image annotate surface has no horizontal overflow')
    // Header controls stay in one row, inside the bar, not overlapping.
    const fit = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="artifact-viewer"] header')
      if (!bar) return null
      const r = bar.getBoundingClientRect()
      const boxes = [...bar.querySelectorAll('button, h2')]
        .filter((el) => el.getClientRects().length > 0)
        .map((el) => {
          const b = el.getBoundingClientRect()
          return { id: el.getAttribute('data-testid') || el.tagName.toLowerCase(), x: b.x, right: b.right, top: b.top, bottom: b.bottom }
        })
      const overlaps = []
      for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
          const a = boxes[i]
          const b = boxes[j]
          if (a.x < b.right - 0.5 && b.x < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) overlaps.push(`${a.id}/${b.id}`)
        }
      }
      return {
        inside: boxes.every((b) => b.x >= r.x - 0.5 && b.right <= r.right + 0.5),
        overlaps,
        oneRow: r.height <= Math.max(...boxes.map((b) => b.bottom - b.top)) + 5,
        titleWidth: (() => {
          const h = boxes.find((b) => b.id === 'h2')
          return h ? h.right - h.x : 0
        })(),
      }
    })
    if (!fit || !fit.inside || fit.overlaps.length || !fit.oneRow || fit.titleWidth < 40) {
      fail(`annotate-390: viewer header does not fit one row: ${JSON.stringify(fit)}`)
    } else {
      log('annotate-390: the viewer header holds one row, controls inside and clear of each other')
    }
    await shot(page, '390x844')
  }
  // Back to the list, then the Markdown surface on the phone.
  await page.locator('[data-testid="artifact-viewer-back"]').click()
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 5000 })
  await openAnnotatable(page, PRICING_TITLE)
  await openAnnotate(page)
  await page
    .waitForFunction(
      () => (document.querySelector('[data-testid="artifact-viewer-text"]')?.textContent || '').includes('One price per product.'),
      null,
      { timeout: 8000 },
    )
    .catch(() => fail('annotate-390: the pricing spec text did not load on the phone'))
  if ((await page.locator('[data-testid="annotations-highlight-selection"]').count()) !== 1) fail('annotate-390: no Highlight selection control on the phone')
  await assertToggleSettled(page, 'annotate-390-text')
  const phoneSource = ARTIFACT_FIXTURE_MD.toString()
  const phoneQuote = 'One price per product.'
  const phoneStart = phoneSource.indexOf(phoneQuote)
  const phoneEnd = phoneStart + phoneQuote.length
  await selectTextQuote(page, phoneQuote, 'annotate-390-text')
  const phoneMark = page.locator('[data-testid="artifact-viewer-md-highlight"]').first()
  await phoneMark.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('annotate-390: selecting text on the phone added no md_highlight'))
  if ((await phoneMark.count()) > 0) {
    const highlighted = await phoneMark.evaluate((el) => ({
      text: el.textContent || '',
      start: Number(el.getAttribute('data-start-offset')),
      end: Number(el.getAttribute('data-end-offset')),
    }))
    if (highlighted.text !== phoneQuote || highlighted.start !== phoneStart || highlighted.end !== phoneEnd) {
      fail(`annotate-390: phone highlight is ${JSON.stringify(highlighted)}, expected offsets ${phoneStart}–${phoneEnd}`)
    } else {
      log(`annotate-390: the phone selection renders a <mark> at source offsets ${phoneStart}–${phoneEnd}`)
    }
  }
  await page
    .waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'annotation-comment-input', null, { timeout: 3000 })
    .catch(() => fail('annotate-390: the phone highlight did not focus its comment field'))
  await fillComment(page, 0, 'Phone review note')
  const phoneCard = await page.locator('[data-testid="annotation-item"] [data-testid="annotation-comment-input"]').first().inputValue().catch(() => '')
  if (phoneCard !== 'Phone review note') fail('annotate-390: the highlight comment card does not hold the phone comment')
  if (!(await noHorizontalOverflow(page))) fail('annotate-390: horizontal overflow on text annotate')
  else log('annotate-390: the phone text annotate surface has no horizontal overflow')
  // The phone PNG shows both the rendered <mark> in the Markdown and its comment card.
  await assertFullyOnScreen(page, '[data-testid="artifact-viewer-md-highlight"]', 'annotate-390-text')
  await assertFullyOnScreen(page, '[data-testid="annotation-item"] [data-testid="annotation-comment-input"]', 'annotate-390-text')
  await shot(page, 'text-390x844')
  await ctx.close()
}

// ---- 6. HTML: shim toggle, strict source/shape validation, element pick, exact draft, no POST ----
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 2)
  const seeded = await resetAndSeed()
  await openGallery(page)
  await openAnnotatable(page, HTML_ANNOTATE_TITLE)
  await page.locator(FRAME).waitFor({ state: 'visible', timeout: 8000 })
  await page.frameLocator(FRAME).locator('#pay').waitFor({ state: 'visible', timeout: 8000 })
  const frameFacts = await page.evaluate(() => {
    const f = document.querySelector('[data-testid="sandboxed-artifact-frame"] iframe')
    return { sandbox: f?.getAttribute('sandbox') ?? null, srcdoc: f?.getAttribute('srcdoc') ?? '', hasSrc: Boolean(f?.hasAttribute('src')) }
  })
  if (frameFacts.sandbox !== 'allow-scripts') fail(`html-1440: frame sandbox is "${frameFacts.sandbox}", expected allow-scripts alone`)
  else if (frameFacts.hasSrc) fail('html-1440: HTML artifact frame has a fetchable src')
  else if (!(frameFacts.srcdoc.indexOf('Content-Security-Policy') >= 0 && frameFacts.srcdoc.indexOf('Content-Security-Policy') < frameFacts.srcdoc.indexOf('data-amaryl-annotate-shim') && frameFacts.srcdoc.indexOf('data-amaryl-annotate-shim') < frameFacts.srcdoc.indexOf('<title>Annotate panel</title>'))) {
    fail('html-1440: the shim is not after the CSP and before the artifact markup')
  } else {
    log('html-1440: the prototype is sandbox="allow-scripts", srcDoc only, with the shim after the CSP and before the artifact')
  }
  await openAnnotate(page)
  await page.locator(HTML_STAGE).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('html-1440: Annotate did not mount the HTML annotation surface'))
  await page.frameLocator(FRAME).locator('#pay').waitFor({ state: 'visible', timeout: 8000 })
  await page.waitForTimeout(300)
  if ((await annotationCount(page)) !== 0) fail('html-1440: an annotation exists before any pick')

  // The status strip above the frame says what Annotate did to the prototype's clicks.
  const statusStrip = page.locator('[data-testid="artifact-annotate-html-status"]')
  const stripVisible = await statusStrip.isVisible().catch(() => false)
  const stripText = stripVisible ? (await statusStrip.innerText()).replace(/\s+/g, ' ').trim() : null
  const stripBox = stripVisible ? await statusStrip.boundingBox() : null
  const frameBoxBefore = await page.locator(FRAME).boundingBox()
  if (!stripVisible || stripText !== HTML_STATUS_TEXT) {
    fail(`html-1440: HTML annotate status strip is ${JSON.stringify(stripText)}, expected ${JSON.stringify(HTML_STATUS_TEXT)}`)
  } else if (!stripBox || !frameBoxBefore || stripBox.y + stripBox.height > frameBoxBefore.y + 1) {
    fail(`html-1440: the status strip is not above the frame (${JSON.stringify(stripBox)} vs ${JSON.stringify(frameBoxBefore)})`)
  } else {
    log('html-1440: the compact status strip above the frame says clicks are paused')
  }

  // Forged messages: top window, a second iframe, and bad shapes from the real frame.
  await page.evaluate(() =>
    window.postMessage(
      { type: 'amaryl-annotate-pick', selector: '#forged-top', outerText: 'Forged top', box: { x: 0, y: 0, w: 0.5, h: 0.5 } },
      '*',
    ),
  )
  await page.waitForTimeout(200)
  if ((await annotationCount(page)) !== 0) fail('html-1440: a forged postMessage from window.top created an annotation')
  await forgeFromSecondIframe(page)
  await page.waitForTimeout(200)
  if ((await annotationCount(page)) !== 0) fail('html-1440: a forged postMessage from a second iframe created an annotation')
  const frame = await artifactFrame(page)
  if (frame) {
    const badPayloads = [
      { type: 'amaryl-annotate-pick', selector: '#forged-extra', outerText: 'x', box: { x: 0, y: 0, w: 0.2, h: 0.2 }, extra: true },
      { type: 'amaryl-annotate-pick', selector: '#forged-range', outerText: 'x', box: { x: 1.2, y: 0, w: 0.2, h: 0.2 } },
      { type: 'amaryl-annotate-pick', selector: '#forged-long', outerText: 'x'.repeat(201), box: { x: 0, y: 0, w: 0.2, h: 0.2 } },
      { type: 'amaryl-annotate-pick', selector: '<script>alert(1)</script>', outerText: 'x', box: { x: 0, y: 0, w: 0.2, h: 0.2 } },
      { type: 'amaryl-annotate-pick', selector: '#forged-nan', outerText: 'x', box: { x: Number.NaN, y: 0, w: 0.2, h: 0.2 } },
    ]
    for (const payload of badPayloads) {
      await frame.evaluate((p) => parent.postMessage(p, '*'), payload)
    }
  }
  await page.waitForTimeout(300)
  if ((await annotationCount(page)) !== 0) {
    fail('html-1440: a bad-shape postMessage from the frame itself created an annotation')
  } else {
    log('html-1440: forged messages (window.top, a second iframe, bad shapes from the frame) created no annotation')
  }

  // Hover outline: dual-contrast on light and dark prototypes, with a crosshair cursor.
  if (frame) {
    await assertDualContrastHover(page, frame, '#pay', 'html-1440')
    await assertDualContrastHover(page, frame, '#dark-action', 'html-1440')
  }

  // Focus cannot move into inputs, and submit is swallowed in the capture phase.
  if (frame) {
    const focusAttempt = await frame.evaluate(() => {
      const input = document.querySelector('#note-input')
      if (!input) return null
      input.focus()
      return {
        activeId: document.activeElement && document.activeElement.id,
        activeTag: document.activeElement && document.activeElement.tagName,
      }
    })
    if (!focusAttempt || focusAttempt.activeId === 'note-input') {
      fail(`html-1440: focus moved into an input while Annotate was on (${JSON.stringify(focusAttempt)})`)
    } else {
      log('html-1440: focus does not move into an input while Annotate is on')
    }
    const submitState = await frame.evaluate(() => {
      const form = document.querySelector('#note-form')
      if (!form) return null
      const event = new Event('submit', { bubbles: true, cancelable: true })
      const notCanceled = form.dispatchEvent(event)
      return {
        defaultPrevented: event.defaultPrevented,
        notCanceled,
        submitted: document.body.dataset.submitted ?? null,
        leaked: document.body.dataset.leaked ?? null,
      }
    })
    if (
      !submitState ||
      !submitState.defaultPrevented ||
      submitState.notCanceled ||
      submitState.submitted !== null ||
      /\bsubmit\b/.test(submitState.leaked || '')
    ) {
      fail(`html-1440: a capture-phase submit was not swallowed (${JSON.stringify(submitState)})`)
    } else {
      log('html-1440: the shim swallows submit in the capture phase before the artifact handler')
    }
  }

  // A click on an input is swallowed too, does not focus it, and still picks it.
  if (frame) {
    await page.frameLocator(FRAME).locator('#note-input').click()
    await page
      .locator('[data-testid="annotation-item"]')
      .first()
      .waitFor({ state: 'visible', timeout: 5000 })
      .catch(() => fail('html-1440: clicking the input added no html_element annotation'))
    const inputFocus = await frame.evaluate(() => ({
      activeId: document.activeElement && document.activeElement.id,
      leaked: document.body.dataset.leaked ?? null,
      focusin: document.body.dataset.focusin ?? null,
      focusleaked: document.body.dataset.focusleaked ?? null,
    }))
    if (inputFocus.activeId === 'note-input') {
      fail(`html-1440: clicking an input moved focus into it while Annotate was on (${JSON.stringify(inputFocus)})`)
    } else if (inputFocus.leaked !== null) {
      fail(`html-1440: pointer/mouse events reached the artifact handler (${JSON.stringify(inputFocus.leaked)})`)
    } else if (inputFocus.focusin !== null || inputFocus.focusleaked !== null) {
      fail(`html-1440: focus events reached the artifact handler (${JSON.stringify(inputFocus)})`)
    } else {
      log('html-1440: clicking an input is swallowed, does not focus it, and still picks the element')
    }
    // Remove the temporary input pick so the draft assertion below has exactly one #pay annotation.
    await page
      .locator('[data-testid="annotation-delete"]')
      .first()
      .click()
      .catch(() => fail('html-1440: could not delete the temporary input annotation'))
    await page
      .waitForFunction(() => document.querySelectorAll('[data-testid="annotation-item"]').length === 0, null, { timeout: 3000 })
      .catch(() => fail('html-1440: deleting the temporary input annotation did not empty the list'))
  }

  // A real click on the prototype's button becomes an html_element annotation.
  const measured = await measureHtmlElement(page, '#pay')
  if (!measured) {
    fail('html-1440: could not measure the prototype button for the expected draft')
  } else {
    if (measured.outerText !== 'Pay now') fail(`html-1440: fixture button outerText is ${JSON.stringify(measured.outerText)}`)
    await page.frameLocator(FRAME).locator('#pay').click()
    await page.locator('[data-testid="annotation-item"]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('html-1440: clicking an element added no html_element annotation'))
    await page
      .waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'annotation-comment-input', null, { timeout: 3000 })
      .then(() => log('html-1440: the element pick opens and focuses its comment field'))
      .catch(() => fail('html-1440: the element pick did not focus a comment field'))
    const swallowed = await frame.evaluate(() => ({
      paid: document.body.dataset.paid ?? null,
      leaked: document.body.dataset.leaked ?? null,
    }))
    if (swallowed.paid === 'yes') fail('html-1440: the shim did not swallow the artifact click handler')
    else if (swallowed.leaked !== null) {
      fail(`html-1440: pointer/mouse events reached the artifact handler (${JSON.stringify(swallowed.leaked)})`)
    } else log('html-1440: pointerdown, mousedown, mouseup and click are swallowed before artifact handlers')
    const items = await collectAnnotations(page)
    if (items.length !== 1 || items[0].kind !== 'html_element') {
      fail(`html-1440: unexpected annotation list ${JSON.stringify(items)}`)
    } else if ((await page.locator('[data-testid="annotation-summary"]').first().innerText().catch(() => '')) !== 'html_element #pay') {
      fail('html-1440: the annotation summary is not html_element #pay')
    } else {
      log('html-1440: the click became an html_element annotation anchored at #pay')
    }
    await fillComment(page, 0, 'Make this the primary action')
    if (await page.locator(SEND).isDisabled()) fail('html-1440: Send to draft is disabled after the element has a comment')
    else log('html-1440: Send to draft enables once the element annotation has a comment')
    const payloadAnnotations = [
      {
        id: items[0].id,
        kind: 'html_element',
        target: { selector: '#pay', outerText: measured.outerText, box: measured.box },
        comment: 'Make this the primary action',
        createdAt: items[0].createdAt,
      },
    ]
    const expected = expectedDraft(seeded.html.manifest, seeded.html.sha256, payloadAnnotations)
    await shot(page, 'html-1440x900')
    await sendToDraft(page, expected, 'html-1440')
    await shot(page, 'draft-html-1440x900')
    if (!(await noHorizontalOverflow(page))) fail('html-1440: horizontal overflow')
    else log('html-1440: no horizontal overflow')
  }
  await ctx.close()
}

// ---- 7. HTML annotate at 3440x1440 (dpr 1): deep selector trimmed, pick, comment, PNG ----
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 }, 1)
  await resetAndSeed()
  await openGallery(page)
  await openAnnotatable(page, HTML_ANNOTATE_TITLE)
  await openAnnotate(page)
  await page.locator(HTML_STAGE).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('html-3440: no HTML annotation surface'))
  await page.frameLocator(FRAME).locator('.deep-target').waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('html-3440: the prototype did not load'))
  await page.waitForTimeout(300)
  await page.frameLocator(FRAME).locator('.deep-target').click()
  await page.locator('[data-testid="annotation-item"]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('html-3440: clicking the deep element added no html_element annotation'))
  const deepSummary = await page.locator('[data-testid="annotation-summary"]').first().innerText().catch(() => '')
  const deepSelector = deepSummary.replace(/^html_element\s+/, '')
  if (deepSelector.length === 0 || deepSelector.length > 200) {
    fail(`html-3440: deep selector is ${deepSelector.length} chars (${JSON.stringify(deepSelector)}), expected at most 200`)
  } else if (!deepSelector.endsWith('span.deep-target')) {
    fail(`html-3440: deep selector ${JSON.stringify(deepSelector)} does not end at the picked span.deep-target`)
  } else if (/^body(?: >|$)/.test(deepSelector) || deepSelector.split(' > ').length >= 14) {
    fail(`html-3440: deep selector ${JSON.stringify(deepSelector)} did not trim leading ancestor segments`)
  } else {
    log(`html-3440: the deep element pick trims leading ancestors to ${deepSelector.length} chars (${deepSelector})`)
  }
  if ((await annotationCount(page)) > 0) await fillComment(page, 0, 'Mention the shipping cost')
  if (!(await noHorizontalOverflow(page))) fail('html-3440: horizontal overflow')
  else log('html-3440: no horizontal overflow')
  await shot(page, 'html-3440x1440')
  await ctx.close()
}

// ---- 8. Phone 390x844: HTML element annotate, stable frame, exact box, PNG ----
{
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await resetAndSeed()
  await openGallery(page)
  await openAnnotatable(page, HTML_ANNOTATE_TITLE)
  await openAnnotate(page)
  await page.locator(HTML_STAGE).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('html-390: no HTML annotation surface'))
  await page.frameLocator(FRAME).locator('#heading').waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('html-390: the prototype did not load on the phone'))
  await page.waitForTimeout(300)
  const frameBefore = await page.locator(FRAME).boundingBox()
  await page.frameLocator(FRAME).locator('#heading').click()
  await page.locator('[data-testid="annotation-item"]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('html-390: tapping the heading added no html_element annotation'))
  if ((await annotationCount(page)) > 0) await fillComment(page, 0, 'Phone element note')
  await page.waitForTimeout(300)
  const frameAfter = await page.locator(FRAME).boundingBox()
  if (!frameBefore || !frameAfter || Math.abs(frameAfter.height - frameBefore.height) > 1) {
    fail(`html-390: the frame height changed after the panel grew (${JSON.stringify(frameBefore)} -> ${JSON.stringify(frameAfter)})`)
  } else {
    log(`html-390: the phone stage/panel split holds the frame height at ${Math.round(frameAfter.height)}px as the panel fills`)
  }
  const headingFrame = await artifactFrame(page, '#heading')
  const alignment = await page.evaluate(() => {
    const box = document.querySelector('[data-testid="annotation-html-box"]')
    const iframe = document.querySelector('[data-testid="sandboxed-artifact-frame"] iframe')
    if (!box || !iframe) return null
    const b = box.getBoundingClientRect()
    const f = iframe.getBoundingClientRect()
    return {
      box: { left: b.left, top: b.top, width: b.width, height: b.height },
      frame: { left: f.left, top: f.top, width: f.width, height: f.height },
    }
  })
  const headingLive = headingFrame
    ? await headingFrame.evaluate(() => {
        const el = document.querySelector('#heading')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, top: r.top, width: r.width, height: r.height }
      })
    : null
  if (!alignment || !headingLive) {
    fail('html-390: could not measure the painted box and the live #heading after the panel settled')
  } else {
    const expected = {
      left: alignment.frame.left + headingLive.left,
      top: alignment.frame.top + headingLive.top,
      width: headingLive.width,
      height: headingLive.height,
    }
    const drift = Math.max(
      Math.abs(alignment.box.left - expected.left),
      Math.abs(alignment.box.top - expected.top),
      Math.abs(alignment.box.width - expected.width),
      Math.abs(alignment.box.height - expected.height),
    )
    if (drift > 2) {
      fail(`html-390: the painted html_element box drifted from #heading by ${drift.toFixed(1)}px (box ${JSON.stringify(alignment.box)}, expected ${JSON.stringify(expected)})`)
    } else {
      log(`html-390: the painted html_element box still matches #heading within ${drift.toFixed(1)}px after the panel settles`)
    }
  }
  if (!(await noHorizontalOverflow(page))) fail('html-390: horizontal overflow')
  else log('html-390: the phone HTML annotate surface has no horizontal overflow')
  await shot(page, 'html-390x844')
  await ctx.close()
}

await browser.close()

// Leave the shared fixture server as the other gallery specs expect it.
await fetch(`${BASE}/__fixture/reset`, { method: 'POST' }).catch(() => {})

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nartifacts annotate e2e: all gates passed')
