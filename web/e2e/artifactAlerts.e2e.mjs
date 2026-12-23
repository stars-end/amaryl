/**
 * Binding gate for unread published artifacts: the count pill on the rail's
 * Artifacts link, and the live arrival toast when an agent publishes a new one.
 *
 *   node e2e/artifactAlerts.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repositories and artifacts only. Two artifacts are published through its
 * ingest endpoint, owned by a live session: the draft prototype fixture
 * (artifactFixture.mjs) at the baseline, and a second one that arrives later.
 *
 * Gates:
 *   1. baseline: on a fresh device the listing's history raises no toast and no
 *      badge (nothing is unread before anything has been opened);
 *   2. arrival: an artifact published after the baseline shows the toast
 *      `New artifact: <title>` with an Open button, and the Artifacts badge
 *      counts it; an unchanged re-read shows no second toast;
 *   3. Open: the toast's Open opens the artifact in the side-by-side pane (the
 *      full-screen sheet on a phone) and the badge clears for it;
 *   4. Done on an Inbox row clears the badge too, and opening survives a reload.
 *      What arrives while the app is CLOSED is counted on the next page load but
 *      never announced (no alert on page load); a live arrival later in that
 *      same session is still announced;
 *   5. a hidden tab with In-tab alerts on gets a browser Notification and no
 *      toast, from the app's OWN 30s poll while hidden (no refresh is clicked:
 *      the founder is in another window); on a visible tab it is the toast even
 *      with alerts on; with the chime muted nothing chimes (no AudioContext is made);
 *   6. PNGs at 3440x1440, 1440x900 and 390x844 into SHOTS_DIR
 *      (`inbox-artifacts-*.png`, the existing inbox-artifacts screenshot
 *      artifact), with the rail header never clipped and no horizontal overflow;
 *   7. the poll runs on EVERY route: on a session, with the rail closed, an
 *      arrival still raises the toast and the badge still counts it (no focus
 *      nudge and no refresh: the app's own interval finds it);
 *   8. opening a review clears the badge: by Open review from an Inbox row
 *      (openReview), and by a deep link to `#/review?artifact=<id>`;
 *   9. several artifacts landing in one poll are said once, as a count.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { ARTIFACT_DRAFT_HTML_PATH } from './artifactFixture.mjs'
import { REVIEW_ARTIFACT_PATH } from './reviewFixture.mjs'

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
const hostErrors = []

const BASELINE_TITLE = 'Checkout flow baseline'
const ARRIVAL_TITLE = 'Pricing spec draft'
const REVIEW_TITLE = 'Checkout flow review'
const INBOX = 'main.am-main [data-testid="unified-inbox"]'
const RAIL = '[data-testid="inbox-rail"]'
const LINK = '[data-testid="inbox-rail-artifacts"]'
const PILL = '[data-testid="inbox-rail-artifacts-unread"]'
const TOAST = '[data-testid="app-toast"]'
const PANE = '[data-testid="artifact-side-pane"]'
const FRAME = '[data-testid="sandboxed-artifact-frame"] iframe'
const DONE = 'main.am-main [data-testid="inbox-artifact-done"]'
const ROW = 'main.am-main [data-testid="inbox-published-artifact-row"]'

const VIEWPORTS = {
  ultra: { width: 3440, height: 1440 },
  laptop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
}

/** The app re-reads `/api/artifacts` every 30s. Waiting on THAT timer is the proof that the poll runs; a nudge is not. */
const POLL_MS = 30_000
/** Slack over one poll for the request, the render and the toast's own entrance. */
const POLL_WAIT_MS = POLL_MS + 12_000

/** A session that owns artifacts in the fixture (e2e/fixture-server.mjs), and its route. */
const SESSION_TARGET = 'lumen-park:oc'
const SESSION_HASH = `#/s/${SESSION_TARGET}`

/**
 * Count every listing read (`GET /api/artifacts`) the page makes from here on, on a
 * window global. Observed on the wire through Playwright rather than by wrapping
 * `fetch`, so it holds however the app makes the request.
 */
function countListingReads(page) {
  const onRequest = (req) => {
    if (req.method() !== 'GET') return
    const pathname = new URL(req.url()).pathname
    if (pathname !== '/api/artifacts') return
    void page
      .evaluate(() => window.__listingReads.push(performance.now()))
      .catch(() => {})
  }
  return page.evaluate(() => {
    window.__listingReads = []
  }).then(() => {
    page.on('request', onRequest)
    return () => page.off('request', onRequest)
  })
}

