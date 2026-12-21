/**
 * Binding behavioural gate for Open review from an Inbox item and from a PR link.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up repos,
 * sessions, a pull request and stored review artifacts only.
 *
 *   node e2e/openReview.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Two synthetic review artifacts are published through the real ingest path:
 *   - `A`, owned by `lumen-park:oc`, the session that has the Inbox's Discussions &
 *     Artifacts row. It names no pull request.
 *   - `B`, owned by `harbor-lane:oc`, a session with NO Inbox row. It is about the
 *     fixture pull request `acme/widgets#42`.
 *
 * Gates, at 3440x1440, 1440x900 and 390x844:
 *   1. Inbox item: the `lumen-park:oc` row offers Open review. It opens
 *      `#/review?artifact=<A>` and the guided review loads, its owning session read
 *      from the artifact manifest.
 *   2. PR link: the shipped Bead's detail names the pull request; beside that PR link
 *      Open review appears, and it opens `#/review?artifact=<B>`: the review of that
 *      PR, which is NOT the review the Inbox row opened. A match by PR is never a match
 *      by session, and the other way round.
 *   3. No review, no action: the row of a session without a review offers nothing, and
 *      a PR link with no review offers nothing.
 *   4. Opening a review makes no request but the viewer's own `GET /api/review`: nothing
 *      is written.
 *   5. What Open review was clicked in gets out of the way: the Bead detail (its sheet and
 *     scrim) is closed by the PR link's action, and below 1600px the overlay rail is closed
 *     by a row's, so nothing of where the founder was sits over the review.
 *   6. No horizontal overflow at any of the three viewports.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { REVIEW_ARTIFACT_PATH, REVIEW_PR, REVIEW_PR_ARTIFACT_PATH } from './reviewFixture.mjs'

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

const INBOX_ROW = '[data-testid="inbox-artifact-row"]'
const ROW_OPEN = '[data-testid="inbox-row-open-review"]'
const PANE_OPEN = '[data-testid="artifact-pane-open-review"]'
const ARTIFACT_PANE = '[data-testid="artifact-pane"]'
const UPDATE_ROW = '[data-testid="inbox-update-row"][data-id="shipped:fx-shipped-1"]'
const UPDATE_JUMP = '[data-testid="update-jump"]'
const EVIDENCE = '[data-testid="issue-evidence-links"]'
const PR_LINK = '[data-testid="issue-pr-open-review"]'
/** The Bead detail is a sheet: its content and its scrim, both gone once it is closed. */
const DETAIL_SHEET = '[data-slot="sheet-content"]'
const DETAIL_SCRIM = '[data-slot="sheet-overlay"]'
/** On a phone (under 640px) the same sheet is a bottom drawer (vaul). */
const DETAIL_DRAWER = '[data-slot="drawer-content"]'
const DETAIL_DRAWER_SCRIM = '[data-vaul-overlay]'
const RAIL = '[data-testid="inbox-rail"]'
const REVIEW = '[data-testid="guided-review"]'
const REVIEW_TITLE = '[data-testid="review-title"]'
const CHAPTER = '[data-testid="review-chapter"]'

/** The session that owns the Inbox's artifact row, and the one that owns the PR review. */
const INBOX_SESSION = 'lumen-park:oc'
const PR_SESSION = 'harbor-lane:oc'
const REVIEW_GUIDE_TITLE = 'Checkout flow review'
const PR_URL = `https://github.com/${REVIEW_PR.repo}/pull/${REVIEW_PR.number}`

const VIEWPORTS = [
  { name: '3440x1440', width: 3440, height: 1440, dpr: 1, phone: false },
  { name: '1440x900', width: 1440, height: 900, dpr: 2, phone: false },
  { name: '390x844', width: 390, height: 844, dpr: 1, phone: true },
]

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: viewport.dpr })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

/**
 * The geometry of "sits beside what it belongs to": `testId` is rendered, wholly inside
 * `containerTestId` and inside the viewport, clear of the first element `siblingSelector`
 * matches inside that container (the link or label it trails), and not the reason its
 * container is taller than `peerTestId` (a container of the same kind with no action). One
 * failing clause, or null when all hold.
 */
