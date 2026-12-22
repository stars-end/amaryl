/**
 * Binding behavioural gate for iterated artifact series (#/artifacts): revisions of
 * one artifact collapse into one gallery row with a version-count pill, and the
 * viewer steps through them with a compact `< vN / M >` control and "Go to newest".
 *
 *   - the store lists every revision as its own manifest with its own sha256; the
 *     gallery collapses them to the newest row and leaves standalone artifacts as
 *     one-version rows without a pill;
 *   - the viewer's stepper marks the newest version, disables the ends, and an older
 *     version says "Older version" and offers "Go to newest" while its collapsed row
 *     stays selected;
 *   - switching versions replaces the sandboxed frame with the other version's
 *     content and resets artifact-scoped state (picked file, annotate mode) keyed by
 *     the artifact id;
 *   - on a 390px phone the stepper and Go to newest are >=36px touch targets and the
 *     header has no horizontal overflow;
 *   - screenshots at 3440x1440, 1440x900 and 390x844 go to SHOTS_DIR as
 *     `artifacts-series-*.png` (uploaded with the artifact gallery shots).
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs) and its
 * `/__fixture/series` seed; no real repository, path or host appears here.
 *
 *   node e2e/artifactsSeries.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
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
const ROW_VERSIONS = '[data-testid="gallery-row-versions"]'
const VIEWER = '[data-testid="artifact-viewer"]'
const FRAME = '[data-testid="sandboxed-artifact-frame"] iframe'
const SERIES = '[data-testid="artifact-viewer-series"]'
const LABEL = '[data-testid="artifact-viewer-version-label"]'
const PREV = '[data-testid="artifact-viewer-version-prev"]'
const NEXT = '[data-testid="artifact-viewer-version-next"]'
const NEWEST = '[data-testid="artifact-viewer-go-newest"]'
const OLDER = '[data-testid="artifact-viewer-older"]'
const MODE_INTERACT = '[data-testid="artifact-viewer-mode-interact"]'
const MODE_ANNOTATE = '[data-testid="artifact-viewer-mode-annotate"]'
const ANNOTATOR = '[data-testid="artifact-annotator"]'
const FILE = '[data-testid="artifact-viewer-file"]'
const VIEWER_TITLE = `${VIEWER} h2`

// Three revisions of one series (newest v3) plus the three standalone fixtures.
const EXPECTED_ROWS = ['Checkout flow v3', 'Pricing spec', 'Order confirmation screen', 'Checkout flow prototype']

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
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `artifacts-series-${name}.png`) }) : Promise.resolve())

/** Reset the shared fixture backend to the gallery fixtures plus the three series revisions. */
async function resetSeries() {
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`fixture: reset answered ${reset.status}`)
  const series = await fetch(`${BASE}/__fixture/series`, { method: 'POST' })
  if (!series.ok) fail(`fixture: series answered ${series.status}`)
}

/** The stored manifests for the series versions, by title, straight from the API listing. */
async function seriesManifests() {
  const res = await fetch(`${BASE}/api/artifacts`)
  if (!res.ok) {
    fail(`api: listing answered ${res.status}`)
    return null
  }
  const body = await res.json()
  const artifacts = Array.isArray(body?.artifacts) ? body.artifacts : []
  return { artifacts, byTitle: Object.fromEntries(artifacts.map((a) => [a.title, a])) }
}

async function openGallery(page) {
  await page.goto(`${BASE}/#/artifacts`)
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(250)
}

const rowTitles = (page) => page.locator(ROW).evaluateAll((els) => els.map((el) => el.getAttribute('data-title')))

async function waitViewerVersion(page, id, version, count) {
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    const state = await page
      .locator(VIEWER)
      .evaluate((el) => ({
        id: el.getAttribute('data-id'),
        version: el.getAttribute('data-version'),
        count: el.getAttribute('data-version-count'),
      }))
      .catch(() => null)
    if (state && state.id === id && state.version === String(version) && state.count === String(count)) return true
    await page.waitForTimeout(50)
  }
  fail(`viewer did not switch to ${version} / ${count} (${id.slice(0, 8)}…)`)
  return false
}