/** True once `page` has made a listing read since `after` (a `performance.now()` stamp). */
async function readListingSince(page, after) {
  return page.evaluate(({ after }) => window.__listingReads.filter((t) => t > after).length, { after })
}

/**
 * Publish `title` and wait for the app's OWN interval to find it: no `focus`
 * nudge, no refresh click. Resolves the manifest once a listing read has landed
 * after the publish AND `settleMs` has passed for its render, or null when no read
 * came within one poll (plus slack). The next poll fires at most 30s after the one
 * before it, which may itself have just run.
 */
async function publishAndWaitForPoll(page, title) {
  const stopCounting = await countListingReads(page)
  const publishedAt = await page.evaluate(() => performance.now())
  const manifest = await publishArtifact({
    repo: 'lumen-park',
    title,
    ownerTarget: SESSION_TARGET,
    ownerHarness: 'opencode',
    files: [ARTIFACT_DRAFT_HTML_PATH],
  })
  const deadline = Date.now() + POLL_WAIT_MS
  let read = false
  while (manifest && Date.now() < deadline) {
    if ((await readListingSince(page, publishedAt)) > 0) {
      read = true
      await page.waitForTimeout(700)
      break
    }
    await page.waitForTimeout(250)
  }
  stopCounting()
  if (!read) fail(`the app made no listing read for ${POLL_WAIT_MS / 1000}s: its own poll did not run`)
  return manifest
}

/** On an ultrawide the rail is docked and open by default; below it, the overlay opens with Ctrl+I. */
async function openRail(page, name) {
  if (name === 'ultra') {
    await page.locator(RAIL).first().waitFor({ state: 'visible', timeout: 15000 })
    return
  }
  await page.locator('main.am-main').first().click({ position: { x: 5, y: 5 } }).catch(() => {})
  await page.keyboard.press('Control+i')
  await page.locator(RAIL).first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${name}: the rail did not open`))
}

async function newPage(viewport, init) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  if (init) await ctx.addInitScript(init)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => hostErrors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') hostErrors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `inbox-artifacts-${name}.png`) }) : Promise.resolve())

/** Publish one artifact through the fixture's ingest endpoint. */
async function publishArtifact(body) {
  const ingest = await fetch(`${BASE}/api/artifacts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!ingest.ok) {
    fail(`fixture: ingest answered ${ingest.status} (${await ingest.text()})`)
    return null
  }
  const manifest = await ingest.json()
  if (!manifest?.id) {
    fail('fixture: the artifact manifest is missing')
    return null
  }
  return manifest
}

/** Reset the fixture store, then publish the baseline artifact: the history a fresh device reads. */
async function resetAndSeedBaseline() {
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`fixture: reset answered ${reset.status}`)
  return publishArtifact({
    repo: 'lumen-park',
    title: BASELINE_TITLE,
    ownerTarget: 'lumen-park:oc',
    ownerHarness: 'opencode',
    files: [ARTIFACT_DRAFT_HTML_PATH],
  })
}

/**
 * Nudge the app to re-read `/api/artifacts` now, through its own wake path: the
 * listing is re-read on a window `focus`, so a test never waits on its 30s timer.
 */
async function wakeListing(page) {
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.waitForTimeout(500)
}

// The badge's count, or 0 when no pill is rendered. Read in one evaluate, so a pill
// that unmounts between a count and a read is a 0 and never a 30s wait: a gate that
// throws here would hide every gate after it.
const pillCount = (page) =>
  page.evaluate((sel) => {
    const pill = document.querySelector(sel)
    if (!pill) return 0
    const text = (pill.textContent || '').trim()
    return text.endsWith('+') ? 100 : Number(text) || 0
  }, `${RAIL} ${PILL}`)

async function loadHome(page) {
  await page.goto(`${BASE}/#/home`)
  await page.locator(INBOX).waitFor({ state: 'visible', timeout: 15000 })
  // Let the listing land, then the rows it makes.
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
  await page.waitForTimeout(400)
}

