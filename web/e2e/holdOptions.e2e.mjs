/**
 * Needs Decision: Hold options and the post-answer outcome.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): invented repos,
 * leads and ids only. `POST /__fixture/hold-gate` switches on a gate whose three listed
 * options each state an intent (resume, defer, stop) and whose RECOMMENDED option defers
 * the work. The answer route is intercepted here, as the other answer specs do, so each run
 * returns the outcome the case needs; `POST /__fixture/hold-answer` then moves the row to
 * WAITING the way the real poller does, so the answered card stays reachable.
 *
 *   node e2e/holdOptions.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. every option states its kind in words: the resume option has no cue, the defer
 *      option reads "Hold · Not now" and the stop option "Hold · Stop". A hold is marked
 *      by its text, so it never rests on colour;
 *   2. with the RECOMMENDED defer option preselected the send button says "Hold and send",
 *      never "Approve", the helper line says the work is held, and the confirm dialog is
 *      titled "Confirm hold";
 *   3. a still-blocked outcome names the blocking item: the toast says "Decision saved ·
 *      still blocked by <title> (<id>)", and the answered card (opened in Answered) shows
 *      the "Still blocked" strip with the blocker's title and id;
 *   4. an unblocked outcome reads "Unblocked" with "Ready for owner: <work>" and the toast
 *      says "Decision saved · unblocked";
 *   5. a defer/stop answer reports a calm "Hold recorded" strip (never the live-green strip
 *      naming held work) and a calm hold toast;
 *   6. a failed dependency-graph read carries no outcome: the answer still succeeds and the
 *      board shows only the plain saved decision, no strip;
 *   7. the strip never appears on a card still asking for a decision;
 *   8. after an answer the board stays on the card it advanced to, never the answered one:
 *      with the response delayed, a note typed on the next card is untouched when the
 *      answer lands, the route is unchanged, and the toast still names the blocker.
 *
 * Review PNGs into SHOTS_DIR: the Hold options, the hold confirm dialog, the still-blocked
 * toast and the still-blocked outcome strip, each at 3440x1440, 1440x900 and 390x844
 * (needs-decision-hold-options-, -hold-confirm-, -outcome-toast-, -outcome-blocked-).
 */

import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
  await page.waitForTimeout(120)
}

const GATE = 'fx-gate-hold'
const HEADLINE = 'Retire the fixture search index?'
const RESUME = 'Retire the index now'
const DEFER = 'Wait for the last reader'
const STOP = 'Keep the index for good'
// The work the gate blocks, and (for the still-blocked case) the other item holding it.
const UNBLOCKED = { id: 'fx-301', title: 'Repoint the fixture reader' }
const BLOCKER = { id: 'fx-gate-migrate', title: 'Approve the fixture migration plan' }

/** True while the Hold gate is switched on, so the exit hook knows to switch it off. */
let holdGateIsOn = false

const resetFixture = async () => {
  const r = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (r.ok) holdGateIsOn = false
  else fail(`fixture: /__fixture/reset answered ${r.status}`)
}
const holdGateOn = async () => {
  const r = await fetch(`${BASE}/__fixture/hold-gate`, { method: 'POST' })
  if (r.ok) holdGateIsOn = true
  else fail(`fixture: /__fixture/hold-gate answered ${r.status}`)
}

const browser = await chromium.launch()

// A run that dies on the way out (an uncaught throw, a CI timeout's SIGTERM) skips the normal
// teardown, so the exit hook switches the gate off itself: left on, it would appear in the
// Needs Decision list of the next spec in the shard, which asserts that list exactly. An
// `exit` handler cannot await, and a bare `fetch` can lose the race with teardown, so the reset
// runs in a child process this one waits for (as boundAnswer.e2e.mjs does).
process.on('exit', () => {
  if (!holdGateIsOn) return
  try {
    execFileSync(
      process.execPath,
      ['-e', `fetch(${JSON.stringify(`${BASE}/__fixture/reset`)}, { method: 'POST' }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))`],
      { stdio: 'ignore', timeout: 5000 },
    )
  } catch {
    /* the fixture is already gone: nothing left to restore */
  }
})

/**
 * Open the Hold gate's card with `/api/answer` intercepted. `outcome` is what the server
 * reports for the write; the row is moved to WAITING before the response is returned, as the
 * real server's queue push can land first. `delay` holds the response, for the case where
 * the founder has moved on to the next card before the answer lands.
 */
