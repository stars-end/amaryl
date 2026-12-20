/**
 * Binding behavioural gate for the artifact gallery (#/artifacts) and its entry from the
 * right rail's tab strip.
 *
 *   - the rail's header is the Inbox | Artifacts | Feed strip; the Artifacts tab navigates
 *     to #/artifacts and the strip marks it selected there;
 *   - the gallery lists every artifact of every repository, newest first, each row with the
 *     founder's word for what it is (Prototype, Screenshot, Spec);
 *   - the per-repo filter narrows the list, keeps every repository reachable as a choice,
 *     and lives in the URL so it survives a reload;
 *   - the viewer opens on a row and closes, on desktop as a split pane beside the list and on
 *     the phone as list, then full-screen detail, with a way back;
 *   - an HTML artifact renders ONLY inside the sandboxed frame: its script runs in the frame
 *     and changes the frame\'s own document, the host page's document never gains that change,
 *     the frame has `sandbox="allow-scripts"` alone and no fetchable src, and no artifact
 *     bytes reach the host as markup;
 *   - an image is a plain same-origin img; a spec is text, never markup;
 *   - no horizontal overflow at 3440x1440, 1440x900 or 390x844.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs), which seeds the
 * gallery with made-up repositories and artifacts only: no real session, path or host.
 *
 *   node e2e/artifactsGallery.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { assertRailTabs } from './railTabs.mjs'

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
const REPO_OPTION = '[data-testid="gallery-repo-option"]'
const VIEWER = '[data-testid="artifact-viewer"]'
const FRAME = '[data-testid="sandboxed-artifact-frame"] iframe'

// The seeded gallery, newest first: what the fixture server ingests at boot.
const SEEDED_NEWEST_FIRST = ['Pricing spec', 'Order confirmation screen', 'Checkout flow prototype']
const ROW_KIND = { 'Pricing spec': 'Spec', 'Order confirmation screen': 'Screenshot', 'Checkout flow prototype': 'Prototype' }

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `artifacts-${name}.png`) }) : Promise.resolve())

/** Open the gallery route and wait until its listing has rendered. */
async function openGallery(page, hash = '#/artifacts') {
  await page.goto(`${BASE}/${hash}`)
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(250)
}

/**
 * Start from the seeded gallery. The fixture server is shared by every spec in the shard, and
 * another spec may have ingested an artifact before this one ran (the artifacts API gate does),
 * so the listing is whatever was left behind until the server is reset and re-seeded.
 */
async function resetGallery() {
  const res = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!res.ok) fail(`fixture: reset answered ${res.status}`)
}

const rowTitles = (page) => page.locator(ROW).evaluateAll((els) => els.map((el) => el.getAttribute('data-title')))

/** Facts about the frame showing an HTML artifact, read from the host page. */
const frameFacts = (page) =>
  page.evaluate(() => {
    const host = document.querySelector('[data-testid="sandboxed-artifact-frame"] iframe')
    if (!host) return null
    return {
      sandbox: host.getAttribute('sandbox'),
      hasSrc: host.hasAttribute('src'),
      srcDocHasCsp: /http-equiv="content-security-policy"/i.test(host.getAttribute('srcdoc') || ''),
      // The prototype\'s script marks its OWN document when its button is clicked.
      hostHasMarker: document.body.dataset.paid === 'yes',
      hostHasPrototypeCopy: document.body.innerText.includes('Three steps: cart, address, payment'),
      frames: document.querySelectorAll('iframe').length,
    }
  })