/** The rail header's layout: the link, its pill and the header box, for the clipping gate. */
const headerLayout = (page) =>
  page.evaluate(
    ({ rail, link, pill }) => {
      const box = (el) => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right) }
      }
      const header = document.querySelector(`${rail} header`)
      const l = document.querySelector(`${rail} ${link}`)
      const p = document.querySelector(`${rail} ${pill}`)
      const controls = header ? [...header.querySelectorAll('button')] : []
      const headerBox = box(header)
      // A control is clipped when its box leaves the header's, or is squeezed to nothing.
      const clipped = controls.filter((b) => {
        const bb = box(b)
        return !bb || bb.width < 1 || bb.height < 1 || (headerBox && (bb.x < headerBox.x - 1 || bb.right > headerBox.right + 1))
      }).length
      // Whether the link's own text is cut off: its scroll width must fit its client width.
      const label = l ? l.querySelector('span') : null
      const labelClipped = label ? label.scrollWidth > label.clientWidth + 1 : false
      return {
        viewport: window.innerWidth,
        header: headerBox,
        link: box(l),
        pill: box(p),
        pillRightOfLabel: Boolean(p && label && p.getBoundingClientRect().left >= label.getBoundingClientRect().right - 1),
        controls: controls.length,
        clippedControls: clipped,
        labelClipped,
        pillFont: p ? getComputedStyle(p).fontVariantNumeric : null,
      }
    },
    { rail: RAIL, link: LINK, pill: PILL },
  )

/** Open the rail (overlay below ultrawide), and make sure the overlay has not auto-hidden. */
async function withRail(page, name, fn) {
  await openRail(page, name)
  await page.waitForTimeout(250)
  await fn()
}

// ---- 1 + 2 + 3 + 6: baseline, arrival, Open, and the badge, at three viewports ----
const baseline = await resetAndSeedBaseline()
if (!baseline) {
  await browser.close()
  console.error('\nartifactAlerts: FAILED (fixture)')
  process.exit(1)
}

for (const [name, vp] of Object.entries(VIEWPORTS)) {
  const label = name
  const { ctx, page } = await newPage({ width: vp.width, height: vp.height })
  await resetAndSeedBaseline()

  // 1. Baseline: the listing's history raises nothing on a fresh device.
  await loadHome(page)
  if (await page.locator(TOAST).count()) fail(`${label}: a toast showed on a fresh device's first load`)
  else log(`${label}: no toast on the first load (the baseline is silent)`)
  if (await page.locator(ROW, { hasText: BASELINE_TITLE }).count()) log(`${label}: the historical artifact is in the Inbox, as history`)
  else fail(`${label}: the historical artifact is missing from the Inbox`)
  await withRail(page, name, async () => {
    const before = await pillCount(page)
    if (before !== 0) fail(`${label}: the badge reads ${before} before anything arrived, expected no badge`)
    else log(`${label}: no badge before anything arrived`)

    // 2. Arrival: a new artifact is published, and the app re-reads the listing.
    const arrival = await publishArtifact({
      repo: 'lumen-park',
      title: ARRIVAL_TITLE,
      ownerTarget: 'lumen-park:oc',
      ownerHarness: 'opencode',
      files: [ARTIFACT_DRAFT_HTML_PATH],
    })
    if (!arrival) {
      fail(`${label}: the fixture did not publish the arriving artifact`)
      return
    }
    await wakeListing(page)
    const toast = page.locator(TOAST)
    await toast.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the arrival toast did not show`))
    if (await toast.count()) {
      const text = (await toast.textContent()) || ''
      if (!text.includes(`New artifact: ${ARRIVAL_TITLE}`)) fail(`${label}: the toast reads ${JSON.stringify(text.trim())}`)
      else log(`${label}: the toast names the new artifact`)
      const open = toast.getByRole('button', { name: 'Open' })
      if ((await open.count()) !== 1) fail(`${label}: the toast has no Open button`)
    }
    const afterArrival = await pillCount(page)
    if (afterArrival !== 1) fail(`${label}: the badge reads ${afterArrival} after one arrival, expected 1`)
    else log(`${label}: the badge counts the arrival (1)`)

    // An unchanged re-read is not another arrival: one toast, and no second one.
    await wakeListing(page)
    await page.waitForTimeout(300)
    if ((await page.locator(TOAST).count()) > 1) fail(`${label}: an unchanged re-read raised a second toast`)
    else log(`${label}: an unchanged re-read shows no second toast`)

    // 6. The header: the pill sits beside the label, nothing is clipped, digits are tabular.
    const h = await headerLayout(page)
    if (h.pill && !h.pillRightOfLabel) fail(`${label}: the pill is not beside the Artifacts label`)
    if (h.clippedControls) fail(`${label}: ${h.clippedControls} rail header control(s) are clipped with the badge showing`)
    if (h.labelClipped) fail(`${label}: the Artifacts label is cut off with the badge showing`)
    if (h.pillFont && !/tabular-nums/.test(h.pillFont)) fail(`${label}: the badge digits are not tabular-nums (${h.pillFont})`)
    if (h.pill && !h.clippedControls && !h.labelClipped) log(`${label}: the badge sits beside Artifacts, header whole (${h.controls} controls)`)
    if (await noHorizontalOverflow(page)) log(`${label}: no horizontal overflow with the badge`)
    else fail(`${label}: the page overflows horizontally with the badge`)
    await shot(page, `${name}-arrival-toast`)

    // 3. Open: the toast's Open opens the pane, and the badge clears.
    await page.locator(`${TOAST}`).getByRole('button', { name: 'Open' }).click()
    await page.locator(PANE).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: Open did not open the Artifact pane`))
    await page.locator(`${PANE} ${FRAME}`).waitFor({ state: 'attached', timeout: 8000 }).catch(() => {})
    await page.waitForTimeout(400)
    const afterOpen = await pillCount(page)
    if (afterOpen !== 0) fail(`${label}: the badge reads ${afterOpen} after Open, expected it cleared`)
    else log(`${label}: Open opens the pane and the badge clears`)
    if (name === 'phone') {
      const b = await page.locator('[data-testid="artifact-pane-back"] button').first().boundingBox().catch(() => null)
      if (!b) fail(`${label}: the phone sheet has no Back bar`)
      else log(`${label}: the phone sheet opened from the toast, Back bar ${Math.round(b.height)}px`)
    }
    await shot(page, `${name}-opened-badge-cleared`)
  })
  await ctx.close()
}