async function openHoldCard(viewport, { outcome, dpr = 1, delay = 150 } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: dpr })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  const writes = []
  await ctx.route('**/api/answer', async (route) => {
    const body = route.request().postDataJSON()
    writes.push(body)
    await fetch(`${BASE}/__fixture/hold-answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: String(body?.body || '') }),
    })
    await sleep(delay)
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, message: `Answered ${GATE}.`, ...(outcome ? { outcome } : {}) }),
    })
  })
  await page.goto(`${BASE}/#/needs/${GATE}`)
  await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
  return { ctx, page, errors, writes }
}

const readingOf = (page) => page.locator('main.am-main [data-testid="inbox-reading-pane"]').first()

async function waitForCard(page, text) {
  const reading = readingOf(page)
  await reading.waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForFunction(
    (t) => (document.querySelector('main.am-main [data-testid="inbox-reading-pane"]')?.textContent || '').includes(t),
    text,
    { timeout: 10000 },
  )
  return reading
}

const reportErrors = (label, errors) => {
  for (const e of errors) fail(`${label}: ${e}`)
}

const cardFor = (pane, label) =>
  pane.locator('[data-testid="ask-option-card"]').filter({ hasText: label }).first()

/**
 * Open the answered Hold gate's card again, from outside the card the board advanced to.
 * Wide layouts go through the list's Answered section, the way the founder does. The phone
 * shows one full-screen card with no list behind it, so there the card's own route is used.
 */
async function openAnswered(page) {
  const narrow = page.viewportSize()?.width === 390
  if (narrow) {
    await page.goto(`${BASE}/#/needs/${GATE}`)
    return waitForCard(page, HEADLINE)
  }
  await page.locator('[data-testid="inbox-answered"] > button').first().click()
  const row = page.locator('[data-testid="inbox-row"][data-id="' + GATE + '"]')
  await row.waitFor({ state: 'visible', timeout: 5000 })
  await row.locator('button').first().click()
  return waitForCard(page, HEADLINE)
}

/**
 * Send the selected option. The Hold gate is a permission ask, so the passkey confirm
 * dialog opens first: pass it, and the write lands.
 */
async function sendSelected(page, pane) {
  await pane.locator('[data-testid="ask-approve"]').click()
  const dialog = page.locator('[data-testid="ask-confirm-dialog"]')
  await dialog.waitFor({ state: 'visible', timeout: 5000 })
  await dialog.locator('[data-testid="ask-confirm-send"]').click()
  await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
}

/** The card's option, read as its text: the cue is in the DOM, not only in a colour. */
async function optionFacts(pane, label) {
  const card = cardFor(pane, label)
  await card.waitFor({ state: 'visible', timeout: 5000 })
  return card.evaluate((el) => ({
    intent: el.getAttribute('data-intent'),
    hold: el.getAttribute('data-hold'),
    recommended: el.getAttribute('data-recommended'),
    cue: (el.querySelector('[data-testid="ask-option-cue"]')?.textContent || '').trim(),
    checked: el.getAttribute('aria-checked'),
  }))
}

/**
 * Contrast ratio between an element's text and its background, from the pixels it actually
 * renders (a screenshot, decoded in the page): the background is the most common colour and
 * the text the colour farthest from it. No colour parsing, so a `color-mix` token is fine.
 */
async function textContrast(page, locator) {
  const buf = await locator.screenshot()
  const b64 = buf.toString('base64')
  const { px } = await page.evaluate(async (b64) => {
    const img = new Image()
    await new Promise((res, rej) => {
      img.onload = res
      img.onerror = rej
      img.src = `data:image/png;base64,${b64}`
    })
    const cv = document.createElement('canvas')
    cv.width = img.width
    cv.height = img.height
    const g = cv.getContext('2d', { willReadFrequently: true })
    g.drawImage(img, 0, 0)
    const d = g.getImageData(0, 0, cv.width, cv.height).data
    const out = []
    for (let i = 0; i < d.length; i += 4) out.push([d[i], d[i + 1], d[i + 2]])
    return { px: out }
  }, b64)
  const lum = ([r, g, b]) => {
    const f = (v) => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
  }
  const counts = new Map()
  for (const p of px) {
    const k = p.join(',')
    counts.set(k, (counts.get(k) || 0) + 1)
  }
  const bg = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0].split(',').map(Number)
  let text = bg
  let far = 0
  for (const p of px) {
    const d = Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2])
    if (d > far) {
      far = d
      text = p
    }
  }
  const [hi, lo] = [lum(text), lum(bg)].sort((a, b) => b - a)
  return (hi + 0.05) / (lo + 0.05)
}