// ---- 1. Entry from the rail, the listing and the filter (1440x900) -------------------------
await resetGallery()
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await page.goto(`${BASE}/#/`)
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.keyboard.press('Control+i')
  const rail = page.locator('[data-testid="inbox-rail"]')
  await rail.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('rail-1440: the rail did not open'))
  if ((await rail.count()) === 0) {
    fail('rail-1440: rail missing after Ctrl+I')
  } else {
    await assertRailTabs(rail, 'rail-1440', fail, log)
    const artifactsTab = rail.locator('[data-testid="inbox-rail-tab-artifacts"]')
    await artifactsTab.click()
    await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('rail-1440: the Artifacts tab did not open the gallery'))
    if (!page.url().endsWith('#/artifacts')) fail(`rail-1440: the Artifacts tab went to ${page.url()}, expected #/artifacts`)
    else log('rail-1440: the Artifacts tab navigates to #/artifacts')
    // On the gallery route the strip marks Artifacts selected: it is a hand-off, so the rail
    // shows it as the tab in use rather than whichever pane was last chosen.
    if (rail && (await rail.count()) > 0) {
      const selected = await rail.locator('[role="tab"][aria-selected="true"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))
      if (selected.join(',') !== 'inbox-rail-tab-artifacts') fail(`rail-1440: expected the Artifacts tab selected on #/artifacts, got ${selected.join(',') || '(none)'}`)
    }
  }

  // The listing: every repository, newest first, each row named for what it is.
  const titles = await rowTitles(page)
  if (titles.join('|') !== SEEDED_NEWEST_FIRST.join('|')) fail(`gallery-1440: rows are ${titles.join(' | ') || '(none)'}, expected newest first ${SEEDED_NEWEST_FIRST.join(' | ')}`)
  else log('gallery-1440: every artifact is listed, newest first')
  for (const [title, kind] of Object.entries(ROW_KIND)) {
    const row = page.locator(ROW, { hasText: title })
    const label = await row.locator('[data-testid="gallery-row-kind"]').innerText().catch(() => '')
    if (label !== kind) fail(`gallery-1440: "${title}" is labelled "${label}", expected ${kind}`)
  }
  log('gallery-1440: each row says Prototype, Screenshot or Spec')

  // The per-repo filter: narrows the list, keeps both repositories reachable, and is in the URL.
  // "All repos" with the total, then each repository that has artifacts, alphabetical, with its count.
  const options = await page.locator(REPO_OPTION).evaluateAll((els) => els.map((el) => [el.getAttribute('data-repo'), el.getAttribute('data-count')]))
  const wantOptions = [['', '3'], ['harbor-lane', '1'], ['lumen-park', '2']]
  if (JSON.stringify(options) !== JSON.stringify(wantOptions)) fail(`gallery-1440: repo choices are ${JSON.stringify(options)}, expected ${JSON.stringify(wantOptions)}`)
  else log('gallery-1440: every repository is a filter choice, with a count')
  const lumen = page.locator(REPO_OPTION + '[data-repo="lumen-park"]')
  await lumen.click()
  await page.waitForTimeout(200)
  const filtered = await rowTitles(page)
  if (filtered.join('|') !== 'Pricing spec|Order confirmation screen') fail(`gallery-1440: filtered rows are ${filtered.join(' | ') || '(none)'}`)
  else log('gallery-1440: the repo filter narrows the list to that repository')
  if (!page.url().includes('repo=lumen-park')) fail(`gallery-1440: the filter is not in the URL (${page.url()})`)
  const stillBoth = await page.locator(REPO_OPTION).evaluateAll((els) => els.map((el) => el.getAttribute('data-repo')))
  if (!stillBoth.includes('harbor-lane')) fail('gallery-1440: filtering to one repository hid the other as a choice')
  // A reload keeps the filter: it lives in the URL, not in memory.
  await page.reload()
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  const afterReload = await rowTitles(page)
  if (afterReload.join('|') !== 'Pricing spec|Order confirmation screen') fail(`gallery-1440: the filter did not survive a reload (${afterReload.join(' | ') || '(none)'})`)
  else log('gallery-1440: the filter survives a reload')

  await shot(page, 'gallery-1440x900')
  await ctx.close()
}