// ---- 3b: on a phone the toast's Open is a 36px tap target ----
{
  const label = 'phone tap target'
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await resetAndSeedBaseline()
  await loadHome(page)
  await openRail(page, 'phone')
  await publishArtifact({
    repo: 'lumen-park',
    title: ARRIVAL_TITLE,
    ownerTarget: 'lumen-park:oc',
    ownerHarness: 'opencode',
    files: [ARTIFACT_DRAFT_HTML_PATH],
  })
  await wakeListing(page)
  const open = page.locator(TOAST).getByRole('button', { name: 'Open' })
  await open.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  const b = await open.boundingBox().catch(() => null)
  if (!b) fail(`${label}: the toast has no Open button on the phone`)
  else if (b.height < 35.5) fail(`${label}: Open is ${Math.round(b.height)}px tall, expected at least 36px`)
  else log(`${label}: the toast's Open is ${Math.round(b.height)}px tall`)
  // The toast itself stays whole on screen AND above the phone tab bar. The bar
  // reserves the bottom 68px (App's `max-md:bottom-[calc(68px+...)]`); the toast's
  // bottom edge must clear that reserve, or it is sitting on the bar's tabs.
  const t = await page.locator(TOAST).boundingBox().catch(() => null)
  const TAB_BAR_RESERVE = 68
  const clear =
    Boolean(t) && t.y >= 0 && t.y + t.height <= 844 - TAB_BAR_RESERVE && t.x >= 0 && t.x + t.width <= 390
  if (!clear) fail(`${label}: the toast is clipped or sits on the tab bar (${JSON.stringify(t)})`)
  else log(`${label}: the toast is whole on screen, above the tab bar (${Math.round(t.width)}x${Math.round(t.height)}, ${844 - Math.round(t.y + t.height)}px clear)`)
  await ctx.close()
}

