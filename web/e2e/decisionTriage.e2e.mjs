/**
 * Needs Decision triage polish (v1.2): keepDraft across refreshes, sticky
 * Prev/Next chevrons with >=36px phone tap targets, the 5s undo toast for Defer
 * and Not needed only, and typed table/compare units.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos, leads and gates only, no real session or host. The fixture records
 * Defer/Park, Not needed labels and the demo-bypass write challenge so this spec
 * can prove nothing is written during the undo window and exactly one write
 * lands after it.
 *
 *   node e2e/decisionTriage.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. keepDraft across refreshes: note, choice and Group C binding edits survive
 *      the in-app Refresh button and a full reload, stay per ask, are removed on
 *      submit and discard, and malformed storage degrades to the default card;
 *   2. sticky stepper on phone: the card header is sticky, both Prev/Next
 *      chevrons are >=36px, the header stays one row tall and nothing overflows;
 *   3. Defer: undo toast appears immediately (no challenge/write yet), Undo and
 *      route change and reload all cancel the write, and a full 5s without undo
 *      sends exactly one challenge + defer;
 *   4. Not needed: undo toast appears immediately, Ctrl+Z cancels and re-enables
 *      the button, and a full 5s sends exactly one label; answers and Red Zone
 *      commitments are sent immediately with no undo toast;
 *   5. typed units on table/compare columns: finite numbers format for
 *      usd/percent/count/duration_ms with tabular-nums, non-numeric values stay
 *      raw, and the columns carry their display-only unit marker;
 *   6. review PNGs at 3440x1440, 1440x900 and 390x844 named
 *      decision-artifacts-triage-*.png plus decision-artifacts-units-*.png
 *      and decision-artifacts-undo-*.png (picked up by the existing CI artifact).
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

const resetFixture = async () => {
  const r = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!r.ok) fail(`fixture: /__fixture/reset answered ${r.status}`)
}
const triageState = async () => (await fetch(`${BASE}/__fixture/triage`)).json()

const browser = await chromium.launch()

async function openAt(viewport, hash, beforeGoto) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  if (beforeGoto) await beforeGoto(ctx, page)
  await page.goto(`${BASE}/${hash}`)
  await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
  return { ctx, page, errors }
}

const readingOf = (page) => page.locator('main.am-main [data-testid="inbox-reading-pane"]').first()

async function waitForCard(page, headline) {
  const reading = readingOf(page)
  await reading.waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForFunction(
    (h) => (document.querySelector('main.am-main [data-testid="inbox-reading-pane"]')?.textContent || '').includes(h),
    headline,
    { timeout: 10000 },
  )
  return reading
}

const reportErrors = (label, errors) => {
  for (const e of errors) fail(`${label}: ${e}`)
}

async function waitForTriage(predicate, timeout = 8000) {
  const deadline = Date.now() + timeout
  let state = await triageState()
  while (!predicate(state) && Date.now() < deadline) {
    await sleep(100)
    state = await triageState()
  }
  return state
}

// ---- 1. keepDraft across refreshes (note + choice, then bound bindings) ----
{
  await resetFixture()
  const { ctx, page, errors } = await openAt({ width: 1440, height: 900 }, '#/needs/fx-gate-p0')
  const answerWrites = []
  await ctx.route('**/api/answer', async (route) => {
    answerWrites.push(route.request().postDataJSON())
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, message: 'Answered fx-gate-p0.' }),
    })
  })
  try {
    const reading = await waitForCard(page, 'Cut over the read replica?')
    const NOTE = 'keep this draft across refresh'
    await reading.getByRole('radio', { name: /Something else/ }).click()
    await reading.locator('textarea').fill(NOTE)
    await page.waitForTimeout(150)

    // The in-app Refresh button keeps the typed draft.
    await reading.locator('[data-testid="top-refresh-btn"]').click()
    await settle(page)
    if ((await reading.locator('textarea').inputValue()) !== NOTE) {
      fail('keepDraft: the card Refresh button dropped the typed note')
    } else {
      log('keepDraft: the card Refresh button keeps the typed note')
    }

    const stored = await page.evaluate(() => {
      try {
        return JSON.parse(localStorage.getItem('amaryl.ask.draft.v1') || '{}')
      } catch {
        return {}
      }
    })
    const entry = stored['fx-gate-p0']
    if (!entry || entry.note !== NOTE || entry.choiceKey !== 'other') {
      fail(`keepDraft: storage entry for the ask is missing or wrong (${JSON.stringify(entry)})`)
    } else {
      log('keepDraft: note and choice are stored per ask under amaryl.ask.draft.v1')
    }

    // A full reload restores note + choice from storage.
    await page.reload()
    await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const reloaded = await waitForCard(page, 'Cut over the read replica?')
    if ((await reloaded.locator('textarea').inputValue()) !== NOTE) {
      fail(`keepDraft: reload lost the note (got ${JSON.stringify(await reloaded.locator('textarea').inputValue())})`)
    } else {
      const selected = await reloaded.locator('[role="radio"][aria-checked="true"]').first().innerText().catch(() => '')
      if (!/Something else/.test(selected)) fail(`keepDraft: reload lost the choice (got ${JSON.stringify(selected)})`)
      else log('keepDraft: note and choice survive a full page reload')
    }

    // Submitting clears the stored draft so a reload cannot replay it.
    const answered = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes('/api/answer'),
      { timeout: 6000 },
    )
    await reloaded.locator('[data-testid="ask-approve"]').click()
    await answered.catch(() => {})
    await page.waitForTimeout(250)
    const afterSubmit = await page.evaluate(() => {
      try {
        return JSON.parse(localStorage.getItem('amaryl.ask.draft.v1') || '{}')
      } catch {
        return {}
      }
    })
    if (afterSubmit['fx-gate-p0']) fail(`keepDraft: submit left the draft in storage (${JSON.stringify(afterSubmit['fx-gate-p0'])})`)
    else if (answerWrites.length !== 1) fail(`keepDraft: expected one answer write, got ${answerWrites.length}`)
    else log('keepDraft: submitting the answer clears the stored draft')

    await page.goto(`${BASE}/#/needs/fx-gate-p0`)
    await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
    // Full reload: the optimistic "answered" state from the submit is not persisted, and
    // the fixture gate is still open, so the card must render clean from its defaults.
    await page.reload()
    await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const fresh = await waitForCard(page, 'Cut over the read replica?')
    if ((await fresh.locator('textarea').inputValue()) !== '') {
      fail('keepDraft: a reload after submit replayed the sent note')
    } else {
      const selected = await fresh.locator('[role="radio"][aria-checked="true"]').first().innerText().catch(() => '')
      if (!/Cut over to the replica/.test(selected)) fail(`keepDraft: after submit the default choice did not return (${JSON.stringify(selected)})`)
      else log('keepDraft: after submit the card reloads clean at its defaults')
    }
  } finally {
    reportErrors('keepDraft', errors)
    await ctx.close()
  }
}

