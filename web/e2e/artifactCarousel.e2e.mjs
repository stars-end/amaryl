/**
 * Binding behavioural gate for the artifact carousel (the gallery viewer's Full screen)
 * and Pick.
 *
 *   node e2e/artifactCarousel.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. the carousel is the whole window, over the gallery, showing the artifact the
 *     viewer had open; ArrowRight / ArrowLeft step to the next / previous artifact and
 *     wrap at both ends; the position says "2 / 3";
 *   2. Escape closes the carousel and hands focus back to the Full screen button that
 *     opened it; the artifact stepped to is the one selected in the gallery;
 *   3. the sandboxed iframe has an opaque origin: its document cannot be read from the
 *     host, its script cannot touch the host, and it is `sandbox="allow-scripts"` with
 *     a srcDoc and no src. A click on the prototype lands on a shield first, so the
 *     frame never takes the keyboard; and the shield never eats a click in silence: an
 *     "Interact" button sits in the header beside Pick and the shield itself carries a
 *     visible pill saying what it is. Either one lowers the shield for the founder to use
 *     the prototype (its script runs in the frame and the host learns nothing), and Done
 *     brings the arrow keys and Esc back;
 *   4. the carousel makes zero network requests beyond `/api/artifacts`: every request
 *     while it is open, stepped and closed is same-origin and under `/api/artifacts`;
 *   5. Pick fills the composer of the session that owns the artifact, and no POST ever
 *     leaves the page: nothing is sent until the founder presses Send. The drafted
 *     composer is screenshotted, draft in place and Send not pressed;
 *   6. PNGs at 3440x1440 (dpr 1), 1440x900 (dpr 2) and 390x844 into SHOTS_DIR; on the
 *     phone the header holds its row with nothing crowded out.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs), which seeds the
 * gallery with made-up repositories and artifacts only: no real session, path or host.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'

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
const CAROUSEL = '[data-testid="artifact-carousel"]'
const FRAME = CAROUSEL + ' [data-testid="sandboxed-artifact-frame"] iframe'
const EXPAND = '[data-testid="artifact-viewer-expand"]'
const PICK = '[data-testid="artifact-carousel-pick"]'
const SHIELD = CAROUSEL + ' [data-testid="artifact-frame-shield"]'
const INTERACT = CAROUSEL + ' [data-testid="artifact-carousel-interact"]'
const SHIELD_PILL = CAROUSEL + ' [data-testid="artifact-frame-shield"] [data-testid="artifact-frame-shield-pill"]'
const INTERACTING = CAROUSEL + ' [data-testid="artifact-carousel-interacting"]'
const DONE = CAROUSEL + ' [data-testid="artifact-carousel-done"]'
const POSITION = '[data-testid="artifact-carousel-position"]'

// The seeded gallery, newest first: what the fixture server ingests at boot.
//   Pricing spec (lumen-park) · Order confirmation screen (lumen-park) · Checkout flow prototype (harbor-lane)
const SEEDED_NEWEST_FIRST = ['Pricing spec', 'Order confirmation screen', 'Checkout flow prototype']

async function newPage(viewport, deviceScaleFactor = 1) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

/**
 * The page's own background traffic on the gallery route, with no carousel open: every
 * endpoint it polls. It polls on several periods (15s for the review targets, 30s for the
 * scopes), so the baseline listens for a little longer than the slowest one.
 */
const BASELINE_MS = 32_000
async function backgroundPaths(page) {
  await page.goto(`${BASE}/#/artifacts`)
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 })
  const paths = new Set()
  const onRequest = (req) => paths.add(new URL(req.url()).pathname)
  page.on('request', onRequest)
  await page.waitForTimeout(BASELINE_MS)
  page.off('request', onRequest)
  return paths
}

/** Every request the page makes from here on, with its method. Cleared per gate. */
function recordRequests(page) {
  const seen = []
  const onRequest = (req) => seen.push({ method: req.method(), url: req.url() })
  page.on('request', onRequest)
  return { seen, stop: () => page.off('request', onRequest) }
}

/**
 * The composer after a Pick, read so a PNG of it can be trusted to show "drafted, not
 * sent": the draft is in the box and the whole of it is painted (not scrolled out), a
 * Send control is on screen and enabled (so sending is still the founder's to do), and the
 * draft has not been posted into the transcript as a message.
 */