// ---- 4: Done on an Inbox row clears the badge; opening survives a reload ----
{
  const label = 'done + reload'
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await resetAndSeedBaseline()
  await loadHome(page)
  await openRail(page, 'laptop')
  await publishArtifact({
    repo: 'lumen-park',
    title: ARRIVAL_TITLE,
    ownerTarget: 'lumen-park:oc',
    ownerHarness: 'opencode',
    files: [ARTIFACT_DRAFT_HTML_PATH],
  })
  await wakeListing(page)
  await page.locator(TOAST).waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  // Dismiss the toast without opening: Done on the row instead.
  await page.waitForTimeout(5800)
  const row = page.locator(ROW, { hasText: ARRIVAL_TITLE })
  await row.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the arriving artifact is not in the Inbox`))
  const beforeDone = await pillCount(page)
  if (beforeDone !== 1) fail(`${label}: the badge reads ${beforeDone} before Done, expected 1`)
  await row.getByTestId('inbox-artifact-done').first().click()
  await page.waitForTimeout(400)
  const afterDone = await pillCount(page)
  if (afterDone !== 0) fail(`${label}: the badge reads ${afterDone} after Done, expected it cleared`)
  else log(`${label}: Done on the Inbox row clears the badge`)

  // A reload keeps the marks: the artifact that arrived is reviewed, and nothing is
  // announced again, because its id is in the device's baseline.
  await page.reload()
  await loadHome(page)
  await openRail(page, 'laptop')
  if (await page.locator(TOAST).count()) fail(`${label}: a reload re-announced an old arrival`)
  else log(`${label}: a reload re-announces nothing`)
  const afterReload = await pillCount(page)
  if (afterReload !== 0) fail(`${label}: the badge reads ${afterReload} after a reload, expected it stayed cleared`)
  else log(`${label}: the marks survive a reload`)
  await ctx.close()
}

// ---- 4b: never alert on page load, but count what arrived while the app was closed ----
// The one path a fresh context cannot show: a device that already has a baseline, an
// artifact published while the app is CLOSED, and then a page load. The badge must count it
// (it is unread) and nothing may be announced: the founder just opened the app. A live
// arrival later in that same session must still announce.
{
  const label = 'page load'
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await resetAndSeedBaseline()
  // Session one: the baseline is seeded on this device and nothing is unread.
  await loadHome(page)
  await page.waitForTimeout(400)
  // The app is closed. (The context, and so the device's storage, lives on.)
  await page.close()
  const reopened = await ctx.newPage()
  reopened.on('pageerror', (e) => hostErrors.push(`pageerror: ${e.message}`))
  await publishArtifact({
    repo: 'lumen-park',
    title: ARRIVAL_TITLE,
    ownerTarget: 'lumen-park:oc',
    ownerHarness: 'opencode',
    files: [ARTIFACT_DRAFT_HTML_PATH],
  })
  // Session two opens on that same device. Give the listing time to land and be diffed.
  await loadHome(reopened)
  await reopened.waitForTimeout(1200)
  if (await reopened.locator(TOAST).count()) fail(`${label}: a toast showed on page load for an artifact published while the app was closed`)
  else log(`${label}: no toast on page load for an artifact that arrived while the app was closed`)
  await openRail(reopened, 'laptop')
  const onLoad = await pillCount(reopened)
  if (onLoad !== 1) fail(`${label}: the badge reads ${onLoad} on page load, expected 1 (it is unread, not announced)`)
  else log(`${label}: the badge still counts it (1), so it is not lost`)
  // A poll of the now-open session is not another page load: nothing is announced either,
  // because the id joined the device's baseline on that first read.
  await wakeListing(reopened)
  await reopened.waitForTimeout(500)
  if (await reopened.locator(TOAST).count()) fail(`${label}: the poll after page load announced the closed-period artifact`)
  else log(`${label}: the poll after page load announces nothing`)
  // An artifact published NOW, with the session open, is a live arrival: it announces.
  await publishArtifact({
    repo: 'lumen-park',
    title: 'Live while open',
    ownerTarget: 'lumen-park:oc',
    ownerHarness: 'opencode',
    files: [ARTIFACT_DRAFT_HTML_PATH],
  })
  await wakeListing(reopened)
  const live = reopened.locator(TOAST)
  await live.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: a live arrival later in the session was not announced`))
  if (await live.count()) {
    const text = ((await live.textContent()) || '').trim()
    if (!text.includes('New artifact: Live while open')) fail(`${label}: the live toast reads ${JSON.stringify(text)}`)
    else log(`${label}: a live arrival later in the session is still announced`)
  }
  const both = await pillCount(reopened)
  if (both !== 2) fail(`${label}: the badge reads ${both} with two unread, expected 2`)
  else log(`${label}: the badge counts both unread artifacts (2)`)
  await ctx.close()
}

