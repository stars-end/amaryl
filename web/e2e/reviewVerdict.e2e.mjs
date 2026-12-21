/**
 * Binding behavioural gate for the guided review verdict (#/review): Approve and Send
 * feedback, the fail-closed Approve gate, and the passkey path for a linked Red Zone gate.
 *
 *   - Approve is enabled only on a confirmed green PR: the live head equals the reviewed
 *     head and CI passes;
 *   - a moved head, failing CI, pending CI, and an unknown status each keep Approve
 *     disabled with their exact reason on screen, and none of them touches Send feedback;
 *   - a linked Red Zone gate resolves only through the passkey decision flow: Approve
 *     opens a confirm that previews the exact answer, nothing is written before it, Go
 *     back writes nothing, and Confirm posts exactly one answer naming the gate with the
 *     exact verdict body;
 *   - with no passkey available and no bypass, nothing is written and the reason is on
 *     screen: there is no path around the passkey;
 *   - an ungated Approve and Send feedback draft the exact verdict text into the owning
 *     session's composer and make no non-GET request;
 *   - across a gated run, the only non-GET requests are the two passkey endpoints;
 *   - no horizontal overflow and a verdict PNG at 3440x1440, 1440x900 and 390x844.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs), which serves the
 * `pr*` scenarios of reviewFixture.mjs on `/api/review` and `/api/review/pr-status`. The
 * passkey endpoints are answered at the page layer, the way boundAnswer.e2e.mjs does it:
 * the fixture has no WebAuthn verifier, so the challenge is stood in for by demo mode and
 * every answer is intercepted, recorded, and answered 200. Nothing is ever written.
 *
 *   node e2e/reviewVerdict.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { REVIEW_GATE_ID, REVIEW_VERDICT_FIXTURES, expectedVerdictDraft } from './reviewFixture.mjs'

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

const REVIEW = '[data-testid="guided-review"]'
const BAR = '[data-testid="review-verdict-bar"]'
const APPROVE = '[data-testid="review-approve"]'
const APPROVE_REASON = '[data-testid="review-approve-reason"]'
const FEEDBACK = '[data-testid="review-send-feedback"]'
const FEEDBACK_REASON = '[data-testid="review-feedback-reason"]'
const NOTE = '[data-testid="review-verdict-note"]'
const GATE = '[data-testid="review-gate"]'
const PR_STATUS = '[data-testid="review-pr-status"]'
const CONFIRM = '[data-testid="ask-confirm-dialog"]'
const CONFIRM_BODY = '[data-testid="ask-confirm-body"]'
const CONFIRM_SEND = '[data-testid="ask-confirm-send"]'
const STATUS_NOTE = '[data-testid="review-verdict-note-status"]'

const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440, dpr: 1 },
  { tag: '1440x900', width: 1440, height: 900, dpr: 2 },
  { tag: 'phone-390x844', width: 390, height: 844, dpr: 1 },
]
/** Every screenshot this gate must leave in SHOTS_DIR (`review-<name>.png`), verified at the end. */
const SHOTS_PROMISED = [
  ...VIEWPORTS.map((vp) => `verdict-${vp.tag}`),
  'verdict-gate-phone-390x844',
  'verdict-passkey-confirm-1440x900',
  'verdict-passkey-resolved-1440x900',
  'verdict-draft-approve-1440x900',
  'verdict-draft-feedback-1440x900',
  'verdict-draft-second-incoming-1440x900',
  'verdict-batch-header-1440x900',
  ...['prStale', 'prFailing', 'prPending', 'prUnknown'].map((f) => `verdict-block-${f}-1440x900`),
]

const PR = REVIEW_VERDICT_FIXTURES.prPassing.payload.pr
const PR_STATUS_URL = `/api/review/pr-status?repo=${encodeURIComponent(PR.repo)}&number=${PR.number}`

/** The visible Approve reason: the text before the "Try again" control, whitespace-collapsed. */
const approveReason = (page) =>
  page.locator(APPROVE_REASON).evaluate((el) => (el.childNodes[0]?.textContent || '').replace(/\s+/g, ' ').trim())

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `review-${name}.png`) }) : Promise.resolve())
const shotOf = (page, name, selector) =>
  SHOTS ? page.locator(selector).screenshot({ path: path.join(SHOTS, `review-${name}.png`) }) : Promise.resolve()