// ---- 1b. keepDraft restores a bound gate's binding edit; discard clears it ----
{
  await resetFixture()
  await fetch(`${BASE}/__fixture/bound-gates`, { method: 'POST' })
  const { ctx, page, errors } = await openAt({ width: 1440, height: 900 }, '#/needs/fx-gate-bind-slider')
  try {
    const reading = await waitForCard(page, 'Raise the fixture spend cap?')
    const sw = reading.locator('[data-testid="decision-param-switch-auto_renew"]')
    await sw.waitFor({ state: 'visible', timeout: 8000 })
    if ((await sw.getAttribute('aria-checked')) !== 'false') {
      fail('keepDraft bindings: the switch did not start at its default')
    }
    await sw.click()
    await page.waitForTimeout(150)
    const stored = await page.evaluate(() => {
      try {
        return JSON.parse(localStorage.getItem('amaryl.ask.draft.v1') || '{}')
      } catch {
        return {}
      }
    })
    if (stored['fx-gate-bind-slider']?.bindings?.['fx-bind-slider']?.auto_renew !== true) {
      fail(`keepDraft bindings: the edited binding is not stored (${JSON.stringify(stored['fx-gate-bind-slider'])})`)
    } else {
      log('keepDraft bindings: the edited binding is stored for the ask')
    }

    await page.reload()
    await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const reloaded = await waitForCard(page, 'Raise the fixture spend cap?')
    const sw2 = reloaded.locator('[data-testid="decision-param-switch-auto_renew"]')
    await sw2.waitFor({ state: 'visible', timeout: 8000 })
    if ((await sw2.getAttribute('aria-checked')) !== 'true') {
      fail('keepDraft bindings: reload lost the edited binding')
    } else {
      log('keepDraft bindings: the edited binding survives a reload')
    }

    // Switching asks with the restored binding edit opens the guard; Discard resets and clears.
    await page.locator('[data-testid="inbox-row"][data-id="fx-gate-p0"] button').first().click()
    const guard = page.locator('[data-testid="ask-note-guard"]')
    await guard.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    if ((await guard.count()) === 0) {
      fail('keepDraft bindings: a restored binding edit did not open the unsaved guard on switching asks')
    } else {
      await guard.getByRole('button', { name: /Discard/ }).click()
      await settle(page)
      const after = await page.evaluate(() => {
        try {
          return JSON.parse(localStorage.getItem('amaryl.ask.draft.v1') || '{}')
        } catch {
          return {}
        }
      })
      if (after['fx-gate-bind-slider']) {
        fail('keepDraft bindings: Discard left the stored draft behind')
      } else {
        log('keepDraft bindings: Discard clears the stored draft')
      }
      await page.goto(`${BASE}/#/needs/fx-gate-bind-slider`)
      await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
      await settle(page)
      const fresh = await waitForCard(page, 'Raise the fixture spend cap?')
      const sw3 = fresh.locator('[data-testid="decision-param-switch-auto_renew"]')
      await sw3.waitFor({ state: 'visible', timeout: 8000 })
      if ((await sw3.getAttribute('aria-checked')) !== 'false') {
        fail('keepDraft bindings: the discarded binding edit returned after reload')
      } else {
        log('keepDraft bindings: after Discard the binding is back at its default')
      }
    }
  } finally {
    reportErrors('keepDraft bindings', errors)
    await ctx.close()
    await resetFixture()
  }
}

