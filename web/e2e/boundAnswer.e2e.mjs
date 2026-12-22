/**
 * Bound Needs Decision answers (v1.2, Group C): the card sends the exact `[bindings]` body.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up repos,
 * leads and artifacts only, no real session or host. The two bound gates are switched in
 * with `POST /__fixture/bound-gates`; their artifacts come from bindingFixture.json, which
 * tests/test_bound_answer_fixture.py runs through the real server validator.
 *
 *   node e2e/boundAnswer.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Why two gates and not one card with both blocks: the server's validator keeps at most
 * ONE interactive binding artifact per card and drops the rest. A real card carries either
 * a param picker or an approval matrix, so the gates mirror that: `fx-gate-bind-slider`
 * holds a param picker with an int slider, `fx-gate-bind-matrix` an approval matrix. Each
 * binds exactly one of its options through `bind_options`.
 *
 * Gates, on Home (the main reading pane) and in the docked rail alike:
 *   1. the bound option: move the slider / flip the matrix switches, pick the bound
 *      option, submit through the passkey confirm, and the intercepted `POST /api/answer`
 *      body is exactly `buildAnswerBody`'s: the option line, then the `[bindings]` block
 *      carrying `formatBindingsPayload` output for the edited draft, byte for byte;
 *   2. the preview in the commitment bar and in the passkey dialog carries that same
 *      canonical payload, so neither can drift from what is signed;
 *   3. a non-bound option, with the very same edited draft, sends its plain body with no
 *      `[bindings]` block at all;
 *   4. an edited draft is unsaved work: navigating away with it opens the unsaved-changes
 *      guard (worded for answer settings, not for a note), which keeps the draft on "Keep
 *      editing" and resets it on discard.
 *
 * Review PNGs into SHOTS_DIR (the `decision-artifacts-shots` artifact), named so CI's
 * existing `decision-artifacts-*.png` upload picks them up:
 *   decision-artifacts-bound-bar-<vp>.png        the commitment bar with its preview
 *   decision-artifacts-bound-passkey-<vp>.png    the passkey confirm dialog with its preview
 * at 3440x1440 (dpr 1), 1440x900 (dpr 2) and 390x844.
 */
import { chromium } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** The artifacts under test, straight from the fixture file the server serves. */
const FIXTURE = JSON.parse(readFileSync(path.join(HERE, 'bindingFixture.json'), 'utf8'))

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
  await page.waitForTimeout(150)
}

/**
 * The canonical `[bindings]` line: recursively sorted keys, compact JSON. This is the
 * contract the card must meet (web/src/lib/decisionLayout.ts formatBindingsPayload), so the
 * test computes it itself rather than reading it back off the card. Built key by key in
 * sorted order rather than through an object literal, so the line cannot be reordered by
 * JavaScript's numeric-first key rule.
 */