const settle = async (page) => {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await page.waitForTimeout(150)
}

/** Every request the page makes from here on, with its method. */
function recordRequests(page) {
  const seen = []
  const onRequest = (req) => seen.push({ method: req.method(), url: req.url() })
  page.on('request', onRequest)
  return seen
}

/**
 * A page with the passkey write path answered at the page layer. With `bypass` the
 * challenge is stood in for by demo mode (the fixture has no WebAuthn verifier); without
 * it the challenge demands a real ceremony, which this browser context cannot perform.
 * Every answer is intercepted, recorded, and answered 200: nothing is ever written.
 */
async function newPage(viewport, deviceScaleFactor, { bypass = true } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  const challenges = []
  await ctx.route('**/api/auth/challenge', async (route) => {
    challenges.push(route.request().postDataJSON())
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        bypass
          ? { challenge_id: 'fixture-challenge', demo_bypass: true }
          : {
              challenge_id: 'fixture-challenge',
              options: { challenge: 'AAAAAA', rpId: 'localhost', timeout: 1000, userVerification: 'required', allowCredentials: [] },
            },
      ),
    })
  })
  /** Every answer the page posted: `{ issue_id, body, challenge_id, webauthn }` as sent. */
  const answers = []
  await ctx.route('**/api/answer', async (route) => {
    const posted = route.request().postDataJSON()
    answers.push({ issue_id: posted?.issue_id, body: String(posted?.body ?? ''), challenge_id: posted?.challenge_id, webauthn: posted?.webauthn ?? null })
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: 'Answered.' }) })
  })
  return { ctx, page, errors, answers, challenges }
}

async function setReviewFixture(fixture) {
  const res = await fetch(`${BASE}/__fixture/review?fixture=${encodeURIComponent(fixture)}`, { method: 'POST' })
  if (!res.ok) fail(`fixture: review=${fixture} answered ${res.status}`)
}

async function resetReview() {
  const res = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!res.ok) fail(`fixture: reset answered ${res.status}`)
}

/**
 * Open #/review and wait until the live PR status read has been answered and painted.
 * Waiting on the response (not on `data-ci`) is what makes this race-free: an `unknown`
 * fixture paints `unknown` both while the read is in flight and after it lands.
 */
async function openReview(page, ci) {
  const answered = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/review/pr-status', { timeout: 15000 })
  await page.goto(`${BASE}/#/review`)
  await answered.catch(() => fail('open: no /api/review/pr-status response'))
  await page.locator(BAR).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(PR_STATUS).waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForFunction(
    (want) => document.querySelector('[data-testid="review-verdict-bar"]')?.getAttribute('data-ci') === want,
    ci,
    { timeout: 8000 },
  )
  await settle(page)
}

/**
 * Run one block on a fresh page. Whatever the block throws is a recorded failure of that
 * block (never a silent skip past its own checks), and the browser context always closes.
 */
async function run(label, viewport, dpr, block, opts) {
  const state = await newPage(viewport, dpr, opts)
  const requests = recordRequests(state.page)
  try {
    await block({ ...state, requests })
  } catch (e) {
    fail(`${label}: threw ${e?.message || e}`)
  } finally {
    for (const e of state.errors) fail(`${label}: ${e}`)
    await state.ctx.close()
  }
}

const isPasskeyWrite = (r) => r.method === 'POST' && /\/api\/(auth\/challenge|answer)$/.test(new URL(r.url).pathname)

/** Assert the recorded non-GET requests are exactly the passkey endpoints (and how many). */
function onlyPasskeyWrites(label, requests, expectedAnswers) {
  const writes = requests.filter((r) => r.method !== 'GET')
  const others = writes.filter((r) => !isPasskeyWrite(r))
  if (others.length) {
    fail(`${label}: ${others.length} non-GET request(s) outside the passkey flow:\n    ${others.map((r) => `${r.method} ${r.url}`).join('\n    ')}`)
  }
  const answers = writes.filter((r) => new URL(r.url).pathname === '/api/answer')
  if (answers.length !== expectedAnswers) {
    fail(`${label}: expected ${expectedAnswers} answer write(s), saw ${answers.length}`)
  }
}