// ---- 1. every option states its kind in words ---------------------------------
{
  await resetFixture()
  await holdGateOn()
  const { ctx, page, errors, writes } = await openHoldCard({ width: 1440, height: 900 })
  try {
    const pane = await waitForCard(page, HEADLINE)
    const resume = await optionFacts(pane, RESUME)
    const defer = await optionFacts(pane, DEFER)
    const stop = await optionFacts(pane, STOP)

    if (resume.hold !== null || resume.cue !== '') fail(`resume option is marked as a hold: ${JSON.stringify(resume)}`)
    if (resume.intent !== 'resume') fail(`resume option lost its intent: ${JSON.stringify(resume)}`)
    if (defer.hold !== 'true' || defer.cue !== 'Hold · Not now') fail(`defer option does not read as a hold: ${JSON.stringify(defer)}`)
    if (stop.hold !== 'true' || stop.cue !== 'Hold · Stop') fail(`stop option does not read as a hold: ${JSON.stringify(stop)}`)
    if (defer.cue === stop.cue) fail('defer and stop share one cue: the founder cannot tell them apart')
    // The recommendation is the DEFER option: it is marked recommended AND as a hold.
    if (defer.recommended !== 'true') fail(`the defer option should be the recommended one: ${JSON.stringify(defer)}`)
    if (resume.recommended !== null || stop.recommended !== null) fail('more than one option is marked recommended')
    const cards = await pane.locator('[data-testid="ask-option-card"]').evaluateAll((els) =>
      els.map((el) => el.querySelector('[data-testid="ask-option-cue"]')?.textContent?.trim() || ''),
    )
    if (cards.filter((c) => c).length !== 2) fail(`expected exactly two hold cues, got ${JSON.stringify(cards)}`)
    // A hold's "recommended" word says hold: never a bare "Recommended" next to a hold cue.
    const recWords = await pane.locator('[data-testid="ask-option-card"][data-recommended="true"]').evaluateAll((els) =>
      els.map((el) => (el.textContent || '').includes('Recommended hold')),
    )
    if (!recWords.every(Boolean)) fail('the recommended hold does not say "Recommended hold"')
    if (writes.length !== 0) fail(`reading the card wrote ${writes.length} answer(s)`)
    // The cue is readable, not a tint: its text stands off its own background (WCAG AA for
    // small text is 4.5:1). Measured on the rendered pixels, so a colour-token change that
    // quietly dimmed the hold would fail here.
    for (const label of [DEFER, STOP]) {
      const cue = cardFor(pane, label).locator('[data-testid="ask-option-cue"]').first()
      const contrast = await textContrast(page, cue)
      if (contrast < 4.5) fail(`${label}: the hold cue has ${contrast}:1 contrast, expected >= 4.5:1`)
    }
    log('hold options: resume has no cue, defer reads "Hold · Not now", stop reads "Hold · Stop", the recommended one is the hold')
  } finally {
    reportErrors('hold options', errors)
    await ctx.close()
  }
}

// ---- 2. the recommended hold never says Approve ---------------------------------
for (const [label, expectCue] of [
  [DEFER, 'Not now'],
  [STOP, 'Stop'],
]) {
  await resetFixture()
  await holdGateOn()
  const { ctx, page, errors } = await openHoldCard({ width: 1440, height: 900 })
  try {
    const pane = await waitForCard(page, HEADLINE)
    await cardFor(pane, label).click()
    await settle(page)
    const button = pane.locator('[data-testid="ask-approve"]')
    const text = ((await button.textContent()) || '').trim()
    if (/approv/i.test(text)) fail(`${label}: the send button says "${text}" for a hold`)
    if (!/^Hold and send/.test(text)) fail(`${label}: the send button should say "Hold and send", got "${text}"`)
    const helper = ((await pane.locator('[data-testid="ask-actions"] p').last().textContent()) || '').trim()
    // It must speak of a hold, and the only "approv-" it may contain is a negation
    // ("approves nothing" / "Nothing is approved").
    const saysHold = /hold/i.test(helper)
    const strayApprove = /approv/i.test(helper) && !/(approves nothing|nothing is approved)/i.test(helper)
    if (!saysHold || strayApprove) fail(`${label}: the helper line does not describe a hold: "${helper}"`)
    log(`${expectCue}: the send button says "${text}" and the helper line describes a hold`)
  } finally {
    reportErrors(`hold send ${expectCue}`, errors)
    await ctx.close()
  }
}