const canonical = (values) =>
  `{${Object.keys(values)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${JSON.stringify(values[k])}`)
    .join(',')}}`

/** The exact body a bound answer must send (web/src/lib/decisionLayout.ts buildAnswerBody, no note). */
const boundBody = (option, values) => `${option}\n[bindings]\n${canonical(values)}\n[/bindings]`

const GUARD = '[data-testid="ask-note-guard"]'
const PREVIEW = '[data-testid="ask-bindings-preview"]'
const RAIL = '[data-testid="inbox-rail"]'
const RAIL_PANE = `${RAIL} [data-testid="inbox-reading-pane"]`
const HOME_PANE = 'main.am-main > .am-stage > .am-view [data-testid="unified-inbox"] [data-testid="inbox-reading-pane"]'

/**
 * One bound gate: the fixture artifact its card carries, the option that artifact binds
 * (read from its own `bind_options`, never re-typed here), one option it does not bind,
 * and the draft the test edits it into.
 */
const gate = (id, headline, artifactId, unbound, edit) => {
  const artifact = FIXTURE[artifactId]
  if (!artifact) throw new Error(`bindingFixture.json has no artifact ${artifactId}`)
  if (artifact.id !== artifactId) throw new Error(`bindingFixture.json: ${artifactId} is keyed under an id that is not its own`)
  const [bound] = artifact.bind_options
  if (!bound) throw new Error(`${artifactId} binds no option`)
  return { id, headline, artifactId, artifact, bound, unbound, edit, payload: edit }
}
const SLIDER_GATE = gate('fx-gate-bind-slider', 'Raise the fixture spend cap?', 'fx-bind-slider', 'Hold the cap', { auto_renew: true, cap_usd: 240 })
const MATRIX_GATE = gate('fx-gate-bind-matrix', 'Cut over the fixture signing key?', 'fx-bind-matrix', 'Keep the old key', { ops: 'approve', security: 'approve' })

/**
 * A synthetic 8-key approval matrix for the phone layout gate: the validator's own matrix
 * shape (2..16 items, each with a distinct key) over the matrix gate's bound option. The
 * detail response is rewritten at the page layer so the fixture itself stays the two-gate
 * server-validated card; only the browser sees the taller preview.
 */
const MANY_KEY_ARTIFACT = {
  ...FIXTURE['fx-bind-matrix'],
  id: 'fx-bind-many',
  title: 'Sign off every area',
  bind_options: [MATRIX_GATE.bound],
  items: [
    ['security', 'Security', 'approve'],
    ['ops', 'Ops', 'hold'],
    ['data', 'Data', 'approve'],
    ['billing', 'Billing', 'hold'],
    ['legal', 'Legal', 'approve'],
    ['support', 'Support', 'hold'],
    ['network', 'Network', 'approve'],
    ['audit', 'Audit', 'hold'],
  ].map(([key, label, defaultValue]) => ({ key, label, default: defaultValue })),
}
const MANY_KEY_VIEW = {
  layout: {
    catalog_version: 'decision-card-layout.v1',
    root: 'root',
    elements: {
      root: { type: 'Canvas', children: ['row'] },
      row: { type: 'GridRow', columns: 1, children: ['a0'] },
      a0: { type: 'Artifact', artifact_ref: MANY_KEY_ARTIFACT.id, children: [] },
    },
  },
  artifacts: [MANY_KEY_ARTIFACT],
  resolved_live: {},
  warnings: [],
}

const browser = await chromium.launch()

async function resetFixture() {
  const r = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!r.ok) fail(`fixture: /__fixture/reset answered ${r.status}`)
}

/** Set the moment the bound gates are switched on, cleared once a restore has been verified. */
let boundGatesAreOn = false

async function boundGatesOn() {
  const r = await fetch(`${BASE}/__fixture/bound-gates`, { method: 'POST' })
  const body = await r.json()
  if (!r.ok || !Array.isArray(body.bound_gates) || body.bound_gates.length !== 2) {
    fail(`fixture: the bound gates did not switch on (${JSON.stringify(body)})`)
    return
  }
  // From here until a verified restore, the exit hook is what stands between a dead run and
  // the next spec in the shard.
  boundGatesAreOn = true
}

/**
 * A page with the fixture's write path answered at the page layer, the way the rail-card
 * gates do it: the fixture has no `/api/answer` route and no signer, so the passkey
 * challenge is stood in for by demo mode and every answer is intercepted, recorded and
 * answered 200. Nothing is ever written.
 */
async function newPage(viewport, deviceScaleFactor) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  await ctx.route('**/api/auth/challenge', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
    }),
  )
  /** Every answer the page posted: `{ issue_id, body }` as the card sent it. */
  const answers = []
  await ctx.route('**/api/answer', async (route) => {
    const posted = route.request().postDataJSON()
    answers.push({ issue_id: posted?.issue_id, body: String(posted?.body ?? '') })
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) })
  })
  return { ctx, page, errors, answers }
}

/** Open the gate's card on Home, deep-linked, and wait for its decision artifacts. */
async function openHomeCard(page, gate) {
  await page.goto(`${BASE}/#/needs/${gate.id}`)
  const pane = page.locator(HOME_PANE)
  await pane.waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForFunction(
    (headline) => (document.querySelector('main.am-main [data-testid="inbox-reading-pane"]')?.textContent || '').includes(headline),
    gate.headline,
    { timeout: 10000 },
  )
  const root = pane.locator('[data-testid="decision-artifacts"]')
  await root.waitFor({ state: 'visible', timeout: 10000 })
  await settle(page)
  return { pane, root }
}

