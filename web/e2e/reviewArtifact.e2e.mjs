/**
 * Binding behavioural gate for opening a stored review artifact from the
 * artifact gallery (#/artifacts -> #/review?artifact=<id>).
 *
 *   - a `*.review.json` artifact published through `POST /api/artifacts` is
 *     listed in the gallery as Review, and its viewer shows a compact review
 *     card (never raw JSON) with a primary "Open review" action;
 *   - "Open review" routes to `#/review?artifact=<id>` and the viewer reads
 *     `/api/review?artifact=<id>`, taking the owning session from the artifact
 *     manifest (`lumen-park:oc`), never from the file;
 *   - a line comment added in the artifact-backed review sends to the owning
 *     session's composer as the exact canonical Markdown draft, makes no
 *     non-GET request, opens the owning session, and focuses the composer;
 *   - an explicit missing artifact id (404) and a non-review artifact (422)
 *     each render a readable error alert, never the "No review loaded" empty
 *     state, while a bare `/api/review` 404 still renders the empty state;
 *   - no horizontal overflow at 3440x1440, 1440x900 or 390x844;
 *   - review PNGs into SHOTS_DIR as `review-artifact-*.png`: the review flow at
 *     3440x1440 (dpr 1), 1440x900 (dpr 2) and 390x844; the gallery Review card
 *     with Open review at 1440x900 and 390x844; and the explicit artifact error
 *     states at 1440x900.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs), which
 * serves the synthetic review artifact source from `reviewFixture.mjs`.
 *
 *   node e2e/reviewArtifact.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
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
const errors = []

const GALLERY = '[data-testid="artifacts-gallery"]'
const ROW = '[data-testid="gallery-row"]'
const VIEWER = '[data-testid="artifact-viewer"]'
const VIEWER_META = '[data-testid="artifact-viewer-meta"]'
const OPEN_REVIEW = '[data-testid="artifact-viewer-open-review"]'
const REVIEW_CARD = '[data-testid="artifact-review-card"]'
const REVIEW_CARD_TITLE = '[data-testid="artifact-review-card-title"]'
const REVIEW_CARD_OPEN = '[data-testid="artifact-review-card-open"]'
const REVIEW = '[data-testid="guided-review"]'
const REVIEW_ERROR = '[data-testid="review-error"]'
const REVIEW_EMPTY = '[data-testid="review-empty-state"]'
const CHAPTER = '[data-testid="review-chapter"]'
const FILE = '[data-testid="review-file"]'
const LINE_TARGET = '[data-testid="review-line-comment-target"]'
const LINE_EDITOR = '[data-testid="review-line-editor"]'
const LINE_INPUT = '[data-testid="review-line-comment-input"]'
const LINE_ADD = '[data-testid="review-line-comment-add"]'
const PANEL = '[data-testid="review-comments-panel"]'
const COMMENT_ITEM = '[data-testid="review-comment-item"]'
const SEND = '[data-testid="review-comments-send-draft"]'

const REVIEW_TITLE = 'Checkout flow review'
const SESSION = 'lumen-park:oc'
const LINE_FILE = 'src/server/checkout.ts'
const LINE_QUOTE = '  const total = applyTax(subtotal)'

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
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `review-artifact-${name}.png`) }) : Promise.resolve())

/** Every request the page makes from here on, with its method. */
function recordRequests(page) {
  const seen = []
  const onRequest = (req) => seen.push({ method: req.method(), url: req.url() })
  page.on('request', onRequest)
  return { seen, stop: () => page.off('request', onRequest) }
}