// ---- 5: a hidden tab with In-tab alerts on gets a browser Notification, not a toast ----
// The real case: the founder has the app open, goes to another window, and an agent
// publishes. Nothing is clicked and no focus returns, so the listing can only be re-read
// by the app's OWN interval, which must keep running while the tab is hidden. (An earlier
// version of this gate clicked the top refresh button, which re-reads regardless and so
// hid the fact that the interval stopped when the tab was hidden.) With In-tab alerts on
// that is a browser Notification and no in-app toast; with Chime muted, nothing chimes.
{
  const label = 'hidden tab'
  // A recorder for browser Notifications: permission granted, every `new Notification` kept.
  const recordNotifications = () => {
    const posted = []
    function Recorded(title, opts) {
      const n = { title, body: (opts && opts.body) || '', tag: (opts && opts.tag) || '', onclick: null, close() { n.closed = true } }
      posted.push(n)
      return n
    }
    Recorded.permission = 'granted'
    Recorded.requestPermission = async () => 'granted'
    Recorded.posted = posted
    Object.defineProperty(window, 'Notification', { configurable: true, value: Recorded })
    // Count every AudioContext the page makes: the chime is the only thing that makes one.
    window.__amarylChimes = 0
    const AC = window.AudioContext
    if (AC) {
      window.AudioContext = function (...args) {
        window.__amarylChimes += 1
        return new AC(...args)
      }
    }
  }
  const setPrefs = (on) => {
    // In-tab alerts on, chime muted: the browser Notification without a sound.
    localStorage.setItem('amaryl.notify.browser.v1', on ? '1' : '0')
    localStorage.setItem('amaryl.notify.chime.v1', '0')
  }
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, recordNotifications)
  await page.addInitScript(setPrefs, true)
  await resetAndSeedBaseline()
  // A session, with the rail closed: the route the review's defect was reported on. The
  // baseline lands on mount; give it a moment, then make sure nothing has been posted yet.
  await page.goto(`${BASE}/${SESSION_HASH}`)
  await page.locator('main.am-main').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(700)
  // The tab reads as hidden, as a background tab would.
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.waitForTimeout(200)
  // No refresh is clicked and no focus returns: only the app's own interval can find it.
  await publishAndWaitForPoll(page, ARRIVAL_TITLE)
  const posted = await page.evaluate(() => (window.Notification.posted || []).map((n) => ({ title: n.title, body: n.body })))
  if (posted.length !== 1) fail(`${label}: expected one browser Notification from the poll while hidden, got ${posted.length}`)
  else if (posted[0].title !== 'New artifact' || posted[0].body !== ARRIVAL_TITLE) fail(`${label}: the Notification reads ${JSON.stringify(posted[0])}`)
  else log(`${label}: a hidden tab with In-tab alerts on gets one browser Notification from its own poll (nothing clicked)`)
  if (await page.locator(TOAST).count()) fail(`${label}: a hidden tab with alerts on also showed the in-app toast`)
  else log(`${label}: no in-app toast on the hidden tab`)
  const chimes = await page.evaluate(() => window.__amarylChimes)
  if (chimes !== 0) fail(`${label}: the muted chime made ${chimes} AudioContext(s)`)
  else log(`${label}: the muted chime stays silent`)
  await ctx.close()

  // The same arrival on a visible tab with In-tab alerts ON is still the in-app toast: the
  // browser Notification is for a background tab alone.
  const visibleLabel = 'visible tab, alerts on'
  const visible = await newPage({ width: 1440, height: 900 }, recordNotifications)
  await visible.page.addInitScript(setPrefs, true)
  await resetAndSeedBaseline()
  await loadHome(visible.page)
  await openRail(visible.page, 'laptop')
  await publishArtifact({
    repo: 'lumen-park',
    title: ARRIVAL_TITLE,
    ownerTarget: 'lumen-park:oc',
    ownerHarness: 'opencode',
    files: [ARTIFACT_DRAFT_HTML_PATH],
  })
  await wakeListing(visible.page)
  await visible.page.locator(TOAST).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${visibleLabel}: no toast`))
  const visiblePosted = await visible.page.evaluate(() => (window.Notification.posted || []).length)
  if (visiblePosted !== 0) fail(`${visibleLabel}: posted ${visiblePosted} browser Notification(s) on a visible tab`)
  else if (await visible.page.locator(TOAST).count()) log(`${visibleLabel}: the in-app toast, and no browser Notification`)
  await visible.ctx.close()
}

// ---- 7: the poll runs on every route: a session, with the rail closed ----
// The reported defect: on sessions, fleet, issues and the Feed tab the listing was
// never re-read, so chatting with the rail closed showed no toast and the badge went
// stale. Nothing here nudges the app: the session route is simply open, and the app's
// own interval must find what was published meanwhile.
{
  const label = 'session route, rail closed'
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await resetAndSeedBaseline()
  await page.goto(`${BASE}/${SESSION_HASH}`)
  await page.locator('main.am-main').first().waitFor({ state: 'visible', timeout: 15000 })
  // The rail is closed on this route, as it is when the founder is chatting.
  if (await page.locator(RAIL).count()) fail(`${label}: the rail is open, so this gate would prove nothing about a closed one`)
  await page.waitForTimeout(700)
  if (await page.locator(TOAST).count()) fail(`${label}: a toast showed on the session route before anything arrived`)
  // A fresh device landing on this route seeds its baseline HERE or not at all: if the
  // first read never ran, no history is marked read, and every artifact in the listing
  // counts as unread. That is the false alert the baseline exists to prevent. Read the
  // persisted mark rather than the pill: opening the rail would itself trigger the read
  // that seeds it, and the gate would pass for the wrong reason.
  const seededIds = await page.evaluate((key) => {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || 'null')
      return Array.isArray(parsed) ? parsed.length : -1
    } catch {
      return -1
    }
  }, 'amaryl.inbox.artifacts.known.v1')
  if (seededIds < 1) fail(`${label}: the baseline was not seeded on the session route (known ids: ${seededIds}), so the history would count as unread`)
  else log(`${label}: the baseline is seeded on the session route (${seededIds} artifact(s) marked as history)`)
  // The rail stays closed and untouched from here until the poll has had its chance:
  // opening it, even to look, is itself a listing read on this route.
  if (await page.locator(RAIL).count()) fail(`${label}: the rail is open, so this gate would prove nothing about a closed one`)
  const arrived = await publishAndWaitForPoll(page, ARRIVAL_TITLE)
  if (!arrived) {
    await ctx.close()
  } else {
    const toast = page.locator(TOAST)
    await toast.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const text = ((await toast.textContent().catch(() => '')) || '').trim()
    if (!text.includes(`New artifact: ${ARRIVAL_TITLE}`)) {
      fail(`${label}: no arrival toast on a session with the rail closed (read ${JSON.stringify(text)})`)
    } else {
      log(`${label}: the arrival toast shows on a session with the rail closed, from the app's own poll`)
      const open = toast.getByRole('button', { name: 'Open' })
      if ((await open.count()) !== 1) fail(`${label}: the toast has no Open button`)
      // Open lands on the owning session and the badge clears, as it does from Home.
      await open.click()
      await page.locator(PANE).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: Open did not open the Artifact pane on the session route`))
      await page.waitForTimeout(400)
      log(`${label}: Open opens the Artifact pane on the session route`)
    }
    // The badge is in the rail: open it and the arrival is counted, or cleared by Open.
    await openRail(page, 'laptop')
    const count = await pillCount(page)
    const expected = text.includes(`New artifact: ${ARRIVAL_TITLE}`) ? 0 : 1
    if (count !== expected) fail(`${label}: the badge reads ${count} on the session route, expected ${expected}`)
    else log(`${label}: the badge ${expected === 1 ? 'counts the arrival on the session route (1)' : 'cleared for the artifact Open showed'}`)
    await ctx.close()
  }
}

// ---- 8: opening a review clears the badge ----
// A stored review is an artifact like any other and is counted by the badge. The
// reported defect: Open review routes to `#/review?artifact=<id>`, and both that
// action and the route it lands on left the seen mark alone, so the badge stayed.
// Two ways onto the route, because both must count: the action (openReview) and a
// pasted deep link. The badge is read in the rail, opened after the review has loaded.
{
  const label = 'review clears the badge'
  const publishReview = async () => {
    const ingest = await fetch(`${BASE}/api/artifacts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'lumen-park', title: REVIEW_TITLE, ownerTarget: SESSION_TARGET, ownerHarness: 'opencode', files: [REVIEW_ARTIFACT_PATH] }),
    })
    if (!ingest.ok) {
      fail(`${label}: the fixture did not publish the review (${ingest.status})`)
      return null
    }
    return ingest.json()
  }

  // 8a. Open review from an Inbox row (the `openReview` action).
  const action = await newPage({ width: 1440, height: 900 })
  await resetAndSeedBaseline()
  await loadHome(action.page)
  const review = await publishReview()
  if (!review?.id) {
    fail(`${label}: the review has no id`)
  } else {
    // The review arrives live, so it is unread and counted.
    await wakeListing(action.page)
    await action.page.locator(ROW, { hasText: REVIEW_TITLE }).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label} (row): the review is not in the Inbox`))
    await openRail(action.page, 'laptop')
    const before = await pillCount(action.page)
    if (before !== 1) fail(`${label} (row): the badge reads ${before} before Open review, expected 1`)
    else log(`${label} (row): the badge counts the unread review (1)`)
    // Dismiss the arrival toast's slot so the click is on the row's own action.
    await action.page.waitForTimeout(5800)
    const openReviewBtn = action.page.locator('main.am-main [data-testid="inbox-row-open-review"]').first()
    await openReviewBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label} (row): the Inbox row offers no Open review`))
    if (await openReviewBtn.count()) {
      await openReviewBtn.click()
      await action.page.locator('[data-testid="guided-review"]').waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail(`${label} (row): Open review did not open the guided review`))
      await action.page.waitForTimeout(400)
      // The route change closed the overlay rail; open it and read the badge.
      await openRail(action.page, 'laptop')
      const afterAction = await pillCount(action.page)
      if (afterAction !== 0) fail(`${label} (row): the badge reads ${afterAction} after Open review, expected it cleared`)
      else log(`${label} (row): Open review clears the badge`)
    }
  }
  await action.ctx.close()

  // 8b. A deep link to the review (`#/review?artifact=<id>`): the route alone marks it.
  const link = await newPage({ width: 1440, height: 900 })
  await resetAndSeedBaseline()
  await loadHome(link.page)
  const deepLinked = await publishReview()
  if (!deepLinked?.id) {
    fail(`${label}: the deep-linked review has no id`)
  } else {
    await wakeListing(link.page)
    await openRail(link.page, 'laptop')
    const beforeLink = await pillCount(link.page)
    if (beforeLink !== 1) fail(`${label} (deep link): the badge reads ${beforeLink} before the deep link, expected 1`)
    await link.page.goto(`${BASE}/#/review?artifact=${deepLinked.id}`)
    await link.page.locator('[data-testid="guided-review"]').waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail(`${label} (deep link): the guided review did not load`))
    await link.page.waitForTimeout(400)
    await openRail(link.page, 'laptop')
    const afterLink = await pillCount(link.page)
    if (afterLink !== 0) fail(`${label} (deep link): the badge reads ${afterLink} after the deep link, expected it cleared`)
    else log(`${label} (deep link): a deep link to the review clears the badge`)
  }
  await link.ctx.close()
}