/** Open the gate's card in the docked rail (3440px), read in place beside Home. */
async function openRailCard(page, gate) {
  await page.goto(`${BASE}/#/home`)
  await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
  const rail = page.locator(RAIL)
  await rail.waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
  await rail.locator(`[data-testid="inbox-list"] [data-testid="inbox-row"][data-id="${gate.id}"] button`).click()
  const pane = page.locator(RAIL_PANE)
  await page.waitForFunction(
    ({ selector, headline }) => (document.querySelector(selector)?.textContent || '').includes(headline),
    { selector: RAIL_PANE, headline: gate.headline },
    { timeout: 10000 },
  )
  const root = pane.locator('[data-testid="decision-artifacts"]')
  await root.waitFor({ state: 'visible', timeout: 10000 })
  await settle(page)
  return { pane, root }
}

/**
 * Edit the gate's draft through its real controls: the slider thumb is dragged along its
 * track (a pointer gesture, as a founder moves it) and the matrix switches are clicked.
 * The number input beside the slider is never used, so the slider itself is what is proved.
 */
async function editDraft(scope, gate) {
  if (gate === SLIDER_GATE) {
    const thumb = scope.locator('[data-testid="decision-param-slider-cap_usd"]')
    await thumb.scrollIntoViewIfNeeded()
    const box = await thumb.boundingBox()
    if (!box) throw new Error('the slider thumb has no box')
    // 0..500 over the track: land at ~240 by dragging just under the halfway point, then
    // read back what the control actually committed (the step is 10).
    const track = await scope.locator('[data-testid="decision-param-cap_usd"] [data-slot="slider-track"]').boundingBox()
    if (!track) throw new Error('the slider track has no box')
    await scope.page().mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await scope.page().mouse.down()
    await scope.page().mouse.move(track.x + track.width * 0.48, box.y + box.height / 2, { steps: 12 })
    await scope.page().mouse.up()
    await scope.locator('[data-testid="decision-param-switch-auto_renew"]').click()
  } else {
    await scope.locator('[data-testid="decision-approval-toggle-ops"]').click()
  }
  await settle(scope.page())
}

/**
 * The draft the card holds now, read back off its controls. Read through locators, which
 * wait for the control to be there, rather than one `querySelector`: the card can be
 * mid-render when an edit lands. Returned with its keys in sorted order, so two drafts
 * compare equal whatever order they were built in.
 */
async function draftOf(scope, gate) {
  if (gate === SLIDER_GATE) {
    const cap = await scope.locator('[data-testid="decision-param-input-cap_usd"]').inputValue()
    const renew = await scope.locator('[data-testid="decision-param-switch-auto_renew"]').getAttribute('aria-checked')
    return { auto_renew: renew === 'true', cap_usd: Number(cap) }
  }
  const state = (key) => scope.locator(`[data-testid="decision-approval-row-${key}"]`).getAttribute('data-approval-state')
  return { ops: await state('ops'), security: await state('security') }
}

const pick = (scope, label) => scope.getByRole('radio', { name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }).click()

/** The canonical payload each preview in `scope` carries (the bar's, and the open dialog's). */
const previewPayloads = (scope) => scope.locator(PREVIEW).evaluateAll((els) => els.map((el) => el.getAttribute('data-bindings')))

/**
 * The gate's interactive controls, which exist only while the card owns a binding draft:
 * without one the artifact block falls back to its display-only listing (no slider, no
 * switch). Named here so a card that is not interactive fails at once, by name, instead of
 * a later gesture timing out.
 */
const controlsOf = (gate) =>
  gate === SLIDER_GATE
    ? ['decision-param-slider-cap_usd', 'decision-param-switch-auto_renew']
    : ['decision-approval-toggle-security', 'decision-approval-toggle-ops']

/**
 * Open the card and require its interactive controls, which exist only while the card owns
 * a binding draft: without one the artifact block falls back to its display-only listing (no
 * slider, no switch). A card that is not interactive fails here, at once and by name, and
 * the block stops: there is nothing behind that control worth waiting 30s to gesture at.
 */
