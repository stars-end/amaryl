/**
 * Binding gate for Home as the Unified Priority Inbox.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos, leads, gates, product scopes and session widgets only, no real
 * session, path or host.
 *
 *   node e2e/unifiedInbox.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. `#/home` and `#/needs` land on the same inbox; the four sections render
 *      in the fixed order Needs Decision, Discussions & Artifacts, Briefings,
 *      Updates; gates are one flat list in the server's order and Updates newest first;
 *   2. selecting a gate opens the existing decision card and Approve still
 *      requires the passkey confirmation (no `/api/answer` write before confirm);
 *   3. selecting an Update opens a compact receipt with its PR/session link;
 *   3b. a local selection wins over the gate route and a gate click clears it;
 *   4. an empty Needs Decision section collapses to the one-line `0 gates` pill;
 *   5. phone is list -> detail with a Back control for gates, updates, briefs
 *      and artifacts;
 *   6. a Briefing row opens the brief in the reading pane, Refresh brief posts
 *      to the per-repo refresh endpoint and the row keeps its place, and the
 *      brief drills into its repo's track scopes;
 *   7. a Discussions & Artifacts row (a session's latest widget) renders the
 *      widget protocol content full height: choices are session pick controls
 *      (pick+note sends one ordinary prompt to the owning session; Reply again
 *      re-opens for a follow-up),
 *      never gate controls, and nothing is ever written to `/api/answer`;
 *   8. zero horizontal overflow and review PNGs at 3440x1440, 1440x900, 390x844
 *      after animations have settled: inbox-home-*.png, inbox-briefing-*.png and
 *      inbox-artifact-*.png;
 *   8c. the rail's expand toggle: ~460px docked -> ~720px expanded, Esc restores the
 *      docked width without closing the rail, the choice is for the session only, and an
 *      unsent rail note survives both directions unprompted (a width change has nothing to
 *      discard; the note guard is the row switch's, and an open guard owns Esc). Only the
 *      ultrawide tier (>= 2200px) offers the toggle: the laptop tier's docked rail and the
 *      under-1600px overlay never do.
 *      Review PNGs: rail-inbox-docked/expanded-3440x1440.png, rail-inbox-1440x900.png,
 *      rail-inbox-390x844.png (the rail-inbox-shots artifact).
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { assertRailTabs } from './railTabs.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const OVERFLOW = (page) =>
  page.evaluate(() => {
    const root = document.documentElement
    return root.scrollWidth > window.innerWidth + 1
      ? `document scrollWidth ${root.scrollWidth} > ${window.innerWidth}`
      : ''
  })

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

async function openInbox(viewport, hash = '#/home') {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  await page.goto(`${BASE}/${hash}`)
  await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
  return { ctx, page, errors }
}

const reportErrors = (label, errors) => {
  for (const e of errors) fail(`${label}: ${e}`)
}

// ---- 1. Same inbox on #/home and #/needs, sections and row order ----------------
{
  const { ctx, page, errors } = await openInbox({ width: 1440, height: 900 }, '#/home')
  try {
    const shell = page.locator('[data-testid="unified-inbox"]')
    if ((await shell.getAttribute('data-list')) !== 'true' || (await shell.getAttribute('data-detail')) !== 'true') {
      fail('desktop: expected a two-pane list + reading pane')
    } else {
      log('desktop: list and reading pane render side by side')
    }
    const SECTION_ORDER = ['decisions', 'discussions', 'briefings', 'updates']
    const sectionSelector = SECTION_ORDER.map((id) => `[data-testid="inbox-section-${id}"]`).join(', ')
    const sections = await page
      .locator(sectionSelector)
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-section')))
    if (JSON.stringify(sections) !== JSON.stringify(SECTION_ORDER)) {
      fail(`sections: expected Needs Decision, Discussions & Artifacts, Briefings, Updates; got ${JSON.stringify(sections)}`)
    } else {
      log('sections: Needs Decision, Discussions & Artifacts, Briefings, Updates in that order')
    }
    const headings = await page
      .locator(SECTION_ORDER.map((id) => `[data-testid="inbox-section-${id}"] h2`).join(', '))
      .evaluateAll((els) => els.map((el) => (el.textContent || '').trim()))
    for (const label of ['Needs Decision', 'Discussions & Artifacts', 'Briefings', 'Updates']) {
      if (!headings.includes(label)) fail(`sections: heading ${JSON.stringify(label)} missing from ${JSON.stringify(headings)}`)
    }
    if (headings.length === 4) log('sections: the four headings read Needs Decision, Discussions & Artifacts, Briefings, Updates')
    // v1.1: one flat list in the server's (effective_priority, repo_rank, created_at) order.
    // The P0 regular ask leads although the Red Zone P2 ask has waited longest: risk is a badge,
    // never a rank. The withdrawn gate is not among the live rows (section 9 covers its strip).
    const gateIds = await page.locator('[data-testid="inbox-section-decisions"] [data-testid="inbox-row"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-id')))
    if (JSON.stringify(gateIds) !== JSON.stringify(['fx-gate-p0', 'fx-gate-other', 'fx-gate-red'])) {
      fail(`order: gates are ${JSON.stringify(gateIds)}, expected the flat P0, P1, P2 order`)
    } else {
      log('order: gates are one flat list, P0 regular ask first and the Red Zone P2 ask last')
    }
    const selectedId = await page.locator('[data-testid="inbox-row"][data-selected="true"]').first().getAttribute('data-id')
    if (selectedId !== 'fx-gate-p0') fail(`selection: default gate is ${JSON.stringify(selectedId)}, expected fx-gate-p0`)
    else log('selection: first gate of the flat list is selected by default')
    if (!(await page.locator('[data-testid="inbox-reading-pane"]').innerText()).includes('Cut over the read replica?')) {
      fail('reading pane: default decision card does not show the selected gate headline')
    } else {
      log('reading pane: gate renders the decision card')
    }

    const updateIds = await page.locator('[data-testid="inbox-section-updates"] [data-testid="inbox-update-row"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-id')))
    if (!updateIds.includes('shipped:fx-shipped-1')) {
      fail(`updates: shipped PR update missing from ${JSON.stringify(updateIds.slice(0, 8))}`)
    } else {
      log('updates: merged/shipped fixture update is listed')
    }

    await page.goto(`${BASE}/#/needs`)
    await page.locator('[data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 10000 })
    await settle(page)
    const needsGateIds = await page.locator('[data-testid="inbox-section-decisions"] [data-testid="inbox-row"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-id')))
    const needsSelected = await page.locator('[data-testid="inbox-row"][data-selected="true"]').first().getAttribute('data-id')
    if (JSON.stringify(needsGateIds) !== JSON.stringify(gateIds) || needsSelected !== 'fx-gate-p0') {
      fail(`#/needs: same inbox differs from #/home (gates=${JSON.stringify(needsGateIds)}, selected=${needsSelected})`)
    } else {
      log('#/home and #/needs land on the same inbox')
    }
  } finally {
    reportErrors('desktop', errors)
    await ctx.close()
  }
}

// ---- 2. Gate selection + passkey confirmation requirement -------------------------
{
  const { ctx, page, errors } = await openInbox({ width: 1440, height: 900 }, '#/home')
  let answerWrites = 0
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/answer')) answerWrites += 1
  })
  try {
    await page.locator('[data-testid="inbox-row"][data-id="fx-gate-other"] button').click()
    await page.waitForFunction(() => window.location.hash.includes('#/needs/fx-gate-other'), null, { timeout: 5000 })
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="inbox-reading-pane"]')?.textContent || '').includes('Rename the feature flag?'),
      null,
      { timeout: 5000 },
    )
    const selected = await page.locator('[data-testid="inbox-row"][data-selected="true"]').first().getAttribute('data-id')
    if (selected !== 'fx-gate-other') fail(`gate selection: selected row is ${selected}, expected fx-gate-other`)
    else log('gate selection: clicking a row opens its decision card in the reading pane')

    // The passkey gate is opened on purpose: the flat list's default selection is the top
    // ranked ask (a regular question needs no passkey), so this must not depend on list order.
    await page.goto(`${BASE}/#/needs/fx-gate-red`)
    await page.locator('[data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 10000 })
    await settle(page)
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="inbox-reading-pane"]')?.textContent || '').includes('Ship the retry patch behind a flag?'),
      null,
      { timeout: 5000 },
    )
    const approve = page.locator('[data-testid="inbox-reading-pane"] [data-testid="ask-approve"]')
    await approve.waitFor({ state: 'visible', timeout: 5000 })
    if (await approve.isDisabled()) fail('passkey: approve was disabled on the consequential gate')
    await approve.click()
    const dialog = page.locator('[data-slot="dialog-content"]')
    await dialog.waitFor({ state: 'visible', timeout: 5000 })
    const dialogText = await dialog.innerText()
    if (!dialogText.includes('Confirm Red Zone decision') || !dialogText.includes('Confirm with passkey')) {
      fail(`passkey: confirmation dialog missing passkey copy: ${JSON.stringify(dialogText.slice(0, 220))}`)
    } else {
      log('passkey: Approve opens the confirmation dialog labelled Confirm with passkey')
    }
    await page.waitForTimeout(150)
    if (answerWrites !== 0) fail(`passkey: ${answerWrites} /api/answer write(s) happened before confirmation`)
    else log('passkey: no answer is written before the passkey confirmation')
    await dialog.getByRole('button', { name: 'Go back' }).click()
    await dialog.waitFor({ state: 'detached', timeout: 5000 })
  } finally {
    reportErrors('passkey', errors)
    await ctx.close()
  }
}

// ---- 3. Update receipt with compact link ------------------------------------------
{
  const { ctx, page, errors } = await openInbox({ width: 1440, height: 900 }, '#/home')
  try {
    const row = page.locator('[data-testid="inbox-update-row"][data-id="shipped:fx-shipped-1"]')
    await row.scrollIntoViewIfNeeded()
    await row.locator('button').click()
    const receipt = page.locator('[data-testid="update-receipt"]')
    await receipt.waitFor({ state: 'visible', timeout: 5000 })
    const text = await receipt.innerText()
    if (!text.includes('Retry fixture sync') || !text.includes('Merged / shipped')) {
      fail(`update receipt: missing shipped PR copy: ${JSON.stringify(text.slice(0, 220))}`)
    } else {
      log('update receipt: selected update renders a compact receipt')
    }
    const jump = receipt.locator('[data-testid="update-jump"]')
    const kind = await jump.getAttribute('data-jump-kind')
    const target = await jump.getAttribute('data-jump-target')
    if (kind !== 'detail' || target !== 'fx-shipped-1' || !(await jump.innerText()).includes('Open PR / bead')) {
      fail(`update receipt: PR link is kind=${kind} target=${target} text=${await jump.innerText()}`)
    } else {
      log('update receipt: PR/bead link points at the shipped issue')
    }
    if ((await receipt.locator('[data-testid="ask-approve"]').count()) !== 0) {
      fail('update receipt: an update must not render gate approval controls')
    } else {
      log('update receipt: no gate approval controls for an update')
    }
  } finally {
    reportErrors('update', errors)
    await ctx.close()
  }
}

// ---- 3b. Gate -> update -> same gate selection precedence --------------------------
{
  const { ctx, page, errors } = await openInbox({ width: 1440, height: 900 }, '#/home')
  try {
    const gate = page.locator('[data-testid="inbox-row"][data-id="fx-gate-other"] button')
    const update = page.locator('[data-testid="inbox-update-row"][data-id="shipped:fx-shipped-1"] button')
    const reading = page.locator('[data-testid="inbox-reading-pane"]')

    await gate.click()
    await page.waitForFunction(() => window.location.hash.includes('#/needs/fx-gate-other'), null, { timeout: 5000 })
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="inbox-reading-pane"]')?.textContent || '').includes('Rename the feature flag?'),
      null,
      { timeout: 5000 },
    )

    await update.scrollIntoViewIfNeeded()
    await update.click()
    const receipt = page.locator('[data-testid="update-receipt"]')
    await receipt.waitFor({ state: 'visible', timeout: 5000 })
    if (!(await update.locator('..').getAttribute('data-selected'))?.includes('true')) {
      fail('selection precedence: update row did not become selected after clicking it from a gate route')
    } else if (!(await reading.innerText()).includes('Retry fixture sync')) {
      fail('selection precedence: reading pane stayed on the gate after clicking an update')
    } else {
      log('selection precedence: clicking an update from a gate route opens the update receipt')
    }

    await gate.click()
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="inbox-reading-pane"]')?.textContent || '').includes('Rename the feature flag?'),
      null,
      { timeout: 5000 },
    )
    if ((await page.locator('[data-testid="update-receipt"]').count()) !== 0) {
      fail('selection precedence: update receipt stayed after re-clicking the same gate')
    } else {
      log('selection precedence: re-clicking the same gate returns to the decision card')
    }

    await page.goto(`${BASE}/#/needs/fx-gate-other`)
    await page.locator('[data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 10000 })
    await settle(page)
    if (!(await reading.innerText()).includes('Rename the feature flag?')) {
      fail('deep link: #/needs/fx-gate-other did not open the gate decision card')
    } else {
      log('deep link: #/needs/fx-gate-other opens the gate decision card')
    }
    const deepUpdate = page.locator('[data-testid="inbox-update-row"][data-id="shipped:fx-shipped-1"] button')
    await deepUpdate.scrollIntoViewIfNeeded()
    await deepUpdate.click()
    await page.locator('[data-testid="update-receipt"]').waitFor({ state: 'visible', timeout: 5000 })
    if (!(await reading.innerText()).includes('Retry fixture sync')) {
      fail('deep link: clicking an update from #/needs/<id> did not open the update receipt')
    } else {
      log('deep link: clicking an update from #/needs/<id> opens the update receipt')
    }
  } finally {
    reportErrors('selection-precedence', errors)
    await ctx.close()
  }
}

// ---- 4. Empty gates collapse to the one-line 0 gates pill --------------------------
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  await page.route('**/api/queue', async (route) => {
    const res = await route.fetch()
    const body = await res.json()
    await route.fulfill({ response: res, json: { ...body, items: [], counts: {}, alerts: [] } })
  })
  try {
    await page.goto(`${BASE}/#/home`)
    await page.locator('[data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const pill = page.locator('[data-testid="inbox-gates-pill"]')
    await pill.waitFor({ state: 'visible', timeout: 5000 })
    const text = (await pill.innerText()).trim()
    if (text !== '0 gates') fail(`empty gates: pill reads ${JSON.stringify(text)}, expected "0 gates"`)
    else log('empty gates: Needs Decision collapses to the one-line "0 gates" pill')
    if ((await page.locator('[data-testid="inbox-section-decisions"] [data-testid="inbox-row"]').count()) !== 0) {
      fail('empty gates: gate rows still rendered without open gates')
    }
    const updateCount = await page.locator('[data-testid="inbox-section-updates"] [data-testid="inbox-update-row"]').count()
    if (updateCount === 0) fail('empty gates: Updates disappeared when gates were empty')
    else log('empty gates: Updates remain visible beside the pill')
    // No gates: the default selection follows the section order. A session artifact is the
    // next thing worth a look, before a brief and before the feed.
    if ((await page.locator('[data-testid="artifact-pane"]').count()) !== 1) {
      fail('empty gates: reading pane should fall back to the session artifact')
    } else {
      log('empty gates: reading pane falls back to the session artifact (next section)')
    }
    const emptySelected = await page.locator('[data-testid="inbox-artifact-row"][data-selected="true"]').count()
    if (emptySelected !== 1) fail('empty gates: the artifact row is not marked selected')
    else log('empty gates: the artifact row is marked selected in the list')
  } finally {
    reportErrors('empty-gates', errors)
    await ctx.close()
  }
}