async function layoutFault(page, { testId, containerTestId, siblingSelector, peerTestId }) {
  return page.evaluate(
    ({ testId, containerTestId, siblingSelector, peerTestId }) => {
      const rect = (el) => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, right: r.right, bottom: r.bottom, w: r.width, h: r.height } : null
      }
      const actionEl = document.querySelector(`[data-testid="${testId}"]`)
      const containerEl = actionEl?.closest(`[data-testid="${containerTestId}"]`)
      const action = rect(actionEl)
      if (!action) return `${testId} is not rendered at a size`
      const container = rect(containerEl)
      if (!container) return `${testId} has no ${containerTestId} ancestor`
      const overlaps = (a, b) => a.x < b.right - 1 && b.x < a.right - 1 && a.y < b.bottom - 1 && b.y < a.bottom - 1
      if (action.x < container.x - 1 || action.right > container.right + 1 || action.y < container.y - 1 || action.bottom > container.bottom + 1) {
        return `${testId} (${JSON.stringify(action)}) is not inside ${containerTestId} (${JSON.stringify(container)})`
      }
      if (action.x < 0 || action.right > innerWidth + 1 || action.y < 0 || action.bottom > innerHeight + 1) {
        return `${testId} (${JSON.stringify(action)}) is not wholly on screen (${innerWidth}x${innerHeight})`
      }
      if (siblingSelector) {
        const sibling = rect(containerEl.querySelector(siblingSelector))
        if (!sibling) return `${siblingSelector} beside ${testId} in its ${containerTestId} is not rendered at a size`
        if (overlaps(action, sibling)) return `${testId} (${JSON.stringify(action)}) overlaps ${siblingSelector} (${JSON.stringify(sibling)})`
        if (sibling.right > action.x + 1) return `${siblingSelector} (${JSON.stringify(sibling)}) runs past the start of ${testId} (${action.x})`
      }
      if (peerTestId) {
        const peer = rect(document.querySelector(`[data-testid="${peerTestId}"]`))
        if (peer && container.h > peer.h + 1) return `${containerTestId} is ${container.h}px tall with ${testId}, against ${peer.h}px without it`
      }
      return null
    },
    { testId, containerTestId, siblingSelector, peerTestId },
  )
}
// `review-*`: the prefix CI collects into its `review-shots` artifact (see .github/workflows/ci.yml).
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `review-open-${name}.png`) }) : Promise.resolve())

/** Every request the page makes from here on, with its method. */
function recordRequests(page) {
  const seen = []
  const onRequest = (req) => seen.push({ method: req.method(), url: req.url() })
  page.on('request', onRequest)
  return { seen, stop: () => page.off('request', onRequest) }
}

/** Publish one stored review artifact through the real ingest path; its manifest, or null. */
async function publishReview({ repo, title, ownerTarget, file }) {
  const res = await fetch(`${BASE}/api/artifacts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo, title, ownerTarget, ownerHarness: 'opencode', files: [file] }),
  })
  if (!res.ok) {
    fail(`fixture: publishing "${title}" answered ${res.status} (${await res.text()})`)
    return null
  }
  const manifest = await res.json()
  if (!manifest?.id || !/^[0-9a-f]{64}$/.test(manifest.id)) {
    fail(`fixture: "${title}" has no opaque artifact id`)
    return null
  }
  const entry = manifest.files?.[0]
  if (entry?.kind !== 'reviewjson') {
    fail(`fixture: "${title}" was not stored as reviewjson (${JSON.stringify(entry)})`)
    return null
  }
  return { ...manifest, entry }
}

/** Reset the fixture store, then publish both reviews. `{ inbox, pr }`, or null. */
async function resetAndSeed() {
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`fixture: reset answered ${reset.status}`)
  const inbox = await publishReview({ repo: 'lumen-park', title: REVIEW_GUIDE_TITLE, ownerTarget: INBOX_SESSION, file: REVIEW_ARTIFACT_PATH })
  const pr = await publishReview({ repo: 'harbor-lane', title: 'Pull request 42 review', ownerTarget: PR_SESSION, file: REVIEW_PR_ARTIFACT_PATH })
  if (!inbox || !pr) return null
  // The PR review's file record names its PR on the listing, and only that: no head.
  const recorded = pr.entry.pr
  if (JSON.stringify(recorded) !== JSON.stringify({ repo: REVIEW_PR.repo, number: REVIEW_PR.number })) {
    fail(`fixture: the PR review's file record carries ${JSON.stringify(recorded)}, expected {repo, number}`)
  }
  if (inbox.entry.pr !== undefined) fail(`fixture: the session review names no PR, but its file record carries ${JSON.stringify(inbox.entry.pr)}`)
  if (inbox.id === pr.id) fail('fixture: the two reviews were stored as one artifact')
  return { inbox, pr }
}