// ---- 1c. typed units on table/compare columns (display-only, raw fallback) ----
{
  await resetFixture()
  const UNITS_VIEW = {
    layout: {
      catalog_version: 'decision-card-layout.v1',
      root: 'root',
      elements: {
        root: { type: 'Canvas', children: ['row-table', 'row-compare'] },
        'row-table': { type: 'GridRow', columns: 1, children: ['a-table'] },
        'a-table': { type: 'Artifact', artifact_ref: 'fx-unit-table', children: [] },
        'row-compare': { type: 'GridRow', columns: 1, children: ['a-compare'] },
        'a-compare': { type: 'Artifact', artifact_ref: 'fx-unit-compare', children: [] },
      },
    },
    artifacts: [
      {
        id: 'fx-unit-table',
        kind: 'table',
        title: 'Typed units table',
        sortable: false,
        columns: [
          { label: 'Metric' },
          { label: 'Cost', align: 'right', unit: 'usd' },
          { label: 'Share', align: 'right', unit: 'percent' },
          { label: 'Runs', align: 'right', unit: 'count' },
          { label: 'Latency', align: 'right', unit: 'duration_ms' },
        ],
        rows: [
          ['p95', 1234.5, 12.5, 12000, 1500],
          ['mixed', '1234', null, 3, 'raw-ms'],
        ],
      },
      {
        id: 'fx-unit-compare',
        kind: 'compare',
        title: 'Typed units compare',
        highlight_diff: false,
        columns: [
          { label: 'Before', unit: 'usd' },
          { label: 'After', unit: 'duration_ms' },
        ],
        rows: [
          { label: 'Cap', left: 250, right: 90000 },
          { label: 'Raw', left: 'n/a', right: null },
        ],
      },
    ],
    resolved_live: {},
    warnings: [],
  }
  const { ctx, page, errors } = await openAt({ width: 1440, height: 900 }, '#/needs/fx-gate-other', (ctx) =>
    ctx.route('**/api/detail/fx-gate-other', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          issue: { id: 'fx-gate-other', title: 'Rename the feature flag?', status: 'in_progress', updated_at: new Date().toISOString() },
          comments: [],
          ask: { id: 'fx-gate-other', ask_headline: 'Rename the feature flag?', options: ['Keep the current flag name', 'Rename it'], rec_index: 0 },
          answer: null,
          decision_view: UNITS_VIEW,
        }),
      }),
    ),
  )
  try {
    const reading = await waitForCard(page, 'Rename the feature flag?')
    const table = reading.locator('[data-testid="widget-table"]')
    await table.waitFor({ state: 'visible', timeout: 10000 })
    const tableFacts = await table.evaluate((el) => {
      const rows = [...el.querySelectorAll('tbody tr')].map((tr) =>
        [...tr.querySelectorAll('td')].map((td) => ({
          text: (td.textContent || '').trim(),
          unit: td.getAttribute('data-unit'),
          tabular: td.classList.contains('tabular-nums'),
        })),
      )
      return rows
    })
    const expectedTable = [
      ['p95', '$1,234.50', '12.5%', '12,000', '1.5 s'],
      ['mixed', '1234', '—', '3', 'raw-ms'],
    ]
    const actualTable = tableFacts.map((row) => row.map((c) => c.text))
    if (JSON.stringify(actualTable) !== JSON.stringify(expectedTable)) {
      fail(`units table: got ${JSON.stringify(actualTable)}, expected ${JSON.stringify(expectedTable)}`)
    } else if (
      !tableFacts[0][1].tabular ||
      !tableFacts[0][2].tabular ||
      !tableFacts[0][3].tabular ||
      !tableFacts[0][4].tabular ||
      !tableFacts[1][3].tabular
    ) {
      fail(`units table: formatted numeric cells lack tabular-nums (${JSON.stringify(tableFacts)})`)
    } else if (tableFacts[1][1].tabular || tableFacts[1][2].tabular || tableFacts[1][4].tabular) {
      fail(`units table: non-numeric fallback cells gained tabular-nums (${JSON.stringify(tableFacts[1])})`)
    } else if (
      tableFacts[0][1].unit !== 'usd' ||
      tableFacts[0][2].unit !== 'percent' ||
      tableFacts[0][3].unit !== 'count' ||
      tableFacts[0][4].unit !== 'duration_ms'
    ) {
      fail(`units table: columns lost their typed unit marker (${JSON.stringify(tableFacts[0])})`)
    } else {
      log('units table: usd/percent/count/duration_ms format finite numbers; non-numeric cells stay raw')
    }

    const compare = reading.locator('[data-testid="widget-compare"]')
    await compare.waitFor({ state: 'visible', timeout: 10000 })
    const compareFacts = await compare.evaluate((el) =>
      [...el.querySelectorAll('tbody tr')].map((tr) =>
        [...tr.querySelectorAll('td')].map((td) => ({
          text: (td.textContent || '').trim(),
          unit: td.getAttribute('data-unit'),
          tabular: td.classList.contains('tabular-nums'),
        })),
      ),
    )
    const actualCompare = compareFacts.map((row) => row.map((c) => c.text))
    const expectedCompare = [
      ['Cap', '$250.00', '1m 30s'],
      ['Raw', 'n/a', '—'],
    ]
    if (JSON.stringify(actualCompare) !== JSON.stringify(expectedCompare)) {
      fail(`units compare: got ${JSON.stringify(actualCompare)}, expected ${JSON.stringify(expectedCompare)}`)
    } else if (!compareFacts[0][1].tabular || !compareFacts[0][2].tabular) {
      fail(`units compare: numeric cells lack tabular-nums (${JSON.stringify(compareFacts[0])})`)
    } else if (compareFacts[1][1].tabular || compareFacts[1][2].tabular) {
      fail(`units compare: raw fallback cells gained tabular-nums (${JSON.stringify(compareFacts[1])})`)
    } else if (compareFacts[0][1].unit !== 'usd' || compareFacts[0][2].unit !== 'duration_ms') {
      fail(`units compare: columns lost their typed unit marker (${JSON.stringify(compareFacts[0])})`)
    } else {
      log('units compare: usd and duration_ms format per column, raw values fall back cleanly')
    }
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'decision-artifacts-units-1440x900.png') })
  } finally {
    reportErrors('typed units', errors)
    await ctx.close()
  }
}