// ---- 1. Green and current, linked to a gate: the bar at every viewport ------------------
for (const vp of VIEWPORTS) {
  await run(`verdict-${vp.tag}`, { width: vp.width, height: vp.height }, vp.dpr, async ({ page, requests }) => {
    await resetReview()
    await setReviewFixture('prPassing')
    await openReview(page, 'passing')

    if (await page.locator(APPROVE).isDisabled()) fail(`verdict-${vp.tag}: Approve is disabled on a green, current PR`)
    else log(`verdict-${vp.tag}: Approve is enabled on a confirmed green PR`)
    if ((await page.locator(APPROVE_REASON).count()) !== 0) fail(`verdict-${vp.tag}: a block reason rendered on a green PR`)
    const status = await page.locator(PR_STATUS).innerText()
    if (!status.includes(PR.repo) || !status.includes('abc1234')) fail(`verdict-${vp.tag}: the PR line does not name the PR and head: ${JSON.stringify(status)}`)
    if ((await page.locator(PR_STATUS).getAttribute('data-ci')) !== 'passing') fail(`verdict-${vp.tag}: data-ci is not passing`)
    if ((await page.locator(GATE).getAttribute('data-gate-id')) !== REVIEW_GATE_ID) fail(`verdict-${vp.tag}: the gate notice does not name ${REVIEW_GATE_ID}`)
    else log(`verdict-${vp.tag}: the bar names the PR, both heads, CI, and the linked gate`)
    if (vp.tag === 'phone-390x844') {
      const gateCode = page.locator(`${GATE} code`).first()
      const lines = await gateCode.evaluate((el) => el.getClientRects().length)
      if (lines !== 1) fail(`verdict-${vp.tag}: the Red Zone gate id wraps onto ${lines} lines`)
      else log(`verdict-${vp.tag}: the Red Zone gate id stays on one line`)
      await shotOf(page, 'verdict-gate-phone-390x844', GATE)
    }
    if (!(await noHorizontalOverflow(page))) fail(`verdict-${vp.tag}: horizontal overflow`)
    else log(`verdict-${vp.tag}: no horizontal overflow`)
    await shot(page, `verdict-${vp.tag}`)

    // Reading the review and its PR status is all GET.
    await page.waitForTimeout(400)
    onlyPasskeyWrites(`verdict-${vp.tag}`, requests, 0)
  })
}

// ---- 2. Stale head, failing CI, pending CI, unknown: each blocks with its exact reason ---
const BLOCKS = [
  { fixture: 'prStale', reason: 'PR moved since this review: abc1234 -> def5678', ci: 'passing', what: 'a moved head' },
  { fixture: 'prFailing', reason: 'CI failing: 2 checks', ci: 'failing', what: 'failing CI' },
  { fixture: 'prPending', reason: 'CI pending: 3 checks', ci: 'pending', what: 'pending CI' },
  { fixture: 'prUnknown', reason: 'Could not check the PR right now', ci: 'unknown', what: 'an unknown status' },
]
for (const block of BLOCKS) {
  await run(`verdict-block-${block.fixture}`, { width: 1440, height: 900 }, 1, async ({ page, requests, answers }) => {
    await resetReview()
    await setReviewFixture(block.fixture)
    await openReview(page, block.ci)

    if (!(await page.locator(APPROVE).isDisabled())) fail(`${block.fixture}: Approve is enabled despite ${block.what}`)
    const reason = await approveReason(page)
    if (reason !== block.reason) fail(`${block.fixture}: reason is ${JSON.stringify(reason)}, expected ${JSON.stringify(block.reason)}`)
    else log(`${block.fixture}: Approve is disabled and says ${JSON.stringify(reason)}`)
    if ((await page.locator(PR_STATUS).getAttribute('data-ci')) !== block.ci) {
      fail(`${block.fixture}: data-ci is ${await page.locator(PR_STATUS).getAttribute('data-ci')}, expected ${block.ci}`)
    }
    const retry = page.locator('[data-testid="review-pr-status-retry"]')
    if (block.fixture === 'prUnknown') {
      if ((await retry.count()) !== 1) fail(`${block.fixture}: no Try again control when the server answers ci=unknown`)
      else log(`${block.fixture}: Try again is offered when the server answers ci=unknown`)
    } else if ((await retry.count()) !== 0) {
      fail(`${block.fixture}: Try again rendered for a readable PR status`)
    }

    // Send feedback is never gated on PR facts: its only reason is the empty note.
    const feedbackReason = await page.locator(FEEDBACK_REASON).innerText()
    if (!/Write a note/.test(feedbackReason)) fail(`${block.fixture}: Send feedback's reason is ${JSON.stringify(feedbackReason)}, expected the note rule`)
    await page.locator(NOTE).fill('Please rework the tax helper.')
    if (await page.locator(FEEDBACK).isDisabled()) fail(`${block.fixture}: Send feedback stayed disabled with a note while ${block.what}`)
    await shot(page, `verdict-block-${block.fixture}-1440x900`)

    // Approve cannot even be clicked into the passkey flow while blocked: Playwright
    // refuses a disabled control, so the attempt must throw and write nothing.
    let refused = false
    try {
      await page.locator(APPROVE).click({ timeout: 1500 })
    } catch {
      refused = true
    }
    if (!refused) fail(`${block.fixture}: Approve accepted a click while disabled`)
    if ((await page.locator(CONFIRM).count()) !== 0) fail(`${block.fixture}: the passkey confirm opened while Approve was blocked`)
    await page.waitForTimeout(400)
    if (answers.length) fail(`${block.fixture}: ${answers.length} answer(s) were written while Approve was blocked`)
    onlyPasskeyWrites(block.fixture, requests, 0)
  })
}