// ---- 2b. the confirm dialog for a hold is titled as one -------------------------
{
  await resetFixture()
  await holdGateOn()
  const { ctx, page, errors } = await openHoldCard({ width: 1440, height: 900 })
  try {
    const pane = await waitForCard(page, HEADLINE)
    await cardFor(pane, DEFER).click()
    await settle(page)
    await pane.locator('[data-testid="ask-approve"]').click()
    const dialog = page.locator('[data-testid="ask-confirm-dialog"]')
    await dialog.waitFor({ state: 'visible', timeout: 5000 })
    const title = ((await dialog.locator('h2').first().textContent()) || '').trim()
    if (!/hold/i.test(title)) fail(`the confirm dialog is titled "${title}" for a hold`)
    if (/approv/i.test(title)) fail(`the confirm dialog title says approve for a hold: "${title}"`)
    const body = (await dialog.textContent()) || ''
    if (!body.includes(DEFER)) fail('the confirm dialog does not show the option that will be recorded')
    log(`confirm dialog for a hold is titled "${title}"`)
  } finally {
    reportErrors('hold confirm', errors)
    await ctx.close()
  }
}

// ---- 3 + 4 + 5. the outcome: in the toast at once, on the answered card in Answered ------
for (const [name, option, outcome, expect] of [
  [
    'still blocked',
    RESUME,
    { state: 'blocked', unblocks: [UNBLOCKED], blocked_by: [BLOCKER] },
    {
      state: 'blocked',
      headline: 'Still blocked',
      names: [BLOCKER.title, BLOCKER.id],
      toast: `Decision saved · still blocked by ${BLOCKER.title} (${BLOCKER.id})`,
      forbid: ['+1 more'],
    },
  ],
  [
    'unblocked',
    RESUME,
    { state: 'dispatched', unblocks: [UNBLOCKED], blocked_by: [] },
    {
      state: 'dispatched',
      headline: 'Unblocked',
      names: ['Ready for owner:', UNBLOCKED.title],
      toast: 'Decision saved · unblocked',
      forbid: ['Dispatched'],
    },
  ],
  [
    'hold',
    DEFER,
    { state: 'held', unblocks: [], blocked_by: [] },
    {
      state: 'held',
      headline: 'Hold recorded',
      names: [],
      toast: 'Decision saved · hold recorded',
      forbid: ['Unblocked', 'Dispatched', UNBLOCKED.title, '--live-bg'],
    },
  ],
]) {
  await resetFixture()
  await holdGateOn()
  const { ctx, page, errors, writes } = await openHoldCard({ width: 1440, height: 900 }, { outcome })
  try {
    const pane = await waitForCard(page, HEADLINE)
    await cardFor(pane, option).click()
    await settle(page)
    await sendSelected(page, pane)
    if (writes.length !== 1) fail(`${name}: expected exactly one write, got ${writes.length}`)
    if (writes[0]?.issue_id !== GATE) fail(`${name}: the write was for ${JSON.stringify(writes[0]?.issue_id)}`)
    // The toast says what became of the work, and the board has moved to the next card.
    // The same element first carries the in-flight "Saving decision…" and only reads the
    // outcome once the answer lands, so visibility alone is not the signal: wait for the
    // text the case expects, then still assert it exactly.
    const toast = page.locator('[data-testid="app-toast"]')
    await toast.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${name}: no answer toast`))
    await page
      .waitForFunction(
        (expected) => (document.querySelector('[data-testid="app-toast"]')?.textContent || '').trim() === expected,
        expect.toast,
        { timeout: 8000 },
      )
      .catch(() => fail(`${name}: the toast never reached ${JSON.stringify(expect.toast)}`))
    if (await toast.count()) {
      const toastText = ((await toast.textContent()) || '').trim()
      if (toastText !== expect.toast) fail(`${name}: the toast says ${JSON.stringify(toastText)}, expected ${JSON.stringify(expect.toast)}`)
    }
    await page.waitForFunction(
      (g) => window.location.hash !== `#/needs/${g}`,
      GATE,
      { timeout: 8000 },
    ).catch(() => fail(`${name}: the board went back to the answered card (${page.url()})`))
    // The strip is keyed to the answered gate: it shows when that card is opened in Answered.
    const answeredPane = await openAnswered(page)
    const strip = answeredPane.locator('[data-testid="ask-outcome"]')
    await strip.waitFor({ state: 'visible', timeout: 8000 })
    await settle(page)
    const state = await strip.getAttribute('data-outcome')
    if (state !== expect.state) fail(`${name}: the strip is "${state}", expected "${expect.state}"`)
    const text = (await strip.textContent()) || ''
    if (!text.includes(expect.headline)) fail(`${name}: the strip does not say "${expect.headline}": "${text}"`)
    for (const n of expect.names) {
      if (!text.includes(n)) fail(`${name}: the strip does not name ${JSON.stringify(n)}: "${text}"`)
    }
    for (const bad of expect.forbid) {
      if (text.includes(bad)) fail(`${name}: the strip must not contain ${JSON.stringify(bad)}: "${text}"`)
    }
    if (name === 'hold') {
      const liveGreen = await strip.evaluate((el) => /--live-bg/.test(el.className) || /--color-live/.test(el.className))
      if (liveGreen) fail('hold: the strip is still using the live-green unblocked style')
    }
    // It is the answered card: the decision form is gone, the recorded answer is shown.
    if ((await answeredPane.locator('[data-testid="ask-approve"]').count()) !== 0) fail(`${name}: the answered card still shows a send button`)
    log(`${name}: the toast says "${expect.toast}" and the answered card's strip says "${expect.headline}"`)
  } finally {
    reportErrors(`outcome ${name}`, errors)
    await ctx.close()
  }
}