const draftedNotSent = (page, draft) =>
  page.evaluate(
    ({ draft }) => {
      const area = document.activeElement instanceof HTMLTextAreaElement ? document.activeElement : document.querySelector('textarea')
      if (!area) return { area: false }
      const r = area.getBoundingClientRect()
      // The composer's Send: named by its label, its tooltip or its text, any one of them.
      const named = (b) => [b.getAttribute('aria-label'), b.getAttribute('title'), b.textContent.trim()].some((s) => s && /^(send|submit)\b/i.test(s))
      const sends = [...document.querySelectorAll('button')].filter(named)
      const head = draft.slice(0, 40)
      // The draft's text in any leaf of the page other than the composer: that would be
      // a posted message. (A textarea's value is not its textContent, so the box never matches.)
      const elsewhere = [...document.querySelectorAll('body *')]
        .filter((el) => el.children.length === 0 && el !== area && (el.textContent || '').includes(head))
        .map((el) => el.tagName.toLowerCase() + (el.getAttribute('data-testid') ? `[${el.getAttribute('data-testid')}]` : ''))
      return {
        area: true,
        holds: area.value === draft,
        painted: area.scrollTop === 0 && area.scrollHeight <= area.clientHeight + 1,
        composer: { x: r.x, y: r.y, width: r.width, height: r.height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        sendEnabled: sends.some((b) => !b.disabled && b.getClientRects().length > 0),
        elsewhere,
      }
    },
    { draft },
  )

const checkDraftedNotSent = (label, f) => {
  if (!f.area) fail(`${label}: no composer on screen after Pick`)
  else if (!f.holds) fail(`${label}: the composer no longer holds the draft`)
  else if (!f.painted) fail(`${label}: the draft is scrolled out of its box; the PNG would not show it`)
  else {
    const c = f.composer
    if (c.width < 1 || c.height < 1) fail(`${label}: the composer has no box (${JSON.stringify(c)})`)
    else if (c.x < 0 || c.y < 0 || c.x + c.width > f.viewport.width + 1 || c.y + c.height > f.viewport.height + 1) fail(`${label}: the composer is not whole on screen (${JSON.stringify(c)} in ${JSON.stringify(f.viewport)})`)
  }
  if (!f.sendEnabled) fail(`${label}: no enabled Send control is on screen, so the shot cannot read as "not sent yet"`)
  if (f.elsewhere.length) fail(`${label}: the draft is on the page outside the composer, as if posted (${f.elsewhere.slice(0, 3).join(', ')})`)
  if (f.area && f.holds && f.painted && f.sendEnabled && !f.elsewhere.length) {
    const c = f.composer
    log(`${label}: drafted and not sent: the whole draft is in the composer (${Math.round(c.width)}x${Math.round(c.height)}), Send is enabled and unpressed, nothing posted`)
  }
}

/**
 * The composer's value once it holds one, or '' if it never does: the box is visible
 * before the queued draft lands in it, so reading it the moment it appears can read ''
 * on a slow runner. An empty answer is still a failure, in the caller's own words.
 */
const draftedValue = async (composer) => {
  await composer.page().waitForFunction((el) => el.value !== '', await composer.elementHandle(), { timeout: 5000 }).catch(() => {})
  return composer.inputValue().catch(() => '')
}

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `artifacts-carousel-${name}.png`) }) : Promise.resolve())

/**
 * How opaque a CSS colour paints, whatever syntax it was written in: paint it on a pixel
 * and read the alpha. (A regex on the string would miss `oklab(... / 0.9)`, which is how
 * the browser reports a 90% ground.) Defined inside each `evaluate`: Playwright takes a
 * function, and nothing beside it.
 */
const paintOf = (locator) =>
  locator.evaluate((el) => {
    const alphaOf = (color) => {
      const c = document.createElement('canvas')
      c.width = c.height = 1
      const g = c.getContext('2d')
      g.fillStyle = color
      g.fillRect(0, 0, 1, 1)
      return g.getImageData(0, 0, 1, 1).data[3]
    }
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    // What a click at the centre lands on: the control, something inside it (an icon), or
    // its own ancestor, which is where a display-only pill inside a button hands its click.
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return {
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      inside: r.x >= 0 && r.y >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5,
      ink: s.visibility !== 'hidden' && s.opacity !== '0' && alphaOf(s.color) > 127,
      onTop: hit !== null && (el === hit || el.contains(hit) || hit.contains(el)),
      landedOn: hit ? `${hit.tagName.toLowerCase()}${hit.getAttribute('data-testid') ? `[${hit.getAttribute('data-testid')}]` : ''}` : 'nothing',
    }
  })

/**
 * A control's own paint, as alphas 0..255: its ground, its border and its ink, and whether
 * any of its box shadows is a real one. Tailwind lists its empty shadow slots first, so
 * the question is whether any layer is more than "transparent, nothing".
 */
const paintOfFill = (locator) =>
  locator.evaluate((el) => {
    const alphaOf = (color) => {
      const c = document.createElement('canvas')
      c.width = c.height = 1
      const g = c.getContext('2d')
      g.fillStyle = color
      g.fillRect(0, 0, 1, 1)
      return g.getImageData(0, 0, 1, 1).data[3]
    }
    const c = getComputedStyle(el)
    // One shadow layer is its colour and four lengths ("0px 8px 24px 0px"), in either order;
    // it is empty when every length is 0 or the colour is clear. (Tailwind lists its empty
    // slots first, so "any" is the question.)
    const realShadow = c.boxShadow
      .split(/,(?![^(]*\))/)
      .map((l) => l.trim())
      .filter(Boolean)
      .some((layer) => {
        const lengths = [...layer.matchAll(/(-?[\d.]+)px/g)].map((m) => parseFloat(m[1]))
        const color = layer.replace(/-?[\d.]+px/g, '').trim()
        return lengths.some((v) => v !== 0) && alphaOf(color) > 0
      })
    return {
      ground: alphaOf(c.backgroundColor),
      groundText: c.backgroundColor,
      border: c.borderTopWidth,
      borderInk: alphaOf(c.borderTopColor),
      ink: alphaOf(c.color),
      shadow: realShadow,
      shadowText: c.boxShadow,
    }
  })