// ---- 3. The gate resolves only through the passkey flow ---------------------------------
await run('verdict-passkey', { width: 1440, height: 900 }, 1, async ({ page, requests, answers, challenges }) => {
  await resetReview()
  await setReviewFixture('prPassing')
  await openReview(page, 'passing')

  await page.locator(APPROVE).click()
  const dialog = page.locator(CONFIRM)
  await dialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('verdict-passkey: Approve opened no passkey confirm'))
  await settle(page)

  // Nothing is written, and no challenge is even requested, before the confirm.
  if (answers.length) fail(`verdict-passkey: ${answers.length} answer(s) were written before the passkey confirm`)
  if (challenges.length) fail(`verdict-passkey: ${challenges.length} challenge(s) were requested before the passkey confirm`)
  else log('verdict-passkey: nothing is written or challenged before the confirm')

  // The confirm previews exactly the answer that will be signed.
  const expected = expectedVerdictDraft('approve', { gate: REVIEW_GATE_ID })
  const preview = await dialog.locator(CONFIRM_BODY).innerText()
  if (preview !== expected) {
    fail(`verdict-passkey: the confirm previews ${JSON.stringify(preview)}, expected ${JSON.stringify(expected)}`)
  } else log(`verdict-passkey: the confirm previews the exact verdict\n       ${JSON.stringify(preview)}`)
  if ((await dialog.innerText()).includes('Red Zone') === false) fail('verdict-passkey: the confirm does not say it is a Red Zone decision')
  await shot(page, 'verdict-passkey-confirm-1440x900')

  // Go back resolves nothing.
  await dialog.getByRole('button', { name: 'Go back' }).click()
  await dialog.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => fail('verdict-passkey: Go back did not close the confirm'))
  await page.waitForTimeout(400)
  if (answers.length || challenges.length) fail(`verdict-passkey: Go back still wrote ${answers.length} answer(s) and requested ${challenges.length} challenge(s)`)
  else log('verdict-passkey: Go back resolves nothing')
  if ((await page.locator(STATUS_NOTE).innerText()).includes('Nothing was sent') === false) {
    fail(`verdict-passkey: after Go back the status is ${JSON.stringify(await page.locator(STATUS_NOTE).innerText())}`)
  }

  // Approve again, then Confirm with passkey: exactly one challenge, exactly one answer.
  await page.locator(APPROVE).click()
  await dialog.waitFor({ state: 'visible', timeout: 5000 })
  await dialog.locator(CONFIRM_SEND).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="review-verdict-note-status"]')?.textContent?.includes('resolved') === true, null, { timeout: 8000 })
  await settle(page)

  if (challenges.length !== 1) {
    fail(`verdict-passkey: expected exactly one challenge, saw ${challenges.length}`)
  } else {
    const c = challenges[0]
    if (c?.action !== 'answer') fail(`verdict-passkey: the challenge action is ${JSON.stringify(c?.action)}, expected "answer"`)
    if (c?.issue_id !== REVIEW_GATE_ID) fail(`verdict-passkey: the challenge names ${JSON.stringify(c?.issue_id)}, expected the gate ${REVIEW_GATE_ID}`)
    if (!/^[0-9a-f]{64}$/.test(String(c?.payload_sha256 || ''))) fail(`verdict-passkey: the challenge carries no sha256 of the answer (${JSON.stringify(c?.payload_sha256)})`)
    else log('verdict-passkey: one challenge for action "answer", naming the gate and a sha256 of the answer')
  }
  if (answers.length !== 1) {
    fail(`verdict-passkey: expected exactly one answer, saw ${answers.length}`)
  } else {
    const a = answers[0]
    if (a.issue_id !== REVIEW_GATE_ID) fail(`verdict-passkey: the answer names ${JSON.stringify(a.issue_id)}, expected ${REVIEW_GATE_ID}`)
    if (a.body !== expected) fail(`verdict-passkey: the answer body is ${JSON.stringify(a.body)}, expected ${JSON.stringify(expected)}`)
    else log(`verdict-passkey: the answer carries the exact verdict body\n       ${JSON.stringify(a.body)}`)
    if (a.challenge_id !== 'fixture-challenge') fail(`verdict-passkey: the answer does not cite the challenge (${JSON.stringify(a.challenge_id)})`)
  }
  if ((await dialog.isVisible().catch(() => false))) fail('verdict-passkey: the confirm stayed open after the answer was posted')
  await shot(page, 'verdict-passkey-resolved-1440x900')

  onlyPasskeyWrites('verdict-passkey', requests, 1)
})

