/**
 * Binding behavioural gate for the guided code review viewer (#/review).
 *
 *   - Walkthrough lists the guide's chapters in guide order, each with its
 *     overview and files, and appends the `unplacedFiles` chapter last;
 *   - each chapter has a Reviewed checkbox; ticking one survives switching to
 *     All files and back;
 *   - All files lists every file in the patch, including a pure rename (old
 *     and new paths) and a binary asset;
 *   - the diff is side-by-side on desktop with old/new line numbers, hunk
 *     headers, and syntax-highlighted tokens rendered as text;
 *   - a guide that fails coverage validation shows an alert naming the
 *     missing, unknown, and duplicate files, and renders no diff or tabs;
 *   - a 404 from `/api/review` renders a calm "No review loaded" empty state,
 *     inset from the 390px phone edges;
 *   - on a phone the diff falls back to a unified single column;
 *   - there are no comment or approve controls;
 *   - no horizontal overflow at 3440x1440, 1440x900 or 390x844;
 *   - review PNGs at 3440x1440 (dpr 1), 1440x900 (dpr 2) and 390x844.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs), which
 * serves `reviewFixture.mjs` on `/api/review`. No real PR, session or host.
 *
 *   node e2e/guidedReview.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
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

const REVIEW = '[data-testid="guided-review"]'
const TAB_WALKTHROUGH = '[data-testid="review-tab-walkthrough"]'
const TAB_ALL_FILES = '[data-testid="review-tab-all-files"]'
const CHAPTER = '[data-testid="review-chapter"]'
const REVIEWED = '[data-testid="review-chapter-reviewed"]'
const FILE = '[data-testid="review-file"]'
const DIFF = '[data-testid="review-diff"]'
const INVALID = '[data-testid="review-invalid-guide"]'
const EMPTY = '[data-testid="review-empty-state"]'

const PATCH_PATHS = [
  'src/server/checkout.ts',
  'src/server/pricing.ts',
  'src/legacy/cart.ts',
  'src/client/cartStoreV2.ts',
  'assets/checkout-banner.png',
  'docs/checkout-notes.md',
]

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
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `review-${name}.png`) }) : Promise.resolve())

async function resetReview() {
  const res = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!res.ok) fail(`fixture: reset answered ${res.status}`)
}

async function setReviewFixture(fixture) {
  const res = await fetch(`${BASE}/__fixture/review?fixture=${encodeURIComponent(fixture)}`, { method: 'POST' })
  if (!res.ok) fail(`fixture: review=${fixture} answered ${res.status}`)
}

async function openReview(page) {
  await page.goto(`${BASE}/#/review`)
  await page.locator(REVIEW).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(CHAPTER).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(200)
}

const chapterTitles = (page) =>
  page.locator(CHAPTER).evaluateAll((els) => els.map((el) => el.getAttribute('data-chapter-title')))

const chapterFilePaths = (page) =>
  page.locator(`${CHAPTER} ${FILE}`).evaluateAll((els) => els.map((el) => el.getAttribute('data-file')))

const allFilePaths = (page) =>
  page.locator(`${FILE}[data-scope="all-files"]`).evaluateAll((els) => els.map((el) => el.getAttribute('data-file')))

const checked = async (locator) => (await locator.getAttribute('aria-checked')) === 'true'

// ---- 1. Desktop 1440x900 @2x: Walkthrough, Reviewed, All files, no overflow ----------------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 2)
  await resetReview()
  await openReview(page)

  if ((await page.locator('[data-testid="review-title"]').innerText()) !== 'Checkout flow review') {
    fail('review-1440: the guide title is missing')
  } else {
    log('review-1440: the guide title renders')
  }
  if (!(await page.locator('[data-testid="review-intent"]').innerText()).includes('server request path')) {
    fail('review-1440: the guide intent is missing')
  }

  const titles = await chapterTitles(page)
  const wantTitles = ['Request path', 'Client handoff', 'Unplaced files']
  if (titles.join('|') !== wantTitles.join('|')) {
    fail(`review-1440: chapters are ${titles.join(' | ') || '(none)'}, expected ${wantTitles.join(' | ')}`)
  } else {
    log('review-1440: Walkthrough shows chapters in guide order, unplaced chapter last')
  }

  const firstChapter = page.locator(CHAPTER).nth(0)
  const secondChapter = page.locator(CHAPTER).nth(1)
  const unplacedChapter = page.locator(CHAPTER).nth(2)
  if (!(await firstChapter.innerText()).includes('Splits tax out of the checkout total')) {
    fail('review-1440: the first chapter overview is missing')
  }
  if ((await unplacedChapter.getAttribute('data-unplaced')) !== 'true') {
    fail('review-1440: the unplaced chapter is not marked unplaced')
  }
  const chapterPaths = await chapterFilePaths(page)
  const wantChapterPaths = [
    'src/server/checkout.ts',
    'src/server/pricing.ts',
    'src/legacy/cart.ts',
    'src/client/cartStoreV2.ts',
    'assets/checkout-banner.png',
    'docs/checkout-notes.md',
  ]
  if (chapterPaths.join('|') !== wantChapterPaths.join('|')) {
    fail(`review-1440: Walkthrough files are ${chapterPaths.join(' | ')}, expected ${wantChapterPaths.join(' | ')}`)
  } else {
    log('review-1440: every chapter shows its guide files, and the unplaced file lands in the last chapter')
  }

  // Side-by-side diff on desktop, with line numbers, hunk headers, and syntax tokens.
  const diff = page.locator(DIFF).first()
  if ((await diff.getAttribute('data-layout')) !== 'side-by-side') {
    fail(`review-1440: diff layout is ${await diff.getAttribute('data-layout')}, expected side-by-side`)
  } else {
    log('review-1440: desktop diff is side-by-side')
  }
  if ((await page.locator(DIFF).count()) < 4) {
    fail(`review-1440: expected diffs for each textual file, found ${await page.locator(DIFF).count()}`)
  }
  if ((await diff.locator('[data-testid="review-hunk"]').count()) < 2) {
    fail('review-1440: the multi-hunk file did not render both hunk headers')
  }
  if ((await diff.locator('[data-testid="review-line-number"][data-side="old"]').count()) === 0) {
    fail('review-1440: side-by-side diff has no old line numbers')
  }
  if ((await diff.locator('[data-testid="review-line-number"][data-side="new"]').count()) === 0) {
    fail('review-1440: side-by-side diff has no new line numbers')
  }
  if ((await page.locator(`${CHAPTER} [data-token="keyword"]`).count()) === 0) {
    fail('review-1440: syntax tokens were not rendered')
  } else {
    log('review-1440: diff shows old/new line numbers, hunk headers, and syntax tokens')
  }
  if ((await page.locator('[data-testid="review-binary-note"]').count()) !== 1) {
    fail('review-1440: the binary file has no binary note')
  }
  const renameHeader = await page.locator(`${FILE}[data-file="src/client/cartStoreV2.ts"] [data-testid="review-file-path"]`).innerText()
  if (!renameHeader.includes('src/client/cartStore.ts') || !renameHeader.includes('src/client/cartStoreV2.ts')) {
    fail(`review-1440: renamed file header is "${renameHeader}", expected both paths`)
  }
  if ((await page.locator('[data-testid="review-no-text-diff"]').count()) < 1) {
    fail('review-1440: the rename-only file did not explain there are no textual changes')
  }

  // No comment or approve controls anywhere in the viewer.
  if ((await page.locator(`${REVIEW} textarea`).count()) !== 0) fail('review-1440: a textarea/comment box is present')
  if ((await page.locator(`${REVIEW} [data-testid*="comment"], ${REVIEW} [data-testid*="approve"]`).count()) !== 0) {
    fail('review-1440: a comment or approve control is present')
  } else {
    log('review-1440: no comment or approve controls')
  }

  // Tick the first chapter Reviewed, switch to All files, then back: the tick survives.
  const firstReviewed = firstChapter.locator(REVIEWED)
  if (await checked(firstReviewed)) fail('review-1440: the first chapter starts Reviewed')
  await firstReviewed.click()
  if (!(await checked(firstReviewed))) fail('review-1440: clicking Reviewed did not tick the checkbox')
  if ((await firstChapter.getAttribute('data-reviewed')) !== 'true') fail('review-1440: the chapter did not record Reviewed')
  else log('review-1440: ticking Reviewed marks the chapter reviewed')

  await page.locator(TAB_ALL_FILES).click()
  await page.locator('[data-testid="review-all-files"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('review-1440: All files did not open'))
  if ((await page.locator(TAB_ALL_FILES).getAttribute('aria-selected')) !== 'true') {
    fail('review-1440: All files tab is not selected after clicking it')
  }
  const listed = await allFilePaths(page)
  if (listed.join('|') !== PATCH_PATHS.join('|')) {
    fail(`review-1440: All files lists ${listed.join(' | ') || '(none)'}, expected every patch file ${PATCH_PATHS.join(' | ')}`)
  } else {
    log('review-1440: All files lists every patch file in patch order')
  }
  const renamed = page.locator(`${FILE}[data-scope="all-files"][data-file="src/client/cartStoreV2.ts"]`)
  if ((await renamed.getAttribute('data-renamed')) !== 'true') fail('review-1440: renamed file is not flagged renamed in All files')
  if ((await renamed.getAttribute('data-old-path')) !== 'src/client/cartStore.ts') fail('review-1440: renamed file is missing its old path')
  const binary = page.locator(`${FILE}[data-scope="all-files"][data-file="assets/checkout-banner.png"]`)
  if ((await binary.getAttribute('data-binary')) !== 'true') fail('review-1440: binary file is not flagged binary in All files')
  if ((await binary.locator('[data-testid="review-binary-note"]').count()) !== 1) fail('review-1440: binary file has no note in All files')
  const deleted = page.locator(`${FILE}[data-scope="all-files"][data-file="src/legacy/cart.ts"]`)
  if ((await deleted.getAttribute('data-deleted')) !== 'true') fail('review-1440: deleted file is not flagged deleted in All files')
  else log('review-1440: All files covers renamed, binary, and deleted files')
  await shot(page, 'all-files-1440x900@2x')

  await page.locator(TAB_WALKTHROUGH).click()
  await page.locator('[data-testid="review-walkthrough"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('review-1440: Walkthrough did not come back'))
  const restored = page.locator(CHAPTER).nth(0).locator(REVIEWED)
  if (!(await checked(restored))) fail('review-1440: the Reviewed tick did not survive switching to All files and back')
  else log('review-1440: Reviewed survives switching to All files and back')
  if (await checked(page.locator(CHAPTER).nth(1).locator(REVIEWED))) {
    fail('review-1440: an unticked chapter became reviewed')
  }

  if (!(await noHorizontalOverflow(page))) fail('review-1440: horizontal overflow')
  else log('review-1440: no horizontal overflow')
  await shot(page, 'walkthrough-1440x900@2x')
  await ctx.close()
}

// ---- 2. Desktop 3440x1440 (dpr 1): full walkthrough + All files -----------------------------
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 }, 1)
  await resetReview()
  await openReview(page)
  const titles = await chapterTitles(page)
  if (titles.join('|') !== 'Request path|Client handoff|Unplaced files') {
    fail(`review-3440: chapters are ${titles.join(' | ') || '(none)'}`)
  }
  if ((await page.locator(DIFF).first().getAttribute('data-layout')) !== 'side-by-side') {
    fail('review-3440: diff is not side-by-side')
  }
  if (!(await noHorizontalOverflow(page))) fail('review-3440: horizontal overflow')
  else log('review-3440: no horizontal overflow')
  await shot(page, 'walkthrough-3440x1440')
  await page.locator(TAB_ALL_FILES).click()
  await page.locator('[data-testid="review-all-files"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('review-3440: All files did not open'))
  if ((await allFilePaths(page)).join('|') !== PATCH_PATHS.join('|')) fail('review-3440: All files does not list every patch file')
  if (!(await noHorizontalOverflow(page))) fail('review-3440: horizontal overflow on All files')
  await shot(page, 'all-files-3440x1440')
  await ctx.close()
}

// ---- 3. Invalid guide: alert names missing/unknown/duplicate, no diff -----------------------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 1)
  await resetReview()
  await setReviewFixture('invalid')
  await page.goto(`${BASE}/#/review`)
  await page.locator(INVALID).waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail('invalid-1440: the invalid-guide alert did not render'))
  const alert = page.locator(INVALID)
  if ((await alert.getAttribute('role')) !== 'alert') fail('invalid-1440: the invalid-guide message is not an alert')
  const alertText = await alert.innerText()
  for (const name of ['src/client/cartStoreV2.ts', 'assets/checkout-banner.png', 'docs/checkout-notes.md', 'src/server/ghost.ts', 'src/server/checkout.ts']) {
    if (!alertText.includes(name)) fail(`invalid-1440: alert does not name ${name}`)
  }
  for (const word of ['missing', 'unknown', 'duplicate']) {
    if (!alertText.toLowerCase().includes(word)) fail(`invalid-1440: alert does not say ${word}`)
  }
  if ((await page.locator(DIFF).count()) !== 0) fail('invalid-1440: a diff rendered despite the invalid guide')
  if ((await page.locator(TAB_WALKTHROUGH).count()) !== 0) fail('invalid-1440: tabs rendered despite the invalid guide')
  if ((await page.locator('[data-testid="review-invalid-missing"]').count()) !== 1) fail('invalid-1440: missing files list is missing')
  if ((await page.locator('[data-testid="review-invalid-unknown"]').count()) !== 1) fail('invalid-1440: unknown files list is missing')
  if ((await page.locator('[data-testid="review-invalid-duplicate"]').count()) !== 1) fail('invalid-1440: duplicate files list is missing')
  if (!(await noHorizontalOverflow(page))) fail('invalid-1440: horizontal overflow')
  else log('invalid-1440: alert names missing/unknown/duplicate files and shows no diff')
  await shot(page, 'invalid-guide-1440x900')

  // The fixture reset returns the route to the valid review.
  await resetReview()
  await page.reload()
  await page.locator(TAB_WALKTHROUGH).waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail('invalid-1440: reset did not restore the valid review'))
  if ((await page.locator(INVALID).count()) !== 0) fail('invalid-1440: the invalid-guide alert survived reset')
  await ctx.close()
}

// ---- 4. Empty state (404): calm "No review loaded" card, inset from the edges --------------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 1)
  await resetReview()
  await setReviewFixture('notFound')
  await page.goto(`${BASE}/#/review`)
  await page.locator(EMPTY).waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail('empty-1440: the no-review empty state did not render'))
  const empty = page.locator(EMPTY)
  if ((await empty.getAttribute('role')) !== 'status') fail('empty-1440: the empty state is not a status message')
  const emptyText = await empty.innerText()
  if (!emptyText.includes('No review loaded. Reviews open here when a session sends one.')) {
    fail(`empty-1440: the empty state copy is wrong: ${JSON.stringify(emptyText)}`)
  }
  if ((await page.locator('[data-testid="review-error"]').count()) !== 0) fail('empty-1440: a fetch error alert rendered instead of the empty state')
  if ((await page.locator(TAB_WALKTHROUGH).count()) !== 0) fail('empty-1440: tabs rendered with no review')
  if ((await page.locator(DIFF).count()) !== 0) fail('empty-1440: a diff rendered with no review')
  const deskBox = await empty.boundingBox()
  if (!deskBox || deskBox.x < 8) fail(`empty-1440: the empty-state card touches the left edge (x=${deskBox?.x})`)
  if (!deskBox || deskBox.x + deskBox.width > 1440 - 8 + 1) {
    fail(`empty-1440: the empty-state card touches the right edge (right=${deskBox ? deskBox.x + deskBox.width : null})`)
  }
  const deskPad = await page.locator(REVIEW).evaluate((el) => {
    const s = getComputedStyle(el)
    return { left: parseFloat(s.paddingLeft), right: parseFloat(s.paddingRight) }
  })
  if (!(deskPad.left >= 8) || !(deskPad.right >= 8)) {
    fail(`empty-1440: the empty-state wrapper has no edge padding (${JSON.stringify(deskPad)})`)
  }
  if (!(await noHorizontalOverflow(page))) fail('empty-1440: horizontal overflow')
  else log('empty-1440: the no-review empty state is calm, padded, and shows no diff or tabs')
  await shot(page, 'empty-state-1440x900')

  await resetReview()
  await page.reload()
  await page.locator(TAB_WALKTHROUGH).waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail('empty-1440: reset did not restore the valid review'))
  await ctx.close()
}

// ---- 5. Phone 390x844 empty state: the card clears both edges ------------------------------
{
  const { ctx, page } = await newPage({ width: 390, height: 844 }, 1)
  await resetReview()
  await setReviewFixture('notFound')
  await page.goto(`${BASE}/#/review`)
  await page.locator(EMPTY).waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail('empty-phone: the no-review empty state did not render'))
  const empty = page.locator(EMPTY)
  if ((await empty.getAttribute('role')) !== 'status') fail('empty-phone: the empty state is not a status message')
  const phoneBox = await empty.boundingBox()
  const phoneRight = phoneBox ? phoneBox.x + phoneBox.width : 0
  if (!phoneBox || phoneBox.x < 8) fail(`empty-phone: the empty-state card touches the left edge (x=${phoneBox?.x})`)
  if (!phoneBox || phoneRight > 390 - 8 + 1) fail(`empty-phone: the empty-state card touches the right edge (right=${phoneRight})`)
  const phonePad = await page.locator(REVIEW).evaluate((el) => {
    const s = getComputedStyle(el)
    return { left: parseFloat(s.paddingLeft), right: parseFloat(s.paddingRight) }
  })
  if (!(phonePad.left >= 8) || !(phonePad.right >= 8)) {
    fail(`empty-phone: the empty-state wrapper has no edge padding (${JSON.stringify(phonePad)})`)
  }
  if ((await page.locator('[data-testid="review-error"]').count()) !== 0) fail('empty-phone: a fetch error alert rendered instead of the empty state')
  if ((await page.locator(TAB_WALKTHROUGH).count()) !== 0) fail('empty-phone: tabs rendered with no review')
  if ((await page.locator(DIFF).count()) !== 0) fail('empty-phone: a diff rendered with no review')
  if (!(await noHorizontalOverflow(page))) fail('empty-phone: horizontal overflow')
  else log('empty-phone: the no-review card is inset from both 390px edges')
  await shot(page, 'empty-state-phone-390x844')
  await resetReview()
  await ctx.close()
}

// ---- 6. Phone 390x844: unified single column, tabs and Reviewed still work, no overflow ----
{
  const { ctx, page } = await newPage({ width: 390, height: 844 }, 1)
  await resetReview()
  await openReview(page)
  if ((await page.locator(REVIEW).getAttribute('data-layout')) !== 'unified') {
    fail(`phone-390: viewer layout is ${await page.locator(REVIEW).getAttribute('data-layout')}, expected unified`)
  }
  const phoneDiff = page.locator(DIFF).first()
  if ((await phoneDiff.getAttribute('data-layout')) !== 'unified') {
    fail(`phone-390: diff layout is ${await phoneDiff.getAttribute('data-layout')}, expected unified`)
  } else if ((await page.locator(`${DIFF}[data-layout="side-by-side"]`).count()) !== 0) {
    fail('phone-390: a side-by-side diff is still rendered on the phone')
  } else {
    log('phone-390: diff falls back to a unified single column')
  }
  if ((await phoneDiff.locator('[data-testid="review-line"][data-kind="add"]').count()) === 0) {
    fail('phone-390: unified diff has no added lines')
  }
  if ((await phoneDiff.locator('[data-testid="review-line"][data-kind="remove"]').count()) === 0) {
    fail('phone-390: unified diff has no removed lines')
  }
  if ((await phoneDiff.locator('[data-testid="review-line-number"][data-side="old"]').count()) === 0) {
    fail('phone-390: unified diff has no old line numbers')
  }
  if ((await phoneDiff.locator('[data-testid="review-line-number"][data-side="new"]').count()) === 0) {
    fail('phone-390: unified diff has no new line numbers')
  }
  if ((await chapterTitles(page)).join('|') !== 'Request path|Client handoff|Unplaced files') {
    fail(`phone-390: chapters are ${(await chapterTitles(page)).join(' | ')}`)
  }
  const phoneReviewed = page.locator(CHAPTER).nth(0).locator(REVIEWED)
  await phoneReviewed.click()
  if (!(await checked(phoneReviewed))) fail('phone-390: Reviewed checkbox did not tick')
  await page.locator(TAB_ALL_FILES).click()
  await page.locator('[data-testid="review-all-files"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('phone-390: All files did not open'))
  if ((await allFilePaths(page)).join('|') !== PATCH_PATHS.join('|')) fail('phone-390: All files does not list every patch file')
  await page.locator(TAB_WALKTHROUGH).click()
  await page.locator('[data-testid="review-walkthrough"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('phone-390: Walkthrough did not come back'))
  if (!(await checked(page.locator(CHAPTER).nth(0).locator(REVIEWED)))) fail('phone-390: Reviewed tick did not survive the tab switch')
  if (!(await noHorizontalOverflow(page))) fail('phone-390: horizontal overflow')
  else log('phone-390: no horizontal overflow')
  await shot(page, 'phone-390x844')
  await page.locator(TAB_ALL_FILES).click()
  await page.locator('[data-testid="review-all-files"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('phone-390: All files did not reopen'))
  const pill = await page.evaluate(
    ({ active, inactive }) => {
      const on = document.querySelector(active)
      const off = document.querySelector(inactive)
      if (!on || !off) return null
      return {
        activeBg: getComputedStyle(on).backgroundColor,
        inactiveBg: getComputedStyle(off).backgroundColor,
        activeDuration: getComputedStyle(on).transitionDuration,
      }
    },
    { active: TAB_ALL_FILES, inactive: TAB_WALKTHROUGH },
  )
  if (!pill || pill.activeBg === pill.inactiveBg) {
    fail(`phone-390: All files is not painted as the active pill (${JSON.stringify(pill)})`)
  } else if (pill.activeDuration !== '0s') {
    fail(`phone-390: the tab pill transitions instead of painting at once (${pill.activeDuration})`)
  } else {
    log('phone-390: All files paints as the active pill immediately')
  }
  if (!(await noHorizontalOverflow(page))) fail('phone-390: horizontal overflow on All files')
  await shot(page, 'all-files-phone-390x844')
  await ctx.close()
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nguided review e2e: all gates passed')