const hashFor = (id) => `#/review?artifact=${id}`

/**
 * Click an Open review action and assert the guided review for `artifactId` loaded, read
 * through `GET /api/review?artifact=<id>`, owned by `session`.
 */
async function openReviewAndExpect(page, action, artifactId, session, label) {
  const requests = recordRequests(page)
  await action.click()
  const wantHash = hashFor(artifactId)
  await page.waitForFunction((hash) => window.location.hash === hash, wantHash, { timeout: 5000 }).catch(() => fail(`${label}: Open review did not route to ${wantHash} (at ${page.url()})`))
  if ((await page.evaluate(() => window.location.hash)) === wantHash) log(`${label}: Open review routes to ${wantHash}`)
  await page.locator(REVIEW).waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail(`${label}: the guided review did not render`))
  await page.locator(CHAPTER).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail(`${label}: the review has no chapters`))
  await page.waitForTimeout(200)
  requests.stop()
  const reads = requests.seen.filter((r) => {
    try {
      const u = new URL(r.url)
      return u.pathname === '/api/review' && u.searchParams.get('artifact') === artifactId
    } catch {
      return false
    }
  })
  if (!reads.length || reads.some((r) => r.method !== 'GET')) {
    fail(`${label}: the viewer did not GET /api/review?artifact=<id> (saw ${JSON.stringify(reads)})`)
  } else log(`${label}: the viewer reads GET /api/review?artifact=<id>`)
  const writes = requests.seen.filter((r) => r.method !== 'GET' && !r.url.includes('/__fixture/'))
  if (writes.length) fail(`${label}: opening a review wrote ${JSON.stringify(writes.map((w) => `${w.method} ${new URL(w.url).pathname}`))}`)
  else log(`${label}: opening a review makes no request but the viewer's own read`)
  const title = await page.locator(REVIEW_TITLE).innerText().catch(() => '')
  if (title !== REVIEW_GUIDE_TITLE) fail(`${label}: review title is "${title}", expected ${REVIEW_GUIDE_TITLE}`)
  const owner = await page.locator(REVIEW).getAttribute('data-session')
  if (owner !== session) fail(`${label}: review session is ${JSON.stringify(owner)}, expected ${session} from the artifact manifest`)
  else log(`${label}: the owning session comes from the artifact manifest (${session})`)
}

/** Home, with the inbox showing and its finite animations settled (as the inbox gate does). */
async function openInbox(page) {
  await page.goto(`${BASE}/#/home`)
  await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
}

/** Wait for fonts and for every finite animation to finish, so a screenshot is the settled layout. */
async function settle(page) {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    const animations = document.getAnimations().filter((a) => {
      const timing = a.effect?.getComputedTiming?.()
      return timing && Number.isFinite(timing.endTime)
    })
    await Promise.all(animations.map((a) => a.finished.catch(() => {})))
  })
  await page.waitForTimeout(250)
}

/**
 * Gate 1, Inbox item: the `lumen-park:oc` row offers Open review and it opens that
 * session's review. On a phone the row's action is hidden (the row is a tap target), so
 * the action is the pane's, after the row opens its pane.
 */