const visibleControl = (label, name, p) => {
  if (p.width < 1 || p.height < 1) fail(`${label}: the ${name} has no box`)
  else if (!p.inside) fail(`${label}: the ${name} is outside the window (${JSON.stringify(p)})`)
  else if (!p.ink) fail(`${label}: the ${name} is painted with no ink (${JSON.stringify(p)})`)
  else if (!p.onTop) fail(`${label}: something is drawn over the ${name}: a click at its centre lands on ${p.landedOn} (${JSON.stringify(p)})`)
  else log(`${label}: the ${name} is visible (${Math.round(p.width)}x${Math.round(p.height)} at ${Math.round(p.x)},${Math.round(p.y)})`)
}

/** The header's controls, each fully inside the bar and clear of the ones beside it. */
const headerFits = (page) =>
  page.evaluate(() => {
    const bar = document.querySelector('[data-testid="artifact-carousel"] header')
    const r = bar.getBoundingClientRect()
    const kids = [...bar.querySelectorAll('button, span, h2')].filter((el) => el.getClientRects().length > 0)
    const boxes = kids.map((el) => {
      const b = el.getBoundingClientRect()
      return { test: el.getAttribute('data-testid') || el.tagName.toLowerCase(), x: b.x, right: b.right, top: b.top, bottom: b.bottom }
    })
    const overlaps = []
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]
        const b = boxes[j]
        if (a.x < b.right - 0.5 && b.x < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) overlaps.push(`${a.test}/${b.test}`)
      }
    }
    const inside = boxes.every((b) => b.x >= r.x - 0.5 && b.right <= r.right + 0.5 && b.top >= r.y - 0.5 && b.bottom <= r.bottom + 0.5)
    // The title is not squeezed to nothing by the controls beside it.
    const title = boxes.find((b) => b.test === 'h2')
    const titleKept = Boolean(title) && title.right - title.x >= 60
    // One bar, not two: a header that wrapped is taller than its tallest control.
    const tallest = Math.max(...boxes.map((b) => b.bottom - b.top))
    const oneRow = r.height <= tallest + 5
    return { bar: { width: r.width, height: r.height }, boxes, overlaps, inside, titleKept, oneRow }
  })

const checkHeaderFits = async (label, page) => {
  const f = await headerFits(page)
  if (!f.inside) fail(`${label}: a header control spills out of the bar (${JSON.stringify(f.boxes)})`)
  if (f.overlaps.length) fail(`${label}: header controls overlap: ${f.overlaps.join(', ')} (${JSON.stringify(f.boxes)})`)
  if (!f.titleKept) fail(`${label}: the title is squeezed to nothing by the controls (${JSON.stringify(f.boxes)})`)
  if (!f.oneRow) fail(`${label}: the header wrapped onto two rows (${JSON.stringify(f.bar)})`)
  if (f.inside && !f.overlaps.length && f.titleKept && f.oneRow) log(`${label}: the header holds one row (${Math.round(f.bar.width)}x${Math.round(f.bar.height)}), ${f.boxes.length} controls, none overlapping`)
}

/** The shield must be seen before it is understood: the header's Interact, and the pill on the shield. */
async function checkShieldIsAnnounced(label, page) {
  // Pick shares the bar with Interact: it must still be seen whole and take its click.
  if ((await page.locator(PICK).count()) === 1) visibleControl(label, 'Pick button', await paintOf(page.locator(PICK)))
  else fail(`${label}: no Pick button in the carousel header`)
  const interact = page.locator(INTERACT)
  if ((await interact.count()) !== 1) {
    fail(`${label}: no Interact button in the carousel header`)
  } else {
    const text = (await interact.innerText()).trim()
    if (text !== 'Interact') fail(`${label}: the header's Interact button reads "${text}", expected "Interact"`)
    visibleControl(label, 'Interact button', await paintOf(interact))
    // It sits in the header, beside Pick.
    const inHeader = await interact.evaluate((el) => Boolean(el.closest('header')) && Boolean(el.closest('header')?.querySelector('[data-testid="artifact-carousel-pick"]')))
    if (!inHeader) fail(`${label}: the Interact button is not in the header with Pick`)
  }
  if ((await page.locator(SHIELD_PILL).count()) !== 1) {
    fail(`${label}: the shield has no pill on it`)
  } else {
    const pill = page.locator(SHIELD_PILL)
    const text = (await pill.innerText()).replace(/\s+/g, ' ').trim()
    if (!text.includes('Click to interact')) fail(`${label}: the shield's pill reads "${text}", expected it to say "Click to interact"`)
    if (!text.includes('step') || !text.includes('Esc')) fail(`${label}: the shield's pill does not say what the keys do ("${text}")`)
    const p = await paintOf(pill)
    visibleControl(label, 'shield pill', p)
    // Its words are not cut off, and it is its own solid chip, not writing floating on the prototype.
    const fill = await paintOfFill(pill)
    const cut = await pill.evaluate((el) => [...el.querySelectorAll('span')].some((c) => c.scrollWidth > c.clientWidth + 1))
    if (fill.ground < 250) fail(`${label}: the shield's pill has no solid ground of its own (${fill.groundText})`)
    else if (fill.borderInk < 127) fail(`${label}: the shield's pill has no visible border`)
    else if (cut) fail(`${label}: the shield's pill cuts off its own words`)
    else log(`${label}: the shield's pill is a solid chip with a border, its words whole`)
  }
}

