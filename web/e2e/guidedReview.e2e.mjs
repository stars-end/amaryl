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
 *   - every diff line is clickable for a line comment in both layouts, plus one
 *     global review comment; the batch panel groups comments by file with Edit
 *     and Skip per comment and Skip all;
 *   - Send to draft puts only the non-skipped comments into the owning
 *     session's composer as the exact canonical Markdown draft and makes no
 *     non-GET request; with no session in the payload it stays disabled with a
 *     reason;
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
const LINE_TARGET = '[data-testid="review-line-comment-target"]'
const LINE_EDITOR = '[data-testid="review-line-editor"]'
const LINE_INPUT = '[data-testid="review-line-comment-input"]'
const LINE_ADD = '[data-testid="review-line-comment-add"]'
const GLOBAL_INPUT = '[data-testid="review-global-comment-input"]'
const GLOBAL_ADD = '[data-testid="review-global-comment-add"]'
const PANEL = '[data-testid="review-comments-panel"]'
const COMMENT_ITEM = '[data-testid="review-comment-item"]'
const COMMENT_EDIT = '[data-testid="review-comment-edit"]'
const COMMENT_EDIT_INPUT = '[data-testid="review-comment-edit-input"]'
const COMMENT_EDIT_SAVE = '[data-testid="review-comment-edit-save"]'
const COMMENT_SKIP = '[data-testid="review-comment-skip"]'
const SKIP_ALL = '[data-testid="review-comments-skip-all"]'
const SEND = '[data-testid="review-comments-send-draft"]'
const SEND_REASON = '[data-testid="review-comments-send-reason"]'

/** The fixture line texts, independently of the viewer's parser. */
const KNOWN_LINE_QUOTES = {
  'src/server/checkout.ts:new:14': '  const total = applyTax(subtotal)',
  'src/server/pricing.ts:new:1': 'export function applyTax(amount: number): number {',
}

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

/** Every request the page makes from here on, with its method. Cleared per gate. */
function recordRequests(page) {
  const seen = []
  const onRequest = (req) => seen.push({ method: req.method(), url: req.url() })
  page.on('request', onRequest)
  return { seen, stop: () => page.off('request', onRequest) }
}

const oneLine = (raw) => raw.replace(/\s+/g, ' ').trim()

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
  if (annotation.kind === 'code_line') {
    const { file, line, side, quote } = annotation.target
    return `- **code_line** ${oneLine(file)}:${line} (${side}) ${JSON.stringify(oneLine(quote))}: ${comment}`
  }
  if (annotation.kind === 'review_global') {
    return `- **review_global**: ${comment}`
  }
  throw new Error(`unexpected review annotation kind: ${annotation.kind}`)
}

/** The exact bytes `serializeAnnotationsDraft` produces, built independently here. */
function expectedReviewDraft(title, artifactId, revision, annotations) {
  const payload = { artifact_id: artifactId, revision, annotations }
  return [
    `## Annotation feedback · ${title}`,
    ...annotations.map(annotationLine),
    '```amaryl-annotations',
    JSON.stringify(canonicalize(payload)),
    '```',
  ].join('\n')
}

async function addLineComment(page, file, side, line, comment, label) {
  const before = await page.locator(COMMENT_ITEM).count()
  const target = page
    .locator(`${FILE}[data-file="${file}"] ${LINE_TARGET}[data-side="${side}"][data-line="${line}"]`)
    .first()
  await target.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: no click target for ${file}:${line} (${side})`))
  await target.click()
  await page.locator(LINE_EDITOR).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: clicking ${file}:${line} opened no editor`))
  await page.locator(LINE_INPUT).waitFor({ state: 'visible', timeout: 3000 }).catch(() => fail(`${label}: the line editor has no comment field`))
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null)
  if (focused !== 'review-line-comment-input') fail(`${label}: the line comment editor did not focus its field (focus=${focused})`)
  await page.locator(LINE_INPUT).fill(comment)
  await page.locator(LINE_ADD).click()
  await page
    .waitForFunction((n) => document.querySelectorAll('[data-testid="review-comment-item"]').length === n, before + 1, { timeout: 3000 })
    .catch(() => fail(`${label}: adding the line comment did not add a batch item`))
  if ((await page.locator(LINE_EDITOR).count()) !== 0) fail(`${label}: the line editor stayed open after adding`)
  return comment
}

async function addGlobalComment(page, comment, label) {
  const before = await page.locator(COMMENT_ITEM).count()
  await page.locator(GLOBAL_INPUT).fill(comment)
  await page.locator(GLOBAL_ADD).click()
  await page
    .waitForFunction((n) => document.querySelectorAll('[data-testid="review-comment-item"]').length === n, before + 1, { timeout: 3000 })
    .catch(() => fail(`${label}: adding the global comment did not add a batch item`))
}

async function collectReviewComments(page) {
  return page.locator(COMMENT_ITEM).evaluateAll((items) =>
    items.map((el) => ({
      id: el.getAttribute('data-comment-id'),
      kind: el.getAttribute('data-kind'),
      createdAt: el.getAttribute('data-created-at'),
      file: el.getAttribute('data-file') || '',
      line: el.getAttribute('data-line') || '',
      side: el.getAttribute('data-side') || '',
      skipped: el.getAttribute('data-skipped') === 'true',
      text: (el.querySelector('[data-testid="review-comment-text"]')?.textContent || '').trim(),
    })),
  )
}