/** Reset the fixture store, then publish the synthetic review artifact through the real ingest path. */
async function resetAndSeed() {
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`fixture: reset answered ${reset.status}`)
  const res = await fetch(`${BASE}/api/artifacts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repo: 'lumen-park',
      title: REVIEW_TITLE,
      ownerTarget: SESSION,
      ownerHarness: 'opencode',
      files: [REVIEW_ARTIFACT_PATH],
    }),
  })
  if (!res.ok) {
    fail(`fixture: review artifact ingest answered ${res.status} (${await res.text()})`)
    return null
  }
  const manifest = await res.json()
  if (!manifest?.id || !/^[0-9a-f]{64}$/.test(manifest.id)) {
    fail('fixture: review artifact manifest has no opaque id')
    return null
  }
  const entry = manifest.files?.[0]
  if (entry?.name !== 'checkout.review.json' || entry?.kind !== 'reviewjson') {
    fail(`fixture: review artifact was not stored as reviewjson (${JSON.stringify(entry)})`)
    return null
  }
  return manifest
}

async function openGallery(page) {
  await page.goto(`${BASE}/#/artifacts`)
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(250)
}

/** Gallery row -> viewer review card -> Open review -> `#/review?artifact=<id>` loaded from the store. */
async function openReviewFromGallery(page, manifestId, label, { cardShot = '', phone = false } = {}) {
  const row = page.locator(ROW, { hasText: REVIEW_TITLE })
  await row.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail(`${label}: the review artifact is not in the gallery`))
  const kind = await row.locator('[data-testid="gallery-row-kind"]').innerText().catch(() => '')
  if (kind !== 'Review') fail(`${label}: gallery row is labelled "${kind}", expected Review`)
  else log(`${label}: the gallery lists the review artifact as Review`)

  const requests = recordRequests(page)
  await row.click()
  await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the row did not open the artifact viewer`))
  const card = page.locator(REVIEW_CARD)
  await card.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the viewer shows no compact review card`))
  if ((await page.locator('[data-testid="artifact-viewer-text"]').count()) !== 0) {
    fail(`${label}: the review artifact rendered raw JSON in the text viewer`)
  }
  const cardTitle = await page.locator(REVIEW_CARD_TITLE).innerText().catch(() => '')
  if (cardTitle !== REVIEW_TITLE) fail(`${label}: review card title is "${cardTitle}", expected ${REVIEW_TITLE}`)
  else log(`${label}: the viewer shows the compact review card (${cardTitle})`)

  const button = page.locator(OPEN_REVIEW)
  await button.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the viewer has no Open review action`))
  if ((await button.count()) === 1 && (await button.innerText()).trim() === 'Open review') {
    log(`${label}: the artifact viewer offers Open review`)
  } else {
    fail(`${label}: Open review is missing or mislabelled`)
  }
  const cardOpen = page.locator(REVIEW_CARD_OPEN)
  await cardOpen.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the review card has no primary Open review action`))
  if ((await cardOpen.count()) === 1 && (await cardOpen.innerText()).trim() === 'Open review') {
    log(`${label}: the review card offers its primary Open review action`)
  } else {
    fail(`${label}: the review card Open review action is missing or mislabelled`)
  }
  if (phone) {
    if ((await page.locator(VIEWER_META).count()) !== 0) fail(`${label}: the phone viewer header still shows the repo/age meta`)
    else log(`${label}: the phone viewer header keeps the title and Open review without meta`)
    const headerBox = await button.boundingBox().catch(() => null)
    if (!headerBox || headerBox.height < 24) fail(`${label}: the phone header Open review target is ${headerBox?.height ?? 'missing'}px high, expected a touch-sized target`)
    else log(`${label}: the phone header Open review target is ${headerBox.height}px high`)
    const cardBox = await cardOpen.boundingBox().catch(() => null)
    if (!cardBox || cardBox.height < 30) fail(`${label}: the phone card Open review target is ${cardBox?.height ?? 'missing'}px high, expected a touch-sized target`)
    else log(`${label}: the phone card Open review target is ${cardBox.height}px high`)
  }
  if (cardShot) {
    await page.waitForTimeout(200)
    await shot(page, cardShot)
  }
  await cardOpen.click()
  const wantHash = `#/review?artifact=${manifestId}`
  await page
    .waitForFunction((hash) => window.location.hash === hash, wantHash, { timeout: 5000 })
    .catch(() => fail(`${label}: Open review did not route to ${wantHash} (at ${page.url()})`))
  if (page.url().endsWith(wantHash)) log(`${label}: Open review routes to ${wantHash}`)

  await page.locator(REVIEW).waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail(`${label}: the guided review did not render`))
  await page.locator(CHAPTER).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail(`${label}: the review has no chapters`))
  await page.waitForTimeout(200)
  requests.stop()
  const reviewReads = requests.seen.filter((r) => r.url.includes('/api/review?'))
  const wanted = reviewReads.find((r) => {
    try {
      const u = new URL(r.url)
      return u.pathname === '/api/review' && u.searchParams.get('artifact') === manifestId
    } catch {
      return false
    }
  })
  if (!wanted || wanted.method !== 'GET') {
    fail(`${label}: the viewer did not GET /api/review?artifact=<id> (saw ${JSON.stringify(reviewReads)})`)
  } else {
    log(`${label}: the viewer reads GET /api/review?artifact=<id>`)
  }
  const title = await page.locator('[data-testid="review-title"]').innerText().catch(() => '')
  if (title !== REVIEW_TITLE) fail(`${label}: review title is "${title}", expected ${REVIEW_TITLE}`)
  const session = await page.locator(REVIEW).getAttribute('data-session')
  if (session !== SESSION) fail(`${label}: review session is ${JSON.stringify(session)}, expected ${SESSION} from the manifest`)
  else log(`${label}: the owning session comes from the artifact manifest (${SESSION})`)
}