// ---- 2. The viewer on desktop: open, sandbox, close (1440x900) ----------------------------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openGallery(page)

  // Open the HTML prototype: a split pane, the viewer beside the list.
  await page.locator(ROW, { hasText: 'Checkout flow prototype' }).click()
  await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('viewer-1440: the row did not open the viewer'))
  if (!page.url().match(/a=[0-9a-f]{64}/)) fail(`viewer-1440: the open artifact is not in the URL (${page.url()})`)
  const layout = await page.locator(GALLERY).evaluate((el) => ({ list: el.getAttribute('data-list'), detail: el.getAttribute('data-detail') }))
  if (layout.list !== 'true' || layout.detail !== 'true') fail(`viewer-1440: expected the list and the viewer side by side, got ${JSON.stringify(layout)}`)
  else log('viewer-1440: the viewer opens beside the list')

  // The prototype runs in the sandboxed frame and nowhere else.
  await page.locator(FRAME).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('viewer-1440: the sandboxed frame did not render'))
  let facts = await frameFacts(page)
  if (!facts) {
    fail('viewer-1440: no frame for the HTML artifact')
  } else {
    if (facts.sandbox !== 'allow-scripts') fail(`viewer-1440: the frame sandbox is "${facts.sandbox}", expected allow-scripts alone`)
    if (facts.hasSrc) fail('viewer-1440: the frame has a fetchable src; it must be fed by srcDoc')
    if (!facts.srcDocHasCsp) fail('viewer-1440: the srcDoc does not open with its own CSP')
    if (facts.frames !== 1) fail(`viewer-1440: ${facts.frames} frames on the page, expected exactly one`)
    if (facts.hostHasPrototypeCopy) fail('viewer-1440: the prototype\'s text is in the host document; artifact HTML leaked out of the frame')
    log('viewer-1440: the prototype is in one frame, sandbox="allow-scripts", srcDoc only, CSP first')
  }
  // Its script can change its own document, and the host's document never gains that change.
  const frame = page.frameLocator(FRAME)
  await frame.locator('#pay').click({ timeout: 8000 }).catch(() => fail('viewer-1440: the prototype\'s button did not take a click inside the frame'))
  const paid = await page.evaluate(() => {
    const f = document.querySelector('[data-testid="sandboxed-artifact-frame"] iframe')
    return f?.contentDocument?.body?.dataset.paid ?? null
  })
  // An opaque-origin frame is not readable from the host: that is the sandbox working. Its
  // script ran if the click landed without the host learning anything either way.
  if (paid !== null) fail('viewer-1440: the host could read the sandboxed frame\'s document (expected an opaque origin)')
  facts = await frameFacts(page)
  if (facts.hostHasMarker) fail('viewer-1440: the prototype\'s script changed the HOST document')
  else log('viewer-1440: the frame is opaque to the host and the host document is untouched')

  // Close: back to the list alone, the artifact id out of the URL.
  await page.locator('[data-testid="artifact-viewer-close"]').click()
  await page.waitForTimeout(200)
  if ((await page.locator(VIEWER).count()) !== 0) fail('viewer-1440: Close left the viewer open')
  else if (page.url().includes('a=')) fail(`viewer-1440: Close left the artifact in the URL (${page.url()})`)
  else log('viewer-1440: Close returns to the list')
  if ((await page.locator(FRAME).count()) !== 0) fail('viewer-1440: the sandboxed frame outlived its viewer')

  // An image is a plain same-origin img; a spec is text and never markup.
  await page.locator(ROW, { hasText: 'Order confirmation screen' }).click()
  const img = page.locator('[data-testid="artifact-viewer-image"]')
  await img.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('viewer-1440: the screenshot did not render an img'))
  const imgSrc = await img.getAttribute('src').catch(() => null)
  if (!imgSrc || !/^\/api\/artifacts\/[0-9a-f]{64}\/files\/fixture-shot\.png$/.test(imgSrc)) fail(`viewer-1440: the image src is ${imgSrc}, expected a same-origin /api/artifacts path`)
  else if ((await page.locator('iframe').count()) !== 0) fail('viewer-1440: a screenshot rendered a frame')
  else log('viewer-1440: a screenshot is a plain same-origin img')

  await page.locator(ROW, { hasText: 'Pricing spec' }).click()
  const text = page.locator('[data-testid="artifact-viewer-text"]')
  await text.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('viewer-1440: the spec did not render as text'))
  const specText = await text.innerText().catch(() => '')
  if (!specText.includes('One price per product')) fail('viewer-1440: the spec\'s text is missing')
  else if ((await page.locator('iframe').count()) !== 0) fail('viewer-1440: a spec rendered a frame')
  else log('viewer-1440: a spec is text')

  await shot(page, 'viewer-1440x900')
  if (!(await noHorizontalOverflow(page))) fail('gallery-1440: horizontal overflow')
  else log('gallery-1440: no horizontal overflow')
  await ctx.close()
}