// ---- 5. Phone list -> detail with Back ---------------------------------------------
{
  const { ctx, page, errors } = await openInbox({ width: 390, height: 844 }, '#/home')
  try {
    const shell = page.locator('[data-testid="unified-inbox"]')
    if ((await shell.getAttribute('data-list')) !== 'true' || (await shell.getAttribute('data-detail')) !== 'false') {
      fail(`phone list: expected list only, got data-list=${await shell.getAttribute('data-list')} data-detail=${await shell.getAttribute('data-detail')}`)
    }
    if ((await page.locator('[data-testid="inbox-reading-pane"]').count()) !== 0) {
      fail('phone list: reading pane should not render before a row is chosen')
    } else {
      log('phone: opens on the full list')
    }

    await page.locator('[data-testid="inbox-row"][data-id="fx-gate-other"] button').click()
    await page.waitForFunction(() => window.location.hash.includes('#/needs/fx-gate-other'), null, { timeout: 5000 })
    await page.locator('[data-testid="inbox-reading-pane"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await shell.getAttribute('data-list')) !== 'false') fail('phone gate detail: list stayed visible')
    const readingText = await page.locator('[data-testid="inbox-reading-pane"]').innerText()
    if (!readingText.includes('Rename the feature flag?')) fail('phone gate detail: gate card did not render')
    else log('phone: selecting a gate opens the full-screen decision card')
    const discuss = page.locator('[data-testid="ask-discuss"]')
    if ((await discuss.count()) > 0) {
      const box = await discuss.boundingBox()
      const overflow = await discuss.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
      if (box && box.x + box.width > 390.5) fail(`phone discuss action: right edge ${box.x + box.width} clipped beyond 390px`)
      else if (overflow) fail('phone discuss action: button content overflows its own border')
      else log('phone: Discuss with agy action stays inside its border at 390px')
    }
    const back = page.locator('[data-testid="inbox-reading-pane"] header button').first()
    await back.click()
    await page.locator('[data-testid="inbox-list"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.locator('[data-testid="inbox-reading-pane"]').count()) !== 0) {
      fail('phone gate back: reading pane stayed after Back')
    } else if ((await shell.getAttribute('data-list')) !== 'true') {
      fail('phone gate back: list did not return after Back')
    } else {
      log('phone: the gate Back control returns to the list')
    }

    const row = page.locator('[data-testid="inbox-update-row"][data-id="shipped:fx-shipped-1"]')
    await row.scrollIntoViewIfNeeded()
    await row.locator('button').click()
    const receipt = page.locator('[data-testid="update-receipt"]')
    await receipt.waitFor({ state: 'visible', timeout: 5000 })
    const updateBack = receipt.locator('[data-testid="inbox-back"]')
    await updateBack.waitFor({ state: 'visible', timeout: 5000 })
    if ((await updateBack.innerText()).trim() !== 'Back') fail(`phone update Back: label is ${JSON.stringify(await updateBack.innerText())}`)
    if ((await shell.getAttribute('data-list')) !== 'false') fail('phone update detail: list stayed visible')
    await updateBack.click()
    await page.locator('[data-testid="inbox-list"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.locator('[data-testid="update-receipt"]').count()) !== 0) fail('phone update back: receipt stayed after Back')
    else log('phone: selecting and backing out of an update returns to the list')

    // Brief: list -> brief in the reading pane -> Back to the list.
    const briefRow = page.locator('[data-testid="inbox-brief-row"][data-repo="acme/widgets"]')
    await briefRow.scrollIntoViewIfNeeded()
    await briefRow.locator('button').first().click()
    const briefPane = page.locator('[data-testid="brief-pane"][data-repo="acme/widgets"]')
    await briefPane.waitFor({ state: 'visible', timeout: 5000 })
    if ((await shell.getAttribute('data-list')) !== 'false') fail('phone brief detail: list stayed visible')
    if ((await briefPane.innerText()).includes('Synthetic headline for Widgets')) log('phone: selecting a brief opens it full screen')
    else fail('phone brief detail: brief content missing')
    await settle(page)
    const briefPhoneOverflow = await OVERFLOW(page)
    if (briefPhoneOverflow) fail(`phone brief detail: horizontal overflow (${briefPhoneOverflow})`)
    else log('phone brief detail: no horizontal overflow at 390px')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'inbox-briefing-390x844.png') })
    const briefBack = briefPane.locator('[data-testid="inbox-back"]')
    await briefBack.click()
    await page.locator('[data-testid="inbox-list"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.locator('[data-testid="brief-pane"]').count()) !== 0) fail('phone brief back: pane stayed after Back')
    else log('phone: the brief Back control returns to the list')

    // Artifact: list -> widgets full screen -> Back to the list.
    const artifactRow = page.locator('[data-testid="inbox-artifact-row"]')
    await artifactRow.scrollIntoViewIfNeeded()
    await artifactRow.locator('button').click()
    const artifactPane = page.locator('[data-testid="artifact-pane"]')
    await artifactPane.waitFor({ state: 'visible', timeout: 5000 })
    await artifactPane.locator('[data-testid="widget-compare"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await shell.getAttribute('data-list')) !== 'false') fail('phone artifact detail: list stayed visible')
    else log('phone: selecting an artifact opens its widgets full screen')
    await settle(page)
    const artifactPhoneOverflow = await OVERFLOW(page)
    if (artifactPhoneOverflow) fail(`phone artifact detail: horizontal overflow (${artifactPhoneOverflow})`)
    else log('phone artifact detail: no horizontal overflow at 390px')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'inbox-artifact-390x844.png') })
    if ((await artifactPane.locator('[data-testid="ask-approve"]').count()) !== 0) fail('phone artifact detail: widget rendered gate controls')
    await artifactPane.locator('[data-testid="inbox-back"]').click()
    await page.locator('[data-testid="inbox-list"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.locator('[data-testid="artifact-pane"]').count()) !== 0) fail('phone artifact back: pane stayed after Back')
    else log('phone: the artifact Back control returns to the list')

    await page.locator('[data-testid="inbox-row"][data-id="fx-gate-other"] button').click()
    await page.waitForFunction(() => window.location.hash.includes('#/needs/fx-gate-other'), null, { timeout: 5000 })
    await page.locator('[data-testid="inbox-reading-pane"]').waitFor({ state: 'visible', timeout: 5000 })
    if (!(await page.locator('[data-testid="inbox-reading-pane"]').innerText()).includes('Rename the feature flag?')) {
      fail('phone re-click gate: same gate did not return to the decision card after viewing an update')
    } else {
      log('phone: re-clicking the same gate after an update returns to the decision card')
    }
    await page.locator('[data-testid="inbox-reading-pane"] header button').first().click()
    await page.locator('[data-testid="inbox-list"]').waitFor({ state: 'visible', timeout: 5000 })

    await page.goto(`${BASE}/#/needs/fx-gate-other`)
    await page.locator('[data-testid="inbox-reading-pane"]').waitFor({ state: 'visible', timeout: 10000 })
    if (!(await page.locator('[data-testid="inbox-reading-pane"]').innerText()).includes('Rename the feature flag?')) {
      fail('phone deep link: #/needs/fx-gate-other did not open the gate decision card')
    } else {
      log('phone deep link: #/needs/fx-gate-other opens the gate decision card')
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    await settle(page)
    const deepUpdate = page.locator('[data-testid="inbox-update-row"][data-id="shipped:fx-shipped-1"] button')
    await deepUpdate.scrollIntoViewIfNeeded()
    await deepUpdate.click()
    await page.locator('[data-testid="update-receipt"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.setViewportSize({ width: 390, height: 844 })
    await settle(page)
    if ((await page.locator('[data-testid="update-receipt"]').count()) !== 1) {
      fail('phone deep link: update selected from #/needs/<id> disappeared at phone width')
    } else {
      log('phone deep link: update selected from #/needs/<id> stays open at phone width')
    }
    await page.locator('[data-testid="inbox-back"]').click()
    await page.locator('[data-testid="inbox-list"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.evaluate(() => window.location.hash)).includes('#/needs')) {
      fail(`phone update back: deep-linked gate route should return Home, hash=${await page.evaluate(() => window.location.hash)}`)
    } else {
      log('phone update back: deep-linked gate route returns Home list')
    }

    await page.goto(`${BASE}/#/needs`)
    await page.locator('[data-testid="inbox-list"]').waitFor({ state: 'visible', timeout: 10000 })
    const needsShell = page.locator('[data-testid="unified-inbox"]')
    if ((await needsShell.getAttribute('data-detail')) !== 'false') fail('phone #/needs: should open on the list')
    else log('phone: #/needs opens on the same list')
  } finally {
    reportErrors('phone', errors)
    await ctx.close()
  }
}

// ---- 6. Briefing row -> brief in the reading pane, Refresh brief, drill-in ----------
{
  const { ctx, page, errors } = await openInbox({ width: 1440, height: 900 }, '#/home')
  // The repo is one encoded path segment (`acme%2Fwidgets`); compare decoded paths.
  const refreshPath = (url) => {
    const decoded = decodeURIComponent(new URL(url).pathname)
    return /^\/api\/scopes\/.+\/refresh$/.test(decoded) ? decoded : null
  }
  const refreshPosts = []
  page.on('request', (req) => {
    if (req.method() !== 'POST') return
    const path = refreshPath(req.url())
    if (path) refreshPosts.push(path)
  })
  try {
    const briefRows = page.locator('[data-testid="inbox-brief-row"]')
    await briefRows.first().waitFor({ state: 'visible', timeout: 8000 })
    const repos = await briefRows.evaluateAll((els) => els.map((el) => el.getAttribute('data-repo')))
    if (JSON.stringify(repos) !== JSON.stringify(['acme/widgets', 'orchid-bay/ledger'])) {
      fail(`briefings: expected one row per repo in product order, got ${JSON.stringify(repos)}`)
    } else {
      log('briefings: one row per repo, in product order')
    }
    // The default selection is still the first gate: a brief is never auto-selected over an open gate.
    if ((await page.locator('[data-testid="inbox-row"][data-selected="true"]').count()) !== 1) {
      fail('briefings: adding brief rows changed the default gate selection')
    }

    // Refresh brief on the row posts to the per-repo endpoint and the row keeps its place.
    const firstRow = page.locator('[data-testid="inbox-brief-row"][data-repo="acme/widgets"]')
    const refreshed = page.waitForResponse((r) => r.request().method() === 'POST' && refreshPath(r.url()) === '/api/scopes/acme/widgets/refresh')
    await firstRow.locator('[data-testid="brief-row-refresh"]').click()
    await refreshed
    // The row shows the refreshing state, then settles once the scopes reload.
    await firstRow.locator('[data-testid="brief-row-refresh"][disabled]').waitFor({ state: 'attached', timeout: 2000 }).catch(() => {})
    await page.waitForFunction(
      () => document.querySelector('[data-testid="inbox-brief-row"][data-repo="acme/widgets"] [data-testid="brief-row-refresh"]')?.hasAttribute('disabled') === false,
      null,
      { timeout: 8000 },
    )
    if (refreshPosts[0] !== '/api/scopes/acme/widgets/refresh') fail(`brief refresh: expected POST /api/scopes/acme/widgets/refresh, got ${JSON.stringify(refreshPosts)}`)
    else log('brief refresh: the row button posts to /api/scopes/<repo>/refresh')
    if ((await page.locator('[data-testid="inbox-brief-row"]').count()) !== 2) fail('brief refresh: the brief row lost its place in the list')
    else log('brief refresh: the row keeps its place in the list')

    // A failed refresh is said on the row where it was asked, not only in the pane. Fail the ledger's
    // refresh once, then let the retry through.
    const ledgerRow = page.locator('[data-testid="inbox-brief-row"][data-repo="orchid-bay/ledger"]')
    const ledgerRefresh = ledgerRow.locator('[data-testid="brief-row-refresh"]')
    if ((await ledgerRefresh.getAttribute('data-refresh-error')) !== null) fail('brief refresh error: the row shows an error before any refresh failed')
    await page.route('**/api/scopes/orchid-bay%2Fledger/refresh', (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'fixture: brief source unavailable' }) }),
    )
    // The injected 500 is the point of this gate, so the one console line the browser logs for it is
    // expected. Ignore exactly that, only while the route is in place; every other error still fails.
    const injectedFailure = (m) =>
      m.type() === 'error' && m.text().includes('Failed to load resource') && m.location().url.includes('/orchid-bay%2Fledger/refresh')
    const errorsBefore = errors.length
    const consoleTap = (m) => {
      if (injectedFailure(m)) errors.pop() // openInbox's own console listener just pushed this line
    }
    page.on('console', consoleTap)
    await ledgerRefresh.click()
    await ledgerRow.locator('[data-testid="brief-row-refresh"][data-refresh-error="true"]').waitFor({ state: 'attached', timeout: 8000 })
    page.off('console', consoleTap)
    const failedButton = await ledgerRefresh.evaluate((el) => ({
      text: el.textContent.replace(/\s+/g, ' ').trim(),
      title: el.getAttribute('title'),
      label: el.getAttribute('aria-label'),
      disabled: el.hasAttribute('disabled'),
    }))
    if (failedButton.disabled) fail('brief refresh error: the failed button stayed disabled, so the user cannot retry')
    if (!failedButton.text.includes('Couldn’t refresh')) fail(`brief refresh error: the row does not say it failed: ${JSON.stringify(failedButton)}`)
    if (!failedButton.title?.includes('fixture: brief source unavailable')) fail(`brief refresh error: the reason is not on the row: ${JSON.stringify(failedButton)}`)
    else log('brief refresh error: a failed refresh is said on its row, with the reason, and the button can be retried')
    // Nothing else was logged while the request failed: only the expected line was let through.
    if (errors.length !== errorsBefore) fail(`brief refresh error: unexpected errors during the failed refresh: ${JSON.stringify(errors.slice(errorsBefore))}`)
    await page.unroute('**/api/scopes/orchid-bay%2Fledger/refresh')
    const retried = page.waitForResponse((r) => r.request().method() === 'POST' && refreshPath(r.url()) === '/api/scopes/orchid-bay/ledger/refresh')
    await ledgerRefresh.click()
    await retried
    await ledgerRow.locator('[data-testid="brief-row-refresh"][data-refresh-error="true"]').waitFor({ state: 'detached', timeout: 8000 })
    const clearedButton = await ledgerRefresh.evaluate((el) => ({ text: el.textContent.replace(/\s+/g, ' ').trim(), title: el.getAttribute('title') }))
    if (clearedButton.title !== null || !clearedButton.text.includes('Refresh brief')) fail(`brief refresh error: the error outlived a successful retry: ${JSON.stringify(clearedButton)}`)
    else log('brief refresh error: a successful retry clears it')

    // Selecting the row opens the brief in the reading pane.
    await firstRow.locator('button').first().click()
    const pane = page.locator('[data-testid="brief-pane"][data-repo="acme/widgets"]')
    await pane.waitFor({ state: 'visible', timeout: 5000 })
    const text = await pane.innerText()
    if (!text.includes('Synthetic headline for Widgets') || !text.includes('Brief ·')) {
      fail(`brief pane: missing brief content: ${JSON.stringify(text.slice(0, 240))}`)
    } else {
      log('brief pane: headline and Brief · <time> clock render in the reading pane')
    }
    const refreshInPane = pane.locator('[data-testid="brief-refresh"]')
    if ((await refreshInPane.count()) !== 1 || !(await refreshInPane.innerText()).includes('Refresh brief')) {
      fail('brief pane: Refresh brief button missing from the pane')
    } else {
      log('brief pane: Refresh brief is available in the pane')
    }
    // Pane Refresh brief also posts to the endpoint, and the pane settles again.
    const paneRefreshed = page.waitForResponse((r) => r.request().method() === 'POST' && refreshPath(r.url()) === '/api/scopes/acme/widgets/refresh')
    await refreshInPane.click()
    await paneRefreshed
    await page.waitForFunction(() => document.querySelector('[data-testid="brief-refresh"]')?.hasAttribute('disabled') === false, null, { timeout: 8000 })
    if (refreshPosts.length < 2) fail(`brief refresh: pane button did not post (posts=${JSON.stringify(refreshPosts)})`)
    else log('brief refresh: the pane button posts to the same per-repo endpoint')
    if ((await page.locator('[data-testid="inbox-reading-pane"] [data-testid="ask-approve"]').count()) !== 0) {
      fail('brief pane: a brief must not render gate approval controls')
    }

    // Drill-in: each track links into the Issues view scoped to that track's own issues.
    const trackHrefs = await pane.locator('[data-testid="brief-track"]').evaluateAll((els) => els.map((el) => [el.getAttribute('data-track-id'), el.getAttribute('href')]))
    const expectedTracks = [
      ['search-ranking', '#/issues?track=acme%2Fwidgets%3Asearch-ranking'],
      ['sync-retry', '#/issues?track=acme%2Fwidgets%3Async-retry'],
      ['flag-cleanup', '#/issues?track=acme%2Fwidgets%3Aflag-cleanup'],
    ]
    if (JSON.stringify(trackHrefs) !== JSON.stringify(expectedTracks)) {
      fail(`brief drill-in: track links are ${JSON.stringify(trackHrefs)}`)
    }
    // The link must land somewhere real: click it and read what renders, never trust the href alone.
    const trackLink = pane.locator('[data-testid="brief-track"][data-track-id="search-ranking"]')
    await trackLink.click()
    await page.waitForFunction(() => window.location.hash.startsWith('#/issues?track='), null, { timeout: 5000 })
    const issuesView = page.locator('[data-route="issues"]')
    await issuesView.waitFor({ state: 'visible', timeout: 5000 })
    const scope = page.locator('[data-testid="issues-scope"]')
    await scope.waitFor({ state: 'visible', timeout: 5000 })
    const scopeText = (await scope.innerText()).replace(/\s+/g, ' ').trim()
    if (!scopeText.includes('Search ranking')) fail(`brief drill-in: the Issues scope does not name the track: ${JSON.stringify(scopeText)}`)
    else log('brief drill-in: clicking a track opens Issues scoped to it, named on the chip')
    const listedIds = await page
      .locator('[data-route="issues"] [data-issue-row]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-issue-id')))
    const boardIds = await page.evaluate(async () => {
      const res = await fetch('/api/board')
      return (await res.json()).all_issues.map((i) => i.id)
    })
    if (boardIds.length < 2) fail(`brief drill-in: the fixture board needs several issues to prove a scope, has ${boardIds.length}`)
    if (JSON.stringify(listedIds) !== JSON.stringify(['fx-201'])) {
      fail(`brief drill-in: expected only the track's own issue in the list, got ${JSON.stringify(listedIds)}`)
    } else {
      log('brief drill-in: the destination lists exactly the track\'s own issues')
    }
    // Leaving the scope returns to every issue on the board.
    await scope.getByRole('button', { name: 'Show every issue' }).click()
    await page.waitForFunction(() => !window.location.hash.includes('track='), null, { timeout: 5000 })
    if ((await page.locator('[data-testid="issues-scope"]').count()) !== 0) fail('brief drill-in: the scope chip stayed after clearing it')
    const everyIds = await page
      .locator('[data-route="issues"] [data-issue-row]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-issue-id')))
    if (JSON.stringify([...everyIds].sort()) !== JSON.stringify([...boardIds].sort())) {
      fail(`brief drill-in: clearing the scope did not return every issue: ${JSON.stringify(everyIds)}`)
    } else {
      log('brief drill-in: clearing the scope returns every issue on the board')
    }
    if ((await page.locator('[data-testid="inbox-reading-pane"] [data-testid="ask-approve"]').count()) !== 0) {
      fail('brief pane: a brief must not render gate approval controls')
    }
    // No gate was written at any point.
    if (refreshPosts.some((p) => p.includes('/answer'))) fail('brief refresh: a refresh must never write to /api/answer')
  } finally {
    reportErrors('briefing', errors)
    await ctx.close()
  }
}