/** A ground of its own, a visible border, a real shadow: a button that sits over whatever the artifact paints. */
async function checkRoundStepButtons(label, page) {
  for (const name of ['prev', 'next']) {
    const b = page.locator(`${CAROUSEL} [data-testid="artifact-carousel-${name}"]`)
    if ((await b.count()) !== 1) {
      fail(`${label}: no ${name} button`)
      continue
    }
    const f = await paintOfFill(b)
    const where = `${label}: the ${name} button`
    if (f.ground < 250) fail(`${where} is not solid (${f.groundText}); it must be, to stand out over an artifact`)
    else if (f.border === '0px' || f.borderInk < 127) fail(`${where} has no visible border (${f.border})`)
    else if (!f.shadow) fail(`${where} casts no shadow (${f.shadowText})`)
    else if (f.ink < 127) fail(`${where} has no ink`)
    else log(`${where} is solid, with a ${f.border} border and a shadow`)
  }
}

/** The header's \"repo · age\": shown where there is room (desktop), off on a phone. */
async function checkMetaShown(label, page, shown) {
  const meta = page.locator(`${CAROUSEL} [data-testid="artifact-carousel-meta"]`)
  if ((await meta.count()) !== 1) {
    fail(`${label}: no repo · age in the header`)
    return
  }
  const is = await meta.isVisible()
  if (is !== shown) fail(`${label}: repo · age is ${is ? 'shown' : 'hidden'}, expected ${shown ? 'shown' : 'hidden'}`)
  else log(`${label}: repo · age is ${is ? 'shown' : 'off on the phone'}, as it should be`)
}

async function resetGallery() {
  const res = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!res.ok) fail(`fixture: reset answered ${res.status}`)
}

/** Open the gallery, open the HTML prototype in the viewer, then Full screen. */
async function openCarousel(page, hash = '#/artifacts') {
  await page.goto(`${BASE}/${hash}`)
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(250)
  await openCarouselFromViewer(page)
}

async function openCarouselFromViewer(page) {
  await page.locator(ROW, { hasText: 'Checkout flow prototype' }).click()
  await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 })
  await page.locator(EXPAND).click()
  await page.locator(CAROUSEL).waitFor({ state: 'visible', timeout: 5000 })
}

const carouselId = (page) => page.locator(CAROUSEL).getAttribute('data-id')
const selectedRowId = (page) => page.locator(ROW + '[aria-current="true"]').getAttribute('data-id')
const rowIdFor = async (page, title) => page.locator(ROW, { hasText: title }).getAttribute('data-id')

/** The host's view of the sandboxed frame, and whether it can read the frame's document. */
const frameFacts = (page) =>
  page.evaluate(() => {
    const host = document.querySelector('[data-testid="artifact-carousel"] [data-testid="sandboxed-artifact-frame"] iframe')
    if (!host) return null
    let readable = true
    try {
      // An opaque-origin document throws on access from the host; a same-origin one does not.
      void host.contentDocument.body
    } catch {
      readable = false
    }
    return {
      sandbox: host.getAttribute('sandbox'),
      hasSrc: host.hasAttribute('src'),
      srcDocHasCsp: /http-equiv="content-security-policy"/i.test(host.getAttribute('srcdoc') || ''),
      hostCanRead: readable,
      hostHasPrototypeCopy: document.body.innerText.includes('Three steps: cart, address, payment'),
      frames: document.querySelectorAll('iframe').length,
    }
  })