async function openWithControls(open, page, gate) {
  const { pane, root } = await open(page, gate)
  for (const testId of controlsOf(gate)) {
    const control = pane.getByTestId(testId)
    await control.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    if ((await control.count()) !== 1) {
      throw new Error(`the card is not interactive: ${testId} never rendered (the artifact block is display-only)`)
    }
  }
  return { pane, root }
}

/** Submit through the passkey dialog: Approve -> Confirm with passkey. */
async function submitWithPasskey(page, scope) {
  await scope.getByTestId('ask-approve').click()
  const dialog = page.locator('[data-testid="ask-confirm-dialog"]')
  await dialog.waitFor({ state: 'visible', timeout: 5000 })
  return dialog
}

/**
 * Run one block on a fresh page. Whatever the block throws is a recorded failure of that
 * block (never a silent skip past its own checks), and the browser context always closes.
 */
async function run(label, viewport, dpr, block) {
  const { ctx, page, errors, answers } = await newPage(viewport, dpr)
  try {
    await block({ page, answers })
  } catch (e) {
    fail(`${label}: threw ${e?.message || e}`)
  } finally {
    for (const e of errors) fail(`${label}: ${e}`)
    await ctx.close()
  }
}

/** Wait until the page has posted `n` answers (the route records them as they arrive). */
const waitForAnswers = (answers, n) =>
  new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      if (answers.length >= n) return resolve()
      if (Date.now() - started > 8000) return reject(new Error(`only ${answers.length} of ${n} answer(s) was posted`))
      setTimeout(tick, 50)
    }
    tick()
  })

const tagOf = (gate) => gate.id.replace('fx-gate-bind-', '')

// ---- the two gates, each on Home and in the rail --------------------------------------
for (const gate of [SLIDER_GATE, MATRIX_GATE]) {
  for (const surface of ['home', 'rail']) {
    const label = `${tagOf(gate)}-${surface}`
    const open = surface === 'home' ? openHomeCard : openRailCard
    await run(label, { width: 3440, height: 1440 }, 1, async ({ page, answers }) => {
      await resetFixture()
      await boundGatesOn()
      const { pane, root } = await openWithControls(open, page, gate)

      // The card is the validated v1.2 card: exactly the fixture's artifact, with live controls.
      const served = await root.locator('[data-testid="decision-artifact"]').evaluateAll((els) =>
        els.map((el) => ({ id: el.getAttribute('data-artifact-id'), kind: el.getAttribute('data-artifact-kind') })),
      )
      const expected = [{ id: gate.artifactId, kind: gate.artifact.kind }]
      if (JSON.stringify(served) !== JSON.stringify(expected)) {
        fail(`${label}: expected the one artifact ${JSON.stringify(expected)}, got ${JSON.stringify(served)}`)
      } else log(`${label}: the card carries its one ${gate.artifact.kind} artifact`)

      // 1. Edit the draft through its real controls, pick the bound option, send it.
      await editDraft(pane, gate)
      const draft = await draftOf(pane, gate)
      if (canonical(draft) !== canonical(gate.edit)) {
        fail(`${label}: the controls did not take the edit (draft ${canonical(draft)}, expected ${canonical(gate.edit)})`)
      }
      await pick(pane, gate.bound)
      await settle(page)

      // The commitment bar previews exactly what will be signed.
      const expectedPayload = canonical(gate.payload)
      const [barPayload] = await previewPayloads(pane.locator('[data-testid="ask-actions"]'))
      if (barPayload !== expectedPayload) {
        fail(`${label}: the bar preview is ${JSON.stringify(barPayload)}, expected the canonical ${JSON.stringify(expectedPayload)}`)
      } else log(`${label}: the commitment bar previews the canonical payload`)

      const dialog = await submitWithPasskey(page, pane)
      if (answers.length !== 0) fail(`${label}: ${answers.length} answer(s) were written before the passkey confirm`)
      // The dialog previews the same payload as the bar: one draft, one signature.
      const [dialogPayload, extraDialog] = await previewPayloads(dialog)
      if (dialogPayload !== expectedPayload || extraDialog !== undefined) {
        fail(`${label}: the passkey dialog previews ${JSON.stringify(dialogPayload)}, expected the bar's ${JSON.stringify(expectedPayload)}`)
      } else log(`${label}: the passkey dialog previews the same payload as the bar`)

      await dialog.getByTestId('ask-confirm-send').click()
      await waitForAnswers(answers, 1)
      await settle(page)

      if (answers.length !== 1) {
        fail(`${label}: expected exactly one answer, got ${answers.length}`)
      } else {
        if (answers[0].issue_id !== gate.id) fail(`${label}: the answer names ${JSON.stringify(answers[0].issue_id)}, expected ${gate.id}`)
        const expected = boundBody(gate.bound, gate.payload)
        if (answers[0].body !== expected) {
          fail(`${label}: the answer body is ${JSON.stringify(answers[0].body)}, expected ${JSON.stringify(expected)}`)
        } else log(`${label}: POST /api/answer carries the exact [bindings] block\n       ${JSON.stringify(answers[0].body)}`)
      }
    })
  }
}