/** Navigate straight to an explicit artifact URL and assert the readable error alert. */
async function expectArtifactError(page, artifactId, expected, label) {
  await page.goto(`${BASE}/#/review?artifact=${artifactId}`)
  const alert = page.locator(REVIEW_ERROR)
  await alert.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail(`${label}: no review error alert appeared`))
  if ((await alert.count()) !== 1) return
  await page
    .locator(REVIEW_ERROR, { hasText: expected })
    .waitFor({ state: 'visible', timeout: 5000 })
    .catch(() => {})
  if ((await alert.getAttribute('role')) !== 'alert') fail(`${label}: review error is not role="alert"`)
  const text = await alert.innerText().catch(() => '')
  if (!text.includes(expected)) fail(`${label}: error alert says ${JSON.stringify(text)}, expected "${expected}"`)
  else log(`${label}: explicit artifact failure shows the readable alert (${expected})`)
  if ((await page.locator(REVIEW_EMPTY).count()) !== 0) {
    fail(`${label}: "No review loaded" empty state rendered for an explicit artifact error`)
  }
  const bodyText = await page.locator('body').innerText().catch(() => '')
  if (/No review loaded\./.test(bodyText)) fail(`${label}: "No review loaded." rendered for an explicit artifact error`)
  if (!(await noHorizontalOverflow(page))) fail(`${label}: horizontal overflow`)
  else log(`${label}: the error state fits with no horizontal overflow`)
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
  if (annotation.kind === 'review_global') return `- **review_global**: ${comment}`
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
  const target = page.locator(`${FILE}[data-file="${file}"] ${LINE_TARGET}[data-side="${side}"][data-line="${line}"]`).first()
  await target.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: no click target for ${file}:${line} (${side})`))
  await target.click()
  await page.locator(LINE_EDITOR).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: clicking ${file}:${line} opened no editor`))
  await page.locator(LINE_INPUT).waitFor({ state: 'visible', timeout: 3000 }).catch(() => fail(`${label}: the line editor has no comment field`))
  await page.locator(LINE_INPUT).fill(comment)
  await page.locator(LINE_ADD).click()
  await page
    .waitForFunction((n) => document.querySelectorAll('[data-testid="review-comment-item"]').length === n, before + 1, { timeout: 3000 })
    .catch(() => fail(`${label}: adding the line comment did not add a batch item`))
  if ((await page.locator(LINE_EDITOR).count()) !== 0) fail(`${label}: the line editor stayed open after adding`)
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
  if ((await page.locator(`[data-session="${SESSION}"]`).count()) === 0) {
    fail(`${label}: the draft did not open the owning session ${SESSION}`)
  } else {
    log(`${label}: the draft went to the owning session (${SESSION})`)
  }
  const focused = await page.evaluate(() => document.activeElement?.tagName ?? null)
  if (focused !== 'TEXTAREA') fail(`${label}: focus is on ${focused}, expected the composer`)
  else log(`${label}: the composer has focus, Send is the founder's next key`)
}