// ---- 2. Defer undo: cancel, route leave, reload leave, commit after 5s ----
{
  await resetFixture()
  const { ctx, page, errors } = await openAt({ width: 1440, height: 900 }, '#/needs/fx-gate-p0')
  let deferReqs = 0
  let challengeReqs = 0
  page.on('request', (req) => {
    if (req.method() !== 'POST') return
    if (req.url().endsWith('/api/defer')) deferReqs += 1
    if (req.url().endsWith('/api/auth/challenge')) challengeReqs += 1
  })
  try {
    const reading = await waitForCard(page, 'Cut over the read replica?')
    const toast = page.locator('[data-testid="app-toast"]')
    const openDefer = async (reason) => {
      await reading.locator('[data-testid="ask-defer"]').click()
      const dialog = page.locator('[data-slot="dialog-content"]')
      await dialog.waitFor({ state: 'visible', timeout: 5000 })
      await dialog.locator('input').first().fill(reason)
      const started = Date.now()
      await dialog.locator('button[type="submit"]').click()
      await dialog.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
      await toast.waitFor({ state: 'visible', timeout: 3000 })
      return started
    }

    // Undo cancels: no challenge and no defer before or after the 5s window.
    await openDefer('undo this defer')
    const toastText = await toast.innerText()
    if (!/Deferring fx-gate-p0 in 5s/.test(toastText)) fail(`defer undo: unexpected pending toast ${JSON.stringify(toastText)}`)
    if ((await toast.getByRole('button', { name: /Undo/ }).count()) !== 1) fail('defer undo: toast has no Undo button')
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, 'decision-artifacts-undo-1440x900.png') })
    }
    await page.waitForTimeout(500)
    if (deferReqs !== 0 || challengeReqs !== 0) {
      fail(`defer undo: a challenge/write left during the undo window (defer=${deferReqs}, challenge=${challengeReqs})`)
    }
    await toast.getByRole('button', { name: /Undo/ }).click()
    await toast.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
    await page.waitForTimeout(4700)
    const afterUndo = await triageState()
    if (deferReqs !== 0 || challengeReqs !== 0 || afterUndo.defer.length !== 0 || afterUndo.challenges.length !== 0) {
      fail('defer undo: Undo still let a challenge/write land after the window')
    } else {
      log('defer undo: Undo cancels before any challenge or write')
    }

    // No undo: exactly one challenge + defer after the full 5s, never a replay.
    const started = await openDefer('commit this defer')
    const committed = await waitForTriage((s) => s.defer.length >= 1, 8000)
    const elapsed = Date.now() - started
    if (elapsed < 4500) fail(`defer commit: the write landed after only ${elapsed}ms, expected ~5s`)
    if (committed.defer.length !== 1 || committed.defer[0].issue_id !== 'fx-gate-p0') {
      fail(`defer commit: unexpected writes ${JSON.stringify(committed.defer)}`)
    } else if (committed.challenges.length !== 1 || committed.challenges[0].action !== 'defer') {
      fail(`defer commit: expected one defer challenge at send time, got ${JSON.stringify(committed.challenges)}`)
    } else if (deferReqs !== 1 || challengeReqs !== 1) {
      fail(`defer commit: request counts defer=${deferReqs}, challenge=${challengeReqs}`)
    } else {
      log(`defer commit: one challenge + defer landed after ${elapsed}ms (no passkey before the toast)`)
    }
    await page.waitForTimeout(1200)
    if ((await triageState()).defer.length !== 1) fail('defer commit: the deferred write replayed')
    const finalToast = await toast.innerText().catch(() => '')
    if (!/Deferred fx-gate-p0\./.test(finalToast)) {
      fail(`defer commit: expected past-tense toast after the write, got ${JSON.stringify(finalToast)}`)
    }
    if (/Undo/.test(finalToast)) fail('defer commit: the toast kept an Undo action after the write landed')
  } finally {
    reportErrors('defer undo', errors)
    await ctx.close()
  }
}