async function inboxItemGate(page, seeds, viewport) {
  const label = `inbox-item-${viewport.name}`
  await openInbox(page)
  const row = page.locator(INBOX_ROW).filter({ has: page.locator('[data-harness="opencode"]') }).first()
  await row.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail(`${label}: the Inbox has no artifact row`))
  const rows = await page.locator(INBOX_ROW).count()
  if (rows < 1) fail(`${label}: no Inbox artifact row to match`)

  if (!viewport.phone) {
    const action = page.locator(ROW_OPEN)
    await action.first().waitFor({ state: 'attached', timeout: 10000 }).catch(() => fail(`${label}: the Inbox row offers no Open review`))
    // The main view's list shows the row once. At ultrawide the rail starts docked with the
    // same inbox, so the same session's row is there too: every action names the same review.
    const main = page.locator('.am-view').locator(ROW_OPEN)
    const rail = page.locator('[data-testid="inbox-rail"]').locator(ROW_OPEN)
    const mainCount = await main.count()
    if (mainCount !== 1) fail(`${label}: expected exactly one Open review in the Inbox rows, found ${mainCount}`)
    else log(`${label}: the Inbox item offers Open review`)
    const named = await action.evaluateAll((els) => els.map((el) => el.getAttribute('data-artifact-id')))
    if (named.some((id) => id !== seeds.inbox.id)) {
      fail(`${label}: an Inbox item's Open review names ${JSON.stringify(named)}, expected only its session's review ${seeds.inbox.id}`)
    } else log(`${label}: every Inbox item with a review opens its owning session's review (${named.length} row${named.length === 1 ? '' : 's'}, ${await rail.count()} in the rail)`)
    await main.first().scrollIntoViewIfNeeded()
    await page.waitForTimeout(150)
    // Each action sits beside its row's label, inside the row, and does not make the row
    // taller than a row with no action (the brief row has none: its session owns no review).
    for (const [where, scope] of [['the Inbox row', main], ['the rail row', rail]]) {
      if (!(await scope.count())) continue
      const fault = await layoutFault(page, {
        testId: 'inbox-row-open-review',
        containerTestId: 'inbox-artifact-row',
        siblingSelector: ':scope > button',
        peerTestId: 'inbox-brief-row',
      })
      if (fault) fail(`${label}: ${where}'s Open review is not laid out beside the label: ${fault}`)
      else log(`${label}: ${where}'s Open review sits beside the label, inside the row, no taller than a row without it`)
    }
    await shot(page, `inbox-item-${viewport.name}`)
    await openReviewAndExpect(page, main.first(), seeds.inbox.id, INBOX_SESSION, label)
    await shot(page, `inbox-review-${viewport.name}`)
    if (!(await noHorizontalOverflow(page))) fail(`${label}: horizontal overflow on the review`)
    return
  }

  // Phone: list -> the item's pane -> the pane's Open review -> the review.
  await row.click()
  const pane = page.locator(ARTIFACT_PANE)
  await pane.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the row did not open its pane`))
  const action = page.locator(PANE_OPEN)
  await action.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the Inbox item's pane offers no Open review`))
  if ((await action.count()) !== 1) fail(`${label}: expected one Open review in the pane`)
  else log(`${label}: the Inbox item's pane offers Open review`)
  // A full-size phone button: `h-11` in rem off the app's own root font size (13px, so 35.75px,
  // not the 44px of a 16px root). The sibling "Open session" is the same `sm` button without
  // the phone lift, so it is the baseline this action must rise above: a dropped lift would
  // make the two equal.
  const sizes = await page.evaluate(() => {
    const heightOf = (testId) => {
      const box = document.querySelector(`[data-testid="${testId}"]`)?.getBoundingClientRect()
      return box && box.height > 0 ? box.height : null
    }
    return {
      rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
      action: heightOf('artifact-pane-open-review'),
      session: heightOf('artifact-open-session'),
    }
  })
  const want = sizes.rem * 2.75
  if (!sizes.action || Math.abs(sizes.action - want) > 1) {
    fail(`${label}: the phone Open review target is ${sizes.action ?? 'missing'}px high, expected the app's full-size phone button (${want}px)`)
  } else if (sizes.session !== null && sizes.session >= sizes.action) {
    fail(`${label}: the phone Open review target (${sizes.action}px) is not taller than an unlifed button (${sizes.session}px)`)
  } else log(`${label}: the phone Open review target is a full-size phone button (${sizes.action}px; an unlifed one is ${sizes.session ?? 'n/a'}px)`)
  // It is a standalone button, so "beside" is only "whole": rendered wholly on screen, within
  // the pane's header.
  const off = await page.evaluate(() => {
    const r = document.querySelector('[data-testid="artifact-pane-open-review"]').getBoundingClientRect()
    return r.x < 0 || r.right > innerWidth + 1 || r.y < 0 || r.bottom > innerHeight + 1 ? JSON.stringify({ x: r.x, y: r.y, right: r.right, bottom: r.bottom }) : null
  })
  if (off) fail(`${label}: the phone Open review action is not wholly on screen (${off} of ${viewport.width}x${viewport.height})`)
  await shot(page, `inbox-item-${viewport.name}`)
  await openReviewAndExpect(page, action, seeds.inbox.id, INBOX_SESSION, label)
  await shot(page, `inbox-review-${viewport.name}`)
  if (!(await noHorizontalOverflow(page))) fail(`${label}: horizontal overflow on the review`)
}