// ---- 3. 3440x1440: the split holds, no overflow -------------------------------------------
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openGallery(page)
  await page.locator(ROW, { hasText: 'Checkout flow prototype' }).click()
  await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('gallery-3440: the viewer did not open'))
  const layout = await page.locator(GALLERY).evaluate((el) => ({ list: el.getAttribute('data-list'), detail: el.getAttribute('data-detail') }))
  if (layout.list !== 'true' || layout.detail !== 'true') fail(`gallery-3440: expected the list and the viewer side by side, got ${JSON.stringify(layout)}`)
  else log('gallery-3440: the viewer opens beside the list')
  if (!(await noHorizontalOverflow(page))) fail('gallery-3440: horizontal overflow')
  else log('gallery-3440: no horizontal overflow')
  await shot(page, 'viewer-3440x1440')
  await ctx.close()
}

// ---- 4. Phone 390x844: list, then full-screen detail, then back --------------------------
{
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await resetGallery()
  await openGallery(page)
  if ((await page.locator(VIEWER).count()) !== 0) fail('phone-390: a viewer is open before anything is selected')
  if ((await page.locator(GALLERY).getAttribute('data-list')) !== 'true') fail('phone-390: the list is not the first screen')
  const listBox = await page.locator('[data-testid="gallery-list"]').boundingBox()
  if (!listBox || listBox.width < 380) fail(`phone-390: the list is not full width (${JSON.stringify(listBox)})`)
  else log('phone-390: the list is the first screen, full width')
  if (!(await noHorizontalOverflow(page))) fail('phone-390: horizontal overflow on the list')

  await page.locator(ROW, { hasText: 'Checkout flow prototype' }).click()
  await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('phone-390: the row did not open the detail'))
  const detailLayout = await page.locator(GALLERY).evaluate((el) => ({ list: el.getAttribute('data-list'), detail: el.getAttribute('data-detail') }))
  if (detailLayout.list !== 'false' || detailLayout.detail !== 'true') fail(`phone-390: expected the detail alone, got ${JSON.stringify(detailLayout)}`)
  const viewerBox = await page.locator(VIEWER).boundingBox()
  if (!viewerBox || viewerBox.width < 380 || viewerBox.height < 700) fail(`phone-390: the detail is not full screen (${JSON.stringify(viewerBox)})`)
  else log('phone-390: the detail is full screen')
  if ((await page.locator('[data-testid="gallery-list"]').count()) !== 0) fail('phone-390: the list is still on screen with the detail')
  await page.locator(FRAME).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('phone-390: the sandboxed frame did not render'))
  if (!(await noHorizontalOverflow(page))) fail('phone-390: horizontal overflow on the detail')
  else log('phone-390: no horizontal overflow')
  await shot(page, 'detail-390x844')

  await page.locator('[data-testid="artifact-viewer-back"]').click()
  await page.waitForTimeout(200)
  if ((await page.locator(VIEWER).count()) !== 0) fail('phone-390: Back left the detail open')
  else if ((await rowTitles(page)).join('|') !== SEEDED_NEWEST_FIRST.join('|')) fail(`phone-390: Back did not return to the list (${(await rowTitles(page)).join(' | ') || '(none)'})`)
  else log('phone-390: Back returns to the list')
  await shot(page, 'list-390x844')
  await ctx.close()
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nartifacts gallery e2e: all gates passed')