// ---- a non-bound option sends no [bindings] block, draft edited or not ---------------
for (const gate of [SLIDER_GATE, MATRIX_GATE]) {
  for (const surface of ['home', 'rail']) {
    const label = `${tagOf(gate)}-unbound-${surface}`
    const open = surface === 'home' ? openHomeCard : openRailCard
    await run(label, { width: 3440, height: 1440 }, 1, async ({ page, answers }) => {
      await resetFixture()
      await boundGatesOn()
      const { pane } = await openWithControls(open, page, gate)
      await editDraft(pane, gate)
      await pick(pane, gate.unbound)
      await settle(page)

      // Nothing about this option is bound: no preview in the bar.
      const [barPayload] = await previewPayloads(pane.locator('[data-testid="ask-actions"]'))
      if (barPayload !== undefined) fail(`${label}: a non-bound option shows a binding preview (${JSON.stringify(barPayload)})`)
      else log(`${label}: a non-bound option previews nothing`)

      const dialog = await submitWithPasskey(page, pane)
      const dialogPreviews = await previewPayloads(dialog)
      if (dialogPreviews.length !== 0) fail(`${label}: the passkey dialog previews bindings for a non-bound option`)
      await dialog.getByTestId('ask-confirm-send').click()
      await waitForAnswers(answers, 1)
      await settle(page)

      if (answers.length !== 1) {
        fail(`${label}: expected exactly one answer, got ${answers.length}`)
      } else if (answers[0].body.includes('[bindings]')) {
        fail(`${label}: a non-bound option sent a [bindings] block: ${JSON.stringify(answers[0].body)}`)
      } else if (answers[0].body !== gate.unbound) {
        fail(`${label}: the non-bound body is ${JSON.stringify(answers[0].body)}, expected the bare option ${JSON.stringify(gate.unbound)}`)
      } else log(`${label}: POST /api/answer is the plain option, with no [bindings] block`)
    })
  }
}