/**
 * Gate 2, PR link: Updates -> the shipped Bead -> its receipt -> Open PR / bead -> the
 * issue detail's PR link offers Open review, and it opens the review of that PR.
 */
async function prLinkGate(page, seeds, viewport) {
  const label = `pr-link-${viewport.name}`
  await openInbox(page)
  const update = page.locator(UPDATE_ROW).locator('button').first()
  await update.waitFor({ state: 'attached', timeout: 10000 }).catch(() => fail(`${label}: the shipped update is not in the Inbox`))
  await update.scrollIntoViewIfNeeded()
  await update.click()
  const jump = page.locator(UPDATE_JUMP)
  await jump.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the shipped update's receipt has no Open PR / bead`))
  if ((await jump.getAttribute('data-jump-kind')) !== 'detail') fail(`${label}: the receipt's jump is not to the Bead detail`)
  await jump.click()
  const evidence = page.locator(EVIDENCE)
  await evidence.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail(`${label}: the Bead detail shows no evidence links`))
  const prLink = evidence.locator(`a[href="${PR_URL}"]`)
  if ((await prLink.count()) !== 1) fail(`${label}: the Bead detail does not link the pull request ${PR_URL}`)
  else log(`${label}: the Bead detail links the pull request`)
  const action = page.locator(PR_LINK)
  await action.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the PR link offers no Open review`))
  if ((await action.count()) !== 1) fail(`${label}: expected exactly one Open review beside the PR link, found ${await action.count()}`)
  else log(`${label}: the PR link offers Open review`)
  const id = await action.getAttribute('data-artifact-id')
  if (id !== seeds.pr.id) {
    fail(`${label}: the PR link's Open review names ${id}, expected the review of that PR ${seeds.pr.id}`)
  } else if (id === seeds.inbox.id) {
    fail(`${label}: the PR link opened the Inbox session's review: matched by session, not by PR`)
  } else log(`${label}: the PR link opens the review of that PR, not the Inbox session's`)
  // The action trails the PR chip: inside the evidence list, on screen, clear of the chip.
  // Measured once the modal's entrance animation has finished, so the position is the settled
  // one the founder sees.
  await settle(page)
  const fault = await layoutFault(page, {
    testId: 'issue-pr-open-review',
    containerTestId: 'issue-evidence-links',
    siblingSelector: `a[href="${PR_URL}"]`,
  })
  if (fault) fail(`${label}: the PR link's Open review is not laid out beside the PR chip: ${fault}`)
  else log(`${label}: the PR link's Open review sits beside the PR chip, inside the evidence list`)
  await shot(page, `pr-link-${viewport.name}`)
  await openReviewAndExpect(page, action, seeds.pr.id, PR_SESSION, label)
  // The action was clicked inside the Bead detail: the sheet and its scrim must be gone
  // by the time the review is read, not left open over it. A closed sheet finishes a short
  // exit animation before it unmounts, so the check waits for it, up to a bound.
  const DETAIL_NODES = `${DETAIL_SHEET}, ${DETAIL_SCRIM}, ${DETAIL_DRAWER}, ${DETAIL_DRAWER_SCRIM}, ${EVIDENCE}`
  const gone = await page
    .waitForFunction((sel) => document.querySelector(sel) === null, DETAIL_NODES, { timeout: 5000 })
    .then(() => true)
    .catch(() => false)
  if (!gone) {
    const left = await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((el) => el.getAttribute('data-slot') || el.getAttribute('data-testid') || el.tagName.toLowerCase()), DETAIL_NODES)
    fail(`${label}: the Bead detail is still open over the review (${left.join(', ')})`)
  } else log(`${label}: the Bead detail closed behind the review`)
  await settle(page)
  await shot(page, `pr-review-${viewport.name}`)
  if (!(await noHorizontalOverflow(page))) fail(`${label}: horizontal overflow on the review`)
}