// ---- 7. Discussions & Artifacts: widget content, choices send a prompt --------------
{
  const { ctx, page, errors } = await openInbox({ width: 1440, height: 900 }, '#/home')
  let answerWrites = 0
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/answer')) answerWrites += 1
  })
  try {
    const artifactRows = page.locator('[data-testid="inbox-artifact-row"]')
    await artifactRows.first().waitFor({ state: 'visible', timeout: 8000 })
    const rows = await artifactRows.evaluateAll((els) => els.map((el) => [el.getAttribute('data-harness'), el.getAttribute('data-key')]))
    if (rows.length !== 1 || rows[0][0] !== 'opencode' || !rows[0][1].includes('lumen-park:oc')) {
      fail(`artifacts: expected the lumen-park OpenCode lead's latest widget only, got ${JSON.stringify(rows)}`)
    } else {
      log('artifacts: one row for the session whose latest message carries a widget')
    }
    const row = artifactRows.first()
    const rowText = await row.innerText()
    if (!rowText.includes('Cut over the read replica?') || !rowText.includes('lumen-park')) {
      fail(`artifact row: title/repo missing: ${JSON.stringify(rowText)}`)
    } else {
      log('artifact row: titled by the widget, tagged with its repo')
    }
    // A filled repo-hue dot, and only one mark in the row. The dot borrows .sb-harness for its
    // shape, whose faint fill and 1px line would win the cascade and leave it hollow; it must paint
    // the repo ink exactly, with no border and no ring.
    const dot = row.locator('.sb-repo__swatch.inbox-repo-dot')
    if ((await dot.count()) !== 1) {
      fail(`artifact row: expected one repo-hue dot, found ${await dot.count()}`)
    } else {
      const paint = await dot.evaluate((el) => {
        const cs = getComputedStyle(el)
        // Resolve the repo ink in the dot's own context (it is the variable's carrier), by
        // painting it as `color` for a moment and reading the computed value back.
        const prevColor = el.style.color
        el.style.color = 'var(--repo-ink)'
        const ink = getComputedStyle(el).color
        el.style.color = prevColor
        return {
          bg: cs.backgroundColor,
          ink,
          borderWidths: [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth],
          shadow: cs.boxShadow,
          hue: cs.getPropertyValue('--repo-h').trim(),
        }
      })
      if (paint.bg !== paint.ink || paint.bg === 'rgba(0, 0, 0, 0)') {
        fail(`artifact row: dot does not paint the repo ink (bg=${paint.bg}, ink=${paint.ink}, hue=${paint.hue})`)
      } else if (paint.borderWidths.some((w) => w !== '0px') || paint.shadow !== 'none') {
        fail(`artifact row: dot is not borderless (borders=${JSON.stringify(paint.borderWidths)}, shadow=${paint.shadow})`)
      } else {
        log(`artifact row: solid repo-ink dot, no border, no ring (hue ${paint.hue}, ${paint.bg})`)
      }
      // Exactly one mark in the row: no second hollow square in the subline. A mark is any element
      // inside the row's button that paints a visible border or its own background (text spans and
      // the dot's layout box paint neither). Counted inside the button, so the row frame is not a mark.
      const marks = await row.evaluate((el) => {
        const scope = el.querySelector('button') ?? el
        let n = 0
        for (const node of scope.querySelectorAll('*')) {
          if (node.classList.contains('sb-harness')) {
            n += 1
            continue
          }
          const cs = getComputedStyle(node)
          const transparent = (c) => c === 'rgba(0, 0, 0, 0)'
          const bordered = [
            [cs.borderTopWidth, cs.borderTopColor],
            [cs.borderRightWidth, cs.borderRightColor],
            [cs.borderBottomWidth, cs.borderBottomColor],
            [cs.borderLeftWidth, cs.borderLeftColor],
          ].some(([w, c]) => parseFloat(w) > 0 && !transparent(c))
          if (bordered || !transparent(cs.backgroundColor)) n += 1
        }
        return n
      })
      if (marks !== 1) fail(`artifact row: ${marks} marks in the row, expected just the dot`)
      else log('artifact row: the dot is the only mark; the subline has no second hollow square')
    }

    await row.locator('button').click()
    const pane = page.locator('[data-testid="artifact-pane"]')
    await pane.waitFor({ state: 'visible', timeout: 5000 })
    const choices = pane.locator('[data-testid="widget-choices"]')
    const compare = pane.locator('[data-testid="widget-compare"]')
    await choices.waitFor({ state: 'visible', timeout: 5000 })
    if ((await compare.count()) !== 1) fail('artifact pane: the second widget (compare) did not render')
    const choiceText = await choices.innerText()
    if (!choiceText.includes('Cut over to the replica') || !choiceText.includes('Wait for primary')) fail(`artifact pane: choices content missing: ${JSON.stringify(choiceText)}`)
    else log('artifact pane: the choices widget renders its prompt and options')
    const compareText = await compare.innerText()
    if (!compareText.includes('p95 query') || !compareText.includes('410000') || !compareText.includes('unchanged')) fail(`artifact pane: compare content missing: ${JSON.stringify(compareText)}`)
    else log('artifact pane: the compare widget renders both columns and null cells')

    // A choices widget is a session widget, not a gate: its options are pick controls,
    // a pick+note sends one ordinary prompt to the owning session, and Reply again
    // re-opens the choices for a follow-up without sending anything.
    if ((await pane.locator('[data-testid="ask-approve"]').count()) !== 0) fail('artifact pane: a widget rendered gate approval controls')
    const choiceButtons = choices.locator('[data-testid="widget-choice-option"]')
    if ((await choiceButtons.count()) !== 2) {
      fail(`artifact pane: choices rendered ${await choiceButtons.count()} pick controls, expected 2`)
    } else {
      log('artifact pane: choices render one pick control per option')
    }
    const noteBox = choices.locator('[data-testid="widget-choice-note"]')
    if ((await noteBox.count()) !== 1) fail('artifact pane: choices are missing the optional note box')
    else {
      // The prompt POST is signed like the session pane's own prompt; the fixture has no
      // signer, so demo mode stands in. The fixture also has no prompt write endpoint.
      const sentPrompts = []
      await ctx.route('**/api/auth/challenge', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
        }),
      )
      await ctx.route('**/api/opencode/sessions/ses_lumen_park/prompt', (route) => {
        const body = JSON.parse(route.request().postData() || '{}')
        sentPrompts.push(body)
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, message: { id: 'fixture-choice-sent', role: 'user', text: body.text } }),
        })
      })
      const note = 'fixture lag is fine'
      const promptPosted = page
        .waitForResponse(
          (r) => r.request().method() === 'POST' && r.url().includes('/api/opencode/sessions/ses_lumen_park/prompt'),
          { timeout: 5000 },
        )
        .catch(() => null)
      await noteBox.fill(note)
      await choiceButtons.nth(1).click()
      const answered = choices.locator('[data-testid="widget-choice-answered"]')
      await answered.waitFor({ state: 'visible', timeout: 5000 })
      const promptResponse = await promptPosted

      if (!promptResponse) {
        fail('artifact pane: the prompt request never reached the owning session')
      } else if (sentPrompts.length !== 1) {
        fail(`artifact pane: expected one prompt write, got ${sentPrompts.length}`)
      } else if (sentPrompts[0].text !== `Wait for primary: ${note}`) {
        fail(`artifact pane: prompt text was ${JSON.stringify(sentPrompts[0].text)}`)
      } else {
        log('artifact pane: pick+note sends one ordinary prompt to the owning session')
      }
      const answeredText = await answered.innerText()
      if (!answeredText.includes('Wait for primary') || !answeredText.includes(note)) {
        fail(`artifact pane: answered state missing the pick and note: ${JSON.stringify(answeredText)}`)
      } else {
        log('artifact pane: the answered state shows the pick and its note')
      }
      await choices.locator('[data-testid="widget-choice-reply"]').click()
      if ((await choiceButtons.count()) !== 2 || (await answered.count()) !== 0) {
        fail('artifact pane: Reply again did not re-open the choices')
      } else if (sentPrompts.length !== 1) {
        fail('artifact pane: Reply again sent another prompt')
      } else {
        log('artifact pane: Reply again re-opens the choices without sending another prompt')
      }
    }

    // The reading pane fills the available height.
    const box = await pane.boundingBox()
    const list = await page.locator('[data-testid="inbox-list"]').boundingBox()
    if (!box || !list || Math.abs(box.height - list.height) > 2) fail(`artifact pane: not full height (pane=${box?.height}, list=${list?.height})`)
    else log('artifact pane: renders the full height of the reading column')

    // "Open session" jumps to the owning session; no answer is written on the way.
    const open = pane.locator('[data-testid="artifact-open-session"]')
    if ((await open.count()) === 1) {
      await open.click()
      await page.waitForFunction(() => /^#\/s(\/|$)/.test(window.location.hash), null, { timeout: 5000 })
      log('artifact pane: Open session jumps to the owning session')
    }
    if (answerWrites !== 0) fail(`artifact pane: ${answerWrites} /api/answer write(s) from a widget`)
    else log('artifact pane: nothing is written to /api/answer')
  } finally {
    reportErrors('artifact', errors)
    await ctx.close()
  }
}

// ---- 8. Right rail: the unified inbox, stacked, under its Inbox | Stage | Feed strip ----
{
  const orderOf = (root) =>
    root.evaluate((el) => {
      const rowSel =
        '[data-testid="inbox-row"], [data-testid="inbox-artifact-row"], [data-testid="inbox-brief-row"], [data-testid="inbox-update-row"]'
      return {
        sections: [...el.querySelectorAll('[data-section]')].map((x) => x.getAttribute('data-section')),
        rows: [...el.querySelectorAll(rowSel)].map((x) => x.getAttribute('data-id') || x.getAttribute('data-key')),
      }
    })
  for (const [width, height] of [[3440, 1440], [1440, 900]]) {
    const { ctx, page, errors } = await openInbox({ width, height }, '#/home')
    try {
      const homeList = page.locator('.am-view [data-testid="inbox-list"]')
      await homeList.waitFor({ state: 'visible', timeout: 8000 })
      const homeOrder = await orderOf(homeList)
      if (!homeOrder.sections.length || !homeOrder.rows.length) fail(`rail-${width}: Home list is empty`)

      if (width < 1600) await page.keyboard.press('Control+i')
      const rail = page.locator('[data-testid="inbox-rail"]')
      await rail.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`rail-${width}: rail did not open`))
      if ((await rail.count()) === 0) continue
      if (width >= 1600) {
        if ((await rail.getAttribute('data-docked')) !== 'true') fail(`rail-${width}: expected the docked rail at ${width}px`)
      } else if ((await rail.getAttribute('data-overlay')) !== 'true') {
        fail(`rail-${width}: expected the overlay rail at ${width}px`)
      } else {
        log(`rail-${width}: rail opens as the ${width >= 1600 ? 'docked column' : 'overlay'}`)
      }

      // The rail's header is the Inbox | Stage | Feed strip with its Artifacts link (railTabs.mjs).
      await assertRailTabs(rail, `rail-${width}`, fail, log)

      const railList = rail.locator('[data-testid="inbox-list"]')
      await railList.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      if ((await railList.count()) === 0) {
        fail(`rail-${width}: rail does not render the unified inbox list`)
      } else {
        const railOrder = await orderOf(railList)
        if (JSON.stringify(railOrder) !== JSON.stringify(homeOrder)) {
          fail(`rail-${width}: rail order differs from Home order (rail=${JSON.stringify(railOrder)}, home=${JSON.stringify(homeOrder)})`)
        } else {
          log(`rail-${width}: rail order equals Home order`)
        }
      }

      const brief = rail.locator('[data-testid="inbox-brief-row"][data-repo="acme/widgets"]')
      if ((await brief.count()) === 0) {
        fail(`rail-${width}: brief row missing from the rail`)
      } else {
        await brief.scrollIntoViewIfNeeded()
        await brief.locator('button').first().click()
        const pane = rail.locator('[data-testid="inbox-reading-pane"]')
        await pane.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`rail-${width}: reading pane did not open below the list`))
        const briefPane = rail.locator('[data-testid="brief-pane"][data-repo="acme/widgets"]')
        await briefPane.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`rail-${width}: selected brief did not render in the reading pane`))
        if ((await brief.getAttribute('data-selected')) !== 'true') fail(`rail-${width}: selected brief row is not marked selected`)
        const listBox = await railList.boundingBox()
        const paneBox = (await pane.count()) === 1 ? await pane.boundingBox() : null
        if (!listBox || !paneBox || paneBox.y < listBox.y + listBox.height - 2) {
          fail(`rail-${width}: reading pane is not below the list (list=${JSON.stringify(listBox)}, pane=${JSON.stringify(paneBox)})`)
        } else if (Math.abs(paneBox.x - listBox.x) > 2) {
          fail(`rail-${width}: reading pane is not stacked in the list column (list.x=${listBox.x}, pane.x=${paneBox.x})`)
        } else {
          log(`rail-${width}: selecting a row opens the reading pane below the list`)
        }
      }

      // A decision row reads in place too: the card opens in the pane below the list and
      // never takes over the main view with the decision page. (Home's own list still
      // navigates there; the rail only reads.) ask-stepper is the chrome every decision
      // card renders, whatever its variant.
      {
        const urlBefore = page.url()
        const decision = rail.locator('[data-testid="inbox-section-decisions"] [data-testid="inbox-row"] button').first()
        const railCard = rail.locator('[data-testid="inbox-reading-pane"] [data-testid="ask-stepper"]')
        // The rail is inside main.am-main, so "the main view" is everything there but the rail.
        // Home's own split inbox already shows a default decision card, so compare, not count.
        const mainCards = () =>
          page
            .locator('main.am-main [data-testid="ask-stepper"]')
            .evaluateAll((els) => els.filter((el) => !el.closest('[data-testid="inbox-rail"]')).length)
        const mainCardsBefore = await mainCards()
        if ((await decision.count()) === 0) {
          fail(`rail-${width}: no decision row in the rail`)
        } else {
          await decision.scrollIntoViewIfNeeded()
          await decision.click()
          await railCard.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`rail-${width}: selecting a decision did not open its card in the reading pane`))
          // The rail is inside main.am-main, so "the main view" is everything there but the rail.
          const mainCardsAfter = await mainCards()
          if (mainCardsAfter !== mainCardsBefore) {
            fail(`rail-${width}: selecting a decision took over the main view with the decision page (${mainCardsBefore} -> ${mainCardsAfter} card(s) outside the rail)`)
          }
          if (page.url() !== urlBefore) fail(`rail-${width}: selecting a decision changed the route (${urlBefore} -> ${page.url()})`)
          if ((await railList.count()) !== 1) fail(`rail-${width}: selecting a decision replaced the rail list`)
          const listBox = await railList.boundingBox()
          const paneBox = await rail.locator('[data-testid="inbox-reading-pane"]').boundingBox()
          if (!listBox || !paneBox || paneBox.y < listBox.y + listBox.height - 2) {
            fail(`rail-${width}: decision card is not below the list (list=${JSON.stringify(listBox)}, pane=${JSON.stringify(paneBox)})`)
          } else {
            log(`rail-${width}: selecting a decision opens its card below the list without changing the route`)
          }
          // The rail keeps reading its row when the founder navigates the main view elsewhere.
          await page.evaluate(() => { window.location.hash = '#/work' })
          await page.waitForTimeout(400)
          if ((await railCard.count()) !== 1) {
            fail(`rail-${width}: the rail dropped the decision it was reading when the main view left the route`)
          } else {
            log(`rail-${width}: the rail keeps its reading selection across a route change`)
          }
          await page.evaluate(() => { window.location.hash = '#/home' })
          await page.locator('main.am-main [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        }
      }

      const overflow = await OVERFLOW(page)
      if (overflow) fail(`rail-${width}: horizontal overflow (${overflow})`)
      else log(`rail-${width}: no horizontal overflow with the rail open`)
    } finally {
      reportErrors(`rail-${width}`, errors)
      await ctx.close()
    }
  }
}