async function sendReviewToDraft(page, expected, label) {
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
    fail(`${label}: Send to draft made ${writes.length} non-GET request(s); comments must only draft:\n    ${writes.map((r) => `${r.method} ${r.url}`).join('\n    ')}`)
  } else {
    log(`${label}: Send to draft made no POST — everything stayed a draft`)
  }
  if (draft !== expected) {
    fail(`${label}: composer draft differs from the exact expected Markdown\n--- expected ---\n${expected}\n--- actual ---\n${draft}`)
  } else {
    log(`${label}: the composer holds the exact canonical review comment draft (${draft.length} chars)`)
  }
  if ((await page.locator('[data-session="lumen-park:oc"]').count()) === 0) {
    fail(`${label}: the draft did not open the owning session lumen-park:oc`)
  } else {
    log(`${label}: the draft went to the owning session (lumen-park:oc)`)
  }
  const focused = await page.evaluate(() => document.activeElement?.tagName ?? null)
  if (focused !== 'TEXTAREA') fail(`${label}: focus is on ${focused}, expected the composer`)
  else log(`${label}: the composer has focus, Send is the founder's next key`)
  return draft
}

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

  // Comment controls are present: every textual diff line is clickable, and the batch panel is mounted.
  if ((await page.locator(`${REVIEW} ${LINE_TARGET}`).count()) === 0) {
    fail('review-1440: no clickable diff line comment targets')
  } else if ((await page.locator(`${REVIEW} ${PANEL}`).count()) !== 1) {
    fail('review-1440: review comments panel is missing')
  } else {
    log('review-1440: diff lines are clickable and the review comments panel is present')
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

// ---- 7. Line + global comments: edit, Skip all, per-comment Skip, exact draft, no POST ----
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 2)
  await resetReview()
  await openReview(page)
  await page.waitForTimeout(400)

  await addLineComment(page, 'src/server/checkout.ts', 'new', 14, 'Call the shared tax helper here.', 'review-comments-1440')
  await addLineComment(page, 'src/server/pricing.ts', 'new', 1, 'Explain the flat demo rate.', 'review-comments-1440')
  await addGlobalComment(page, 'Overall the split reads cleanly.', 'review-comments-1440')

  const groups = await page
    .locator('[data-testid="review-comment-group"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-group-key')))
  const wantGroups = ['global', 'file:src/server/checkout.ts', 'file:src/server/pricing.ts']
  if (groups.join('|') !== wantGroups.join('|')) {
    fail(`review-comments-1440: groups are ${groups.join(' | ') || '(none)'}, expected ${wantGroups.join(' | ')}`)
  } else {
    log('review-comments-1440: the batch panel groups the global comment first, then comments by file')
  }

  // Edit one comment in the batch panel.
  const checkoutItem = page.locator(`${COMMENT_ITEM}[data-kind="code_line"][data-file="src/server/checkout.ts"]`)
  await checkoutItem.locator(COMMENT_EDIT).click()
  const editInput = checkoutItem.locator(COMMENT_EDIT_INPUT)
  await editInput.waitFor({ state: 'visible', timeout: 3000 }).catch(() => fail('review-comments-1440: Edit opened no editor'))
  await editInput.fill('Call the shared tax helper here.')
  await checkoutItem.locator(COMMENT_EDIT_SAVE).click()
  await page
    .waitForFunction(
      () =>
        (document.querySelector('[data-testid="review-comment-item"][data-file="src/server/checkout.ts"] [data-testid="review-comment-text"]')?.textContent || '').trim() ===
        'Call the shared tax helper here.',
      null,
      { timeout: 3000 },
    )
    .catch(() => fail('review-comments-1440: Edit did not save the edited comment'))
  if ((await checkoutItem.locator(COMMENT_EDIT_INPUT).count()) !== 0) fail('review-comments-1440: the editor stayed open after Save')
  else log('review-comments-1440: Edit changes a comment in the batch panel')

  // Skip all, then include only the checkout and global comments back.
  await page.locator(SKIP_ALL).click()
  await page
    .waitForFunction(
      () => [...document.querySelectorAll('[data-testid="review-comment-item"]')].every((el) => el.getAttribute('data-skipped') === 'true'),
      null,
      { timeout: 3000 },
    )
    .catch(() => fail('review-comments-1440: Skip all did not mark every comment skipped'))
  if (!(await page.locator(SEND).isDisabled())) fail('review-comments-1440: Send to draft is enabled while every comment is skipped')
  const skippedReason = await page.locator(SEND_REASON).innerText()
  if (!/skipped/i.test(skippedReason)) fail(`review-comments-1440: skipped reason is ${JSON.stringify(skippedReason)}`)
  await checkoutItem.locator(COMMENT_SKIP).click()
  const globalItem = page.locator(`${COMMENT_ITEM}[data-kind="review_global"]`)
  await globalItem.locator(COMMENT_SKIP).click()
  const pricingItem = page.locator(`${COMMENT_ITEM}[data-file="src/server/pricing.ts"]`)
  if ((await checkoutItem.getAttribute('data-skipped')) !== 'false') fail('review-comments-1440: unskipping checkout did not include it')
  if ((await globalItem.getAttribute('data-skipped')) !== 'false') fail('review-comments-1440: unskipping global did not include it')
  if ((await pricingItem.getAttribute('data-skipped')) !== 'true') fail('review-comments-1440: pricing comment was not left skipped')
  if (await page.locator(SEND).isDisabled()) fail('review-comments-1440: Send to draft is disabled with included comments')
  else log('review-comments-1440: Skip all and per-comment Include control what will be drafted')
  if (!(await noHorizontalOverflow(page))) fail('review-comments-1440: horizontal overflow')
  await shot(page, 'comments-1440x900@2x')

  const items = await collectReviewComments(page)
  const included = items
    .filter((item) => !item.skipped)
    .sort((a, b) => Number(a.id.split('-')[1]) - Number(b.id.split('-')[1]))
  if (included.length !== 2) fail(`review-comments-1440: expected 2 included comments, got ${JSON.stringify(items)}`)
  const annotations = included.map((item) => {
    if (item.kind === 'review_global') {
      return { id: item.id, kind: 'review_global', target: {}, comment: item.text, createdAt: item.createdAt }
    }
    const key = `${item.file}:${item.side}:${item.line}`
    const quote = KNOWN_LINE_QUOTES[key]
    if (!quote) fail(`review-comments-1440: unexpected line comment target ${key}`)
    return {
      id: item.id,
      kind: 'code_line',
      target: { file: item.file, line: Number(item.line), side: item.side, quote },
      comment: item.text,
      createdAt: item.createdAt,
    }
  })
  const panel = page.locator(PANEL)
  const artifactId = await panel.getAttribute('data-artifact-id')
  const revision = await panel.getAttribute('data-revision')
  if (!/^[0-9a-f]{64}$/.test(artifactId || '')) fail(`review-comments-1440: artifact id is ${JSON.stringify(artifactId)}`)
  if (!revision) fail('review-comments-1440: revision is missing')
  const title = await page.locator('[data-testid="review-title"]').innerText()
  const expected = expectedReviewDraft(title, artifactId, revision, annotations)
  await sendReviewToDraft(page, expected, 'review-comments-1440')
  await shot(page, 'comments-draft-1440x900@2x')
  await ctx.close()
}