// ---- a dirty draft is unsaved work: the guard opens on navigation --------------------
// Two cards, two flows: a draft at its defaults is not unsaved work, and an edited one is.
// Each flow opens its own card, so no locator is reused across a navigation.
for (const surface of ['home', 'rail']) {
  const open = surface === 'home' ? openHomeCard : openRailCard
  // The row a leave goes to: Home's own Needs Decision list, or the rail's.
  const otherRow = (page) =>
    page.locator(
      surface === 'home'
        ? '[data-testid="inbox-section-decisions"] [data-testid="inbox-row"][data-id="fx-gate-p0"] button'
        : `${RAIL} [data-testid="inbox-list"] [data-testid="inbox-row"][data-id="fx-gate-p0"] button`,
    ).first()
  // The gate the card is showing just now, read off its header (the only place the id shows
  // at the rail's width).
  const cardGate = (pane) => pane.locator('header').first().innerText().then((t) => t.match(/fx-gate-[a-z0-9-]+/)?.[0] || '')
  const gate = SLIDER_GATE

  // Baseline: a draft still at its defaults needs no prompt.
  await run(`guard-clean-${surface}`, { width: 3440, height: 1440 }, 1, async ({ page, answers }) => {
    await resetFixture()
    await boundGatesOn()
    const { pane } = await openWithControls(open, page, gate)
    const guard = page.locator(GUARD)
    await otherRow(page).click()
    await guard.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {})
    if ((await guard.count()) !== 0) fail(`guard-clean-${surface}: a draft at its defaults opened the guard`)
    else if ((await cardGate(pane)) === gate.id) fail(`guard-clean-${surface}: the leave did not move the card off ${gate.id}`)
    else log(`guard-clean-${surface}: a draft at its defaults needs no prompt, and the leave proceeds`)
    if (answers.length !== 0) fail(`guard-clean-${surface}: ${answers.length} answer(s) written`)
  })

  // Edited draft, no note typed: the leave is guarded, and the guard is worded for it.
  await run(`guard-dirty-${surface}`, { width: 3440, height: 1440 }, 1, async ({ page, answers }) => {
    const label = `guard-dirty-${surface}`
    await resetFixture()
    await boundGatesOn()
    const { pane } = await openWithControls(open, page, gate)
    const guard = page.locator(GUARD)
    await editDraft(pane, gate)
    await settle(page)
    await otherRow(page).click()
    await guard.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    if ((await guard.count()) !== 1) {
      fail(`${label}: navigating with an edited binding draft did not open the unsaved-changes guard`)
      return
    }
    const guardText = (await guard.innerText()).replace(/\s+/g, ' ')
    if (!guardText.includes('You have unsaved answer settings')) {
      fail(`${label}: the guard is not worded for answer settings (${JSON.stringify(guardText.slice(0, 120))})`)
    } else if (guardText.includes('unsent note')) {
      fail(`${label}: the guard claims an unsent note when only the draft is dirty (${JSON.stringify(guardText.slice(0, 120))})`)
    } else if ((await cardGate(pane)) !== gate.id) {
      fail(`${label}: the guard opened but the card had already left ${gate.id} (${await cardGate(pane)})`)
    } else log(`${label}: navigating with an edited draft opens the "unsaved answer settings" guard, card still in place`)

    // Keep editing: the card stays, and the draft is exactly as it was left.
    await guard.getByRole('button', { name: /Keep editing/ }).click()
    await guard.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
    if ((await guard.count()) !== 0) fail(`${label}: "Keep editing" left the guard open`)
    if ((await cardGate(pane)) !== gate.id) fail(`${label}: "Keep editing" switched the card away (${await cardGate(pane)})`)
    const kept = await draftOf(pane, gate)
    if (kept.cap_usd !== 240 || kept.auto_renew !== true) fail(`${label}: "Keep editing" lost the draft (${JSON.stringify(kept)})`)
    else log(`${label}: "Keep editing" keeps the card and its edited draft`)

    // Discard and continue: the leave proceeds, and nothing was written on the way.
    await otherRow(page).click()
    await guard.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    if ((await guard.count()) !== 1) {
      fail(`${label}: the second leave did not reopen the guard`)
      return
    }
    await guard.getByRole('button', { name: /Discard changes and continue/ }).click()
    await guard.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
    if ((await guard.count()) !== 0) fail(`${label}: "Discard changes and continue" left the guard open`)
    else if ((await cardGate(pane)) === gate.id) fail(`${label}: "Discard changes and continue" left the card on ${gate.id}`)
    else log(`${label}: "Discard changes and continue" lets the leave proceed`)
    if (answers.length !== 0) fail(`${label}: the guard flow wrote ${answers.length} answer(s)`)
  })
}