// ---- 1–4. Desktop 1440x900: open, step, wrap, sandbox, network, close (dpr 2) -------------------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 2)
  await resetGallery()
  const background = await backgroundPaths(page)
  const requests = recordRequests(page)
  await openCarouselFromViewer(page)

  // It is the whole window, over the gallery, on the artifact the viewer had open.
  const box = await page.locator(CAROUSEL).boundingBox()
  if (!box || box.width < 1439 || box.height < 899) fail(`carousel-1440: the carousel is not the whole window (${JSON.stringify(box)})`)
  else log('carousel-1440: the carousel covers the whole window')
  const prototypeId = await rowIdFor(page, 'Checkout flow prototype')
  if ((await carouselId(page)) !== prototypeId) fail('carousel-1440: the carousel did not open on the artifact the viewer had open')
  else log('carousel-1440: the carousel opens on the artifact the viewer had open')

  // The sandboxed frame, and only one.
  await page.locator(FRAME).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('carousel-1440: the sandboxed frame did not render'))
  const facts = await frameFacts(page)
  if (!facts) {
    fail('carousel-1440: no frame for the HTML artifact')
  } else {
    if (facts.sandbox !== 'allow-scripts') fail(`carousel-1440: the frame sandbox is "${facts.sandbox}", expected allow-scripts alone`)
    if (facts.hasSrc) fail('carousel-1440: the frame has a fetchable src; it must be fed by srcDoc')
    if (!facts.srcDocHasCsp) fail('carousel-1440: the srcDoc does not open with its own CSP')
    if (facts.frames !== 1) fail(`carousel-1440: ${facts.frames} frames on the page, expected exactly one`)
    if (facts.hostHasPrototypeCopy) fail('carousel-1440: the prototype\'s text is in the host document; artifact HTML leaked out of the frame')
    if (facts.hostCanRead) fail('carousel-1440: the host could read the sandboxed frame\'s document (expected an opaque origin)')
    else log('carousel-1440: the frame is opaque to the host, sandbox="allow-scripts", srcDoc only, CSP first')
  }
  // The keyboard is the carousel's. A click where the prototype is lands on the shield, not
  // the frame: the frame is opaque, and a keystroke that goes into it never reaches the
  // host again, so the arrows and Esc would be dead after the first click. The shield is
  // a real, named control; the frame itself is out of the tab order.
  if ((await page.locator(SHIELD).count()) !== 1) fail('carousel-1440: the prototype has no shield over it')
  const frameTab = await page.locator(FRAME).getAttribute('tabindex')
  if (frameTab !== '-1') fail(`carousel-1440: the frame is in the tab order (tabindex=${JSON.stringify(frameTab)})`)
  const shieldBox = await page.locator(SHIELD).boundingBox()
  const frameBox = await page.locator(FRAME).boundingBox()
  if (!shieldBox || !frameBox || Math.abs(shieldBox.width - frameBox.width) > 1 || Math.abs(shieldBox.height - frameBox.height) > 1) {
    fail(`carousel-1440: the shield does not cover the frame (shield ${JSON.stringify(shieldBox)}, frame ${JSON.stringify(frameBox)})`)
  } else log('carousel-1440: a shield covers the frame, and the frame is out of the tab order')

  // The shield is not silent. A click on the prototype lands on it, so it has to be seen
  // before it is understood: the header offers Interact beside Pick, and the shield itself
  // says what it is, in something painted. Both are real, visible, unobscured controls.
  await checkShieldIsAnnounced('carousel-1440', page)
  await checkRoundStepButtons('carousel-1440', page)
  await checkMetaShown('carousel-1440', page, true)
  await shot(page, 'shielded-1440x900@2x')

  // Interact: the shield is down, the prototype's own button takes a click inside the frame,
  // its script runs there (and only there), and the carousel says its keys are paused.
  // Entered by the header's button, the way the founder who reads the chrome will do it.
  await page.locator(INTERACT).click()
  await page.locator(INTERACTING).waitFor({ state: 'visible', timeout: 3000 }).catch(() => fail('carousel-1440: Interact did not say the keys are paused'))
  if ((await page.locator(SHIELD).count()) !== 0) fail('carousel-1440: the shield is still up after Interact')
  if ((await page.locator(INTERACT).count()) !== 0) fail('carousel-1440: the Interact button is still offered while already interacting')
  if ((await page.locator(INTERACTING).isVisible()) && !(await paintOf(page.locator(INTERACTING))).onTop) fail('carousel-1440: the paused-keys bar is drawn over')
  const frame = page.frameLocator(FRAME)
  await frame.locator('#pay').click({ timeout: 8000 }).catch(() => fail('carousel-1440: the prototype\'s button did not take a click inside the frame'))
  const frameOrigin = await page.evaluate(async () => {
    const f = document.querySelector('[data-testid="artifact-carousel"] [data-testid="sandboxed-artifact-frame"] iframe')
    const w = f?.contentWindow
    if (!w) return null
    try {
      // Reading the frame's origin from the host: an opaque origin answers "null".
      return w.origin === 'null' ? 'null' : w.origin
    } catch {
      return 'blocked'
    }
  })
  if (frameOrigin !== 'null' && frameOrigin !== 'blocked') fail(`carousel-1440: the frame's origin is "${frameOrigin}", expected an opaque one`)
  else log('carousel-1440: the frame reports an opaque origin')
  const hostMarker = await page.evaluate(() => document.body.dataset.paid ?? null)
  if (hostMarker !== null) fail('carousel-1440: the prototype\'s script changed the HOST document')
  else log('carousel-1440: the host document is untouched by the prototype')
  // Done: the keys are the carousel's again, deterministically.
  await page.locator(DONE).click()
  await page.locator(SHIELD).waitFor({ state: 'attached', timeout: 3000 }).catch(() => fail('carousel-1440: Done did not bring the shield back'))
  if ((await page.locator(INTERACTING).count()) !== 0) fail('carousel-1440: the paused-keys bar outlived Done')
  else log('carousel-1440: Done hands the keyboard back to the carousel')
  // And the shield is announced again, as before.
  await page.locator(SHIELD_PILL).waitFor({ state: 'attached', timeout: 3000 }).catch(() => fail('carousel-1440: the shield came back from Done without its pill'))
  if ((await page.locator(INTERACT).count()) !== 1) fail('carousel-1440: the Interact button did not come back with the shield')

  // The shield itself is the other way in: a click anywhere on it, the pill included,
  // enters the interaction, and leaves the frame's keyboard pause for a keystroke.
  await page.locator(SHIELD_PILL).click()
  await page.locator(INTERACTING).waitFor({ state: 'visible', timeout: 3000 }).catch(() => fail('carousel-1440: a click on the shield\'s pill did not enter the interaction'))
  if ((await page.locator(SHIELD).count()) !== 0) fail('carousel-1440: the shield is still up after a click on its pill')
  else log('carousel-1440: a click on the shield (its pill) enters the interaction too')
  await shot(page, 'interacting-1440x900@2x')
  await page.locator(DONE).click()
  await page.locator(SHIELD).waitFor({ state: 'attached', timeout: 3000 }).catch(() => fail('carousel-1440: Done did not bring the shield back a second time'))

  // Arrow keys step, and the position says where the founder is. Right after a click in the
  // prototype (above), which is the case the shield exists for.
  const stepTo = async (key, title, label) => {
    const before = await carouselId(page)
    await page.keyboard.press(key)
    await page.waitForFunction((prev) => document.querySelector('[data-testid="artifact-carousel"]')?.getAttribute('data-id') !== prev, before, { timeout: 5000 }).catch(() => fail(`${label}: ${key} did not step`))
    const now = await carouselId(page)
    const want = await rowIdFor(page, title)
    if (now !== want) fail(`${label}: after ${key} the carousel shows ${now}, expected "${title}" (${want})`)
    else log(`${label}: ${key} steps to "${title}"`)
  }
  // The list is newest first, so ArrowRight from the oldest (the prototype, 3 / 3) wraps
  // to the newest (Pricing spec), then on towards the older ones.
  await stepTo('ArrowRight', 'Pricing spec', 'carousel-1440')
  await stepTo('ArrowRight', 'Order confirmation screen', 'carousel-1440')
  const position = await page.locator(POSITION).innerText().catch(() => '')
  if (position.replace(/\s+/g, ' ') !== '2 / 3') fail(`carousel-1440: the position reads "${position}", expected "2 / 3"`)
  else log('carousel-1440: the position says 2 / 3')
  await shot(page, '1440x900@2x')

  // Wrap at both ends: forward past the newest, back past the oldest.
  await stepTo('ArrowRight', 'Checkout flow prototype', 'carousel-1440')
  await stepTo('ArrowRight', 'Pricing spec', 'carousel-1440')
  await stepTo('ArrowLeft', 'Checkout flow prototype', 'carousel-1440')
  await stepTo('ArrowLeft', 'Order confirmation screen', 'carousel-1440')
  await stepTo('ArrowLeft', 'Pricing spec', 'carousel-1440')
  await stepTo('ArrowLeft', 'Checkout flow prototype', 'carousel-1440')
  log('carousel-1440: stepping wraps at both ends')

  // Close: Esc, back to the split view, focus on the control that opened it, the stepped-to artifact selected.
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  if ((await page.locator(CAROUSEL).count()) !== 0) fail('carousel-1440: Esc left the carousel open')
  else log('carousel-1440: Esc closes the carousel')
  if ((await page.locator(FRAME).count()) !== 0) fail('carousel-1440: the sandboxed frame outlived the carousel')
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null)
  if (focused !== 'artifact-viewer-expand') fail(`carousel-1440: after Esc the focus is on ${JSON.stringify(focused)}, expected the Full screen button`)
  else log('carousel-1440: Esc hands focus back to the Full screen button')
  if ((await selectedRowId(page)) !== prototypeId) fail('carousel-1440: the artifact the carousel stopped on is not the one selected in the gallery')
  else log('carousel-1440: the artifact stepped to is selected in the gallery')

  // Zero network beyond /api/artifacts. The page keeps polling its own endpoints while
  // anything is on screen (the queue, the review targets, the events stream); those are
  // not the carousel's. So the gate is a difference: a path the page asked for while the
  // carousel was open, stepped and picked through, that it never asks for with the
  // gallery alone on screen, and that is not under /api/artifacts, is the carousel's doing.
  const artifactRequests = requests.seen.filter((r) => new URL(r.url).pathname.startsWith('/api/artifacts'))
  const artifactWrites = artifactRequests.filter((r) => r.method !== 'GET')
  if (artifactWrites.length) fail(`carousel-1440: the carousel wrote to the store (${artifactWrites.map((r) => r.method).join(', ')}); it only reads`)
  const novel = requests.seen.filter((r) => {
    const u = new URL(r.url)
    return !u.pathname.startsWith('/api/artifacts') && !background.has(u.pathname)
  })
  if (novel.length) fail(`carousel-1440: ${novel.length} request(s) beyond /api/artifacts that the gallery alone never makes:\n    ${novel.slice(0, 8).map((r) => `${r.method} ${r.url}`).join('\n    ')}`)
  else log(`carousel-1440: zero requests beyond /api/artifacts (${artifactRequests.length} reads of /api/artifacts, nothing else new)`)

  requests.stop()
  await ctx.close()
}