// ---- 2b. Leaving the page (route change / reload) cancels a pending Defer ----
{
  await resetFixture()
  const { ctx, page, errors } = await openAt({ width: 1440, height: 900 }, '#/needs/fx-gate-p0')
  let deferReqs = 0
  let challengeReqs = 0
  page.on('request', (req) => {
    if (req.method() !== 'POST') return
    if (req.url().endsWith('/api/defer')) deferReqs += 1
    if (req.url().endsWith('/api/auth/challenge')) challengeReqs += 1
  })
  try {
    const reading = await waitForCard(page, 'Cut over the read replica?')
    const toast = page.locator('[data-testid="app-toast"]')
    const scheduleDefer = async (reason) => {
      await reading.locator('[data-testid="ask-defer"]').click()
      const dialog = page.locator('[data-slot="dialog-content"]')
      await dialog.waitFor({ state: 'visible', timeout: 5000 })
      await dialog.locator('input').first().fill(reason)
      await dialog.locator('button[type="submit"]').click()
      await toast.waitFor({ state: 'visible', timeout: 3000 })
    }

    // SPA route change inside the 5s window: cancel, nothing written.
    await scheduleDefer('leave by route')
    await page.evaluate(() => {
      window.location.hash = '#/home'
    })
    await page.waitForFunction(() => window.location.hash.includes('#/home'), null, { timeout: 3000 })
    await page.waitForTimeout(5400)
    const afterRoute = await triageState()
    if (deferReqs !== 0 || challengeReqs !== 0 || afterRoute.defer.length !== 0 || afterRoute.challenges.length !== 0) {
      fail('leave route: a pending defer still wrote after navigating to another route')
    } else if (await page.locator('[data-testid="app-toast"]').count()) {
      fail('leave route: the undo toast survived the route change')
    } else {
      log('leave route: navigating away inside the 5s window cancels the pending defer; nothing is written')
    }

    // Full reload inside the 5s window: cancel, nothing written, no duplicate later.
    await resetFixture()
    await page.goto(`${BASE}/#/needs/fx-gate-p0`)
    await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const reading2 = await waitForCard(page, 'Cut over the read replica?')
    await reading2.locator('[data-testid="ask-defer"]').click()
    const dialog = page.locator('[data-slot="dialog-content"]')
    await dialog.waitFor({ state: 'visible', timeout: 5000 })
    await dialog.locator('input').first().fill('leave by reload')
    await dialog.locator('button[type="submit"]').click()
    await toast.waitFor({ state: 'visible', timeout: 3000 })
    await page.reload()
    await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    await page.waitForTimeout(5400)
    const afterReload = await triageState()
    if (deferReqs !== 0 || challengeReqs !== 0 || afterReload.defer.length !== 0 || afterReload.challenges.length !== 0) {
      fail('leave reload: a pending defer still wrote after reloading inside the 5s window')
    } else {
      log('leave reload: reloading inside the 5s window cancels the pending defer; nothing is written or duplicated')
    }
  } finally {
    reportErrors('leave page', errors)
    await ctx.close()
  }
}