// ---- 4. No passkey and no bypass: nothing is written, and the reason is on screen -------
await run(
  'verdict-passkey-unavailable',
  { width: 1440, height: 900 },
  1,
  async ({ page, requests, answers }) => {
    // This context offers no WebAuthn at all, and the challenge offers no bypass.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'credentials', { value: undefined, configurable: true })
    })
    await resetReview()
    await setReviewFixture('prPassing')
    await openReview(page, 'passing')

    await page.locator(APPROVE).click()
    const dialog = page.locator(CONFIRM)
    await dialog.waitFor({ state: 'visible', timeout: 5000 })
    await dialog.locator(CONFIRM_SEND).click()
    await page.waitForFunction(() => (document.querySelector('[data-testid="review-verdict-note-status"]')?.textContent || '').length > 0, null, { timeout: 8000 })
    await settle(page)

    if (answers.length) fail(`verdict-passkey-unavailable: ${answers.length} answer(s) were written without a passkey`)
    else log('verdict-passkey-unavailable: no passkey, no write')
    const status = await page.locator(STATUS_NOTE).innerText()
    if (!/Could not resolve gate/.test(status) || !/Nothing was sent/.test(status)) {
      fail(`verdict-passkey-unavailable: the status is ${JSON.stringify(status)}, expected the failure and "Nothing was sent"`)
    } else log(`verdict-passkey-unavailable: the reason is on screen: ${JSON.stringify(status)}`)
    onlyPasskeyWrites('verdict-passkey-unavailable', requests, 0)
  },
  { bypass: false },
)