// ---- 5. Pick: the owning session's composer is filled, and nothing is sent ----------------------
// The `lumen-park` artifacts are owned by `lumen-park:oc`, a live opencode session in the fixture.
// Pick opens that session with the draft in its composer and the focus on it: Send is the
// founder's key, and the fixture answers no prompt endpoint at all, so a send would surface
// as a POST; none may happen. The `harbor-lane` prototype has no live session in the fixture,
// so a Pick on it drafts nothing, anywhere, and the carousel says so.
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await resetGallery()
  await page.goto(`${BASE}/#/artifacts`)
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW, { hasText: 'Checkout flow prototype' }).click()
  await page.locator(EXPAND).click()
  await page.locator(CAROUSEL).waitFor({ state: 'visible', timeout: 5000 })
  // Let the page settle (the session tails, the inbox) before the gate starts counting.
  await page.waitForTimeout(1500)

  // (a) An owner that is not live: nothing is drafted, and the carousel says so.
  const requests = recordRequests(page)
  const noOwnerPostsBefore = requests.seen.length
  await page.locator(PICK).click()
  await page.waitForTimeout(600)
  const note = page.locator('[data-testid="artifact-carousel-pick-note"]')
  await note.waitFor({ state: 'visible', timeout: 3000 }).catch(() => fail('pick-1440: a Pick with no live owner said nothing'))
  if ((await note.innerText().catch(() => '')).includes('harbor-lane')) log('pick-1440: with no live session for harbor-lane, Pick says so and drafts nothing')
  else fail(`pick-1440: the no-owner note does not name the repository ("${await note.innerText().catch(() => '')}")`)
  if ((await page.locator(CAROUSEL).count()) !== 1) fail('pick-1440: a Pick that drafted nothing left the carousel')
  if (page.url().includes('#/session')) fail(`pick-1440: a Pick that drafted nothing navigated away (${page.url()})`)

  // (b) A live owner: step to a lumen-park artifact and Pick it.
  await page.keyboard.press('ArrowRight')
  await page.waitForFunction(() => document.querySelector('[data-testid="artifact-carousel"]')?.getAttribute('data-id') !== null, null, { timeout: 5000 })
  await page.waitForFunction(() => document.querySelector('[data-testid="artifact-carousel"] [data-testid="artifact-carousel-meta"]')?.textContent?.includes('lumen-park'), null, { timeout: 5000 })
  const pickedId = await carouselId(page)
  const requestsAfterNoOwner = requests.seen.length
  await page.locator(PICK).click()
  await page.waitForTimeout(1500)

  const posts = requests.seen.slice(requestsAfterNoOwner).filter((r) => r.method !== 'GET')
  if (posts.length) fail(`pick-1440: Pick made ${posts.length} non-GET request(s); it must never send:\n    ${posts.map((r) => `${r.method} ${r.url}`).join('\n    ')}`)
  else log('pick-1440: Pick made no POST: nothing was sent')

  // The owning session is open, with the draft in its composer.
  await page.locator('[data-route="session"]').waitFor({ state: 'attached', timeout: 5000 }).catch(() => fail('pick-1440: Pick did not open a session'))
  const composer = page.locator('textarea').first()
  await composer.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('pick-1440: no composer is on screen after Pick'))
  const draft = await draftedValue(composer)
  const rowTitle = await page.evaluate((id) => document.querySelector(`[data-testid="gallery-row"][data-id="${id}"]`)?.getAttribute('data-title') ?? '', pickedId)
  if (!draft) fail('pick-1440: the composer is empty after Pick')
  else if (rowTitle && !draft.includes(rowTitle)) fail(`pick-1440: the draft does not name the artifact "${rowTitle}" ("${draft}")`)
  else if (!draft.includes('(lumen-park)')) fail(`pick-1440: the draft does not name the repository ("${draft}")`)
  else if (!draft.includes(pickedId)) fail(`pick-1440: the draft does not carry the artifact id ("${draft}")`)
  else if (/https?:\/\/|\/api\/|\/files\//.test(draft)) fail(`pick-1440: the draft carries a URL or a path ("${draft}")`)
  else log(`pick-1440: the owning session's composer holds the draft: ${JSON.stringify(draft)}`)
  const focusedTag = await page.evaluate(() => document.activeElement?.tagName ?? null)
  if (focusedTag !== 'TEXTAREA') fail(`pick-1440: focus is on ${focusedTag}, expected the composer (the founder presses Send)`)
  else log('pick-1440: the composer has focus, so Send is one key away')
  // The session that was opened is the owner: a pane's switcher names it.
  const ownerOpen = await page.locator('[data-session="lumen-park:oc"]').count()
  if (ownerOpen === 0) {
    const open = await page.locator('[data-session]').evaluateAll((els) => els.map((el) => el.getAttribute('data-session')))
    fail(`pick-1440: the open session is ${JSON.stringify(open)}, expected lumen-park:oc`)
  } else log('pick-1440: the draft went to the session that owns the artifact (lumen-park:oc)')
  // The carousel is gone with the gallery: the founder is looking at the draft.
  if ((await page.locator(CAROUSEL).count()) !== 0) fail('pick-1440: the carousel is still over the session after Pick')

  // Drafted, and clearly not sent, in the PNG: the draft whole in the composer, Send still
  // the founder's to press, and nothing posted. (Checked again right before the shot, so
  // the image and the facts are of the same moment.)
  await page.waitForTimeout(400)
  checkDraftedNotSent('pick-1440', await draftedNotSent(page, draft))
  await shot(page, 'pick-1440x900')

  requests.stop()
  await ctx.close()
}