/**
 * Gate 5, the overlay rail below 1600px: a row's Open review closes the rail it was
 * clicked in, so the overlay does not stay over the review. The rail's own outside-press
 * auto-hide is turned off for this gate, so a closed rail is the action's doing and not the
 * press's. At 3440px the rail docks and is never an overlay, so the gate is the two narrow
 * viewports alone.
 */
async function overlayRailGate(page, seeds, viewport) {
  const label = `overlay-rail-${viewport.name}`
  await page.addInitScript(() => localStorage.setItem('amaryl.feed.autoHide.v1', '0'))
  // A real load, not a hash change: the gate reads what the action does to a rail that was
  // opened onto a fresh Home, with nothing of the gates before it still mounted.
  await page.goto(`${BASE}/#/home`)
  await page.reload()
  await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
  await page.keyboard.press('Control+i')
  const rail = page.locator(RAIL)
  await rail.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the overlay rail did not open`))
  if ((await rail.count()) === 1 && (await rail.getAttribute('data-overlay')) !== 'true') fail(`${label}: the rail is not the overlay`)
  // As on Home's list: a row carries its action, except on a phone where the row is a tap
  // target and the rail's own reading pane carries it.
  let action
  if (viewport.phone) {
    await rail.locator(INBOX_ROW).filter({ has: page.locator('[data-harness="opencode"]') }).first().click()
    action = rail.locator(PANE_OPEN)
  } else action = rail.locator(ROW_OPEN)
  await action.first().waitFor({ state: 'attached', timeout: 10000 }).catch(() => fail(`${label}: the rail offers no Open review`))
  if (!(await action.count())) return
  const id = await action.first().getAttribute('data-artifact-id')
  if (id !== seeds.inbox.id) fail(`${label}: the rail's Open review names ${id}, expected its session's review ${seeds.inbox.id}`)
  await settle(page)
  await openReviewAndExpect(page, action.first(), seeds.inbox.id, INBOX_SESSION, label)
  await page
    .waitForFunction((sel) => !document.querySelector(sel), RAIL, { timeout: 5000 })
    .catch(() => fail(`${label}: the overlay rail is still open over the review`))
  if ((await rail.count()) === 0) log(`${label}: the overlay rail closed behind the review`)
  await settle(page)
  await shot(page, `rail-review-${viewport.name}`)
  if (!(await noHorizontalOverflow(page))) fail(`${label}: horizontal overflow on the review`)
}

/**
 * Gate 3, no review -> no action. With the store reset and no review published, the
 * same Inbox row and the same PR link offer nothing.
 */
async function noReviewGate(page, viewport) {
  const label = `no-review-${viewport.name}`
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`${label}: fixture reset answered ${reset.status}`)
  await openInbox(page)
  const rows = await page.locator(INBOX_ROW).count()
  if (rows < 1) fail(`${label}: no Inbox artifact row to check`)
  // Let the listing read land before counting: an action that is merely late is a pass here.
  await page.waitForResponse((r) => new URL(r.url()).pathname === '/api/artifacts' && r.request().method() === 'GET', { timeout: 10000 }).catch(() => {})
  await page.waitForTimeout(400)
  if ((await page.locator(ROW_OPEN).count()) !== 0) fail(`${label}: an Inbox row offers Open review with no review published`)
  else log(`${label}: no review, and no Inbox row offers Open review`)
  if (viewport.phone) {
    // The row's own action is hidden on a phone whatever the review, so the row count alone
    // would pass for the wrong reason: the item's pane is where a phone would show it.
    await page.locator(INBOX_ROW).first().click()
    await page.locator(ARTIFACT_PANE).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the row did not open its pane`))
    if ((await page.locator(PANE_OPEN).count()) !== 0) fail(`${label}: the Inbox item's pane offers Open review with no review published`)
    else log(`${label}: no review, and the Inbox item's pane offers no Open review`)
    await page.locator('[data-testid="inbox-reading-pane"] header button').first().click().catch(() => {})
    await page.locator('[data-testid="inbox-list"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
  }

  const update = page.locator(UPDATE_ROW).locator('button').first()
  await update.scrollIntoViewIfNeeded()
  await update.click()
  await page.locator(UPDATE_JUMP).click()
  const evidence = page.locator(EVIDENCE)
  await evidence.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail(`${label}: the Bead detail shows no evidence links`))
  if ((await evidence.locator(`a[href="${PR_URL}"]`).count()) !== 1) fail(`${label}: the Bead detail does not link the pull request`)
  if ((await page.locator(PR_LINK).count()) !== 0) fail(`${label}: the PR link offers Open review with no review published`)
  else log(`${label}: no review, and the PR link offers no Open review`)
}