// ---- 8. the board stays on the next card while the answer is in flight -----------------
{
  await resetFixture()
  await holdGateOn()
  const blocked = { state: 'blocked', unblocks: [UNBLOCKED], blocked_by: [BLOCKER] }
  // The response is held long enough to type a note on the NEXT card while it is in flight.
  const { ctx, page, errors, writes } = await openHoldCard({ width: 1440, height: 900 }, { outcome: blocked, delay: 2500 })
  try {
    const pane = await waitForCard(page, HEADLINE)
    await cardFor(pane, RESUME).click()
    await settle(page)
    await sendSelected(page, pane)
    // The inbox advances at once to the next ask; it is NOT the answered gate. The next
    // card is read from where the board actually went, never assumed.
    await page.waitForFunction(
      (g) => window.location.hash.startsWith('#/needs/') && window.location.hash !== `#/needs/${g}`,
      GATE,
      { timeout: 8000 },
    )
    const NEXT = page.url().split('#/needs/')[1].split(/[?&]/)[0]
    if (!NEXT || NEXT === GATE) fail(`in flight: the board stayed on the answered card (${page.url()})`)
    const reading = readingOf(page)
    const nextHeadline = ((await reading.locator('h1, h2, h3').first().textContent()) || '').trim()
    if (!nextHeadline || nextHeadline.includes(HEADLINE)) fail(`in flight: the reading pane still shows the answered card: ${JSON.stringify(nextHeadline)}`)
    // Type a note on the next card while the answer is still in flight.
    const NOTE = 'A note for the next decision, still being written.'
    const note = reading.getByPlaceholder('Add a note (optional)').first()
    await note.fill(NOTE)
    // The answer lands now: the toast names the blocker...
    const toast = page.locator('[data-testid="app-toast"]')
    await page.waitForFunction(
      () => /still blocked by/.test(document.querySelector('[data-testid="app-toast"]')?.textContent || ''),
      undefined,
      { timeout: 8000 },
    )
    await settle(page)
    const toastText = ((await toast.textContent()) || '').trim()
    if (toastText !== `Decision saved · still blocked by ${BLOCKER.title} (${BLOCKER.id})`) fail(`in flight: the toast says ${JSON.stringify(toastText)}`)
    // ...and the route and the typed note are exactly as they were.
    await page.waitForTimeout(400)
    if (!page.url().endsWith(`#/needs/${NEXT}`)) fail(`in flight: the answer moved the board to ${page.url()}, expected #/needs/${NEXT}`)
    const noteNow = (await note.inputValue()) ?? ''
    if (noteNow !== NOTE) fail(`in flight: the note on the next card changed: ${JSON.stringify(noteNow)}`)
    // No strip on the next card: it is keyed to the answered gate, which is not in view.
    if ((await reading.locator('[data-testid="ask-outcome"]').count()) !== 0) fail('in flight: an outcome strip landed on the next card')
    // The answer landing did not even raise the leave guard: that is the board saying the
    // card was never left. It appears only when the founder deliberately moves on below.
    if ((await page.locator('[data-testid="ask-note-guard"]').count()) !== 0) fail('in flight: the answer landing raised the note guard, as if the card were being left')
    if (writes.length !== 1) fail(`in flight: expected exactly one write, got ${writes.length}`)
    if (writes[0]?.issue_id !== GATE) fail(`in flight: the write was for ${JSON.stringify(writes[0]?.issue_id)}`)
    // The answered gate, opened in Answered, still carries its strip: the outcome is not
    // lost. Opening its row leaves a card with a typed note, which goes through the leave
    // guard exactly as it does at any other time; only the founder's own click raises it.
    await page.locator('[data-testid="inbox-answered"] > button').first().click()
    const row = page.locator('[data-testid="inbox-row"][data-id="' + GATE + '"]')
    await row.waitFor({ state: 'visible', timeout: 5000 })
    await row.locator('button').first().click()
    // Only the founder's own click can raise the leave guard, never the answer landing.
    const guard = page.locator('[data-testid="ask-note-guard"]')
    await guard.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {})
    if (await guard.count()) {
      await guard.getByRole('button', { name: /Discard note/ }).click()
      await guard.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
    }
    const strip = (await waitForCard(page, HEADLINE)).locator('[data-testid="ask-outcome"]')
    await strip.waitFor({ state: 'visible', timeout: 8000 })
    if ((await strip.getAttribute('data-outcome')) !== 'blocked') fail('in flight: the answered card lost its blocked strip')
    log(`in flight: the board stayed on #/needs/${NEXT}, the note was untouched, and the toast names the blocker`)
  } finally {
    reportErrors('in flight', errors)
    await ctx.close()
  }
}

