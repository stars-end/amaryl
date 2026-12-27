/**
 * Binding behavioural gate for the Needs Decision "Send, then Next" triage UX,
 * running against the real app route and the four live fixture gates.
 *
 *   node e2e/needsNext.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The fixture serves four open gates: three actionable (fx-gate-p0, fx-gate-other,
 * fx-gate-red) and one withdrawn by its owner (fx-gate-withdrawn). The real app
 * route renders them through UnifiedInboxView + AskView; NeedsView is unmounted.
 *
 * Gates:
 *   1. the live answer action shows the compact "Next up: <title>" preview for
 *      the next actionable ask, skipping the withdrawn gate and wrapping;
 *   2. keyboard skip/next (j / ArrowDown / ], k / ArrowUp / [) moves the live
 *      selection, and typing in the note field never hijacks the key;
 *   3. a stale-revision conflict and a first-answer-wins rejection keep the
 *      answered ask live and the card in place; a successful answer advances to
 *      the next actionable ask in list order once the answered ask leaves the list;
 *   4. no horizontal overflow and review PNGs at 3440x1440, 1440x900 and
 *      390x844 in SHOTS_DIR (needs-next-up-<WxH>.png).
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
  console.error('FAIL ' + msg)
}
const log = (msg) => console.log('  ok ' + msg)

const P0 = 'fx-gate-p0'
const OTHER = 'fx-gate-other'
const RED = 'fx-gate-red'
const WITHDRAWN = 'fx-gate-withdrawn'
const HEADLINE = {
  [P0]: 'Cut over the read replica?',
  [OTHER]: 'Rename the feature flag?',
  [RED]: 'Ship the retry patch behind a flag?',
}
const NEXT_PREVIEW = {
  [P0]: 'Next up: ' + HEADLINE[OTHER],
  [OTHER]: 'Next up: ' + HEADLINE[RED],
  [RED]: 'Next up: ' + HEADLINE[P0],
}

const reset = () => fetch(BASE + '/__fixture/reset', { method: 'POST' })

const settle = async (page) => {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    const animations = document.getAnimations().filter((a) => {
      const timing = a.effect?.getComputedTiming?.()
      return timing && Number.isFinite(timing.endTime)
    })
    await Promise.all(animations.map((a) => a.finished.catch(() => {})))
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await page.waitForTimeout(100)
}

const browser = await chromium.launch()

async function newPage(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
  return { ctx, page, errors }
}

const reading = (page) => page.locator('main.am-main [data-testid="inbox-reading-pane"]').first()
const previewLoc = (page) => page.locator('[data-testid="needs-next-up-preview"]').first()

async function openNeeds(page, id) {
  await page.goto(BASE + '/#/needs/' + id)
  await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
  await reading(page).waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForFunction(
    (headline) => (document.querySelector('main.am-main [data-testid="inbox-reading-pane"]')?.textContent || '').includes(headline),
    HEADLINE[id],
    { timeout: 10000 },
  )
  await page.locator('[data-testid="needs-next-up-preview"]').first().waitFor({ state: 'attached', timeout: 10000 })
  await settle(page)
}

const previewText = async (page) => ((await previewLoc(page).textContent().catch(() => '')) || '').trim()

async function selectedRowId(page) {
  return page.evaluate(() => {
    const row = document.querySelector('[data-testid="inbox-row"][data-selected="true"]')
    return row ? row.getAttribute('data-id') : null
  })
}

async function waitForSelected(page, id) {
  await page
    .waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="inbox-row"][data-selected="true"]')?.getAttribute('data-id') === expected,
      id,
      { timeout: 5000 },
    )
    .catch(() => {})
}

async function waitForPreview(page, expected) {
  await page
    .waitForFunction(
      (text) => (document.querySelector('[data-testid="needs-next-up-preview"]')?.textContent || '').trim() === text,
      expected,
      { timeout: 5000 },
    )
    .catch(() => {})
}

const reportErrors = (label, errors) => {
  for (const e of errors.filter((x) => !/Failed to load resource/.test(x))) fail(label + ': ' + e)
}

// ---- 1 + 2. Live preview and keyboard skip/next at 1440x900
{
  await reset()
  const { ctx, page, errors } = await newPage(1440, 900)
  try {
    // The fixture's four live open gates: three actionable and one withdrawn.
    const queue = await (await fetch(BASE + '/api/queue')).json()
    const open = (queue.items || []).filter((i) => i.needs_you)
    if (open.length !== 4 || !open.some((i) => i.id === WITHDRAWN && i.withdraw_requested)) {
      fail('fixture: expected the four live gates (3 actionable + 1 withdrawn), got ' + JSON.stringify(open.map((i) => i.id)))
    } else {
      log('fixture: four live gates served (3 actionable + 1 withdrawn)')
    }

    await openNeeds(page, P0)
    const nearAnswer = page.locator('[data-testid="ask-actions"] [data-testid="needs-next-up-preview"]')
    if ((await nearAnswer.count()) !== 1) fail('preview: the Next up preview is not inside the live answer actions')
    else log('preview: renders near the live answer action (ask-actions)')

    const first = await previewText(page)
    if (first !== NEXT_PREVIEW[P0]) fail('preview: expected ' + JSON.stringify(NEXT_PREVIEW[P0]) + ', got ' + JSON.stringify(first))
    else log('preview: shows "Next up: <title>" for the next actionable ask')

    // Keyboard: j / ArrowDown / ] forward, k / ArrowUp / [ back; withdrawn never selected.
    await page.keyboard.press('j')
    await waitForSelected(page, OTHER)
    await waitForPreview(page, NEXT_PREVIEW[OTHER])
    if ((await selectedRowId(page)) !== OTHER) fail('keyboard: j did not move selection to ' + OTHER)
    else if ((await previewText(page)) !== NEXT_PREVIEW[OTHER]) fail('preview: did not update after j')
    else log('keyboard: j moves to the next actionable ask and updates the preview')

    await page.keyboard.press(']')
    await waitForSelected(page, RED)
    await waitForPreview(page, NEXT_PREVIEW[RED])
    if ((await selectedRowId(page)) !== RED) fail('keyboard: ] did not move selection to ' + RED)
    else if ((await previewText(page)) !== NEXT_PREVIEW[RED]) {
      fail('preview: after the last actionable ask should wrap and skip withdrawn, got ' + JSON.stringify(await previewText(page)))
    } else log('keyboard: ] moves forward and the preview wraps past the withdrawn gate')

    await page.keyboard.press('[')
    await waitForSelected(page, OTHER)
    if ((await selectedRowId(page)) !== OTHER) fail('keyboard: [ did not move back to ' + OTHER)
    else log('keyboard: [ moves back to the previous actionable ask')

    await page.keyboard.press('k')
    await waitForSelected(page, P0)
    if ((await selectedRowId(page)) !== P0) fail('keyboard: k did not move back to ' + P0)
    else log('keyboard: k moves back to the previous ask')

    await page.keyboard.press('ArrowDown')
    await waitForSelected(page, OTHER)
    if ((await selectedRowId(page)) !== OTHER) fail('keyboard: ArrowDown did not move forward')
    else log('keyboard: ArrowDown moves forward')

    await page.keyboard.press('ArrowUp')
    await waitForSelected(page, P0)
    if ((await selectedRowId(page)) !== P0) fail('keyboard: ArrowUp did not move back')
    else log('keyboard: ArrowUp moves back')

    // Typing in the note field never hijacks j/k as skip/next.
    const note = reading(page).locator('textarea').first()
    await note.focus()
    await page.keyboard.press('j')
    await page.keyboard.press('k')
    await page.waitForTimeout(150)
    if ((await selectedRowId(page)) !== P0) fail('typing: j/k inside the note field moved the selection')
    else log('typing: j/k inside the note field leaves the selection alone')

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow) fail('1440x900: horizontal overflow')
    else log('1440x900: no horizontal overflow')
    reportErrors('behaviour', errors)
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 3. Conflict-safe advance at 1440x900
{
  await reset()
  const { ctx, page, errors } = await newPage(1440, 900)
  let mode = 'stale'
  const writes = []
  await ctx.route('**/api/answer', async (route) => {
    writes.push(route.request().postDataJSON())
    if (mode === 'stale') {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          stale_revision: true,
          current_updated_at: '2026-01-10T00:00:00Z#1',
          message: P0 + ' changed since you opened it.',
        }),
      })
      return
    }
    if (mode === 'already') {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, message: 'Already answered (first answer wins).' }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, message: 'Answered ' + P0 + '.' }),
    })
  })
  try {
    await openNeeds(page, P0)
    const approve = reading(page).locator('[data-testid="ask-approve"]')
    await approve.scrollIntoViewIfNeeded()
    await approve.click()
    // Stale-revision conflict: the optimistic removal rolls back, the card stays, the guard opens.
    await page.locator('[data-testid="ask-stale-guard"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    await page.waitForTimeout(200)
    if ((await selectedRowId(page)) !== P0) fail('stale conflict: selection moved away from the live ask')
    else if (!(await reading(page).textContent() || '').includes(HEADLINE[P0])) fail('stale conflict: card left the ask')
    else if ((await page.locator('[data-testid="inbox-row"][data-id="' + P0 + '"]').count()) !== 1) fail('stale conflict: the ask left the live list')
    else log('stale conflict: the live ask and its card stay in place')
    // Recover the way the founder does: Reload latest clears the conflict and closes the guard.
    const reload = page.getByRole('button', { name: /Reload latest/ })
    if (await reload.count()) await reload.first().click()
    await page.locator('[data-testid="ask-stale-guard"]').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
    await page.waitForTimeout(200)

    // First-answer-wins rejection: also keeps the ask live and the card in place.
    mode = 'already'
    await approve.scrollIntoViewIfNeeded()
    await approve.click()
    await page.waitForTimeout(350)
    if ((await selectedRowId(page)) !== P0) fail('first-answer-wins: selection moved away from the live ask')
    else if (!(await reading(page).textContent() || '').includes(HEADLINE[P0])) fail('first-answer-wins: card left the ask')
    else if ((await page.locator('[data-testid="inbox-row"][data-id="' + P0 + '"]').count()) !== 1) fail('first-answer-wins: the ask left the live list')
    else log('first-answer-wins: the live ask and its card stay in place')

    // Successful answer: the ask leaves the live list and selection advances to the next in order.
    mode = 'ok'
    await approve.scrollIntoViewIfNeeded()
    await approve.click()
    await waitForSelected(page, OTHER)
    await waitForPreview(page, NEXT_PREVIEW[OTHER])
    await page
      .waitForFunction(
        (h) => (document.querySelector('main.am-main [data-testid="inbox-reading-pane"]')?.textContent || '').includes(h),
        HEADLINE[OTHER],
        { timeout: 8000 },
      )
      .catch(() => {})
    if ((await selectedRowId(page)) !== OTHER) fail('send-next: answering did not advance selection to ' + OTHER)
    else if ((await page.locator('[data-testid="inbox-row"][data-id="' + P0 + '"]').count()) !== 0) fail('send-next: answered ask still in the live list')
    else if (!(await reading(page).textContent() || '').includes(HEADLINE[OTHER])) fail('send-next: card did not move to the next ask')
    else if ((await previewText(page)) !== NEXT_PREVIEW[OTHER]) fail('send-next: preview did not update for the next ask')
    else log('send-next: answering advances to the next actionable ask once the answered ask leaves the list')
    if (writes.length !== 3) fail('writes: expected 3 /api/answer posts, got ' + writes.length)
    reportErrors('conflict/advance', errors)
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 4. Screenshots at all three viewports against the real app route
const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]
for (const vp of VIEWPORTS) {
  await reset()
  const { ctx, page, errors } = await newPage(vp.width, vp.height)
  try {
    await openNeeds(page, P0)
    const text = await previewText(page)
    if (text !== NEXT_PREVIEW[P0]) fail(vp.tag + ': preview missing or wrong (' + JSON.stringify(text) + ')')
    else log(vp.tag + ': Next up preview visible')
    const preview = previewLoc(page)
    await preview.scrollIntoViewIfNeeded().catch(() => {})
    const visible = await preview.isVisible().catch(() => false)
    if (!visible) fail(vp.tag + ': Next up preview is not visible near the answer action')
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow) fail(vp.tag + ': horizontal overflow')
    else log(vp.tag + ': no horizontal overflow')
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, 'needs-next-up-' + vp.tag + '.png') })
    }
    reportErrors(vp.tag, errors)
  } finally {
    await ctx.close()
    await reset()
  }
}

await browser.close()
if (failures.length) {
  console.error('needs-next: ' + failures.length + ' failure(s)')
  process.exit(1)
}
console.log('needs-next: live preview, keyboard skip/next, conflict-safe advance, and screenshots passed')