// ---- 5b. Pick on a phone: the draft in the composer, drafted and not sent ------------------------
// Same gate as above at 390x844, for the PNG: the owning session's composer holds the draft,
// the composer is on screen, and no POST left the page.
{
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await resetGallery()
  await page.goto(`${BASE}/#/artifacts`)
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 })
  // On a phone the gallery is a list; the row opens the viewer, and its Full screen the carousel.
  await page.locator(ROW, { hasText: 'Order confirmation screen' }).click()
  await page.locator(EXPAND).waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
  await page.locator(EXPAND).click()
  await page.locator(CAROUSEL).waitFor({ state: 'visible', timeout: 5000 })
  await page.waitForTimeout(1500)
  const requests = recordRequests(page)
  await page.locator(PICK).click()
  await page.waitForTimeout(1500)

  const posts = requests.seen.filter((r) => r.method !== 'GET')
  if (posts.length) fail(`pick-390: Pick made ${posts.length} non-GET request(s); it must never send:\n    ${posts.map((r) => `${r.method} ${r.url}`).join('\n    ')}`)
  else log('pick-390: Pick made no POST: nothing was sent')
  const composer = page.locator('textarea').first()
  await composer.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('pick-390: no composer is on screen after Pick'))
  const draft = await draftedValue(composer)
  if (!draft.includes('(lumen-park)')) fail(`pick-390: the composer does not hold a lumen-park draft ("${draft}")`)
  else log(`pick-390: the owning session's composer holds the draft: ${JSON.stringify(draft)}`)
  if ((await page.locator(CAROUSEL).count()) !== 0) fail('pick-390: the carousel is still over the session after Pick')
  // Drafted and clearly not sent, as on the desktop, for the PNG.
  await page.waitForTimeout(400)
  checkDraftedNotSent('pick-390', await draftedNotSent(page, draft))
  await shot(page, 'pick-390x844')

  requests.stop()
  await ctx.close()
}