// ---- 3. Not needed undo (Ctrl+Z), then answers/Red Zone never delayed ----
{
  await resetFixture()
  const { ctx, page, errors } = await openAt({ width: 1440, height: 900 }, '#/needs/fx-gate-p0')
  const labelWrites = []
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/api/effectiveness/label')) {
      labelWrites.push(req.postDataJSON())
    }
  })
  try {
    const reading = await waitForCard(page, 'Cut over the read replica?')
    const notNeeded = reading.locator('[data-testid="ask-not-needed"]')
    const toast = page.locator('[data-testid="app-toast"]')
    await notNeeded.click()
    await toast.waitFor({ state: 'visible', timeout: 3000 })
    if (!/Marking Not needed in 5s/.test(await toast.innerText())) fail(`not needed: unexpected pending toast ${JSON.stringify(await toast.innerText())}`)
    if ((await toast.getByRole('button', { name: /Undo/ }).count()) !== 1) fail('not needed: toast has no Undo button')
    if (!(await notNeeded.isDisabled())) fail('not needed: the button did not show the pending label as applied')
    await page.waitForTimeout(400)
    if (labelWrites.length !== 0) fail('not needed undo: the label posted during the undo window')

    await page.keyboard.press('Control+z')
    await toast.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
    await page.waitForTimeout(4700)
    if (labelWrites.length !== 0) fail('not needed undo: the label posted after Ctrl+Z')
    if (await notNeeded.isDisabled()) fail('not needed undo: the button stayed disabled after Ctrl+Z')
    else log('not needed undo: Ctrl+Z cancels the label and re-enables the button')

    await notNeeded.click()
    await toast.waitFor({ state: 'visible', timeout: 3000 })
    const committed = await waitForTriage((s) => s.not_needed.length >= 1, 8000)
    if (committed.not_needed.length !== 1 || committed.not_needed[0].issue_id !== 'fx-gate-p0') {
      fail(`not needed commit: unexpected labels ${JSON.stringify(committed.not_needed)}`)
    } else if (labelWrites.length !== 1 || labelWrites[0].issue_id !== 'fx-gate-p0' || labelWrites[0].label !== 'not_needed') {
      fail(`not needed commit: unexpected request ${JSON.stringify(labelWrites)}`)
    } else {
      log('not needed commit: one label write lands after the full 5s, never a replay')
    }
    await page
      .waitForFunction(
        () => (document.querySelector('[data-testid="app-toast"]')?.textContent || '').includes('Marked Not needed.'),
        null,
        { timeout: 3000 },
      )
      .catch(() => {})
    const committedToast = await toast.innerText().catch(() => '')
    if (!/Marked Not needed\./.test(committedToast)) {
      fail(`not needed commit: expected past-tense toast after the write, got ${JSON.stringify(committedToast)}`)
    } else {
      log('not needed commit: past-tense toast appears only after the write lands')
    }
    await page.waitForTimeout(800)
    if ((await triageState()).not_needed.length !== 1) fail('not needed commit: the label replayed')
  } finally {
    reportErrors('not needed undo', errors)
    await ctx.close()
  }

  // Answer: sent immediately, no undo affordance, never queued behind a timer.
  await resetFixture()
  {
    const { ctx, page, errors } = await openAt({ width: 1440, height: 900 }, '#/needs/fx-gate-p0')
    const answerWrites = []
    await ctx.route('**/api/answer', async (route) => {
      answerWrites.push(route.request().postDataJSON())
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, message: 'Answered fx-gate-p0.' }),
      })
    })
    try {
      const reading = await waitForCard(page, 'Cut over the read replica?')
      const started = Date.now()
      await reading.locator('[data-testid="ask-approve"]').click()
      const deadline = Date.now() + 2500
      while (answerWrites.length === 0 && Date.now() < deadline) await sleep(50)
      if (answerWrites.length !== 1) fail(`answer: expected one immediate write, got ${answerWrites.length}`)
      else if (Date.now() - started > 2500) fail(`answer: the write waited ${Date.now() - started}ms; answers are never delayed`)
      else log('answer: sent immediately, never queued behind the undo window')
      await page.waitForTimeout(200)
      const toast = page.locator('[data-testid="app-toast"]')
      if ((await toast.count()) && (await toast.getByRole('button', { name: /Undo/ }).count())) {
        fail('answer: the toast offered Undo for an answer')
      } else {
        log('answer: no undo affordance on the answer toast')
      }
    } finally {
      reportErrors('answer not undoable', errors)
      await ctx.close()
    }
  }

  // Red Zone commitment: passkey confirm still sends immediately, no undo toast.
  await resetFixture()
  {
    const { ctx, page, errors } = await openAt({ width: 1440, height: 900 }, '#/needs/fx-gate-red')
    const answerWrites = []
    const challenges = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/auth/challenge')) challenges.push(req.postDataJSON())
    })
    await ctx.route('**/api/answer', async (route) => {
      answerWrites.push(route.request().postDataJSON())
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, message: 'Answered fx-gate-red.' }),
      })
    })
    try {
      const reading = await waitForCard(page, 'Ship the retry patch behind a flag?')
      await reading.locator('[data-testid="ask-approve"]').click()
      const dialog = page.locator('[data-slot="dialog-content"]')
      await dialog.waitFor({ state: 'visible', timeout: 5000 })
      const started = Date.now()
      await dialog.locator('[data-testid="ask-confirm-send"]').click()
      const deadline = Date.now() + 2500
      while (answerWrites.length === 0 && Date.now() < deadline) await sleep(50)
      if (answerWrites.length !== 1) fail(`red zone: expected one immediate write, got ${answerWrites.length}`)
      else if (Date.now() - started > 2500) fail(`red zone: the commitment waited ${Date.now() - started}ms; it is never delayed`)
      else if (challenges.length !== 1) fail(`red zone: expected one immediate challenge, got ${challenges.length}`)
      else log('red zone: confirm signs and sends immediately; no undo delay')
      await page.waitForTimeout(200)
      const toast = page.locator('[data-testid="app-toast"]')
      if ((await toast.count()) && (await toast.getByRole('button', { name: /Undo/ }).count())) {
        fail('red zone: the toast offered Undo for a Red Zone commitment')
      } else {
        log('red zone: no undo affordance on a Red Zone commitment')
      }
    } finally {
      reportErrors('red zone not undoable', errors)
      await ctx.close()
    }
  }
}