// ---- review PNGs: the commitment bar and the passkey dialog, three viewports ---------
for (const [width, height, dpr, tag] of [
  [3440, 1440, 1, '3440x1440'],
  [1440, 900, 2, '1440x900'],
  [390, 844, 1, '390x844'],
]) {
  const label = `shots-${tag}`
  await run(label, { width, height }, dpr, async ({ page }) => {
    await resetFixture()
    await boundGatesOn()
    const gate = SLIDER_GATE
    const { pane } = await openWithControls(openHomeCard, page, gate)
    await editDraft(pane, gate)
    await pick(pane, gate.bound)
    await settle(page)
    const bar = pane.locator('[data-testid="ask-actions"]')
    await bar.scrollIntoViewIfNeeded()
    await settle(page)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `decision-artifacts-bound-bar-${tag}.png`) })

    const dialog = await submitWithPasskey(page, pane)
    const dialogPreview = dialog.locator(PREVIEW)
    await dialogPreview.waitFor({ state: 'visible', timeout: 5000 })
    await settle(page)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `decision-artifacts-bound-passkey-${tag}.png`) })

    // A PNG is only evidence if its subject is on screen: the preview is in the viewport,
    // legible, and the dialog is the topmost thing in it, at every size.
    const expectedPayload = canonical(gate.payload)
    const onScreen = async (locator) =>
      locator.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        const top = document.elementFromPoint(cx, cy)
        return {
          inViewport: r.left >= -1 && r.top >= -1 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1,
          minEdge: Math.round(Math.min(r.width, r.height)),
          fontSize: parseFloat(getComputedStyle(el).fontSize),
          covered: !(top === el || el.contains(top)),
        }
      })
    const dialogFacts = await onScreen(dialogPreview)
    if (!dialogFacts.inViewport || dialogFacts.covered) {
      fail(`${label}: the dialog's preview is not on screen (${JSON.stringify(dialogFacts)})`)
    } else if (dialogFacts.fontSize < 10) {
      fail(`${label}: the dialog's preview is illegible (${dialogFacts.fontSize}px)`)
    } else if ((await dialogPreview.getAttribute('data-bindings')) !== expectedPayload) {
      fail(`${label}: the dialog preview does not carry the canonical payload`)
    } else log(`${label}: the passkey dialog's preview is on screen, legible and carries the signed payload`)
    const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    if (pageOverflow > 1) fail(`${label}: horizontal overflow (${pageOverflow}px)`)
    log(`${label}: bar + passkey dialog PNGs written (${width * dpr}x${height * dpr} at dpr ${dpr})`)
  })
}

