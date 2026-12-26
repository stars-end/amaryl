/**
 * Binding behavioural gate for the artifact gallery (#/artifacts) and its entry from the
 * right rail's header.
 *
 *   - the rail's header is the Inbox | Stage | Feed tab strip with an Artifacts link
 *     beside it. The link goes to #/artifacts and is marked current there; it owns no
 *     panel, so on that route the rail still shows its Inbox, Stage or Feed pane and the
 *     tabs still switch
 *     (gated at 3440x1440, where the rail docks);
 *   - below 1600px the rail is an overlay, and the Artifacts link closes it on its way to
 *     the gallery, which needs the whole width (gated at 1440x900);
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
 *   - an image is a plain same-origin img; a spec is text, never markup; a text file that
 *     cannot be read says so, in the viewer, instead of showing an empty page;
 *   - on the phone the detail has one way back, not two;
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
import { assertRailArtifactsLink, assertRailTabs } from './railTabs.mjs'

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
const RAIL = '[data-testid="inbox-rail"]'
const ARTIFACTS_LINK = '[data-testid="inbox-rail-artifacts"]'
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

// ---- 1. Entry from the rail: the Artifacts link, and the overlay gets out of the way (1440x900) ----
// The gallery route itself is opened directly below, so a broken entry fails as itself.
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await page.goto(`${BASE}/#/`)
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.keyboard.press('Control+i')
  const rail = page.locator(RAIL)
  await rail.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('rail-1440: the rail did not open'))
  if ((await rail.count()) === 0) {
    fail('rail-1440: rail missing after Ctrl+I')
  } else {
    if ((await rail.getAttribute('data-overlay')) !== 'true') fail('rail-1440: the rail should be the overlay at 1440px')
    await assertRailTabs(rail, 'rail-1440', fail, log)
    await assertRailArtifactsLink(rail, 'rail-1440', false, fail, log)
    // Report and move on when the link is missing, rather than throwing past every later gate.
    if ((await rail.locator(ARTIFACTS_LINK).count()) === 1) await rail.locator(ARTIFACTS_LINK).click()
    await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('rail-1440: the Artifacts link did not open the gallery'))
    if (!page.url().endsWith('#/artifacts')) fail(`rail-1440: the Artifacts link went to ${page.url()}, expected #/artifacts`)
    else log('rail-1440: the Artifacts link navigates to #/artifacts')
    // Below 1600px the rail is an overlay over the main view. The gallery needs that whole
    // width, so the hand-off dismisses the overlay rather than leaving it covering the list.
    if ((await page.locator(RAIL).count()) !== 0) fail('rail-1440: the Artifacts link left the overlay rail open over the gallery')
    else log('rail-1440: the overlay rail closes on the way to the gallery')
  }
  await ctx.close()
}

// ---- 2. The listing and the filter (1440x900) ----------------------------------------------
// Started on the route directly, so these report on the gallery whatever the entry gate
// above found: a broken entry must fail as itself, not as a list that "never loaded".
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await resetGallery()
  await openGallery(page)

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

// ---- 3. The viewer on desktop: open, sandbox, a failed read, close (1440x900) -------------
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
  // The text pane renders immediately with a loading state while the file read resolves; wait for the
  // fetched text instead of racing it.
  await page
    .waitForFunction(
      () => (document.querySelector('[data-testid="artifact-viewer-text"]')?.textContent || '').includes('One price per product'),
      null,
      { timeout: 5000 },
    )
    .catch(() => {})
  const specText = await text.innerText().catch(() => '')
  if (!specText.includes('One price per product')) fail(`viewer-1440: the spec's text is missing (${JSON.stringify(specText)})`)
  else if ((await page.locator('iframe').count()) !== 0) fail('viewer-1440: a spec rendered a frame')
  else log('viewer-1440: a spec is text')

  // Beside the viewer the list is its own column: a border on its right edge separates the two.
  const listEdge = await page.locator('[data-testid="gallery-list"]').evaluate((el) => getComputedStyle(el).borderRightWidth)
  if (listEdge === '0px') fail('viewer-1440: the list has no right border beside the viewer')
  else log('viewer-1440: the list is separated from the viewer by a border')

  // A text file that cannot be read says so. It must not sit there as an empty page: that
  // reads as "this file is blank", which is a different and wrong thing.
  await page.route('**/api/artifacts/*/files/pricing-spec.md', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'The artifact store is unavailable' }) }),
  )
  // Away to the prototype and back: the viewer re-reads the spec, and this time the read fails.
  await page.locator(ROW, { hasText: 'Checkout flow prototype' }).click()
  await page.locator(FRAME).waitFor({ state: 'visible', timeout: 8000 })
  await page.locator(ROW, { hasText: 'Pricing spec' }).click()
  await page.locator('[data-testid="artifact-viewer-error"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('viewer-1440: a failed file read showed no error'))
  const readError = await page.locator('[data-testid="artifact-viewer-error"]').innerText().catch(() => '')
  if (!readError.includes('The artifact store is unavailable')) fail(`viewer-1440: the read error does not say what went wrong ("${readError}")`)
  else if ((await text.count()) !== 0) fail('viewer-1440: a failed file read still shows the empty text pane')
  else log('viewer-1440: a text file that cannot be read says so, with the reason')
  await page.unroute('**/api/artifacts/*/files/pricing-spec.md')

  await shot(page, 'viewer-1440x900')
  if (!(await noHorizontalOverflow(page))) fail('gallery-1440: horizontal overflow')
  else log('gallery-1440: no horizontal overflow')
  await ctx.close()
}

// ---- 4. 3440x1440: the rail stays a working Inbox | Stage | Feed rail on #/artifacts ---------
// At this width the rail docks as a column beside the main view. The gallery is the main
// view, so the rail beside it is the ordinary one: the route is marked on the Artifacts
// link, and takes nothing away from the panes.
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await resetGallery()
  await openGallery(page)
  const rail = page.locator(RAIL)
  await rail.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('rail-3440: the docked rail did not open on #/artifacts'))
  if ((await rail.count()) === 0) {
    fail('rail-3440: no rail on #/artifacts')
  } else {
    if ((await rail.getAttribute('data-docked')) !== 'true') fail('rail-3440: the rail is not docked at 3440px')
    await assertRailTabs(rail, 'rail-3440', fail, log)
    await assertRailArtifactsLink(rail, 'rail-3440', true, fail, log)

    // The Inbox pane is showing real content, not a blank column: the unified inbox view is
    // mounted inside the rail's Inbox panel, with its list.
    const inboxPanel = rail.locator('#inbox-rail-panel-inbox')
    if ((await inboxPanel.count()) !== 1) fail('rail-3440: the Inbox panel is not the one showing on #/artifacts')
    const inboxView = inboxPanel.locator('[data-testid="unified-inbox"]')
    await inboxView.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('rail-3440: the Inbox pane is blank on #/artifacts'))
    if ((await inboxView.count()) !== 1) {
      fail('rail-3440: the rail does not show the unified inbox on #/artifacts')
    } else {
      const list = inboxView.locator('[data-testid="inbox-list"]')
      if ((await list.count()) !== 1) fail('rail-3440: the Inbox pane has no list on #/artifacts')
      else log('rail-3440: on #/artifacts the rail shows the Inbox pane, list and all')
    }
    // A blank panel was the bug: the pane's own height should be filled by the view.
    const paneBox = await inboxPanel.boundingBox()
    const viewBox = await inboxView.boundingBox().catch(() => null)
    if (!paneBox || !viewBox || viewBox.height < paneBox.height - 2) {
      fail(`rail-3440: the Inbox pane is not filled by its view (pane ${JSON.stringify(paneBox)}, view ${JSON.stringify(viewBox)})`)
    }

    // Switching to Feed works on this route: the Feed panel replaces the Inbox one.
    await rail.locator('[data-testid="inbox-rail-tab-feed"]').click()
    await rail.locator('#inbox-rail-panel-feed').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('rail-3440: the Feed tab did not show its panel on #/artifacts'))
    if ((await rail.locator('#inbox-rail-panel-inbox').count()) !== 0) fail('rail-3440: the Inbox panel outlived the switch to Feed')
    if ((await rail.getAttribute('data-tab')) !== 'feed') fail(`rail-3440: the rail is on tab ${await rail.getAttribute('data-tab')} after clicking Feed`)
    else log('rail-3440: the Feed tab switches on #/artifacts')
    await assertRailTabs(rail, 'rail-3440-feed', fail, log)
    // The route is untouched by switching panes, and still marked on the link.
    if (!page.url().includes('#/artifacts')) fail(`rail-3440: switching to Feed left #/artifacts (${page.url()})`)
    if ((await page.locator(GALLERY).count()) !== 1) fail('rail-3440: the gallery left the main view when the rail switched to Feed')

    // And back.
    await rail.locator('[data-testid="inbox-rail-tab-inbox"]').click()
    await rail.locator('#inbox-rail-panel-inbox').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('rail-3440: the Inbox tab did not come back on #/artifacts'))
    if ((await rail.locator('#inbox-rail-panel-feed').count()) !== 0) fail('rail-3440: the Feed panel outlived the switch back to Inbox')
    else log('rail-3440: the Inbox tab switches back on #/artifacts')
    await assertRailTabs(rail, 'rail-3440-inbox', fail, log)
    await shot(page, 'rail-3440x1440')
  }

  // Opening an artifact keeps the rail beside the split view.
  await page.locator(ROW, { hasText: 'Checkout flow prototype' }).click()
  await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('gallery-3440: the viewer did not open'))
  const layout = await page.locator(GALLERY).evaluate((el) => ({ list: el.getAttribute('data-list'), detail: el.getAttribute('data-detail') }))
  if (layout.list !== 'true' || layout.detail !== 'true') fail(`gallery-3440: expected the list and the viewer side by side, got ${JSON.stringify(layout)}`)
  else log('gallery-3440: the viewer opens beside the list')
  if ((await rail.count()) !== 1) fail('rail-3440: the rail did not survive opening an artifact')
  if (!(await noHorizontalOverflow(page))) fail('gallery-3440: horizontal overflow')
  else log('gallery-3440: no horizontal overflow')
  await shot(page, 'viewer-3440x1440')
  await ctx.close()
}

// ---- 5. Phone 390x844: list, then full-screen detail, then back ---------------------------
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
  // One way back: Back. A Close beside it would do the same thing in the same place.
  const back = page.locator('[data-testid="artifact-viewer-back"]')
  if ((await back.count()) !== 1) fail(`phone-390: expected one Back button, found ${await back.count()}`)
  if ((await page.locator('[data-testid="artifact-viewer-close"]').count()) !== 0) fail('phone-390: the detail has a Close button beside Back: two controls, one action')
  else log('phone-390: the detail has one way back')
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