// ---- 6. a failed dependency-graph read carries no outcome ----------------------
{
  await resetFixture()
  await holdGateOn()
  const { ctx, page, errors, writes } = await openHoldCard({ width: 1440, height: 900 }, { outcome: null })
  try {
    const pane = await waitForCard(page, HEADLINE)
    await cardFor(pane, RESUME).click()
    await settle(page)
    await sendSelected(page, pane)
    // The answer is saved; the server could not read the graph, so it sent no outcome.
    // Without an outcome the board advances as before (to the next ask or the list), so
    // there is no answered card to show: only the plain saved-decision toast, and no
    // outcome strip invented anywhere.
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="app-toast"]')?.textContent || '').trim().startsWith('Decision saved'),
      undefined,
      { timeout: 8000 },
    )
    await settle(page)
    if (writes.length !== 1) fail(`unreadable graph: expected exactly one write, got ${writes.length}`)
    if (writes[0]?.issue_id !== GATE) fail(`unreadable graph: the write was for ${JSON.stringify(writes[0]?.issue_id)}`)
    if ((await page.locator('[data-testid="ask-outcome"]').count()) !== 0) fail('unreadable graph: an outcome strip was invented')
    if (page.url().includes(GATE)) fail(`unreadable graph: the board went back to the answered card (${page.url()})`)
    const toast = page.locator('[data-testid="app-toast"]')
    if (await toast.count()) {
      const toastText = ((await toast.textContent()) || '').trim()
      if (!/^Decision saved/.test(toastText)) fail(`unreadable graph: the toast reads ${JSON.stringify(toastText)}`)
      if (/unblocked|hold recorded|still on hold/i.test(toastText)) fail(`unreadable graph: the toast invents an outcome: ${JSON.stringify(toastText)}`)
    } else {
      fail('unreadable graph: no saved-decision toast')
    }
    log('unreadable graph: the answer is saved with no outcome strip and no invented toast')
  } finally {
    reportErrors('unreadable graph', errors)
    await ctx.close()
  }
}

// ---- 7. the strip never shows on a card still asking ---------------------------
{
  await resetFixture()
  await holdGateOn()
  const { ctx, page, errors } = await openHoldCard({ width: 1440, height: 900 }, { outcome: null })
  try {
    const pane = await waitForCard(page, HEADLINE)
    if ((await pane.locator('[data-testid="ask-outcome"]').count()) !== 0) fail('an unanswered card shows an outcome strip')
    log('an unanswered card shows no outcome strip')
  } finally {
    reportErrors('outcome unanswered', errors)
    await ctx.close()
  }
}