// ---- 6+ binding keys on a phone: the bar stays in the viewport and the preview scrolls ----
// The commitment bar is sticky on phones, so a card binding many keys must not let its
// preview push the bar out of the 390x844 viewport. The preview list is capped and
// scrollable there; the passkey dialog keeps its preview fully readable.
{
  const label = 'many-keys-390x844'
  await run(label, { width: 390, height: 844 }, 1, async ({ page }) => {
    await resetFixture()
    await boundGatesOn()
    await page.route('**/api/detail/fx-gate-bind-matrix', async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      body.decision_view = MANY_KEY_VIEW
      await route.fulfill({ response, json: body })
    })
    const { pane } = await openWithControls(openHomeCard, page, MATRIX_GATE)
    await pick(pane, MATRIX_GATE.bound)
    await settle(page)

    const bar = pane.locator('[data-testid="ask-actions"]')
    const preview = bar.locator(PREVIEW)
    await preview.waitFor({ state: 'visible', timeout: 5000 })
    await bar.scrollIntoViewIfNeeded()
    await settle(page)

    const payload = JSON.parse(await preview.getAttribute('data-bindings'))
    if (Object.keys(payload).length < 6) {
      fail(`${label}: the synthetic card binds only ${Object.keys(payload).length} keys, expected 6+`)
    }

    const barBox = await bar.boundingBox()
    if (
      !barBox ||
      barBox.x < -1 ||
      barBox.y < -1 ||
      barBox.x + barBox.width > 390 + 1 ||
      barBox.y + barBox.height > 844 + 1
    ) {
      fail(`${label}: the commitment bar is outside the 390x844 viewport (${JSON.stringify(barBox)})`)
    } else log(`${label}: the commitment bar stays inside the 390x844 viewport`)

    const listFacts = await preview.locator('dl').evaluate((el) => {
      const cs = getComputedStyle(el)
      return {
        rows: el.querySelectorAll('dt').length,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        overflowY: cs.overflowY,
        maxHeight: cs.maxHeight,
      }
    })
    if (listFacts.rows < 6) {
      fail(`${label}: the preview listed ${listFacts.rows} rows, expected 6+`)
    } else if (listFacts.clientHeight > 97) {
      fail(`${label}: the phone preview list is not capped at max-h-24 (clientHeight ${listFacts.clientHeight})`)
    } else if (listFacts.scrollHeight <= listFacts.clientHeight + 1) {
      fail(`${label}: the preview list does not overflow the cap (${JSON.stringify(listFacts)})`)
    } else if (!['auto', 'scroll'].includes(listFacts.overflowY)) {
      fail(`${label}: the capped preview list is not scrollable (${JSON.stringify(listFacts)})`)
    } else log(`${label}: the phone preview list is capped and scrollable (${JSON.stringify(listFacts)})`)

    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'decision-artifacts-bound-many-390x844.png') })

    const dialog = await submitWithPasskey(page, pane)
    const dialogPreview = dialog.locator(PREVIEW)
    await dialogPreview.waitFor({ state: 'visible', timeout: 5000 })
    await settle(page)
    const dialogFacts = await dialogPreview.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const dl = el.querySelector('dl')
      const cs = dl ? getComputedStyle(dl) : null
      return {
        inViewport: r.left >= -1 && r.top >= -1 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1,
        rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) },
        rows: el.querySelectorAll('dt').length,
        clientHeight: dl?.clientHeight ?? 0,
        scrollHeight: dl?.scrollHeight ?? 0,
        overflowY: cs?.overflowY ?? '',
        fontSize: parseFloat(getComputedStyle(el).fontSize),
      }
    })
    if (!dialogFacts.inViewport) {
      fail(`${label}: the passkey dialog preview is not inside the viewport (${JSON.stringify(dialogFacts)})`)
    } else if (dialogFacts.rows < 6) {
      fail(`${label}: the passkey dialog listed ${dialogFacts.rows} rows, expected 6+`)
    } else if (dialogFacts.fontSize < 10) {
      fail(`${label}: the passkey dialog preview is illegible (${dialogFacts.fontSize}px)`)
    } else if (
      dialogFacts.scrollHeight > dialogFacts.clientHeight + 1 &&
      !['auto', 'scroll'].includes(dialogFacts.overflowY)
    ) {
      fail(`${label}: the passkey dialog preview is clipped (${JSON.stringify(dialogFacts)})`)
    } else log(`${label}: the passkey dialog preview stays fully readable with 6+ keys`)
    const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    if (pageOverflow > 1) fail(`${label}: horizontal overflow with 6+ keys (${pageOverflow}px)`)
  })
}

/**
 * Leave the fixture as this gate found it. The specs of a CI shard share ONE fixture-server
 * process, so the bound gates must not be left in the Needs Decision list for whichever spec
 * runs next: the inbox gates assert that list exactly. Restoring is asserted, not assumed: a
 * reset that stopped switching the gates off fails here, by name, instead of leaking.
 */
async function restoreFixture() {
  try {
    await resetFixture()
    const queue = await (await fetch(`${BASE}/api/queue`)).json()
    const leaked = (queue.items || []).filter((i) => i.id.startsWith('fx-gate-bind-'))
    if (leaked.length) fail(`fixture: the bound gates are still listed after the reset (${leaked.map((i) => i.id).join(', ')})`)
    else log('teardown: the bound gates are switched back off, the fixture left as found')
    boundGatesAreOn = false
  } catch (e) {
    fail(`fixture: could not restore the fixture (${e?.message || e})`)
  }
}

// A run that dies on the way out (an uncaught throw, a CI timeout's SIGTERM) skips the
// normal teardown, so the exit hook switches the gates off itself. An `exit` handler cannot
// await, and a bare `fetch` can lose the race with teardown, so the reset runs in a child
// process this one waits for: fully synchronous, and the one thing proved to land.
process.on('exit', () => {
  if (!boundGatesAreOn) return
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

await browser.close()
await restoreFixture()
if (failures.length) {
  console.error(`\n${failures.length} bound answer gate failure(s)`)
  process.exit(1)
}
console.log('\nbound answer gate passed')