// ---- 8. 3440x1440 comments + panel screenshot ----------------------------------------------
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 }, 1)
  await resetReview()
  await openReview(page)
  await addLineComment(page, 'src/server/checkout.ts', 'new', 14, 'Check this line at ultrawide.', 'review-comments-3440')
  await addGlobalComment(page, 'Ultrawide review note.', 'review-comments-3440')
  if ((await page.locator(COMMENT_ITEM).count()) !== 2) fail('review-comments-3440: expected two comment items')
  if (!(await noHorizontalOverflow(page))) fail('review-comments-3440: horizontal overflow')
  else log('review-comments-3440: comments panel and diff fit with no horizontal overflow')
  await shot(page, 'comments-3440x1440')
  await ctx.close()
}

// ---- 9. Phone 390x844: unified line comment + global + screenshot --------------------------
{
  const { ctx, page } = await newPage({ width: 390, height: 844 }, 1)
  await resetReview()
  await openReview(page)
  if ((await page.locator(DIFF).first().getAttribute('data-layout')) !== 'unified') {
    fail('review-comments-phone: phone diff is not unified')
  }
  await addLineComment(page, 'src/server/checkout.ts', 'new', 14, 'Phone line note.', 'review-comments-phone')
  await addGlobalComment(page, 'Phone global note.', 'review-comments-phone')
  if ((await page.locator(COMMENT_ITEM).count()) !== 2) fail('review-comments-phone: expected two comment items')
  if (!(await noHorizontalOverflow(page))) fail('review-comments-phone: horizontal overflow')
  else log('review-comments-phone: unified line comment and global comment fit the phone')
  await page.locator(PANEL).scrollIntoViewIfNeeded()
  await page.waitForTimeout(150)
  await shot(page, 'comments-phone-390x844')
  await ctx.close()
}

// ---- 10. Missing payload session: Send to draft is disabled with a reason -------------------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 1)
  await resetReview()
  await page.route('**/api/review', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    delete body.session
    await route.fulfill({ response, json: body })
  })
  await openReview(page)
  if ((await page.locator(REVIEW).getAttribute('data-session')) !== '') fail('no-session: the viewer kept a session')
  await addLineComment(page, 'src/server/checkout.ts', 'new', 14, 'No session attached.', 'no-session')
  if (!(await page.locator(SEND).isDisabled())) fail('no-session: Send to draft is enabled without an owning session')
  const reason = await page.locator(SEND_REASON).innerText()
  if (!/owning session/i.test(reason)) fail(`no-session: reason is ${JSON.stringify(reason)}`)
  else log('no-session: Send to draft stays disabled and says no owning session is attached')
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