async function waitFrameHeading(page, expected) {
  const deadline = Date.now() + 8000
  let last = ''
  while (Date.now() < deadline) {
    try {
      last = (await page.frameLocator(FRAME).locator('h1').innerText({ timeout: 1000 })).trim()
      if (last === expected) return true
    } catch {
      /* frame is reloading */
    }
    await page.waitForTimeout(100)
  }
  fail(`frame heading is ${JSON.stringify(last)}, expected ${JSON.stringify(expected)}`)
  return false
}

const textOf = (locator) => locator.innerText().catch(() => '')
const attrOf = (locator, name) => locator.getAttribute(name).catch(() => null)

// ---- 1. Listing collapse, stepper, older version, state reset (1440x900) ------------------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 2)
  await resetSeries()
  const stored = await seriesManifests()
  const v1 = stored?.byTitle['Checkout flow v1']
  const v2 = stored?.byTitle['Checkout flow v2']
  const v3 = stored?.byTitle['Checkout flow v3']
  if (!v1 || !v2 || !v3) {
    fail('series-1440: the API listing is missing one of the three series revisions')
  } else {
    const ids = [v1.id, v2.id, v3.id]
    if (new Set(ids).size !== 3) fail('series-1440: the three revisions do not have distinct ids')
    const htmlShas = [v1, v2, v3].map((m) => m.files.find((f) => f.kind === 'html')?.sha256 || '')
    if (new Set(htmlShas).size !== 3 || htmlShas.some((sha) => !/^[0-9a-f]{64}$/.test(sha))) {
      fail(`series-1440: each revision must keep its own sha256 (${htmlShas.join(', ')})`)
    }
    if ((stored?.artifacts || []).length !== 6) fail(`series-1440: the store lists ${stored?.artifacts?.length}, expected all 6 manifests`)
    else log('series-1440: the store lists every revision as its own manifest with its own sha256')

    await openGallery(page)
    const titles = await rowTitles(page)
    if (titles.join('|') !== EXPECTED_ROWS.join('|')) fail(`series-1440: rows are ${titles.join(' | ') || '(none)'}, expected ${EXPECTED_ROWS.join(' | ')}`)
    else log('series-1440: the three revisions collapse into one newest-first row, standalone rows stay')

    const seriesRow = page.locator(ROW, { hasText: 'Checkout flow v3' })
    if ((await seriesRow.count()) !== 1) {
      fail(`series-1440: expected one collapsed series row, found ${await seriesRow.count()}`)
    } else {
      if ((await attrOf(seriesRow, 'data-id')) !== v3.id) fail('series-1440: the collapsed row does not represent the newest revision')
      if ((await attrOf(seriesRow, 'data-version-count')) !== '3') fail('series-1440: the collapsed row does not carry data-version-count="3"')
      const pill = seriesRow.locator(ROW_VERSIONS)
      if ((await pill.count()) !== 1 || (await textOf(pill)) !== '3 versions') {
        fail(`series-1440: the series row pill reads ${JSON.stringify(await textOf(pill))}, expected "3 versions"`)
      } else log('series-1440: the collapsed row carries a subtle "3 versions" pill')
    }
    if ((await page.locator(ROW_VERSIONS).count()) !== 1) fail('series-1440: a standalone row grew a version pill')
    for (const standalone of ['Pricing spec', 'Order confirmation screen', 'Checkout flow prototype']) {
      if ((await page.locator(ROW, { hasText: standalone }).locator(ROW_VERSIONS).count()) !== 0) fail(`series-1440: standalone "${standalone}" has a version pill`)
    }

    await seriesRow.click()
    await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('series-1440: the series row did not open the viewer'))
    if (!(await waitViewerVersion(page, v3.id, 3, 3))) {
      /* failure recorded */
    }
    const seriesBar = page.locator(SERIES)
    if ((await seriesBar.count()) !== 1) fail('series-1440: the viewer header has no series bar')
    else {
      if ((await attrOf(seriesBar, 'data-newest')) !== 'true') fail('series-1440: the newest version is not marked newest')
      if ((await textOf(page.locator(LABEL))) !== 'v3 / 3') fail(`series-1440: version label is ${JSON.stringify(await textOf(page.locator(LABEL)))}, expected "v3 / 3"`)
      if (!(await page.locator(NEXT).isDisabled())) fail('series-1440: Next is enabled on the newest version')
      if (await page.locator(PREV).isDisabled()) fail('series-1440: Prev is disabled on the newest version')
      if (!(await page.locator(NEWEST).isDisabled())) fail('series-1440: Go to newest is enabled on the newest version')
      if ((await page.locator(OLDER).count()) !== 0) fail('series-1440: the newest version is labelled older')
      if ((await textOf(page.locator(VIEWER_TITLE))) !== 'Checkout flow v3') fail('series-1440: the viewer title is not the newest revision')
    }
    await waitFrameHeading(page, 'Checkout flow v3')
    const frame = await page.evaluate(() => {
      const f = document.querySelector('[data-testid="sandboxed-artifact-frame"] iframe')
      return f ? { sandbox: f.getAttribute('sandbox'), hasSrc: f.hasAttribute('src'), hasSrcDoc: Boolean(f.getAttribute('srcdoc')) } : null
    })
    if (!frame || frame.sandbox !== 'allow-scripts' || frame.hasSrc || !frame.hasSrcDoc) fail(`series-1440: the series frame is not sandboxed offline srcDoc: ${JSON.stringify(frame)}`)
    else log('series-1440: the newest version opens in the sandboxed srcDoc frame')

    // Prev steps to an older revision: clearly not newest, Go to newest enabled, row still selected.
    await page.locator(PREV).click()
    await waitViewerVersion(page, v2.id, 2, 3)
    if ((await textOf(page.locator(LABEL))) !== 'v2 / 3') fail(`series-1440: older label is ${JSON.stringify(await textOf(page.locator(LABEL)))}`)
    if ((await attrOf(seriesBar, 'data-newest')) !== 'false') fail('series-1440: the older version is still marked newest')
    if ((await textOf(page.locator(OLDER))) !== 'Older version') fail('series-1440: the older version is not marked "Older version"')
    if (await page.locator(NEWEST).isDisabled()) fail('series-1440: Go to newest is disabled on an older version')
    if (await page.locator(NEXT).isDisabled()) fail('series-1440: Next is disabled with a newer version available')
    if (await page.locator(PREV).isDisabled()) fail('series-1440: Prev is disabled with an older version available')
    if ((await textOf(page.locator(VIEWER_TITLE))) !== 'Checkout flow v2') fail('series-1440: the viewer title is not the older revision')
    await waitFrameHeading(page, 'Checkout flow v2')
    const selectedRows = await page.locator(ROW).evaluateAll((els) => els.filter((el) => el.getAttribute('aria-current') === 'true').map((el) => el.getAttribute('data-id')))
    if (selectedRows.length !== 1 || selectedRows[0] !== v3.id) fail(`series-1440: the collapsed row lost its selected state: ${JSON.stringify(selectedRows)}`)
    else log('series-1440: an older version is marked not newest while its collapsed row stays selected')
    if (!(await noHorizontalOverflow(page))) fail('series-1440: horizontal overflow on the older version')
    await shot(page, '1440x900')

    // Full screen over an older version starts on that version, not on the newest one it
    // was collapsed to, and steps the four collapsed rows.
    await page.locator('[data-testid="artifact-viewer-expand"]').click()
    const carousel = page.locator('[data-testid="artifact-carousel"]')
    await carousel.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('series-1440: Full screen did not open the carousel'))
    if ((await attrOf(carousel, 'data-id')) !== v2.id) fail(`series-1440: the carousel opened on ${await attrOf(carousel, 'data-id')}, expected the selected older revision`)
    if ((await attrOf(carousel, 'data-count')) !== '4') fail(`series-1440: the carousel steps ${await attrOf(carousel, 'data-count')} entries, expected 4 collapsed rows`)
    if ((await textOf(page.locator('[data-testid="artifact-carousel-position"]'))) !== '1 / 4') fail('series-1440: the carousel position did not start on the collapsed series row')
    if ((await textOf(page.locator('[data-testid="artifact-carousel"] header h2'))) !== 'Checkout flow v2') fail('series-1440: the carousel title is not the selected older revision')
    await page.keyboard.press('Escape')
    await carousel.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail('series-1440: Esc did not close the carousel'))
    if ((await attrOf(page.locator(VIEWER), 'data-id')) !== v2.id) fail('series-1440: closing the carousel did not leave the older revision selected')
    else log('series-1440: the carousel opens on the older revision and steps the collapsed rows')

    // Artifact-scoped state: pick the notes file, enter Annotate, then step forward.
    await page.locator(`${FILE}[data-file="checkout-notes-v2.md"]`).click()
    const notesLoaded = await page
      .waitForFunction(() => (document.querySelector('[data-testid="artifact-viewer-text"]')?.textContent || '').includes('Revision 2 of the checkout notes'), null, { timeout: 5000 })
      .then(() => true)
      .catch(() => false)
    if (!notesLoaded) fail('series-1440: the older version\'s notes file did not load')
    await page.locator(MODE_ANNOTATE).click()
    await page.locator(ANNOTATOR).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('series-1440: Annotate did not open the annotator'))
    if ((await attrOf(page.locator(MODE_ANNOTATE), 'aria-pressed')) !== 'true') fail('series-1440: Annotate is not pressed before the version switch')

    await page.locator(NEXT).click()
    await waitViewerVersion(page, v3.id, 3, 3)
    await waitFrameHeading(page, 'Checkout flow v3')
    if ((await attrOf(page.locator(MODE_INTERACT), 'aria-pressed')) !== 'true') fail('series-1440: Annotate carried over to the new version')
    if ((await page.locator(ANNOTATOR).count()) !== 0) fail('series-1440: the annotator carried over to the new version')
    if ((await page.locator(`${FILE}[data-file="checkout-flow-v3.html"]`).getAttribute('aria-current').catch(() => null)) !== 'true') {
      fail('series-1440: the picked file carried over to the new version instead of resetting to its primary file')
    }
    if ((await textOf(page.locator(LABEL))) !== 'v3 / 3') fail('series-1440: Next from v2 did not land on v3')
    if ((await textOf(page.locator(OLDER))) === 'Older version') fail('series-1440: v3 is labelled older after stepping forward')
    else log('series-1440: switching versions reloads the frame and resets picked file and annotate mode')

    // Step to the oldest end, then back up and Go to newest.
    await page.locator(PREV).click()
    await waitViewerVersion(page, v2.id, 2, 3)
    await page.locator(PREV).click()
    await waitViewerVersion(page, v1.id, 1, 3)
    await waitFrameHeading(page, 'Checkout flow v1')
    if ((await textOf(page.locator(LABEL))) !== 'v1 / 3') fail(`series-1440: oldest label is ${JSON.stringify(await textOf(page.locator(LABEL)))}`)
    if (!(await page.locator(PREV).isDisabled())) fail('series-1440: Prev is enabled on the oldest version')
    if (await page.locator(NEXT).isDisabled()) fail('series-1440: Next is disabled on the oldest version')
    if ((await textOf(page.locator(OLDER))) !== 'Older version') fail('series-1440: the oldest version is not marked older')
    await page.locator(NEXT).click()
    await waitViewerVersion(page, v2.id, 2, 3)
    await page.locator(NEWEST).click()
    await waitViewerVersion(page, v3.id, 3, 3)
    await waitFrameHeading(page, 'Checkout flow v3')
    if ((await page.locator(OLDER).count()) !== 0) fail('series-1440: Go to newest left the older badge up')
    if (!(await page.locator(NEWEST).isDisabled())) fail('series-1440: Go to newest is still enabled after going to newest')
    else log('series-1440: Prev/Next stop at the ends and Go to newest returns to the newest revision')
  }
  await ctx.close()
}