// ---- 8b. The rail's decision card is its own: detail, stepper, Back and option state ----
// The rail reads a decision in place, so its card must not lean on the main view: it loads
// its own detail, its stepper and Back move only the rail's selection, and its option and
// unsent-note guard state stay apart from the main card's.
// Only /api/detail carries the Bead description and the comments; the fixture gives the
// description to fx-gate-other alone (never the default selection), and a question asked from
// the rail card puts one comment on it. Seeing them in the rail's card is proof that gate's
// own detail was fetched, not the main view's.
{
  const RAIL = '[data-testid="inbox-rail"]'
  const RAIL_PANE = `${RAIL} [data-testid="inbox-reading-pane"]`
  const HOME_PANE = 'main.am-main > .am-stage > .am-view [data-testid="unified-inbox"] [data-testid="inbox-reading-pane"]'
  // A decision row is InboxRow: its id is the gate id.
  const railRow = (page, id) => page.locator(`${RAIL} [data-testid="inbox-list"] [data-testid="inbox-row"][data-id="${id}"] button`)
  // The card names its gate in the header, the only place the id shows at the rail's width.
  const railCardId = async (page) => {
    const txt = await page.locator(`${RAIL_PANE} header`).first().innerText().catch(() => '')
    const m = /fx-gate-[a-z0-9]+/.exec(txt)
    return m ? m[0] : ''
  }
  // `beforeGoto` installs page-layer routes before anything loads, for a test that has to hold
  // the page to a snapshot (an event stream it keeps closed, answers it freezes).
  const openRailAt = async (hash, { beforeGoto } = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 3440, height: 1440 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`) })
    if (beforeGoto) await beforeGoto(ctx)
    await page.goto(`${BASE}/${hash}`)
    const rail = page.locator(RAIL)
    await rail.waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail(`rail-card: the rail is not docked beside ${hash}`))
    await settle(page)
    return { ctx, page, errors, rail }
  }
  const chosen = (scope) => scope.locator('[role="radio"]').evaluateAll((els) => els.map((e) => e.getAttribute('aria-checked')))
  // A question posted to the fixture stays on its gate for the server's life. The comment
  // count assertions start from a known baseline, as section 9's do.
  const resetFixture = () => fetch(`${BASE}/__fixture/reset`, { method: 'POST' })

  // 1. A decision selected in the rail loads its own detail while the main view is Sessions.
  {
    await resetFixture()
    const { ctx, page, errors, rail } = await openRailAt('#/s')
    try {
      if ((await rail.getAttribute('data-docked')) !== 'true') fail('rail-card: the rail should be docked at 3440px')
      if ((await page.locator('.oc-session').count()) !== 1) fail('rail-card: Sessions is not the main view at the start')
      await railRow(page, 'fx-gate-other').click()
      const railCard = page.locator(RAIL_PANE)
      // Two things only /api/detail carries: the Bead description (a collapsed <details>) and
      // the gate's comments, which surface as the count on Full Bead and as the owner thread.
      const description = railCard.locator('summary', { hasText: 'Bead description' })
      await description.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
      if ((await description.count()) !== 1) {
        fail('rail-card: a non-default decision selected in the rail has no Bead description (its own detail was never fetched)')
      } else {
        await description.click()
        // The <details> that owns this summary; its label is hidden at the rail's width, so
        // read the text content rather than the visible text.
        const body = description.locator('xpath=ancestor::details[1]').locator('p')
        await body.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
        const text = (await body.innerText().catch(() => '')).trim()
        if (text !== 'Fixture description for fx-gate-other: the gate body that only the detail endpoint carries.') {
          fail(`rail-card: the rail card's description is not fx-gate-other's own (got ${JSON.stringify(text.slice(0, 80))})`)
        } else log('rail-card: a decision selected in the rail loads its own description')
      }
      // Before any comment exists the count is absent; after one it is the gate's own.
      const fullBead = railCard.locator('header button[title="Full Bead with all comments"]')
      const fullBeadText = async () => (await fullBead.textContent({ timeout: 2000 }).catch(() => '')).replace(/\s+/g, ' ').trim()
      if ((await fullBead.count()) !== 1 || !/^Full Bead$/.test(await fullBeadText())) {
        fail(`rail-card: the rail card's Full Bead does not start without a count (got ${JSON.stringify(await fullBeadText())})`)
      }
      // Ask the owner from the rail card: the non-consuming reply. It is the same wiring as the
      // main card's and writes the rail's own state, and the fixture records one comment on the
      // gate, which only /api/detail carries back.
      const questionWrites = []
      page.on('request', (req) => { if (req.url().includes('/api/question')) questionWrites.push(JSON.parse(req.postData() || '{}')) })
      await railCard.getByRole('radio', { name: /Need more information/ }).click()
      const note = railCard.locator('textarea')
      const QUESTION = 'Which dashboards read the old flag name?'
      await note.fill(QUESTION)
      const askOwner = railCard.getByRole('button', { name: /Ask the owner/ })
      if ((await askOwner.count()) !== 1) fail(`rail-card: the rail card has no "Ask the owner" action (the main card's question wiring is missing from the rail)`)
      else await askOwner.click()
      await railCard.locator('[data-testid="ask-owner-question"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
      if (questionWrites.length !== 1) fail(`rail-card: asking from the rail card made ${questionWrites.length} /api/question write(s), expected 1`)
      else log('rail-card: asking the owner from the rail card writes once to /api/question')
      const afterAsk = await fullBeadText()
      if (!/^Full Bead · 1$/.test(afterAsk)) {
        fail(`rail-card: the rail card does not show the gate's comment from its own detail after a question (got ${JSON.stringify(afterAsk)})`)
      } else log("rail-card: a decision selected in the rail loads its own comments (count on Full Bead)")
      const shownQuestion = await railCard.locator('[data-testid="ask-owner-question"]').textContent({ timeout: 2000 }).catch(() => '')
      if (!shownQuestion.includes(QUESTION)) fail(`rail-card: the rail card does not show the question it asked (got ${JSON.stringify(shownQuestion.slice(0, 80))})`)
      else log('rail-card: the rail card shows the owner thread with the question it asked')
      // The detail is this gate's, not another gate's carried over. The card also renders
      // the intentional "Next up" preview, which names another ask's title; exclude that
      // preview subtree so the guard still checks every other part of the card.
      const nextUp = railCard.locator('[data-testid="needs-next-up"]')
      if ((await nextUp.count()) !== 1) fail('rail-card: the rail card is missing its Next up preview')
      const railTextWithoutNext = await railCard.evaluate((el) => {
        const clone = el.cloneNode(true)
        clone.querySelectorAll('[data-testid="needs-next-up"]').forEach((n) => n.remove())
        return clone.innerText || clone.textContent || ''
      })
      if (railTextWithoutNext.includes('Ship the retry patch')) fail("rail-card: the rail card shows another gate's detail")
      const railHeadline = (await railCard.locator('h1').first().innerText().catch(() => '')).trim()
      if (railHeadline !== 'Rename the feature flag?') {
        fail(`rail-card: the rail card's headline is not fx-gate-other's own (got ${JSON.stringify(railHeadline.slice(0, 80))})`)
      }
      if (!page.url().endsWith('/#/s')) fail(`rail-card: selecting in the rail left Sessions (${page.url()})`)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'inbox-rail-decision-3440x1440.png') })
    } finally {
      reportErrors('rail-card', errors)
      await ctx.close()
    }
  }

  // 2. The stepper and Back move the rail's selection only: the main view stays on Sessions.
  {
    const { ctx, page, errors, rail } = await openRailAt('#/s')
    try {
      await railRow(page, 'fx-gate-other').click()
      const stepper = page.locator(`${RAIL_PANE} [data-testid="ask-stepper"]`)
      await stepper.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('rail-card: the stepper is missing from the rail card'))
      if ((await stepper.count()) === 1) {
        const before = await railCardId(page)
        if (before !== 'fx-gate-other') fail(`rail-card: the rail card did not open fx-gate-other (got "${before}")`)
        await stepper.getByRole('button', { name: 'Next ask (j)' }).click()
        await page.waitForTimeout(500)
        const afterNext = await railCardId(page)
        if (!(before && afterNext && afterNext !== before)) fail(`rail-card: stepper Next did not move the rail's selection ("${before}" -> "${afterNext}")`)
        else log(`rail-card: stepper Next moves the rail selection ${before} -> ${afterNext}`)
        if (!page.url().endsWith('/#/s')) fail(`rail-card: stepper Next navigated the main view away from Sessions (${page.url()})`)
        else log('rail-card: stepper Next keeps the main view on Sessions')
        if ((await page.locator('.oc-session').count()) !== 1) fail('rail-card: the Sessions canvas was replaced after stepper Next in the rail')
        await stepper.getByRole('button', { name: 'Previous ask (k)' }).click()
        await page.waitForTimeout(500)
        const afterPrev = await railCardId(page)
        if (afterPrev !== before) fail(`rail-card: stepper Previous did not bring the rail back to ${before} (got "${afterPrev}")`)
        else log('rail-card: stepper Previous moves the rail selection back')
      }
      // Back leaves the rail's own choice and falls back to the rail's default card, in place.
      // By accessible name: at the rail's width the Back label is hidden, so the name is what
      // a screen reader and a voice user get.
      const back = page.locator(RAIL_PANE).getByRole('button', { name: /^Back/ })
      if ((await back.count()) !== 1) fail(`rail-card: the rail card needs one Back control with an accessible name (got ${await back.count()})`)
      else {
        await back.click()
        await page.waitForTimeout(500)
        if (!page.url().endsWith('/#/s')) fail(`rail-card: Back in the rail navigated the main view away from Sessions (${page.url()})`)
        else log('rail-card: Back in the rail keeps the main view on Sessions')
        const stillSelected = await page.locator(`${RAIL} [data-testid="inbox-list"] [data-selected="true"]`).evaluateAll((els) => els.map((e) => e.getAttribute('data-id') || e.getAttribute('data-key')))
        if (stillSelected.includes('fx-gate-other')) fail('rail-card: Back in the rail left fx-gate-other selected')
        else log(`rail-card: Back in the rail drops the rail's own choice (selected now: ${JSON.stringify(stillSelected)})`)
        if ((await page.locator('.oc-session').count()) !== 1) fail('rail-card: Back in the rail replaced the Sessions canvas')
      }
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'inbox-rail-after-back-3440x1440.png') })
    } finally {
      reportErrors('rail-card-stepper', errors)
      await ctx.close()
    }
  }

  // 3. Both cards are on screen at once and each holds its own choice. On the decision page
  //    the rail follows the deep link, so both cards show one gate, which is the worst case
  //    for shared state: keys 1-4 pick an option for the main card and must reach that card
  //    alone, and a click lands only in the card that took it.
  {
    const { ctx, page, errors, rail } = await openRailAt('#/needs/fx-gate-other')
    const mainPane = page.locator('main.am-main > .am-stage > .am-view [data-testid="inbox-reading-pane"]')
    const railCard = page.locator(RAIL_PANE)
    try {
      await mainPane.locator('[role="radio"]').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('rail-card: the main card shows no choices to compare against'))
      await railCard.locator('[role="radio"]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('rail-card: the rail card shows no choices'))
      const mainId = (await mainPane.locator('header').first().innerText().catch(() => '')).match(/fx-gate-[a-z0-9]+/)?.[0]
      const railId = await railCardId(page)
      log(`rail-card: the main card reads ${mainId}, the rail card reads ${railId}`)
      const mainBefore = await chosen(mainPane)
      const railBefore = await chosen(railCard)
      if (mainBefore.length < 3 || railBefore.length < 3) {
        fail(`rail-card: need three choices in each card to compare (main ${mainBefore.length}, rail ${railBefore.length})`)
      } else {
        // a) Keys are the main card's: key 2 picks there and nowhere else.
        await page.keyboard.press('2')
        await page.waitForTimeout(300)
        const mainAfterKey = await chosen(mainPane)
        const railAfterKey = await chosen(railCard)
        if (mainAfterKey[1] !== 'true') fail(`rail-card: key 2 did not pick the second option on the main card (${JSON.stringify(mainAfterKey)})`)
        else log('rail-card: key 2 picks the second option on the main card')
        if (JSON.stringify(railAfterKey) !== JSON.stringify(railBefore)) {
          fail(`rail-card: key 2 for the main card also picked an option in the rail card (${JSON.stringify(railBefore)} -> ${JSON.stringify(railAfterKey)})`)
        } else log('rail-card: a number key for the main card leaves the rail card choice alone')

        // b) A click in the rail card stays in the rail card.
        const railRadios = railCard.locator('[role="radio"]')
        await railRadios.last().click()
        await page.waitForTimeout(300)
        const railAfterClick = await chosen(railCard)
        const n = railBefore.length
        if (railAfterClick[n - 1] !== 'true') fail(`rail-card: the rail card did not take its own click (${JSON.stringify(railAfterClick)})`)
        const mainAfterRailClick = await chosen(mainPane)
        if (JSON.stringify(mainAfterRailClick) !== JSON.stringify(mainAfterKey)) {
          fail(`rail-card: clicking an option in the rail changed the main card's choice (${JSON.stringify(mainAfterKey)} -> ${JSON.stringify(mainAfterRailClick)})`)
        } else log('rail-card: clicking an option in the rail leaves the main card choice alone')

        // c) A click in the main card stays in the main card.
        await mainPane.locator('[role="radio"]').nth(2).click()
        await page.waitForTimeout(300)
        const mainAfterClick = await chosen(mainPane)
        if (mainAfterClick[2] !== 'true') fail(`rail-card: the main card did not take its own click (${JSON.stringify(mainAfterClick)})`)
        const railAfterMainClick = await chosen(railCard)
        if (JSON.stringify(railAfterMainClick) !== JSON.stringify(railAfterClick)) {
          fail(`rail-card: clicking an option on the main card changed the rail card's choice (${JSON.stringify(railAfterClick)} -> ${JSON.stringify(railAfterMainClick)})`)
        } else log('rail-card: clicking an option on the main card leaves the rail card choice alone')
      }
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'inbox-rail-two-cards-3440x1440.png') })
    } finally {
      reportErrors('rail-card-options', errors)
      await ctx.close()
    }
  }

  // 3b. A decision sent from the rail card is the rail's own. Answering used to reach past
  //     its card three ways: one sending state greyed the other card's Approve out, one result
  //     banner showed the rail's result on the main card, and the "move on to the next ask"
  //     an answer does for the main view took the main route off its gate. The writes are
  //     answered at the page layer (the fixture has no write endpoint): nothing is recorded.
  {
    const T = { timeout: 1500 }
    const RESULT = 'RAIL_CARD_RESULT_MARKER'
    const banner = (scope, text) => scope.locator('[role="status"]').filter({ hasText: text })
    const approveLabel = async (scope) => (await scope.getByTestId('ask-approve').innerText(T).catch(() => '<gone>')).replace(/\s+/g, ' ').trim()
    const approveEnabled = async (scope) => (await scope.getByTestId('ask-approve').count()) === 1 ? !(await scope.getByTestId('ask-approve').isDisabled()) : null
    const cardGate = async (scope) => ((await scope.locator('header').first().innerText(T).catch(() => '')).match(/fx-gate-[a-z0-9]+/)?.[0]) || ''
    const url = (page) => page.url().replace(BASE, '')
    // The challenge signs the write; the fixture has no signer, so demo mode stands in.
    const stubChallenge = (ctx) =>
      ctx.route('**/api/auth/challenge', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
        }),
      )
    // A held, then refused write: the only in-flight state a card can show. The console logs
    // the 500 this test asked for, so that one line is not counted against the product.
    const holdThenRefuse = (ctx) => {
      let release = null
      const gate = new Promise((resolve) => { release = resolve })
      ctx.route('**/api/answer', async (route) => {
        await gate
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: RESULT }) })
      })
      return release
    }

    // A. Two cards on two gates: the rail sends, and the main card neither knows nor shows it.
    {
      const { ctx, page, errors } = await openRailAt('#/home')
      const mainPane = page.locator('main.am-main > .am-stage > .am-view [data-testid="inbox-reading-pane"]')
      const railCard = page.locator(RAIL_PANE)
      const release = holdThenRefuse(ctx)
      try {
        await stubChallenge(ctx)
        await railRow(page, 'fx-gate-other').click()
        await page.waitForTimeout(500)
        const mainGate = await cardGate(mainPane)
        const railGate = await cardGate(railCard)
        if (!mainGate || !railGate || mainGate === railGate) {
          fail(`rail-card: need the two cards on different gates to tell their states apart (main "${mainGate}", rail "${railGate}")`)
        } else {
          log(`rail-card: the main card reads ${mainGate}, the rail card reads ${railGate}`)
          if ((await approveLabel(railCard)) === '<gone>') fail('rail-card: the rail card has no Approve to send from')
          await railCard.getByTestId('ask-approve').click(T)
          await page.waitForTimeout(350)
          // In flight: the main card's Approve is not the rail's sending state.
          const mainLabel = await approveLabel(mainPane)
          if (/sending/i.test(mainLabel)) fail(`rail-card: sending from the rail put the main card into "Sending…" (${JSON.stringify(mainLabel)})`)
          else log(`rail-card: sending from the rail leaves the main card's Approve as "${mainLabel}"`)
          if ((await approveEnabled(mainPane)) !== true) fail('rail-card: sending from the rail disabled the main card\'s Approve')
          if (url(page) !== '/#/home') fail(`rail-card: sending from the rail moved the main route while sending (${url(page)})`)
          release()
          await banner(railCard, RESULT).first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
          await page.waitForTimeout(300)
          if ((await banner(railCard, RESULT).count()) < 1) fail('rail-card: the result of a decision sent from the rail is not shown on the rail card')
          else log('rail-card: a decision sent from the rail shows its result on the rail card')
          if ((await banner(mainPane, RESULT).count()) !== 0) fail('rail-card: the result of a decision sent from the rail is also shown on the main card')
          else log('rail-card: a decision sent from the rail puts no result banner on the main card')
          if ((await cardGate(mainPane)) !== mainGate) fail(`rail-card: a decision sent from the rail changed the main card's gate ("${mainGate}" -> "${await cardGate(mainPane)}")`)
          if (url(page) !== '/#/home') fail(`rail-card: a decision sent from the rail moved the main route (${url(page)})`)
          else log('rail-card: a decision sent from the rail keeps the main route where it was')
        }
      } finally {
        release()
        reportErrors('rail-card-submit', errors.filter((e) => !/status of 500/.test(e)))
        await ctx.close()
      }
    }

    // B. Both cards on one gate, deep-linked: an answer for the main view moves it on to the
    //    next ask. An answer from the rail must not.
    {
      const { ctx, page, errors } = await openRailAt('#/needs/fx-gate-other')
      const railCard = page.locator(RAIL_PANE)
      try {
        await stubChallenge(ctx)
        await ctx.route('**/api/answer', (route) =>
          route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: RESULT }) }),
        )
        if ((await approveLabel(railCard)) === '<gone>') fail('rail-card: the rail card has no Approve to send from')
        await railCard.getByTestId('ask-approve').click(T)
        await banner(railCard, RESULT).first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        await page.waitForTimeout(500)
        if (url(page) !== '/#/needs/fx-gate-other') fail(`rail-card: answering from the rail took the main view off the gate it is reading (${url(page)})`)
        else log('rail-card: answering from the rail keeps the main view on the gate it is reading')
        const railResults = await banner(railCard, RESULT).count()
        if (railResults !== 1) fail(`rail-card: the rail card does not show its own result (${railResults})`)
      } finally {
        reportErrors('rail-card-submit-deep', errors)
        await ctx.close()
      }
    }

    // C. "Reload latest" on the rail card clears the RAIL's stale state, and nothing but it.
    //    A question the server refuses with 409 stale_revision parks the refusal in the rail's
    //    own banner slot, and that slot is what keeps the card stale (the next reply is routed
    //    to the guard again). The reload used to clear the MAIN card's slot instead, so the rail
    //    stayed stuck and the main card's own result vanished from the side.
    {
      const GATE = 'fx-gate-other'
      const MAIN_RESULT = 'MAIN_CARD_RESULT_MARKER'
      await resetFixture().then((r) => r.json())
      // The page holds `…#0` for this card while the server moves to `…#1`: SSE is never
      // opened and the queue and the gate's detail keep answering the pre-change snapshot. The
      // card then composes its question against `…#0`, exactly as it would when a change lands
      // between its last refresh and the founder's click, and the server refuses it.
      const frozenQueue = await (await fetch(`${BASE}/api/queue`)).text()
      const frozenDetail = await (await fetch(`${BASE}/api/detail/${GATE}`)).text()
      const { ctx, page, errors } = await openRailAt('#/home', { beforeGoto: async (ctx) => {
        await ctx.route('**/api/events', (route) => route.abort())
        await ctx.route('**/api/queue', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: frozenQueue }))
        await ctx.route(`**/api/detail/${GATE}`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: frozenDetail }))
      } })
      const railCard = page.locator(RAIL_PANE)
      const mainPane = page.locator('main.am-main > .am-stage > .am-view [data-testid="inbox-reading-pane"]')
      const banner = (scope, text) => scope.locator('[role="status"]').filter({ hasText: text })
      const dialog = page.locator('[data-slot="dialog-content"]')
      const railStale = railCard.locator('[data-testid="ask-stale-banner"]')
      const questionStatuses = []
      page.on('response', (res) => {
        if (res.request().method() === 'POST' && res.url().includes('/api/question')) questionStatuses.push(res.status())
      })
      try {
        // Demo mode stands in for the challenge: the fixture has no signer.
        await ctx.route('**/api/auth/challenge', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
          }),
        )
        // The main card gets a result of its own (its answer is refused with a 500 by the page
        // layer): whatever the rail does afterwards must not touch it.
        await ctx.route('**/api/answer', (route) =>
          route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: MAIN_RESULT }) }),
        )
        await mainPane.getByTestId('ask-approve').click()
        await banner(mainPane, MAIN_RESULT).first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        if ((await banner(mainPane, MAIN_RESULT).count()) !== 1) fail('rail-card-reload: the main card never got its own result banner to protect')

        await railRow(page, GATE).click()
        await page.waitForTimeout(500)
        // Out of band: another caller posts a question, so the server moves to `…#1`.
        const foreign = await (
          await fetch(`${BASE}/api/question`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ issue_id: GATE, body: 'Which replica region?', expected_updated_at: '' }),
          })
        ).json()
        if (foreign.ok !== true) fail(`rail-card-reload: the out-of-band write did not land ${JSON.stringify(foreign)}`)

        // From the rail card: a question composed against the `…#0` it still holds.
        const choice = railCard.getByRole('radio', { name: /Need more information/ })
        await choice.scrollIntoViewIfNeeded()
        await choice.click()
        const note = railCard.getByPlaceholder('What do you need to know? (required)')
        await note.scrollIntoViewIfNeeded()
        await note.fill('Which region?')
        await railCard.getByTestId('ask-approve').click()
        await dialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
        if (questionStatuses.length !== 1 || questionStatuses[0] !== 409) {
          fail(`rail-card-reload: the rail card's question was not refused by the server with one 409 (got ${JSON.stringify(questionStatuses)})`)
        } else log('rail-card-reload: a question against the stale revision is refused by the server (409) and opens the rail card\'s guard')
        if ((await railStale.count()) !== 1) fail(`rail-card-reload: the refused write does not leave the rail card stale (${await railStale.count()} banner(s))`)

        // "Reload latest": the rail card's own stale state goes, and the main card's stays.
        await dialog.getByRole('button', { name: /Reload latest/ }).click()
        await page.waitForTimeout(800)
        if (await dialog.count()) fail('rail-card-reload: Reload latest left the rail card\'s guard dialog open')
        if ((await railStale.count()) !== 0) fail(`rail-card-reload: Reload latest left the RAIL card stale (${await railStale.count()} banner(s)): the next reply is still trapped in the guard`)
        else log('rail-card-reload: Reload latest clears the rail card\'s stale state')
        if ((await banner(mainPane, MAIN_RESULT).count()) !== 1) {
          fail(`rail-card-reload: Reload latest on the rail card wiped the MAIN card's own result (${await banner(mainPane, MAIN_RESULT).count()} left)`)
        } else log('rail-card-reload: Reload latest on the rail card leaves the main card\'s result alone')

        // The card is usable again: the next question posts (the frozen `…#0` gets it refused
        // a second time, which is the proof the guard is no longer in the way).
        const again = railCard.getByPlaceholder('What do you need to know? (required)')
        if ((await again.count()) !== 1) fail('rail-card-reload: the rail card lost its question composer after the reload')
        await again.fill('And the budget?')
        await railCard.getByTestId('ask-approve').click()
        await page.waitForTimeout(1200)
        if (questionStatuses.length !== 2) {
          fail(`rail-card-reload: the next question after a reload never left the card (${questionStatuses.length} write(s); it is still trapped in the stale guard)`)
        } else log('rail-card-reload: the next question after a reload leaves the card instead of reopening the guard')
        if ((await banner(mainPane, MAIN_RESULT).count()) !== 1) fail('rail-card-reload: a second write from the rail card touched the main card\'s result')
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'rail-card-reload-latest-3440x1440.png') })
      } finally {
        // The 500 is the main card's refused answer, the 409s are the rail's refused questions,
        // and ERR_FAILED is the event stream this test keeps closed.
        reportErrors('rail-card-reload', errors.filter((e) => !/status of 500|status of 409|ERR_FAILED/.test(e)))
        await ctx.close()
      }
    }

    // D. A result is its gate's. Switching the rail to another row used to carry the previous
    //    gate's stale/ok/error banner along, so the next gate opened already "answered" or
    //    already "stale". The main view clears its banner when it switches asks (openAsk); the
    //    rail's slot is its own, so it has to do the same.
    {
      await resetFixture().then((r) => r.json())
      const { ctx, page, errors } = await openRailAt('#/home')
      const railCard = page.locator(RAIL_PANE)
      const RESULT = 'RAIL_CARRYOVER_MARKER'
      const banner = (scope, text) => scope.locator('[role="status"]').filter({ hasText: text })
      const cardGate = async (scope) => ((await scope.locator('header').first().innerText({ timeout: 1500 }).catch(() => '')).match(/fx-gate-[a-z0-9]+/)?.[0]) || ''
      try {
        await ctx.route('**/api/auth/challenge', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
          }),
        )
        await ctx.route('**/api/answer', (route) =>
          route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: RESULT }) }),
        )
        await railRow(page, 'fx-gate-other').click()
        await page.waitForTimeout(500)
        await railCard.getByTestId('ask-approve').click()
        await banner(railCard, RESULT).first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        if ((await banner(railCard, RESULT).count()) !== 1) fail('rail-card-carryover: the refused answer left no result on the rail card to carry over')
        // Another row, read in place.
        await railRow(page, 'fx-gate-p0').click()
        await page.waitForTimeout(700)
        if ((await cardGate(railCard)) !== 'fx-gate-p0') fail(`rail-card-carryover: the rail did not switch to fx-gate-p0 (got "${await cardGate(railCard)}")`)
        const carried = await banner(railCard, RESULT).count()
        if (carried !== 0) fail(`rail-card-carryover: the previous gate's result banner shows on the next gate (${carried})`)
        else log('rail-card-carryover: switching the rail to another gate shows no carried-over banner')
        // Back to the first gate: its old result is not resurrected either.
        await railRow(page, 'fx-gate-other').click()
        await page.waitForTimeout(700)
        if ((await banner(railCard, RESULT).count()) !== 0) fail('rail-card-carryover: coming back to a gate resurrects its old result banner')
      } finally {
        reportErrors('rail-card-carryover', errors.filter((e) => !/status of 500/.test(e)))
        await ctx.close()
      }
    }

    // E. Clicking another row with an unsent note goes through the rail card's note guard, as
    //    the card's own stepper and Back do. The row click used to switch straight away and drop
    //    the typed note.
    {
      await resetFixture().then((r) => r.json())
      const { ctx, page, errors } = await openRailAt('#/home')
      const railCard = page.locator(RAIL_PANE)
      const cardGate = async (scope) => ((await scope.locator('header').first().innerText({ timeout: 1500 }).catch(() => '')).match(/fx-gate-[a-z0-9]+/)?.[0]) || ''
      const NOTE = 'A note the founder is still writing.'
      const noteBox = railCard.getByPlaceholder('What do you need to know? (required)')
      // The guard is a dialog, portalled to the body: it is not under the rail pane.
      const guard = page.locator('[data-testid="ask-note-guard"]')
      try {
        await railRow(page, 'fx-gate-other').click()
        await page.waitForTimeout(500)
        if ((await cardGate(railCard)) !== 'fx-gate-other') fail(`rail-card-note-guard: the rail did not open fx-gate-other (got "${await cardGate(railCard)}")`)
        const choice = railCard.getByRole('radio', { name: /Need more information/ })
        await choice.scrollIntoViewIfNeeded()
        await choice.click()
        await noteBox.scrollIntoViewIfNeeded()
        await noteBox.fill(NOTE)
        // Another row, with the note unsent: the guard opens and the rail stays put.
        await railRow(page, 'fx-gate-p0').click()
        await guard.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
        if ((await guard.count()) !== 1) fail('rail-card-note-guard: a row click with an unsent note switched without the note guard')
        else log('rail-card-note-guard: a row click with an unsent note opens the rail card\'s note guard')
        if ((await cardGate(railCard)) !== 'fx-gate-other') fail(`rail-card-note-guard: the guard opened but the rail had already switched (got "${await cardGate(railCard)}")`)
        // Keep editing: the note and the row are exactly as they were.
        const keep = guard.getByRole('button', { name: /Keep editing/ })
        if ((await keep.count()) !== 1) fail('rail-card-note-guard: the guard has no "Keep editing" button')
        else await keep.click()
        // The guard is a dialog with a short exit animation: wait for it to leave, never a fixed pause.
        await guard.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
        if ((await guard.count()) !== 0) fail('rail-card-note-guard: "Keep editing" left the guard open')
        if ((await noteBox.count()) !== 1) fail('rail-card-note-guard: "Keep editing" lost the note composer')
        else if ((await noteBox.inputValue()) !== NOTE) fail(`rail-card-note-guard: "Keep editing" lost the note (${JSON.stringify(await noteBox.inputValue())})`)
        if ((await cardGate(railCard)) !== 'fx-gate-other') fail('rail-card-note-guard: "Keep editing" switched the rail anyway')
        else log('rail-card-note-guard: "Keep editing" keeps the note and the gate')
        // Discard and continue: now the rail switches, and the next gate starts clean.
        await railRow(page, 'fx-gate-p0').click()
        await guard.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
        if ((await guard.count()) !== 1) fail('rail-card-note-guard: the second row click did not open the guard')
        const discard = guard.getByRole('button', { name: /Discard note and continue/ })
        if ((await discard.count()) !== 1) fail('rail-card-note-guard: the guard has no "Discard note and continue" button')
        else await discard.click()
        await page.waitForTimeout(700)
        if ((await guard.count()) !== 0) fail('rail-card-note-guard: "Discard note and continue" left the guard open')
        if ((await cardGate(railCard)) !== 'fx-gate-p0') fail(`rail-card-note-guard: "Discard note and continue" did not switch the rail (got "${await cardGate(railCard)}")`)
        else log('rail-card-note-guard: "Discard note and continue" switches the rail to the clicked row')
        // The composer on the new gate starts clean: no note carried into it.
        if ((await noteBox.count()) === 1 && (await noteBox.inputValue()) !== '') fail(`rail-card-note-guard: the discarded note was carried into the next gate (${JSON.stringify(await noteBox.inputValue())})`)
        // Nothing was written on the way: the note was discarded, not sent.
        const detail = await (await fetch(`${BASE}/api/detail/fx-gate-other`)).json()
        const leaked = (detail.comments || []).filter((c) => String(c.text).includes(NOTE)).length
        if (leaked !== 0) fail(`rail-card-note-guard: the discarded note reached the gate (${leaked} comment(s))`)
      } finally {
        reportErrors('rail-card-note-guard', errors)
        await ctx.close()
      }
    }
  }

  // 4. Stacked, the rail carries one chrome: not Home's title bar again under the rail's own.
  //    Home's bar is the "Home" title with today, the Feed toggle, the bell and Settings.
  for (const [width, height, hash, label] of [[3440, 1440, '#/s', 'sessions-3440'], [3440, 1440, '#/home', 'home-3440'], [1920, 1080, '#/home', 'home-1920']]) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`) })
    const tag = `rail-chrome-${label}`
    try {
      await page.goto(`${BASE}/${hash}`)
      const rail = page.locator(RAIL)
      if (width < 2200) {
        // Laptop width: the rail is an overlay the founder opens.
        await page.keyboard.press('Control+i')
      }
      await rail.waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail(`${tag}: the rail did not open`))
      if ((await rail.count()) === 1) {
        const homeTitle = rail.locator('[data-testid="inbox-list"] h1', { hasText: 'Home' })
        if ((await homeTitle.count()) !== 0) fail(`${tag}: the rail repeats Home's "Home" title inside the rail chrome`)
        if ((await rail.locator('[data-testid="settings-open-header"]').count()) !== 0) fail(`${tag}: the rail repeats Home's Settings header control`)
        // Home's own inbox still has exactly one title bar, wherever it renders.
        const homeBars = await page.locator('main.am-main > .am-stage > .am-view [data-testid="unified-inbox"] [data-testid="inbox-list"] h1', { hasText: 'Home' }).count()
        if (hash === '#/home' && width >= 2200 && homeBars !== 1) fail(`${tag}: expected exactly one Home title bar in main, got ${homeBars}`)
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `inbox-rail-chrome-${label}.png`) })
      }
    } finally {
      reportErrors(tag, errors)
      await ctx.close()
    }
  }
}