// ---- 1. 1440x900 @2x: gallery -> Open review -> line comment -> Send to draft --------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 2)
  const manifest = await resetAndSeed()
  if (manifest) {
    await openGallery(page)
    await openReviewFromGallery(page, manifest.id, 'review-artifact-1440')
    await page.waitForTimeout(300)
    const comment = 'Call the shared tax helper here.'
    await addLineComment(page, LINE_FILE, 'new', 14, comment, 'review-artifact-1440')
    if (!(await noHorizontalOverflow(page))) fail('review-artifact-1440: horizontal overflow')
    else log('review-artifact-1440: no horizontal overflow')
    await shot(page, '1440x900@2x')

    const items = await collectReviewComments(page)
    const included = items.filter((item) => !item.skipped)
    if (included.length !== 1) fail(`review-artifact-1440: expected 1 included comment, got ${JSON.stringify(items)}`)
    const annotations = included.map((item) => {
      if (item.kind !== 'code_line') throw new Error(`unexpected review annotation kind: ${item.kind}`)
      if (item.file !== LINE_FILE || item.side !== 'new' || item.line !== '14') {
        fail(`review-artifact-1440: unexpected line comment target ${item.file}:${item.line} (${item.side})`)
      }
      return {
        id: item.id,
        kind: 'code_line',
        target: { file: item.file, line: Number(item.line), side: item.side, quote: LINE_QUOTE },
        comment: item.text,
        createdAt: item.createdAt,
      }
    })
    const panel = page.locator(PANEL)
    const artifactId = await panel.getAttribute('data-artifact-id')
    const revision = await panel.getAttribute('data-revision')
    if (!/^[0-9a-f]{64}$/.test(artifactId || '')) fail(`review-artifact-1440: artifact id is ${JSON.stringify(artifactId)}`)
    if (!revision) fail('review-artifact-1440: revision is missing')
    const title = await page.locator('[data-testid="review-title"]').innerText()
    const expected = expectedReviewDraft(title, artifactId, revision, annotations)
    await sendReviewToDraft(page, expected, 'review-artifact-1440')
  }
  await ctx.close()
}

// ---- 2. 3440x1440 (dpr 1): the same route and comment panel at ultrawide ------------
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 }, 1)
  const manifest = await resetAndSeed()
  if (manifest) {
    await openGallery(page)
    await openReviewFromGallery(page, manifest.id, 'review-artifact-3440')
    await addLineComment(page, LINE_FILE, 'new', 14, 'Check this line at ultrawide.', 'review-artifact-3440')
    if ((await page.locator(COMMENT_ITEM).count()) !== 1) fail('review-artifact-3440: expected one comment item')
    if (!(await noHorizontalOverflow(page))) fail('review-artifact-3440: horizontal overflow')
    else log('review-artifact-3440: comments panel and diff fit with no horizontal overflow')
    await shot(page, '3440x1440')
  }
  await ctx.close()
}

// ---- 3. Phone 390x844: gallery detail -> Open review -> unified line comment --------
{
  const { ctx, page } = await newPage({ width: 390, height: 844 }, 1)
  const manifest = await resetAndSeed()
  if (manifest) {
    await openGallery(page)
    await openReviewFromGallery(page, manifest.id, 'review-artifact-phone', {
      cardShot: 'gallery-card-390x844',
      phone: true,
    })
    if ((await page.locator(REVIEW).getAttribute('data-layout')) !== 'unified') {
      fail(`review-artifact-phone: viewer layout is ${await page.locator(REVIEW).getAttribute('data-layout')}, expected unified`)
    }
    await addLineComment(page, LINE_FILE, 'new', 14, 'Phone line note.', 'review-artifact-phone')
    if ((await page.locator(COMMENT_ITEM).count()) !== 1) fail('review-artifact-phone: expected one comment item')
    if (!(await noHorizontalOverflow(page))) fail('review-artifact-phone: horizontal overflow')
    else log('review-artifact-phone: the artifact-backed review and comment panel fit the phone')
    await page.locator(PANEL).scrollIntoViewIfNeeded()
    await page.waitForTimeout(150)
    await shot(page, '390x844')
  }
  await ctx.close()
}