try {
  // ---- the two reviews, once: every viewport reads the same store ------------------------
  const seeds = await resetAndSeed()
  if (!seeds) {
    fail('fixture: the two review artifacts could not be published')
  } else {
    log(`seeded: the Inbox session's review and the PR review are two artifacts (${seeds.inbox.id.slice(0, 8)}, ${seeds.pr.id.slice(0, 8)})`)

    // ---- 1 + 2. each viewport: the Inbox item, then the PR link -------------------------
    for (const viewport of VIEWPORTS) {
      console.log(`\n-- ${viewport.name} --`)
      const { ctx, page } = await newPage(viewport)
      try {
        await inboxItemGate(page, seeds, viewport)
        await prLinkGate(page, seeds, viewport)
        if (viewport.width < 1600) await overlayRailGate(page, seeds, viewport)
        if (!(await noHorizontalOverflow(page))) fail(`${viewport.name}: horizontal overflow`)
        else log(`${viewport.name}: no horizontal overflow`)
      } finally {
        await ctx.close()
      }
    }

    // ---- 3. no review, no action (one wide and one phone viewport) ----------------------
    for (const viewport of [VIEWPORTS[1], VIEWPORTS[2]]) {
      console.log(`\n-- no review, ${viewport.name} --`)
      const { ctx, page } = await newPage(viewport)
      try {
        await noReviewGate(page, viewport)
      } finally {
        await ctx.close()
      }
    }
    // Leave the store as the other specs expect to find it (reset, gallery seeds re-run on reset).
    const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
    if (!reset.ok) fail(`fixture: final reset answered ${reset.status}`)
  }

  // ---- 4. page errors -------------------------------------------------------------------------
  const real = errors.filter((e) => !/favicon|net::ERR_ABORTED/.test(e))
  if (real.length) fail(`page errors:\n  ${real.join('\n  ')}`)
  else log('no page errors')
} finally {
  await browser.close()
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nopen-review e2e: all gates passed')