// ---- 2. Wide 3440x1440: collapsed list row + older version in the viewer ------------------
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await resetSeries()
  const stored = await seriesManifests()
  const v2 = stored?.byTitle['Checkout flow v2']
  const v3 = stored?.byTitle['Checkout flow v3']
  if (!v2 || !v3) {
    fail('series-3440: the API listing is missing the series revisions')
  } else {
    await openGallery(page)
    if ((await page.locator(ROW_VERSIONS).count()) !== 1) fail('series-3440: the gallery does not show one collapsed series row')
    await page.locator(ROW, { hasText: 'Checkout flow v3' }).click()
    await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('series-3440: the series row did not open the viewer'))
    await waitViewerVersion(page, v3.id, 3, 3)
    await page.locator(PREV).click()
    await waitViewerVersion(page, v2.id, 2, 3)
    await waitFrameHeading(page, 'Checkout flow v2')
    if ((await textOf(page.locator(OLDER))) !== 'Older version') fail('series-3440: the older badge is missing at 3440px')
    if (!(await noHorizontalOverflow(page))) fail('series-3440: horizontal overflow')
    else log('series-3440: collapsed list and older-version stepper render without overflow')
    await shot(page, '3440x1440')
  }
  await ctx.close()
}

// ---- 3. Phone 390x844: full-screen detail, >=36px touch targets, no overflow --------------
{
  const { ctx, page } = await newPage({ width: 390, height: 844 }, 2)
  await resetSeries()
  const stored = await seriesManifests()
  const v2 = stored?.byTitle['Checkout flow v2']
  const v3 = stored?.byTitle['Checkout flow v3']
  if (!v2 || !v3) {
    fail('series-390: the API listing is missing the series revisions')
  } else {
    await openGallery(page)
    const pill = page.locator(ROW, { hasText: 'Checkout flow v3' }).locator(ROW_VERSIONS)
    if ((await pill.count()) !== 1 || (await textOf(pill)) !== '3 versions') fail('series-390: the list does not show the version-count pill on the phone')
    if (!(await noHorizontalOverflow(page))) fail('series-390: horizontal overflow on the list')
    await shot(page, 'list-390x844')
    await page.locator(ROW, { hasText: 'Checkout flow v3' }).click()
    await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('series-390: the series row did not open the full-screen detail'))
    await waitViewerVersion(page, v3.id, 3, 3)
    await page.locator(PREV).click()
    await waitViewerVersion(page, v2.id, 2, 3)
    await waitFrameHeading(page, 'Checkout flow v2')
    if ((await textOf(page.locator(OLDER))) !== 'Older version') fail('series-390: the older badge is missing on the phone')
    if (!(await noHorizontalOverflow(page))) fail('series-390: horizontal overflow on the detail')
    const layout = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="artifact-viewer-series"]')
      const viewer = document.querySelector('[data-testid="artifact-viewer"]')
      if (!bar || !viewer) return null
      const ids = ['artifact-viewer-version-prev', 'artifact-viewer-version-next', 'artifact-viewer-go-newest']
      const boxes = ids.map((id) => {
        const el = document.querySelector(`[data-testid="${id}"]`)
        if (!el) return { id, missing: true }
        const b = el.getBoundingClientRect()
        return { id, width: b.width, height: b.height, left: b.left, right: b.right, top: b.top, bottom: b.bottom }
      })
      const br = bar.getBoundingClientRect()
      const vr = viewer.getBoundingClientRect()
      return {
        boxes,
        barInsideViewer: br.left >= vr.left - 0.5 && br.right <= vr.right + 0.5,
        boxesInsideBar: boxes.every((b) => !b.missing && b.left >= br.left - 0.5 && b.right <= br.right + 0.5),
        barOverflow: bar.scrollWidth > bar.clientWidth + 1,
        viewportWidth: window.innerWidth,
      }
    })
    if (!layout) fail('series-390: the series bar or viewer is missing')
    else {
      for (const box of layout.boxes) {
        if (box.missing) fail(`series-390: ${box.id} is missing`)
        else if (box.width < 36 || box.height < 36) fail(`series-390: ${box.id} is ${box.width.toFixed(1)}x${box.height.toFixed(1)}, expected >=36px touch target`)
      }
      if (!layout.barInsideViewer || !layout.boxesInsideBar) fail(`series-390: series controls spill out of the viewer: ${JSON.stringify(layout)}`)
      if (layout.barOverflow) fail('series-390: the series bar overflows horizontally')
      if (layout.boxes.every((b) => !b.missing && b.width >= 36 && b.height >= 36) && layout.barInsideViewer && layout.boxesInsideBar && !layout.barOverflow) {
        log('series-390: the stepper and Go to newest are >=36px touch targets inside the header')
      }
    }
    await shot(page, '390x844')
    // The stepper still works on the phone: next goes to v3, prev returns to v2.
    await page.locator(NEXT).click()
    await waitViewerVersion(page, v3.id, 3, 3)
    await waitFrameHeading(page, 'Checkout flow v3')
    if ((await page.locator(OLDER).count()) !== 0) fail('series-390: Next did not land on the newest version')
    await page.locator(PREV).click()
    await waitViewerVersion(page, v2.id, 2, 3)
    if ((await textOf(page.locator(LABEL))) !== 'v2 / 3') fail('series-390: Prev did not return to v2')
    else log('series-390: the stepper works on the phone')
  }
  await ctx.close()
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nartifacts series e2e: all gates passed')