// ---- 9: several artifacts in one poll are said once ----
// The toast is one slot, so a toast per artifact of a batch would replace each with the
// next and only the last would ever be read. One poll that lands three says so once.
{
  const label = 'batch'
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await resetAndSeedBaseline()
  await loadHome(page)
  await openRail(page, 'laptop')
  // Publish three back to back, between polls, so one read lands all of them.
  for (const title of ['Pricing spec', 'Checkout flow', 'Onboarding notes']) {
    await publishArtifact({
      repo: 'lumen-park',
      title,
      ownerTarget: SESSION_TARGET,
      ownerHarness: 'opencode',
      files: [ARTIFACT_DRAFT_HTML_PATH],
    })
  }
  await wakeListing(page)
  const toast = page.locator(TOAST)
  await toast.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  const text = ((await toast.textContent().catch(() => '')) || '').trim()
  if (text !== 'New artifacts: 3') fail(`${label}: the toast reads ${JSON.stringify(text)}, expected "New artifacts: 3"`)
  else log(`${label}: one poll with three arrivals says "New artifacts: 3", once`)
  if ((await toast.getByRole('button', { name: 'Open' }).count()) !== 0) fail(`${label}: a batch toast offers an Open, which would pick one of three`)
  else log(`${label}: a batch toast offers no Open (the gallery holds all three)`)
  const count = await pillCount(page)
  if (count !== 3) fail(`${label}: the badge reads ${count}, expected 3`)
  else log(`${label}: the badge counts all three (3)`)
  await ctx.close()
}

await browser.close()

const relevantErrors = hostErrors.filter((e) => !/favicon|ERR_ABORTED/.test(e))
if (relevantErrors.length) fail(`the host logged errors (${relevantErrors.slice(0, 4).join(' | ')})`)

if (failures.length) {
  console.error(`\nartifactAlerts: ${failures.length} FAILED`)
  process.exit(1)
}
console.log('\nartifactAlerts: all gates passed')