// ---- 8c. The rail's expand toggle: ~460px docked -> ~720px expanded, Esc restores ----
// The rail header carries an expand toggle. Expanded, the rail is ~720px wide instead of
// its docked ~460px; Esc restores the docked width. The choice is for the session only
// (nothing is stored) and it never reaches the stored docked width: a reload starts docked
// again.
// An unsent rail note survives the toggle in both directions, with no prompt. A width
// change keeps the card mounted on the same ask, so there is nothing to discard: the
// note guard belongs to the row switch alone. That keeps the two Escs apart: with a note
// typed and no dialog open, Esc restores the width out right; with the guard already open
// (from a row click) the first Esc belongs to the dialog and leaves the rail expanded,
// and only the second Esc restores the width.
// The toggle is offered in the ultrawide tier alone (>= 2200px, the tier whose rail is
// open by default and whose main view keeps 1260px beside the expanded rail). An overlay
// viewport (under 1600px) has no docked width to grow and keeps working exactly as before;
// the laptop tier's docked rail (1600-2199px) keeps its docked width. Leaving the tier
// collapses an expanded rail back on its own, and returning finds it expanded again.
// Review PNGs (the rail-inbox-shots artifact): rail-inbox-docked-3440x1440.png,
// rail-inbox-expanded-3440x1440.png, rail-inbox-1440x900.png, rail-inbox-390x844.png.
{
  const RAIL = '[data-testid="inbox-rail"]'
  const RAIL_PANE = `${RAIL} [data-testid="inbox-reading-pane"]`
  const TOGGLE = `${RAIL} [data-testid="inbox-rail-expand"]`
  const GUARD = '[data-testid="ask-note-guard"]'
  const DOCKED = 460
  const EXPANDED = 720
  const RAIL_WIDTH_KEY = 'amaryl.inbox.rail.v1'
  const railWidth = (page) => page.locator(RAIL).evaluate((el) => el.getBoundingClientRect().width)
  const near = (actual, expected, tolerance = 2) => Math.abs(actual - expected) <= tolerance
  const railRow = (page, id) => page.locator(`${RAIL} [data-testid="inbox-list"] [data-testid="inbox-row"][data-id="${id}"] button`)
  const cardGate = async (page) => ((await page.locator(`${RAIL_PANE} header`).first().innerText({ timeout: 1500 }).catch(() => '')).match(/fx-gate-[a-z0-9]+/)?.[0]) || ''
  const openRailAt = async (hash, viewport = { width: 3440, height: 1440 }, { waitOpen = true } = {}) => {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`) })
    await page.goto(`${BASE}/${hash}`)
    const rail = page.locator(RAIL)
    // A docked rail is open on load at ultra; an overlay starts closed and is opened by the caller.
    if (waitOpen) await rail.waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail('rail-expand: the rail is not docked beside ' + hash))
    await settle(page)
    return { ctx, page, errors, rail }
  }

  // A. Widths at 3440x1440: docked ~460, toggle -> ~720, the main view gives way rather
  //    than overflowing, and Esc restores the docked width without closing the rail.
  {
    await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
    const { ctx, page, errors, rail } = await openRailAt('#/home')
    try {
      const docked = await railWidth(page)
      if (!near(docked, DOCKED)) fail(`rail-expand: the docked rail is ${docked}px, expected ~${DOCKED}px`)
      else log(`rail-expand: the rail docks at ${docked.toFixed(0)}px`)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'rail-inbox-docked-3440x1440.png') })

      // The toggle is an accessible, keyboard-reachable button that reports its state.
      const toggle = page.locator(TOGGLE)
      if ((await toggle.count()) !== 1) fail(`rail-expand: the rail header needs exactly one expand toggle (got ${await toggle.count()})`)
      const pressed = await toggle.getAttribute('aria-pressed')
      if (pressed !== 'false') fail(`rail-expand: the toggle does not report aria-pressed="false" while docked (got ${JSON.stringify(pressed)})`)
      const name = (await toggle.getAttribute('aria-label')) || ''
      if (!/expand/i.test(name)) fail(`rail-expand: the toggle's accessible name does not say it expands the rail (${JSON.stringify(name)})`)
      else log(`rail-expand: the toggle is one button, aria-pressed="false", named ${JSON.stringify(name)}`)
      if (!(await toggle.evaluate((el) => el.tabIndex >= 0 && !el.disabled))) fail('rail-expand: the toggle is not keyboard reachable')

      // Reach it by keyboard alone: Tab from the top of the document lands on it, Enter expands.
      await page.evaluate(() => { document.querySelector('.am-app')?.focus() })
      await page.keyboard.press('Tab')
      let reached = false
      for (let i = 0; i < 80 && !reached; i += 1) {
        reached = await page.evaluate((sel) => document.activeElement === document.querySelector(sel), TOGGLE)
        if (!reached) await page.keyboard.press('Tab')
      }
      if (!reached) fail('rail-expand: Tab never reaches the expand toggle')
      else log('rail-expand: Tab reaches the expand toggle')
      await page.keyboard.press('Enter')
      await page.waitForTimeout(400)
      const expanded = await railWidth(page)
      if (!near(expanded, EXPANDED)) fail(`rail-expand: after the toggle the rail is ${expanded}px, expected ~${EXPANDED}px`)
      else log(`rail-expand: the rail expands to ${expanded.toFixed(0)}px`)
      if ((await toggle.getAttribute('aria-pressed')) !== 'true') fail(`rail-expand: the toggle does not report aria-pressed="true" while expanded (got ${JSON.stringify(await toggle.getAttribute('aria-pressed'))})`)
      if ((await rail.getAttribute('data-docked')) !== 'true') fail('rail-expand: an expanded rail stopped being the docked column')
      if ((await rail.getAttribute('data-expanded')) !== 'true') fail('rail-expand: the rail does not mark itself expanded')
      if ((await rail.count()) !== 1) fail('rail-expand: expanding the rail remounted it (its reading state would be lost)')
      // The main view gives way; the page never scrolls sideways.
      const overflow = await OVERFLOW(page)
      if (overflow) fail(`rail-expand: horizontal overflow with the rail expanded (${overflow})`)
      else log('rail-expand: no horizontal overflow with the rail expanded')
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'rail-inbox-expanded-3440x1440.png') })

      // Esc restores the docked width. The rail stays open and keeps reading its row.
      await page.keyboard.press('Escape')
      await page.waitForTimeout(400)
      const restored = await railWidth(page)
      if (!near(restored, docked)) fail(`rail-expand: Esc left the rail at ${restored}px, expected the docked ${docked}px`)
      else log(`rail-expand: Esc restores the docked ${docked.toFixed(0)}px`)
      if ((await rail.count()) !== 1) fail('rail-expand: Esc closed the rail instead of restoring its width')
      if ((await toggle.getAttribute('aria-pressed')) !== 'false') fail('rail-expand: the toggle still reports pressed after Esc')
      // A second Esc on a docked rail does nothing to it.
      await page.keyboard.press('Escape')
      await page.waitForTimeout(300)
      if ((await rail.count()) !== 1 || !near(await railWidth(page), docked)) fail('rail-expand: a second Esc changed the docked rail')

      // Session only: nothing is stored, the stored docked width is untouched, and a
      // reload starts docked at the stored width.
      await toggle.click()
      await page.waitForTimeout(400)
      if (!near(await railWidth(page), EXPANDED)) fail('rail-expand: clicking the toggle did not expand the rail')
      const stored = await page.evaluate((k) => localStorage.getItem(k), RAIL_WIDTH_KEY)
      if (stored !== null) fail(`rail-expand: expanding the rail wrote the stored width (${JSON.stringify(stored)}); the expansion is for the session only`)
      await page.reload()
      await page.locator(RAIL).waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail('rail-expand: the rail is not docked after a reload'))
      await settle(page)
      const afterReload = await railWidth(page)
      if (!near(afterReload, DOCKED)) fail(`rail-expand: the expansion survived a reload (${afterReload}px); it is for the session only`)
      else log(`rail-expand: a reload starts docked at ${afterReload.toFixed(0)}px (the expansion is never stored)`)

      // The resize edge resizes the docked rail only. While expanded there is no docked
      // width to drag to: a drag changes nothing and stores nothing, and the edge says so.
      await page.locator(TOGGLE).click()
      await page.waitForTimeout(400)
      if (!near(await railWidth(page), EXPANDED)) fail('rail-expand-edge: the rail did not expand before the drag')
      const handle = page.locator(`${RAIL} [data-testid="inbox-rail-width-resize"]`)
      if ((await handle.getAttribute('aria-disabled')) !== 'true') fail('rail-expand-edge: the resize edge does not report itself disabled while expanded')
      const hb = await handle.boundingBox()
      if (!hb) fail('rail-expand-edge: the resize edge is missing while expanded')
      else {
        const y = hb.y + hb.height / 2
        await page.mouse.move(hb.x + hb.width / 2, y)
        await page.mouse.down()
        await page.mouse.move(hb.x + hb.width / 2 + 60, y, { steps: 6 })
        await page.mouse.up()
        await page.waitForTimeout(400)
        const afterDrag = await railWidth(page)
        if (!near(afterDrag, EXPANDED)) fail(`rail-expand-edge: a drag while expanded moved the rail to ${afterDrag}px`)
        else log(`rail-expand-edge: a drag while expanded leaves the rail at ${afterDrag.toFixed(0)}px`)
        const storedAfterDrag = await page.evaluate((k) => localStorage.getItem(k), RAIL_WIDTH_KEY)
        if (storedAfterDrag !== null) fail(`rail-expand-edge: a drag while expanded wrote the stored width (${storedAfterDrag})`)
        if ((await page.locator(TOGGLE).getAttribute('aria-pressed')) !== 'true') fail('rail-expand-edge: the toggle no longer reports pressed after an inert drag')
      }
    } finally {
      reportErrors('rail-expand', errors)
      await ctx.close()
    }
  }

  // B. An unsent rail note survives the toggle in both directions. A width change keeps the
  //    card mounted on the same ask, so there is nothing to guard against: it never prompts,
  //    and the note guard stays the row switch's. The guard owns Esc while it is open.
  {
    await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
    const { ctx, page, errors } = await openRailAt('#/home')
    const railCard = page.locator(RAIL_PANE)
    const NOTE = 'A note written while the rail is expanded.'
    const noteBox = railCard.getByPlaceholder('What do you need to know? (required)')
    // The guard is a dialog, portalled to the body: it is not under the rail pane.
    const guard = page.locator(GUARD)
    const noteIntact = async (label) => {
      if ((await noteBox.count()) !== 1) fail(`${label}: lost the note composer`)
      else if ((await noteBox.inputValue()) !== NOTE) fail(`${label}: lost the note (${JSON.stringify(await noteBox.inputValue())})`)
      else log(`${label}: the note is intact`)
    }
    try {
      await railRow(page, 'fx-gate-other').click()
      await page.waitForTimeout(500)
      if ((await cardGate(page)) !== 'fx-gate-other') fail(`rail-expand-note: the rail did not open fx-gate-other (got "${await cardGate(page)}")`)
      await page.locator(TOGGLE).click()
      await page.waitForTimeout(400)
      if (!near(await railWidth(page), EXPANDED)) fail('rail-expand-note: the rail did not expand')
      const choice = railCard.getByRole('radio', { name: /Need more information/ })
      await choice.scrollIntoViewIfNeeded()
      await choice.click()
      await noteBox.scrollIntoViewIfNeeded()
      await noteBox.fill(NOTE)

      // (a) Esc, focus still in the note, restores the docked width out right: no discard
      // prompt, because nothing is being left. The note is exactly as typed.
      await page.keyboard.press('Escape')
      await page.waitForTimeout(500)
      if ((await guard.count()) !== 0) fail("rail-expand-note: Esc-restore with an unsent note opened the note guard (a width change has nothing to discard)")
      if (!near(await railWidth(page), DOCKED)) fail(`rail-expand-note: Esc with an unsent note did not restore the docked width (${await railWidth(page)}px)`)
      else log('rail-expand-note: Esc-restore with an unsent note prompts nothing and restores the docked width')
      await noteIntact('rail-expand-note: Esc-restore')
      if ((await cardGate(page)) !== 'fx-gate-other') fail(`rail-expand-note: Esc switched the rail away from its gate (got "${await cardGate(page)}")`)
      // And back through the toggle, with the note still unsent: no prompt either.
      await page.locator(TOGGLE).click()
      await page.waitForTimeout(500)
      if ((await guard.count()) !== 0) fail('rail-expand-note: expanding with an unsent note opened the note guard')
      if (!near(await railWidth(page), EXPANDED)) fail(`rail-expand-note: the toggle did not expand with an unsent note (${await railWidth(page)}px)`)
      else log('rail-expand-note: the toggle with an unsent note prompts nothing and expands')
      await noteIntact('rail-expand-note: expand')

      // (b) A row switch is the thing the guard is for. Expanded, note unsent: clicking
      // another row opens the guard and the rail stays put. The first Esc is the dialog's
      // alone (it closes as "Keep editing"): the rail keeps its width and the note. Only the
      // second Esc, with no dialog open, restores the docked width, and the note survives.
      await railRow(page, 'fx-gate-p0').click()
      await guard.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      if ((await guard.count()) !== 1) fail('rail-expand-note: a row click with an unsent note switched without the note guard')
      else log("rail-expand-note: a row click with an unsent note opens the rail card's note guard")
      if ((await cardGate(page)) !== 'fx-gate-other') fail(`rail-expand-note: the guard opened but the rail had already switched (got "${await cardGate(page)}")`)
      if (!near(await railWidth(page), EXPANDED)) fail(`rail-expand-note: the rail shrank behind the open guard (${await railWidth(page)}px)`)
      await page.keyboard.press('Escape')
      await page.waitForTimeout(500)
      if ((await guard.count()) !== 0) fail('rail-expand-note: the first Esc did not dismiss the guard')
      if (!near(await railWidth(page), EXPANDED)) fail(`rail-expand-note: the Esc that dismissed the guard also shrank the rail (${await railWidth(page)}px)`)
      else log('rail-expand-note: the first Esc dismisses only the guard; the rail stays expanded')
      await noteIntact('rail-expand-note: the Esc that dismisses the guard')
      if ((await cardGate(page)) !== 'fx-gate-other') fail(`rail-expand-note: the Esc that dismissed the guard switched the rail (got "${await cardGate(page)}")`)

      await page.keyboard.press('Escape')
      await page.waitForTimeout(500)
      if ((await guard.count()) !== 0) fail('rail-expand-note: the second Esc opened the guard')
      if (!near(await railWidth(page), DOCKED)) fail(`rail-expand-note: the second Esc did not restore the docked width (${await railWidth(page)}px)`)
      else log('rail-expand-note: the second Esc restores the docked width')
      await noteIntact('rail-expand-note: the second Esc')
      if ((await cardGate(page)) !== 'fx-gate-other') fail(`rail-expand-note: Esc switched the rail away from its gate (got "${await cardGate(page)}")`)

      // Nothing was written or dropped on the way: the kept note posts as the question.
      const questionWrites = []
      page.on('request', (req) => { if (req.method() === 'POST' && req.url().includes('/api/question')) questionWrites.push(req.url()) })
      await railCard.getByTestId('ask-approve').click()
      await page.waitForTimeout(1500)
      if (questionWrites.length !== 1) fail(`rail-expand-note: the question did not post (${questionWrites.length} write(s))`)
      else log('rail-expand-note: the kept note posts as the question')
    } finally {
      reportErrors('rail-expand-note', errors.filter((e) => !/status of 409|ERR_FAILED/.test(e)))
      await ctx.close()
    }
  }

  // C. Outside the ultrawide tier the rail keeps its docked width and never offers the
  //    toggle: the laptop tier still docks (no toggle, docked width, Esc leaves it alone),
  //    and the under-1600px overlay opens and Esc closes it as before. At the tier's first
  //    pixel (2200) the toggle works as at 3440; one pixel under it (2199) it is gone.
  //    Below ultra the docked rail starts closed, so these open it first (Ctrl+I).
  const openDockedRail = async (hash, width, height) => {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    const page_ = await ctx.newPage()
    const errors = []
    page_.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
    page_.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`) })
    await page_.goto(`${BASE}/${hash}`)
    await page_.locator('.am-app').waitFor({ timeout: 15000 })
    await page_.waitForTimeout(400)
    if ((await page_.locator(RAIL).count()) === 0) await page_.keyboard.press('Control+i')
    const rail = page_.locator(RAIL)
    await rail.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail(`rail-expand-${width}: the rail did not dock at ${width}px`))
    await settle(page_)
    return { ctx, page: page_, errors, rail }
  }
  {
    // Docked, but outside the ultrawide tier: a 1600px window keeps the docked width.
    const { ctx, page, errors, rail } = await openDockedRail('#/home', 1600, 1000)
    try {
      if ((await rail.getAttribute('data-docked')) !== 'true') fail('rail-expand-1600: the rail is not docked at 1600px')
      if ((await page.locator(TOGGLE).count()) !== 0) fail('rail-expand-1600: a laptop-tier docked rail offers the expand toggle (only the ultrawide tier does)')
      else log('rail-expand-1600: a laptop-tier docked rail has no toggle')
      const w = await railWidth(page)
      if (!near(w, DOCKED)) fail(`rail-expand-1600: the rail is ${w}px, expected the docked ~${DOCKED}px`)
      await page.keyboard.press('Escape')
      await page.waitForTimeout(400)
      if ((await rail.count()) !== 1) fail('rail-expand-1600: Esc closed a docked rail that was never expanded')
      const overflow = await OVERFLOW(page)
      if (overflow) fail(`rail-expand-1600: horizontal overflow (${overflow})`)
    } finally {
      reportErrors('rail-expand-1600', errors)
      await ctx.close()
    }
  }
  {
    // The ultrawide tier's first pixel: the toggle is offered and works exactly as at 3440.
    const { ctx, page, errors } = await openDockedRail('#/home', 2200, 1080)
    try {
      const toggle = page.locator(TOGGLE)
      if ((await toggle.count()) !== 1) {
        fail('rail-expand-2200: the rail has no expand toggle at the ultrawide tier\'s first pixel')
      } else {
        await toggle.click()
        await page.waitForTimeout(400)
        if (!near(await railWidth(page), EXPANDED)) fail(`rail-expand-2200: the rail did not expand (${await railWidth(page)}px)`)
        const overflow = await OVERFLOW(page)
        if (overflow) fail(`rail-expand-2200: horizontal overflow with the rail expanded (${overflow})`)
        else log('rail-expand-2200: the rail expands to ~720px with no horizontal overflow')
        await page.keyboard.press('Escape')
        await page.waitForTimeout(400)
        if (!near(await railWidth(page), DOCKED)) fail(`rail-expand-2200: Esc did not restore the docked width (${await railWidth(page)}px)`)
        else log('rail-expand-2200: Esc restores the docked width')

        // Leaving the ultrawide tier collapses an expanded rail back to its docked width on
        // its own and withdraws the toggle; coming back finds it expanded again (the
        // choice is kept for the session; the tier decides whether it applies).
        await toggle.click()
        await page.waitForTimeout(400)
        await page.setViewportSize({ width: 2199, height: 1000 })
        await page.waitForTimeout(500)
        const shrunk = await railWidth(page)
        if (!near(shrunk, DOCKED)) fail(`rail-expand-2199: a window one pixel under the ultrawide tier left the expanded rail at ${shrunk}px`)
        else if ((await page.locator(TOGGLE).count()) !== 0) fail('rail-expand-2199: the toggle is still offered one pixel under the ultrawide tier')
        else log('rail-expand-2199: one pixel under the ultrawide tier, a docked rail keeps its docked width and offers no toggle')
        await page.setViewportSize({ width: 2200, height: 1080 })
        await page.waitForTimeout(500)
        const regrown = await railWidth(page)
        if (!near(regrown, EXPANDED)) fail(`rail-expand-2200: back in the ultrawide tier, the rail did not expand again (${regrown}px)`)
        else log('rail-expand-2200: back in the ultrawide tier, the rail expands again')
      }
    } finally {
      reportErrors('rail-expand-2200', errors)
      await ctx.close()
    }
  }
  for (const [width, height, shot] of [[1440, 900, 'rail-inbox-1440x900.png'], [390, 844, 'rail-inbox-390x844.png']]) {
    const { ctx, page, errors } = await openRailAt('#/home', { width, height }, { waitOpen: false })
    try {
      const rail = page.locator(RAIL)
      if ((await rail.count()) !== 0) fail(`rail-expand-overlay-${width}: the overlay is open on load`)
      await page.keyboard.press('Control+i')
      await rail.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`rail-expand-overlay-${width}: the overlay did not open`))
      if ((await rail.count()) === 1) {
        if ((await rail.getAttribute('data-overlay')) !== 'true') fail(`rail-expand-overlay-${width}: the rail is not the overlay`)
        if ((await page.locator(TOGGLE).count()) !== 0) fail(`rail-expand-overlay-${width}: the overlay offers the expand toggle (there is no docked width to grow)`)
        else log(`rail-expand-overlay-${width}: the overlay has no expand toggle`)
        const w = await railWidth(page)
        if (w > width + 1 || w > EXPANDED + 1) fail(`rail-expand-overlay-${width}: the overlay is ${w}px wide`)
        const overflow = await OVERFLOW(page)
        if (overflow) fail(`rail-expand-overlay-${width}: horizontal overflow with the overlay open (${overflow})`)
        await settle(page)
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, shot) })
        await page.keyboard.press('Escape')
        await page.waitForTimeout(500)
        if ((await rail.count()) !== 0) fail(`rail-expand-overlay-${width}: Esc did not close the overlay`)
        else log(`rail-expand-overlay-${width}: Esc closes the overlay`)
      }
    } finally {
      reportErrors(`rail-expand-overlay-${width}`, errors)
      await ctx.close()
    }
  }
}

// ---- 9. No horizontal overflow + review PNGs across viewports ----------------------
{
  const VIEWPORTS = [
    { name: '3440x1440', width: 3440, height: 1440 },
    { name: '1440x900', width: 1440, height: 900 },
    { name: '390x844', width: 390, height: 844 },
  ]
  for (const vp of VIEWPORTS) {
    const { ctx, page, errors } = await openInbox({ width: vp.width, height: vp.height }, '#/home')
    const home = page.locator('.am-view')
    try {
      const overflow = await OVERFLOW(page)
      if (overflow) fail(`${vp.name} home: horizontal overflow (${overflow})`)
      else log(`${vp.name} home: no horizontal overflow`)
      if (SHOTS) {
        const shot = vp.width === 390 ? 'inbox-home-390x844-list.png' : `inbox-home-${vp.name}.png`
        await page.screenshot({ path: path.join(SHOTS, shot) })
      }

      if (vp.width > 768) {
        const update = home.locator('[data-testid="inbox-update-row"][data-id="shipped:fx-shipped-1"]')
        await update.scrollIntoViewIfNeeded()
        await update.locator('button').click()
        await home.locator('[data-testid="update-receipt"]').waitFor({ state: 'visible', timeout: 5000 })
        await settle(page)
        const detailOverflow = await OVERFLOW(page)
        if (detailOverflow) fail(`${vp.name} update detail: horizontal overflow (${detailOverflow})`)
        else log(`${vp.name} update detail: no horizontal overflow`)

        // Briefing in the reading pane.
        const brief = home.locator('[data-testid="inbox-brief-row"][data-repo="acme/widgets"]')
        await brief.scrollIntoViewIfNeeded()
        await brief.locator('button').first().click()
        await home.locator('[data-testid="brief-pane"][data-repo="acme/widgets"]').waitFor({ state: 'visible', timeout: 5000 })
        await settle(page)
        const briefOverflow = await OVERFLOW(page)
        if (briefOverflow) fail(`${vp.name} briefing: horizontal overflow (${briefOverflow})`)
        else log(`${vp.name} briefing: no horizontal overflow`)
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `inbox-briefing-${vp.name}.png`) })

        // Discussion artifact (widgets) in the reading pane.
        const artifact = home.locator('[data-testid="inbox-artifact-row"]')
        await artifact.scrollIntoViewIfNeeded()
        await artifact.locator('button').click()
        await home.locator('[data-testid="artifact-pane"]').waitFor({ state: 'visible', timeout: 5000 })
        await home.locator('[data-testid="widget-compare"]').waitFor({ state: 'visible', timeout: 5000 })
        await settle(page)
        const artifactOverflow = await OVERFLOW(page)
        if (artifactOverflow) fail(`${vp.name} artifact: horizontal overflow (${artifactOverflow})`)
        else log(`${vp.name} artifact: no horizontal overflow`)
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `inbox-artifact-${vp.name}.png`) })
      } else {
        await home.locator('[data-testid="inbox-row"][data-id="fx-gate-other"] button').click()
        await home.locator('[data-testid="inbox-reading-pane"]').waitFor({ state: 'visible', timeout: 5000 })
        await settle(page)
        const detailOverflow = await OVERFLOW(page)
        if (detailOverflow) fail(`${vp.name} gate detail: horizontal overflow (${detailOverflow})`)
        else log(`${vp.name} gate detail: no horizontal overflow`)
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'inbox-home-390x844-detail.png') })
      }
    } finally {
      reportErrors(vp.name, errors)
      await ctx.close()
    }
  }
}

// ---- 9. Needs Decision v1.1: flat order, non-consuming reply, withdrawn strip ----------
// Gates (Needs Decision v1.1):
//   9a. the list is one flat list: a P0 regular ask ranks above the Red Zone P2 ask, and
//       risk is only a caution badge (the Red Zone row keeps its badge, it never moves up);
//   9b. "Need more information" posts a FENG_QUESTION comment, the card stays open with
//       the owner thread inline, the row's revision moves with the comment count, and
//       nothing is ever written to /api/answer. The card advances past its OWN write (no
//       stale or "changed since last view" banner, not even for one frame, and the next
//       question is not blocked), while a write composed against a genuinely stale card is
//       still refused and shown as a conflict;
//   9c. a withdraw_requested gate renders in a collapsed "Withdrawn by owner" strip, expands
//       on tap, and the 1-tap Dismiss hides it for the session while the gate stays open;
//   9d. review PNGs `needs-decision-*.png` at 3440x1440, 1440x900 and 390x844.
{
  const reset = async () => {
    await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  }
  const gateIds = (page) =>
    page.locator('[data-testid="inbox-section-decisions"] [data-testid="inbox-row"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-id')))
  const badgesOf = (page) =>
    page.locator('[data-testid="inbox-section-decisions"] [data-testid="inbox-row"]').evaluateAll((els) =>
      els.map((el) => [el.getAttribute('data-id'), el.getAttribute('data-tag')]))

  // 9a. Flat order and risk as a badge.
  {
    await reset()
    const { ctx, page, errors } = await openInbox({ width: 1440, height: 900 }, '#/home')
    try {
      const ids = await gateIds(page)
      if (JSON.stringify(ids) !== JSON.stringify(['fx-gate-p0', 'fx-gate-other', 'fx-gate-red'])) {
        fail(`flat order: gates are ${JSON.stringify(ids)}, expected P0, P1 then the Red Zone P2 ask`)
      } else {
        log('flat order: P0 regular ask ranks above the P1 ask and the Red Zone P2 ask')
      }
      const badges = Object.fromEntries(await badgesOf(page))
      if (badges['fx-gate-red'] !== 'Red Zone') fail(`flat order: the Red Zone ask lost its badge (${JSON.stringify(badges)})`)
      else if (badges['fx-gate-p0'] !== 'blocks 2' || badges['fx-gate-other'] !== null) {
        fail(`flat order: unexpected badges ${JSON.stringify(badges)}`)
      } else {
        log('risk as a badge: Red Zone and blocks N badges render without reordering the list')
      }
      // The two Priority/Everything-else buckets are gone: exactly one list section.
      if ((await page.locator('[data-testid="inbox-other"]').count()) !== 0) fail('flat order: the "Everything else" bucket is back')
      // The server's flat order is consumed as given: no client re-sort by wait age (the Red Zone
      // ask is the oldest but is last) and none by risk.
      const red = page.locator('[data-testid="inbox-row"][data-id="fx-gate-red"]')
      const p0 = page.locator('[data-testid="inbox-row"][data-id="fx-gate-p0"]')
      const [ry, py] = [await red.boundingBox(), await p0.boundingBox()]
      if (ry && py && ry.y <= py.y) fail('flat order: the Red Zone P2 row renders above the P0 row')
    } finally {
      reportErrors('flat order', errors)
      await ctx.close()
    }
  }

  // 9b. "Need more information" is a non-consuming reply.
  {
    await reset()
    const { ctx, page, errors } = await openInbox({ width: 1440, height: 900 }, '#/home')
    let answerWrites = 0
    const questionWrites = []
    page.on('request', (req) => {
      if (req.method() !== 'POST') return
      if (req.url().includes('/api/answer')) answerWrites += 1
      if (req.url().includes('/api/question')) questionWrites.push(JSON.parse(req.postData() || '{}'))
    })
    // fx-gate-red blocks fx-201, so this also proves the mirror onto the blocked Bead.
    const GATE = 'fx-gate-red'
    const BLOCKED = 'fx-201'
    const HEADLINE = 'Ship the retry patch behind a flag?'
    try {
      await page.locator(`[data-testid="inbox-row"][data-id="${GATE}"] button`).click()
      const reading = page.locator('[data-testid="inbox-reading-pane"]')
      await page.waitForFunction(
        (h) => (document.querySelector('[data-testid="inbox-reading-pane"]')?.textContent || '').includes(h),
        HEADLINE,
        { timeout: 5000 },
      )
      // No passkey confirmation: the reply can only add a comment, so the device allowlist admits it.
      const choice = reading.getByRole('radio', { name: /Need more information/ })
      await choice.scrollIntoViewIfNeeded()
      await choice.click()
      const note = reading.getByPlaceholder('What do you need to know? (required)')
      await note.scrollIntoViewIfNeeded()
      await note.fill('Which dashboards read the old flag name?')
      const send = reading.locator('[data-testid="ask-approve"]')
      // The primary action is "Ask the owner" (followed by its Ctrl+Enter shortcut hint), not Approve.
      const sendLabel = (await send.innerText()).split('\n')[0].trim()
      if (sendLabel !== 'Ask the owner') {
        fail(`question reply: the primary action reads ${JSON.stringify(sendLabel)}, expected "Ask the owner"`)
      }
      // Record every banner that EVER shows while our own question is written. The server pushes
      // the new row before it answers the POST, so a card that only learned of its own write after
      // the response would flash both false banners for one commit and then clear them: a check
      // after `settle()` alone would pass over that flash.
      const bannerSightings = []
      await page.exposeFunction('__ndBannerSeen', (which, text) => bannerSightings.push({ which, text }))
      await page.evaluate(() => {
        const watch = () => {
          for (const which of ['ask-stale-banner', 'ask-changed-since-last-view']) {
            for (const el of document.querySelectorAll(`[data-testid="${which}"]`)) {
              if (el.dataset.ndSeen) continue
              el.dataset.ndSeen = '1'
              window.__ndBannerSeen(which, (el.textContent || '').slice(0, 80))
            }
          }
        }
        new MutationObserver(watch).observe(document.body, { childList: true, subtree: true, attributes: true })
        watch()
      })
      await send.click()
      await page.waitForTimeout(400)
      if (await page.locator('[data-slot="dialog-content"]').count()) fail('question reply: a confirmation dialog opened; a question needs no passkey')
      await page.locator('[data-testid="ask-owner-thread"]').waitFor({ state: 'visible', timeout: 8000 })
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="ask-owner-question"]')?.textContent || '').includes('Which dashboards read the old flag name?'),
        null,
        { timeout: 5000 },
      )
      // Exactly one write, to /api/question, carrying the bare question and the revision the card opened at.
      if (answerWrites !== 0) fail(`question reply: ${answerWrites} /api/answer write(s)`)
      if (questionWrites.length !== 1) {
        fail(`question reply: ${questionWrites.length} /api/question write(s), expected exactly 1`)
      } else {
        const body = questionWrites[0]
        if (body.issue_id !== GATE || body.body !== 'Which dashboards read the old flag name?') {
          fail(`question reply: unexpected payload ${JSON.stringify(body)}`)
        }
        if (!/^\S+#0$/.test(String(body.expected_updated_at || ''))) {
          fail(`question reply: expected_updated_at is not the opened revision \`updated_at#count\`: ${JSON.stringify(body.expected_updated_at)}`)
        }
        if ('challenge_id' in body || 'webauthn' in body) fail('question reply: a passkey challenge was sent for a question')
      }
      // The gate stays open: still a live Needs Decision row, still selected, still needs-you.
      const after = await gateIds(page)
      if (JSON.stringify(after) !== JSON.stringify(['fx-gate-p0', 'fx-gate-other', 'fx-gate-red'])) {
        fail(`question reply: the list changed after a question (${JSON.stringify(after)}); the gate must stay open`)
      }
      const selected = await page.locator('[data-testid="inbox-row"][data-selected="true"]').first().getAttribute('data-id')
      if (selected !== GATE) fail(`question reply: selection moved to ${JSON.stringify(selected)}; the card must stay open`)
      if (!(await reading.innerText()).includes(HEADLINE)) fail('question reply: the decision card closed after a question')
      // Server-side: one FENG_QUESTION on the gate, mirrored onto the blocked Bead, revision at #1, still open.
      const detail = await (await fetch(`${BASE}/api/detail/${GATE}`)).json()
      const mirrored = await (await fetch(`${BASE}/api/detail/${BLOCKED}`)).json()
      const isQ = (c) => String(c.text).startsWith('FENG_QUESTION ')
      const posted = detail.comments.filter(isQ).length
      if (posted !== 1) fail(`question reply: ${posted} FENG_QUESTION comment(s) on the gate, expected 1`)
      if (!mirrored.comments.some(isQ)) fail(`question reply: nothing mirrored onto the blocked Bead ${BLOCKED}`)
      const row = (await (await fetch(`${BASE}/api/queue`)).json()).items.find((i) => i.id === GATE)
      if (row.comment_count !== 1 || !String(row.revision).endsWith('#1')) {
        fail(`question reply: revision did not follow the comment count (${JSON.stringify([row.comment_count, row.revision])})`)
      }
      if (row.needs_you !== true) fail('question reply: the gate left NEEDS YOU')
      log('question reply: one FENG_QUESTION on the gate, mirrored onto the blocked Bead, card open, no /api/answer write, no passkey')

      // 9b'. Our own question moved the row's revision (`…#0` -> `…#1`), and the card must move
      // with it. It used to keep `…#0` as its baseline, so the very next render showed TWO false
      // banners ("Updated in the background since you opened this ask" and "Changed since your
      // last view") about our own write, and blocked the next reply as stale.
      await settle(page)
      const staleBanner = page.locator('[data-testid="ask-stale-banner"]')
      const sinceLastView = page.locator('[data-testid="ask-changed-since-last-view"]')
      if (await staleBanner.count()) fail(`question reply: the card calls its own question a background update: ${JSON.stringify(await staleBanner.innerText())}`)
      if (await sinceLastView.count()) fail(`question reply: the card says "Changed since your last view" about its own question: ${JSON.stringify(await sinceLastView.innerText())}`)
      if (bannerSightings.length) {
        fail(`question reply: a false banner FLASHED about the card's own question: ${JSON.stringify(bannerSightings)}`)
      }
      // The note that was sent is cleared, so the same question cannot be posted twice by accident.
      const noteAfter = await reading.getByPlaceholder('What do you need to know? (required)').inputValue()
      if (noteAfter !== '') fail(`question reply: the sent note is still in the composer: ${JSON.stringify(noteAfter)}`)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'needs-decision-1440x900-question-thread.png') })

      // A second question goes straight through: one more write, no stale guard, no "Send anyway".
      const send2 = reading.locator('[data-testid="ask-approve"]')
      await note.fill('And the alert thresholds?')
      // With a note in the composer the action is live: nothing but a stale guard could disable it.
      if (!(await send2.isEnabled())) fail('question reply: the primary action is disabled after a question; the card is blocked against its own write')
      await send2.click()
      // A blocked card never posts: the second question does not appear. Wait for the write
      // itself, then let the thread and the banners be checked below (a failure, not a crash).
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="ask-owner-question"]').length >= 2,
        null,
        { timeout: 8000 },
      ).catch(() => {})
      if (await page.locator('[data-slot="dialog-content"]').count()) fail('question reply: the second question opened a dialog (a stale guard?)')
      const secondQuestion = await page.locator('[data-testid="ask-owner-question"]').count()
      if (secondQuestion < 2) fail(`question reply: only ${secondQuestion} question(s) on the card after the second send; the reply was blocked`)
      if (questionWrites.length !== 2) fail(`question reply: ${questionWrites.length} /api/question write(s) after the second question, expected 2`)
      else if (!/^\S+#1$/.test(String(questionWrites[1].expected_updated_at || ''))) {
        fail(`question reply: the second question was sent against ${JSON.stringify(questionWrites[1].expected_updated_at)}, expected the revision after the first (#1)`)
      }
      if (await staleBanner.count() || await sinceLastView.count()) {
        fail('question reply: a false banner shows after the second question')
      }
      // Not even for one frame: neither banner ever entered the DOM across both questions.
      if (bannerSightings.length) {
        fail(`question reply: a false banner FLASHED about the card's own question: ${JSON.stringify(bannerSightings)}`)
      }
      log('question reply: the card advances past its own write (no stale banner or "changed since last view", not even for a frame; next reply not blocked)')
    } finally {
      reportErrors('question reply', errors)
      await ctx.close()
    }
  }

  // 9b''. The own-write allowance must not swallow a REAL conflict. A comment lands on the gate
  // from elsewhere while the card is open at `…#0`. That is a background update (reported as
  // one), and the card's own question, composed against the stale `…#0`, is stopped by the stale
  // guard: nothing is posted, the guard names the server's revision, and the typed note is kept.
  {
    await reset()
    const { ctx, page, errors } = await openInbox({ width: 1440, height: 900 }, '#/home')
    const writes = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/question')) writes.push(JSON.parse(req.postData() || '{}'))
    })
    const GATE = 'fx-gate-p0'
    try {
      await page.locator(`[data-testid="inbox-row"][data-id="${GATE}"] button`).click()
      const reading = page.locator('[data-testid="inbox-reading-pane"]')
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="inbox-reading-pane"]')?.textContent || '').includes('Cut over the read replica?'),
        null,
        { timeout: 5000 },
      )
      // Out-of-band: another caller posts a question on this gate, so the server moves to `…#1`
      // and pushes the row. The card sees `…#1` as a background change (correctly: it is not ours).
      const foreign = await (
        await fetch(`${BASE}/api/question`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ issue_id: GATE, body: 'Which replica region?', expected_updated_at: '' }),
        })
      ).json()
      if (foreign.ok !== true) fail(`question conflict: the out-of-band write did not land ${JSON.stringify(foreign)}`)
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="ask-owner-question"]').length >= 1,
        null,
        { timeout: 8000 },
      )
      await settle(page)
      const staleBanner = page.locator('[data-testid="ask-stale-banner"]')
      if (!(await staleBanner.count())) fail('question conflict: a FOREIGN change is not reported as a background update (the own-write allowance swallowed it)')
      else log('question conflict: a foreign change while the card is open is still reported as a background update')

      // Our own question, composed against the stale `…#0`. A stale card never posts: the
      // client guard opens instead (it is not the own-write allowance's job to wave this through),
      // and nothing of ours reaches the server.
      const choice = reading.getByRole('radio', { name: /Need more information/ })
      await choice.scrollIntoViewIfNeeded()
      await choice.click()
      const note = reading.getByPlaceholder('What do you need to know? (required)')
      await note.scrollIntoViewIfNeeded()
      await note.fill('This was composed against the old revision.')
      await reading.locator('[data-testid="ask-approve"]').click()
      const dialog = page.locator('[data-slot="dialog-content"]')
      await dialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      if (!(await dialog.count())) fail('question conflict: a question against a stale card posted without the stale guard; the conflict was silently absorbed')
      else if (!(await dialog.innerText()).match(/#1/)) fail(`question conflict: the stale guard does not name the server's revision: ${JSON.stringify(await dialog.innerText())}`)
      // "Send anyway" was NOT pressed, so exactly zero writes left the card, and the note is
      // kept: the founder's typed question is not lost to the guard.
      if (writes.length !== 0) fail(`question conflict: ${writes.length} /api/question write(s) left the card against a stale revision, expected 0`)
      const kept = await reading.getByPlaceholder('What do you need to know? (required)').inputValue()
      if (kept !== 'This was composed against the old revision.') fail(`question conflict: the guard discarded the typed question: ${JSON.stringify(kept)}`)
      const detail = await (await fetch(`${BASE}/api/detail/${GATE}`)).json()
      const mine = detail.comments.filter((c) => String(c.text).includes('composed against the old revision')).length
      if (mine !== 0) fail(`question conflict: our stale question reached the gate (${mine} comment(s))`)
      log('question conflict: a question against a genuinely stale card opens the stale guard (server revision named), posts nothing, and keeps the note')
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'needs-decision-1440x900-question-conflict.png') })
    } finally {
      reportErrors('question conflict', errors)
      await ctx.close()
    }
  }

  // 9b'''. "Reload latest" actually recovers a card the SERVER refused. A 409 stale_revision
  //       parks its refusal in the card's banner (that is what keeps it stale). The reload used
  //       to hand back the detail's bare `updated_at` while the card compares against the row's
  //       `updated_at#count`: the guard closed, the card read stale again on the next render, and
  //       every reply after it went back to the guard. The reload now brings back the row's own
  //       revision. (The rail card has the same gate in 8b-C; this one is the main view's.)
  {
    await reset()
    const GATE = 'fx-gate-other'
    // Hold the page to `…#0` while the server moves to `…#1`: the event stream stays closed and
    // the queue and the gate's detail keep answering the pre-change snapshot.
    const frozenQueue = await (await fetch(`${BASE}/api/queue`)).text()
    const frozenDetail = await (await fetch(`${BASE}/api/detail/${GATE}`)).text()
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    await ctx.route('**/api/events', (route) => route.abort())
    await ctx.route('**/api/queue', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: frozenQueue }))
    await ctx.route(`**/api/detail/${GATE}`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: frozenDetail }))
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`) })
    const statuses = []
    page.on('response', (res) => {
      if (res.request().method() === 'POST' && res.url().includes('/api/question')) statuses.push(res.status())
    })
    try {
      await page.goto(`${BASE}/#/home`)
      await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
      await settle(page)
      await page.locator(`[data-testid="inbox-row"][data-id="${GATE}"] button`).click()
      const reading = page.locator('[data-testid="inbox-reading-pane"]')
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="inbox-reading-pane"]')?.textContent || '').includes('Rename the feature flag?'),
        null,
        { timeout: 5000 },
      )
      // Out of band: the server moves to `…#1`.
      const foreign = await (
        await fetch(`${BASE}/api/question`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ issue_id: GATE, body: 'Which environments?', expected_updated_at: '' }),
        })
      ).json()
      if (foreign.ok !== true) fail(`reload recovers: the out-of-band write did not land ${JSON.stringify(foreign)}`)
      // Our question, composed against the `…#0` the page still holds: refused by the server.
      const choice = reading.getByRole('radio', { name: /Need more information/ })
      await choice.scrollIntoViewIfNeeded()
      await choice.click()
      const note = reading.getByPlaceholder('What do you need to know? (required)')
      await note.scrollIntoViewIfNeeded()
      await note.fill('Which region?')
      await reading.locator('[data-testid="ask-approve"]').click()
      const dialog = page.locator('[data-slot="dialog-content"]')
      await dialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      if (statuses.length !== 1 || statuses[0] !== 409) fail(`reload recovers: the card's question was not refused by the server with one 409 (got ${JSON.stringify(statuses)})`)
      else log('reload recovers: a question against the stale revision is refused by the server (409)')
      // "Reload latest": the card is current again and stays current.
      const staleBanner = reading.locator('[data-testid="ask-stale-banner"]')
      await dialog.getByRole('button', { name: /Reload latest/ }).click()
      await page.waitForTimeout(800)
      if (await dialog.count()) fail('reload recovers: Reload latest left the guard dialog open')
      if ((await staleBanner.count()) !== 0) fail(`reload recovers: Reload latest left the card stale (${await staleBanner.count()} banner(s))`)
      else log('reload recovers: Reload latest clears the stale state')
      // The next reply leaves the card (the page still holds `…#0`, so it is refused again:
      // a second POST is the proof the guard is no longer in the way).
      const again = reading.getByPlaceholder('What do you need to know? (required)')
      await again.fill('And the budget?')
      await reading.locator('[data-testid="ask-approve"]').click()
      await page.waitForTimeout(1200)
      if (statuses.length !== 2) fail(`reload recovers: the next reply after a reload never left the card (${statuses.length} write(s))`)
      else log('reload recovers: the next reply after a reload leaves the card')
    } finally {
      // The 409s are this card's refused questions; ERR_FAILED is the event stream it keeps closed.
      reportErrors('reload recovers', errors.filter((e) => !/status of 409|ERR_FAILED/.test(e)))
      await ctx.close()
    }
  }

  // 9c. Withdrawn by owner: collapsed strip, expands, 1-tap dismiss.
  {
    await reset()
    const { ctx, page, errors } = await openInbox({ width: 1440, height: 900 }, '#/home')
    try {
      const strip = page.locator('[data-testid="inbox-withdrawn"]')
      await strip.waitFor({ state: 'visible', timeout: 8000 })
      // Collapsed by default: the strip shows, its gate row does not.
      if (await strip.locator('[data-testid="inbox-row"]').count()) fail('withdrawn: the strip is expanded by default')
      if ((await page.locator('[data-testid="inbox-row"][data-id="fx-gate-withdrawn"]').count()) !== 0) fail('withdrawn: the withdrawn gate is among the live rows')
      const toggle = strip.locator('[data-testid="inbox-withdrawn-toggle"]')
      if ((await toggle.getAttribute('aria-expanded')) !== 'false') fail('withdrawn: toggle is not aria-expanded=false while collapsed')
      // The strip's accessible name is "Withdrawn by owner" and its visible label reads the same
      // (the label is uppercased by CSS, so the visible text is compared case-insensitively).
      const accessibleName = await strip.getAttribute('aria-label')
      if (accessibleName !== 'Withdrawn by owner') fail(`withdrawn: strip accessible name is ${JSON.stringify(accessibleName)}, expected "Withdrawn by owner"`)
      const labelText = (await strip.locator('[data-testid="inbox-withdrawn-toggle"]').innerText()).replace(/\s+/g, ' ').trim()
      if (!/^withdrawn by owner\b/i.test(labelText)) fail(`withdrawn: strip reads ${JSON.stringify(labelText)}, not "Withdrawn by owner"`)
      // The badge counts the withdrawn gates, so a collapsed strip still says how many are in it.
      if (!/\b1\b/.test(labelText)) fail(`withdrawn: strip does not count its gates ${JSON.stringify(labelText)}`)
      log('withdrawn: collapsed "Withdrawn by owner" strip (accessible name + visible label), no withdrawn row among the live gates')
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'needs-decision-1440x900-withdrawn-collapsed.png') })

      await toggle.click()
      await page.locator('[data-testid="inbox-row"][data-id="fx-gate-withdrawn"]').waitFor({ state: 'visible', timeout: 4000 })
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') fail('withdrawn: toggle did not turn aria-expanded=true')
      // The expanded row is a withdrawn ask, not an answered one: muted styling must not relabel it.
      const withdrawnRow = page.locator('[data-testid="inbox-row"][data-id="fx-gate-withdrawn"]')
      if ((await withdrawnRow.getAttribute('data-bucket')) !== 'withdrawn') {
        fail(`withdrawn: the expanded row's data-bucket is ${JSON.stringify(await withdrawnRow.getAttribute('data-bucket'))}, expected "withdrawn"`)
      }
      // Expanded: the withdrawn row opens its card like any gate (a lead still cannot close it).
      await page.locator('[data-testid="inbox-row"][data-id="fx-gate-withdrawn"] button').click()
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="inbox-reading-pane"]')?.textContent || '').includes('Retire the legacy import path?'),
        null,
        { timeout: 5000 },
      )
      log('withdrawn: expands on tap and the withdrawn gate still opens its card')
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'needs-decision-1440x900-withdrawn-expanded.png') })

      // 1-tap dismiss: the strip goes for this session; the gate itself is untouched server-side.
      await strip.locator('[data-testid="inbox-withdrawn-dismiss"]').click()
      await strip.waitFor({ state: 'detached', timeout: 4000 })
      const row = (await (await fetch(`${BASE}/api/queue`)).json()).items.find((i) => i.id === 'fx-gate-withdrawn')
      if (!row || row.needs_you !== true || row.withdraw_requested !== true) fail('withdrawn: dismiss closed or un-flagged the gate; it must stay open')
      if (JSON.stringify(await gateIds(page)) !== JSON.stringify(['fx-gate-p0', 'fx-gate-other', 'fx-gate-red'])) fail('withdrawn: dismiss disturbed the live list')
      log('withdrawn: 1-tap Dismiss hides the strip for the session; the gate stays open')
    } finally {
      reportErrors('withdrawn', errors)
      await ctx.close()
    }
  }

  // 9d. Review PNGs across viewports, with the withdrawn strip expanded so a reviewer sees it.
  {
    await reset()
    const VIEWPORTS = [
      { name: '3440x1440', width: 3440, height: 1440 },
      { name: '1440x900', width: 1440, height: 900 },
      { name: '390x844', width: 390, height: 844 },
    ]
    for (const vp of VIEWPORTS) {
      const { ctx, page, errors } = await openInbox({ width: vp.width, height: vp.height }, '#/home')
      try {
        // The right rail (docked from 1600px) carries the same list and a card of its own, so a
        // page-level locator can resolve to two. Everything here asserts the main view's.
        const MAIN = 'main.am-main [data-testid="unified-inbox"]'
        // Ultrawide (>= 2200px) mirrors the list in the right rail, so the page carries two
        // "Withdrawn by owner" strips there. This is scoped to the main list and asserts the mirror.
        const strip = page.locator(`${MAIN} [data-testid="inbox-withdrawn"]`)
        await strip.waitFor({ state: 'visible', timeout: 8000 })
        const strips = await page.locator('[data-testid="inbox-withdrawn"]').count()
        if (strips !== (vp.width >= 2200 ? 2 : 1)) {
          fail(`needs-decision ${vp.name}: ${strips} withdrawn strip(s), expected ${vp.width >= 2200 ? '2 (main list + right rail)' : '1'}`)
        }
        if (vp.width > 768) {
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `needs-decision-${vp.name}-flat-list.png`) })
          // The Red Zone card: its strips carry the "per <owner> · <age>" provenance byline.
          await page.locator(`${MAIN} [data-testid="inbox-list"] [data-testid="inbox-row"][data-id="fx-gate-red"] button`).click()
          await page.waitForFunction(
            () => (document.querySelector('[data-testid="unified-inbox"] [data-testid="inbox-reading-pane"]')?.textContent || '').includes('Ship the retry patch behind a flag?'),
            null,
            { timeout: 5000 },
          )
          const provenance = page.locator(`${MAIN} [data-testid="inbox-reading-pane"] [data-testid$="-provenance"]`)
          await provenance.first().waitFor({ state: 'visible', timeout: 5000 })
          const labels = await provenance.allInnerTexts()
          if (!labels.length || labels.some((l) => !/^per .+ · .+$/.test(l.trim()))) {
            fail(`provenance ${vp.name}: strips do not read "per <owner> · <age>": ${JSON.stringify(labels)}`)
          } else if (!labels.some((l) => l.trim() === 'per lumen-park · 6h')) {
            fail(`provenance ${vp.name}: unassigned blocked Bead byline is missing "per lumen-park · 6h": ${JSON.stringify(labels)}`)
          } else if (labels.some((l) => /ses_/i.test(l))) {
            fail(`provenance ${vp.name}: byline leaks a raw session id: ${JSON.stringify(labels)}`)
          } else {
            log(`provenance ${vp.name}: ${labels.length} strip(s) read ${JSON.stringify(labels[0].trim())}`)
          }
          await settle(page)
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `needs-decision-${vp.name}-red-zone-card.png`) })
        } else {
          // Phone: the list, then the Red Zone card full screen.
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'needs-decision-390x844-list.png') })
          await page.locator(`${MAIN} [data-testid="inbox-list"] [data-testid="inbox-row"][data-id="fx-gate-red"] button`).click()
          await page.waitForFunction(
            () => (document.querySelector('[data-testid="unified-inbox"] [data-testid="inbox-reading-pane"]')?.textContent || '').includes('Ship the retry patch behind a flag?'),
            null,
            { timeout: 5000 },
          )
          await settle(page)
          // The top bar is one 44px row: "< id [Red Zone approval] … [1/5]". The status badge
          // cannot shrink (whitespace-nowrap, shrink-0), so on a phone the left group used to
          // overflow its box and paint the badge over the step pill. Nothing in the bar may overlap.
          const bar = page.locator(`${MAIN} [data-testid="inbox-reading-pane"] header`)
          const badge = bar.locator('[data-slot="badge"]').first()
          const stepper = bar.locator('[data-testid="ask-stepper"]')
          await stepper.waitFor({ state: 'visible', timeout: 4000 })
          const barPosition = await bar.evaluate((el) => getComputedStyle(el).position)
          if (barPosition !== 'sticky') fail(`needs-decision ${vp.name}: the Prev/Next chevrons are not in a sticky header (position=${barPosition})`)
          for (const name of ['Previous ask (k)', 'Next ask (j)']) {
            const box = await stepper.getByRole('button', { name }).boundingBox()
            if (!box || box.width < 36 || box.height < 36) {
              fail(`needs-decision ${vp.name}: ${name} is ${box ? `${box.width.toFixed(1)}x${box.height.toFixed(1)}` : 'missing'}, expected >=36px tap target`)
            }
          }
          const [bb, sb, hb] = [await badge.boundingBox(), await stepper.boundingBox(), await bar.boundingBox()]
          if (!bb || !sb || !hb) {
            fail(`needs-decision ${vp.name}: could not measure the top bar ${JSON.stringify([bb, sb, hb])}`)
          } else {
            const overlapX = Math.min(bb.x + bb.width, sb.x + sb.width) - Math.max(bb.x, sb.x)
            const overlapY = Math.min(bb.y + bb.height, sb.y + sb.height) - Math.max(bb.y, sb.y)
            if (overlapX > 0 && overlapY > 0) {
              fail(`needs-decision ${vp.name}: the status badge overlaps the step pill by ${overlapX.toFixed(0)}x${overlapY.toFixed(0)}px (badge ${JSON.stringify(bb)}, pill ${JSON.stringify(sb)})`)
            }
            if (bb.x < hb.x - 0.5 || bb.x + bb.width > hb.x + hb.width + 0.5) {
              fail(`needs-decision ${vp.name}: the status badge escapes the top bar (badge ${JSON.stringify(bb)}, bar ${JSON.stringify(hb)})`)
            }
            // Every bar child sits inside the bar, and the bar itself is exactly one row tall.
            const outside = await bar.evaluate((el) => {
              const bar = el.getBoundingClientRect()
              return [...el.querySelectorAll('[data-slot="badge"], [data-testid="ask-stepper"], button')]
                .map((child) => ({ label: child.getAttribute('aria-label') || child.getAttribute('title') || (child.textContent || '').trim().slice(0, 24), r: child.getBoundingClientRect() }))
                .filter(({ r }) => r.width > 0 && (r.right > bar.right + 0.5 || r.left < bar.left - 0.5 || r.bottom > bar.bottom + 0.5 || r.top < bar.top - 0.5))
                .map(({ label, r }) => `${JSON.stringify(label)} [${r.left.toFixed(0)},${r.top.toFixed(0)} ${r.width.toFixed(0)}x${r.height.toFixed(0)}]`)
            })
            if (outside.length) fail(`needs-decision ${vp.name}: top-bar control(s) escape the bar: ${outside.join('; ')}`)
            if (hb.height > 45) fail(`needs-decision ${vp.name}: the top bar is ${hb.height.toFixed(0)}px tall, expected one 44px row`)
            // Not overlapping is not enough: the Red Zone status is the one thing the founder must
            // not miss on a phone, so the badge's label reads in full (never an ellipsis).
            const clipped = await badge.evaluate((el) => {
              const label = el.querySelector('span.truncate') || el
              return label.scrollWidth > label.clientWidth + 1 ? `${label.textContent} (${label.scrollWidth}px in ${label.clientWidth}px)` : ''
            })
            if (clipped) fail(`needs-decision ${vp.name}: the status badge truncates to an ellipsis: ${clipped}`)
            log(`needs-decision ${vp.name}: the top bar keeps the status badge clear of the step pill, label untruncated`)
          }
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'needs-decision-390x844-red-zone-card.png') })
        }
        const overflow = await OVERFLOW(page)
        if (overflow) fail(`needs-decision ${vp.name}: horizontal overflow (${overflow})`)
      } finally {
        reportErrors(`needs-decision ${vp.name}`, errors)
        await ctx.close()
      }
    }
  }
}

await browser.close()
if (failures.length) {
  console.error(`\n${failures.length} inbox Home gate failure(s)`)
  process.exit(1)
}
console.log('\ninbox Home gates passed')