// ---- review PNGs: the Hold options, the hold dialog, the still-blocked outcome --
const VIEWPORTS = [
  [3440, 1440, 1, '3440x1440'],
  [1440, 900, 2, '1440x900'],
  [390, 844, 1, '390x844'],
]
for (const [width, height, dpr, tag] of VIEWPORTS) {
  await resetFixture()
  await holdGateOn()
  const blocked = { state: 'blocked', unblocks: [UNBLOCKED], blocked_by: [BLOCKER] }
  const { ctx, page, errors } = await openHoldCard({ width, height }, { outcome: blocked, dpr })
  try {
    const pane = await waitForCard(page, HEADLINE)
    // A PNG is only evidence if its subject is on screen and legible at this size.
    const onScreen = async (locator) =>
      locator.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        const top = document.elementFromPoint(cx, cy)
        return {
          inViewport: r.left >= -1 && r.top >= -1 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1,
          topmost: top === el || el.contains(top),
          width: r.width,
          height: r.height,
        }
      })

    // 1. the three options, the recommended hold preselected.
    const cards = pane.locator('[data-testid="ask-option-cards"]')
    await cards.scrollIntoViewIfNeeded()
    await settle(page)
    const cardsFacts = await onScreen(cards)
    if (!cardsFacts.inViewport || !cardsFacts.topmost) fail(`shots ${tag}: the option cards are not on screen ${JSON.stringify(cardsFacts)}`)
    if (SHOTS) {
      await cards.screenshot({ path: path.join(SHOTS, `needs-decision-hold-options-${tag}.png`) })
    }

    // 2. the hold confirm dialog.
    await cardFor(pane, DEFER).click()
    await settle(page)
    await pane.locator('[data-testid="ask-approve"]').click()
    const dialog = page.locator('[data-testid="ask-confirm-dialog"]')
    await dialog.waitFor({ state: 'visible', timeout: 5000 })
    await settle(page)
    const dialogFacts = await onScreen(dialog)
    if (!dialogFacts.inViewport || !dialogFacts.topmost) fail(`shots ${tag}: the confirm dialog is not on screen ${JSON.stringify(dialogFacts)}`)
    if (SHOTS) await dialog.screenshot({ path: path.join(SHOTS, `needs-decision-hold-confirm-${tag}.png`) })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})

    // 3. the still-blocked outcome on the answered card, opened in Answered.
    await cardFor(pane, RESUME).click()
    await settle(page)
    await sendSelected(page, pane)
    const toast = page.locator('[data-testid="app-toast"]')
    await page.waitForFunction(
      () => /still blocked by/.test(document.querySelector('[data-testid="app-toast"]')?.textContent || ''),
      undefined,
      { timeout: 8000 },
    )
    await settle(page)
    if (SHOTS) await toast.screenshot({ path: path.join(SHOTS, `needs-decision-outcome-toast-${tag}.png`) })
    const answeredPane = await openAnswered(page)
    const strip = answeredPane.locator('[data-testid="ask-outcome"]')
    await strip.waitFor({ state: 'visible', timeout: 8000 })
    await strip.scrollIntoViewIfNeeded()
    await settle(page)
    const stripFacts = await onScreen(strip)
    if (!stripFacts.inViewport || !stripFacts.topmost) fail(`shots ${tag}: the outcome strip is not on screen ${JSON.stringify(stripFacts)}`)
    const stripText = (await strip.textContent()) || ''
    if (!stripText.includes(BLOCKER.title)) fail(`shots ${tag}: the strip does not name the blocker: "${stripText}"`)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    if (overflow > 1) fail(`shots ${tag}: horizontal overflow ${overflow}px`)
    if (SHOTS) await strip.screenshot({ path: path.join(SHOTS, `needs-decision-outcome-blocked-${tag}.png`) })

    log(`shots ${tag}: hold options, hold confirm and still-blocked outcome captured`)
  } finally {
    reportErrors(`shots ${tag}`, errors)
    await ctx.close()
  }
}

await browser.close()
await resetFixture()
if (failures.length) {
  console.error(`\n${failures.length} hold option / outcome gate failure(s)`)
  process.exit(1)
}
console.log('\nhold option / outcome gates passed')