// ---- 4. 1440x900 (dpr 1): gallery Review card with Open review + explicit error states ----
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 1)
  const manifest = await resetAndSeed()
  if (manifest) {
    await openGallery(page)
    const row = page.locator(ROW, { hasText: REVIEW_TITLE })
    await row.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail('review-gallery-card-1440: the review artifact is not in the gallery'))
    await row.click()
    await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('review-gallery-card-1440: the row did not open the artifact viewer'))
    const card = page.locator(REVIEW_CARD)
    await card.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('review-gallery-card-1440: the viewer shows no compact review card'))
    if ((await page.locator('[data-testid="artifact-viewer-text"]').count()) !== 0) {
      fail('review-gallery-card-1440: the review artifact rendered raw JSON in the text viewer')
    }
    const cardTitle = await page.locator(REVIEW_CARD_TITLE).innerText().catch(() => '')
    if (cardTitle !== REVIEW_TITLE) fail(`review-gallery-card-1440: card title is "${cardTitle}", expected ${REVIEW_TITLE}`)
    const cardOpen = page.locator(REVIEW_CARD_OPEN)
    await cardOpen.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('review-gallery-card-1440: the review card has no Open review action'))
    if ((await cardOpen.count()) === 1 && (await cardOpen.innerText()).trim() === 'Open review') {
      log('review-gallery-card-1440: the compact Review card offers its primary Open review action')
    } else {
      fail('review-gallery-card-1440: the card Open review action is missing or mislabelled')
    }
    const cardText = await card.innerText().catch(() => '')
    if (!/\b\d+ files?\b/.test(cardText)) fail(`review-gallery-card-1440: the card does not state its file count (${JSON.stringify(cardText)})`)
    if (!(await noHorizontalOverflow(page))) fail('review-gallery-card-1440: horizontal overflow')
    else log('review-gallery-card-1440: the gallery and review card fit with no horizontal overflow')
    await page.waitForTimeout(200)
    await shot(page, 'gallery-card-1440x900')

    // An explicit missing artifact id is a readable 404 error, never the calm empty state.
    await expectArtifactError(page, '0'.repeat(64), 'Artifact not found', 'review-error-404')
    await shot(page, 'error-404-1440x900')

    // An explicit non-review artifact is a readable 422 error, never raw JSON or empty.
    const listRes = await fetch(`${BASE}/api/artifacts`)
    const list = listRes.ok ? await listRes.json() : null
    const nonReview = (list?.artifacts || []).find((item) => item.title === 'Pricing spec')
    if (!nonReview?.id) {
      fail('review-error-422: the seeded non-review artifact is missing')
    } else {
      await expectArtifactError(page, nonReview.id, 'Artifact is not a review', 'review-error-422')
      await shot(page, 'error-422-1440x900')
    }

    // A bare /api/review 404 still renders only the calm "No review loaded" empty state.
    await fetch(`${BASE}/__fixture/review?fixture=notFound`, { method: 'POST' })
    await page.goto(`${BASE}/#/review`)
    await page.locator(REVIEW_EMPTY).waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail('review-empty-404: the bare 404 did not show the empty state'))
    if ((await page.locator(REVIEW_ERROR).count()) !== 0) {
      fail('review-empty-404: a fetch error alert rendered for the bare /api/review 404')
    } else {
      log('review-empty-404: bare /api/review 404 shows only the calm empty state')
    }
    await fetch(`${BASE}/__fixture/review?fixture=valid`, { method: 'POST' })
  }
  await ctx.close()
}

await browser.close()

// Leave the fixture store as the seeded gallery for the next spec in the shard.
await fetch(`${BASE}/__fixture/reset`, { method: 'POST' }).catch(() => {})

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nreview artifact e2e: all gates passed')