// ---- 6. 3440x1440 (dpr 1) and 390x844: the whole window, no overflow, a PNG each -----------------
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 }, 1)
  await resetGallery()
  await openCarousel(page)
  await page.locator(FRAME).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('carousel-3440: the sandboxed frame did not render'))
  const box = await page.locator(CAROUSEL).boundingBox()
  if (!box || box.width < 3439 || box.height < 1439) fail(`carousel-3440: the carousel is not the whole window (${JSON.stringify(box)})`)
  if (!(await noHorizontalOverflow(page))) fail('carousel-3440: horizontal overflow')
  await shot(page, '3440x1440')
  log('carousel-3440: the carousel covers the whole window, no overflow')
  await ctx.close()
}
{
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await resetGallery()
  await openCarousel(page)
  await page.locator(FRAME).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('carousel-390: the sandboxed frame did not render'))
  const box = await page.locator(CAROUSEL).boundingBox()
  if (!box || box.width < 389 || box.height < 843) fail(`carousel-390: the carousel is not the whole window (${JSON.stringify(box)})`)
  if (!(await noHorizontalOverflow(page))) fail('carousel-390: horizontal overflow')
  else log('carousel-390: the carousel covers the whole phone screen, no overflow')
  // The header must not crowd: Interact and Pick are both there, on one row, each seen whole,
  // and "repo · age" makes room by being off.
  await checkShieldIsAnnounced('carousel-390', page)
  await checkHeaderFits('carousel-390', page)
  await checkRoundStepButtons('carousel-390', page)
  await checkMetaShown('carousel-390', page, false)
  await shot(page, '390x844')
  await ctx.close()
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nartifact carousel e2e: all gates passed')