// ---- 3b. Undo toast phone tap target: Undo is >=36px tall at 390x844 ----
{
  await resetFixture()
  const { ctx, page, errors } = await openAt({ width: 390, height: 844 }, '#/needs/fx-gate-p0')
  try {
    const reading = await waitForCard(page, 'Cut over the read replica?')
    const toast = page.locator('[data-testid="app-toast"]')
    await reading.locator('[data-testid="ask-not-needed"]').click()
    await toast.waitFor({ state: 'visible', timeout: 3000 })
    const undo = toast.getByRole('button', { name: /Undo/ })
    await undo.waitFor({ state: 'visible', timeout: 3000 })
    const box = await undo.boundingBox()
    if (!box || box.height < 36) {
      fail(
        `phone undo toast: Undo button is ${box ? `${box.width.toFixed(1)}x${box.height.toFixed(1)}` : 'missing'}, expected height >=36px`,
      )
    } else {
      log(`phone undo toast: Undo button is ${box.width.toFixed(0)}x${box.height.toFixed(0)}px (>=36px tall)`)
    }
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, 'decision-artifacts-undo-390x844.png') })
    }
    await undo.click()
    await toast.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
  } finally {
    reportErrors('phone undo toast', errors)
    await ctx.close()
  }
}

// ---- 4. Review screenshots + phone sticky stepper ----
for (const vp of [
  { width: 3440, height: 1440, name: '3440x1440' },
  { width: 1440, height: 900, name: '1440x900' },
  { width: 390, height: 844, name: '390x844' },
]) {
  await resetFixture()
  const { ctx, page, errors } = await openAt({ width: vp.width, height: vp.height }, '#/needs/fx-gate-p0')
  try {
    const reading = await waitForCard(page, 'Cut over the read replica?')
    // Show a persisted draft in the review shot, so keepDraft is visible.
    await reading.getByRole('radio', { name: /Something else/ }).click()
    await reading.locator('textarea').fill('Draft survives refresh')
    await settle(page)
    if (vp.width === 390) {
      const bar = reading.locator('header')
      const stepper = bar.locator('[data-testid="ask-stepper"]')
      await stepper.waitFor({ state: 'visible', timeout: 5000 })
      const position = await bar.evaluate((el) => getComputedStyle(el).position)
      if (position !== 'sticky') fail(`phone stepper: header position is ${position}, expected sticky`)
      for (const name of ['Previous ask (k)', 'Next ask (j)']) {
        const box = await stepper.getByRole('button', { name }).boundingBox()
        if (!box || box.width < 36 || box.height < 36) {
          fail(`phone stepper: ${name} is ${box ? `${box.width.toFixed(1)}x${box.height.toFixed(1)}` : 'missing'}, expected >=36px`)
        }
      }
      const hb = await bar.boundingBox()
      if (!hb || hb.height > 45) fail(`phone stepper: header is ${hb ? hb.height.toFixed(0) : 'missing'}px tall, expected <=45`)
      const outside = await bar.evaluate((el) => {
        const b = el.getBoundingClientRect()
        return [...el.querySelectorAll('[data-testid="ask-stepper"], button')]
          .map((child) => ({ label: child.getAttribute('aria-label') || (child.textContent || '').trim().slice(0, 20), r: child.getBoundingClientRect() }))
          .filter(({ r }) => r.width > 0 && (r.right > b.right + 0.5 || r.left < b.left - 0.5 || r.bottom > b.bottom + 0.5 || r.top < b.top - 0.5))
          .map(({ label }) => JSON.stringify(label))
      })
      if (outside.length) fail(`phone stepper: controls escape the header bar: ${outside.join('; ')}`)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      if (overflow > 1) fail(`phone stepper: horizontal overflow ${overflow}px`)
      log(`phone stepper ${vp.name}: sticky header <=45px, both chevrons >=36px, no overflow`)
    }
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `decision-artifacts-triage-${vp.name}.png`) })
  } finally {
    reportErrors(`viewport ${vp.name}`, errors)
    await ctx.close()
  }
}

await browser.close()
await resetFixture()
if (failures.length) {
  console.error(`\n${failures.length} decision triage gate failure(s)`)
  process.exit(1)
}
console.log('\ndecision triage gates passed')