// ---- 5. Ungated: Approve and Send feedback draft the exact text and never write ---------
/** Wait for the owning session's composer and read exactly what was drafted into it. */
async function readComposerDraft(page, label) {
  await page.locator('[data-route="session"]').waitFor({ state: 'attached', timeout: 5000 }).catch(() => fail(`${label}: the verdict did not open the owning session`))
  const composer = page.locator('textarea').first()
  await composer.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: no composer on screen`))
  await page
    .waitForFunction((el) => el.value.trim() !== '', await composer.elementHandle(), { timeout: 5000 })
    .catch(() => fail(`${label}: the composer stayed empty`))
  const value = await composer.inputValue().catch(() => '')
  if ((await page.locator('[data-session="lumen-park:oc"]').count()) === 0) fail(`${label}: the draft did not go to the owning session lumen-park:oc`)
  return value
}

function assertExactDraft(label, what, actual, expected) {
  if (actual !== expected) {
    fail(`${label}: the ${what} draft differs from the exact expected text\n--- expected ---\n${expected}\n--- actual ---\n${actual}`)
  } else log(`${label}: ${what} drafts the exact text (${actual.length} chars)\n       ${JSON.stringify(actual)}`)
}

/** Nothing a draft does may reach the network as a write. */
function assertNoWrites(label, requests, answers, challenges) {
  if (answers.length || challenges.length) fail(`${label}: drafting wrote ${answers.length} answer(s) and requested ${challenges.length} challenge(s)`)
  const writes = requests.filter((r) => r.method !== 'GET')
  if (writes.length) {
    fail(`${label}: ${writes.length} non-GET request(s); a draft must only draft:\n    ${writes.map((r) => `${r.method} ${r.url}`).join('\n    ')}`)
  } else log(`${label}: drafting made no non-GET request`)
}

await run('verdict-draft-approve', { width: 1440, height: 900 }, 1, async ({ page, requests, answers, challenges }) => {
  await resetReview()
  await setReviewFixture('prUngated')
  await openReview(page, 'passing')

  if ((await page.locator(GATE).count()) !== 0) fail('verdict-draft-approve: a gate notice rendered for an ungated review')
  if (await page.locator(APPROVE).isDisabled()) fail('verdict-draft-approve: Approve is disabled on an ungated green PR')

  // An ungated Approve only drafts: no passkey confirm, the exact text in the composer.
  await page.locator(APPROVE).click()
  const draft = await readComposerDraft(page, 'verdict-draft-approve')
  assertExactDraft('verdict-draft-approve', 'Approve', draft, expectedVerdictDraft('approve'))
  if ((await page.locator(CONFIRM).count()) !== 0) fail('verdict-draft-approve: an ungated Approve opened the passkey confirm')
  if ((await page.locator('[data-testid="composer-incoming-draft"]').count()) !== 0) fail('verdict-draft-approve: the approval was parked as an incoming draft')
  await settle(page)
  await shot(page, 'verdict-draft-approve-1440x900')
  await page.waitForTimeout(500)
  assertNoWrites('verdict-draft-approve', requests, answers, challenges)
})

await run('verdict-draft-feedback', { width: 1440, height: 900 }, 1, async ({ page, requests, answers, challenges }) => {
  await resetReview()
  await setReviewFixture('prUngated')
  await openReview(page, 'passing')

  // With no note there is nothing to send: the control is disabled and says why.
  if (!(await page.locator(FEEDBACK).isDisabled())) fail('verdict-draft-feedback: Send feedback is enabled with an empty note')
  if (!/Write a note/.test(await page.locator(FEEDBACK_REASON).innerText())) fail('verdict-draft-feedback: Send feedback does not say it needs a note')

  // The note is collapsed to one trimmed line so it cannot add a key line of its own.
  await page.locator(NOTE).fill('  Please rework\nthe tax\t helper.  ')
  if (await page.locator(FEEDBACK).isDisabled()) fail('verdict-draft-feedback: Send feedback stayed disabled with a note')
  await page.locator(FEEDBACK).click()
  const draft = await readComposerDraft(page, 'verdict-draft-feedback')
  assertExactDraft('verdict-draft-feedback', 'Send feedback', draft, expectedVerdictDraft('feedback', { note: 'Please rework the tax helper.' }))
  if ((await page.locator(CONFIRM).count()) !== 0) fail('verdict-draft-feedback: Send feedback opened the passkey confirm')
  await settle(page)
  await shot(page, 'verdict-draft-feedback-1440x900')
  await page.waitForTimeout(500)
  assertNoWrites('verdict-draft-feedback', requests, answers, challenges)
})

// A second verdict while the composer still holds the first: the composer never overwrites
// unsent text. It offers the new draft with the verdict's own label, and Replace puts the
// exact feedback in.
await run('verdict-draft-second', { width: 1440, height: 900 }, 1, async ({ page, requests, answers, challenges }) => {
  await resetReview()
  await setReviewFixture('prUngated')
  await openReview(page, 'passing')

  await page.locator(APPROVE).click()
  const first = await readComposerDraft(page, 'verdict-draft-second')
  assertExactDraft('verdict-draft-second', 'Approve', first, expectedVerdictDraft('approve'))

  await openReview(page, 'passing')
  await page.locator(NOTE).fill('Second thought: hold the release.')
  await page.locator(FEEDBACK).click()
  const incoming = page.locator('[data-testid="composer-incoming-draft"]')
  await incoming.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('verdict-draft-second: a second verdict overwrote the unsent approval instead of offering it'))
  const stillHeld = await page.locator('textarea').first().inputValue()
  if (stillHeld !== first) fail(`verdict-draft-second: the unsent approval was disturbed:\n${JSON.stringify(stillHeld)}`)
  else log('verdict-draft-second: a second verdict leaves the unsent approval in place and offers the new one')
  const incomingText = (await incoming.innerText()).replace(/\s+/g, ' ').trim()
  if (!/Review feedback: Checkout flow review/.test(incomingText) || !/unsent text/.test(incomingText)) {
    fail(`verdict-draft-second: the incoming-draft notice is ${JSON.stringify(incomingText)}, expected the verdict label and "unsent text"`)
  }
  await shot(page, 'verdict-draft-second-incoming-1440x900')

  await incoming.getByRole('button', { name: 'Replace draft' }).click()
  await incoming.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => fail('verdict-draft-second: Replace draft did not dismiss the notice'))
  const replaced = await page.locator('textarea').first().inputValue()
  assertExactDraft('verdict-draft-second', 'Replace draft', replaced, expectedVerdictDraft('feedback', { note: 'Second thought: hold the release.' }))
  await page.waitForTimeout(500)
  assertNoWrites('verdict-draft-second', requests, answers, challenges)
})

// ---- 6. Batch header says N of M comments included --------------------------------------
await run('verdict-batch-header', { width: 1440, height: 900 }, 1, async ({ page }) => {
  await resetReview()
  await setReviewFixture('prPassing')
  await openReview(page, 'passing')
  const count = page.locator('[data-testid="review-comments-count"]')
  if ((await count.getAttribute('data-included')) !== '0' || (await count.getAttribute('data-total')) !== '0') {
    fail(`verdict-batch-header: an empty batch reports included=${await count.getAttribute('data-included')} total=${await count.getAttribute('data-total')}`)
  }
  // Two global comments, then skip one: the header says 1 of 2.
  const input = page.locator('[data-testid="review-global-comment-input"]')
  await input.fill('First note.')
  await page.locator('[data-testid="review-global-comment-add"]').click()
  await input.fill('Second note.')
  await page.locator('[data-testid="review-global-comment-add"]').click()
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="review-comment-item"]').length === 2, null, { timeout: 3000 })
  const header = (await count.innerText()).replace(/\s+/g, ' ').trim()
  if (header !== '2 of 2 comments included') fail(`verdict-batch-header: header is ${JSON.stringify(header)}, expected "2 of 2 comments included"`)
  await page.locator('[data-testid="review-comment-item"]').first().locator('[data-testid="review-comment-skip"]').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="review-comments-count"]')?.getAttribute('data-included') === '1', null, { timeout: 3000 })
  const skippedHeader = (await count.innerText()).replace(/\s+/g, ' ').trim()
  if (skippedHeader !== '1 of 2 comments included') fail(`verdict-batch-header: after a skip the header is ${JSON.stringify(skippedHeader)}, expected "1 of 2 comments included"`)
  else log('verdict-batch-header: the header says "N of M comments included" and follows Skip')
  await shot(page, 'verdict-batch-header-1440x900')
})

await browser.close()

// Every screenshot the gate promises exists on disk and is a real PNG.
if (SHOTS) {
  const { readFileSync, existsSync } = await import('node:fs')
  for (const name of SHOTS_PROMISED) {
    const file = path.join(SHOTS, `review-${name}.png`)
    if (!existsSync(file)) {
      fail(`shots: ${name}.png was not written`)
      continue
    }
    const bytes = readFileSync(file)
    if (bytes.length < 1000 || bytes.subarray(1, 4).toString() !== 'PNG') fail(`shots: ${name}.png is not a real PNG (${bytes.length} bytes)`)
  }
  if (!failures.some((f) => f.startsWith('shots:'))) log(`shots: ${SHOTS_PROMISED.length} review PNGs written`)
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nreview verdict e2e: all gates passed')
