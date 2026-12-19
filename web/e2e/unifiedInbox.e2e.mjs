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
 *      Updates; gates are ordered Priority then Everything else, oldest wait
 *      first, and Updates newest first;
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
 *      widget protocol content full height, display only: no gate control, and
 *      nothing is ever written to `/api/answer`;
 *   8. zero horizontal overflow and review PNGs at 3440x1440, 1440x900, 390x844
 *      after animations have settled: inbox-home-*.png, inbox-briefing-*.png and
 *      inbox-artifact-*.png.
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
    const gateIds = await page.locator('[data-testid="inbox-section-decisions"] [data-testid="inbox-row"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-id')))
    if (JSON.stringify(gateIds) !== JSON.stringify(['fx-gate-red', 'fx-gate-blocks', 'fx-gate-other'])) {
      fail(`order: gates are ${JSON.stringify(gateIds)}, expected Priority oldest wait first then Everything else`)
    } else {
      log('order: gates are Priority (oldest wait first) then Everything else')
    }
    const selectedId = await page.locator('[data-testid="inbox-row"][data-selected="true"]').first().getAttribute('data-id')
    if (selectedId !== 'fx-gate-red') fail(`selection: default gate is ${JSON.stringify(selectedId)}, expected fx-gate-red`)
    else log('selection: first Priority gate is selected by default')
    if (!(await page.locator('[data-testid="inbox-reading-pane"]').innerText()).includes('Ship the retry patch behind a flag?')) {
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
    if (JSON.stringify(needsGateIds) !== JSON.stringify(gateIds) || needsSelected !== 'fx-gate-red') {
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

    await page.goto(`${BASE}/#/home`)
    await page.locator('[data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 10000 })
    await settle(page)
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

// ---- 7. Discussions & Artifacts: widget content, display only ------------------------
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

    // Display only: a choices widget is not a gate and has nothing to click.
    if ((await pane.locator('[data-testid="ask-approve"]').count()) !== 0) fail('artifact pane: a widget rendered gate approval controls')
    if ((await pane.locator('button, a, input, select, textarea').count()) > 1) {
      // Only the "Open session" jump may be a control; the widget itself has none.
      const controls = await pane.locator('button, a, input, select, textarea').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid') || el.tagName.toLowerCase()))
      fail(`artifact pane: widget rendered interactive controls: ${JSON.stringify(controls)}`)
    } else {
      log('artifact pane: the widgets render no controls (display only)')
    }
    if ((await choices.locator('button, [role="button"], [role="radio"], [role="option"], input').count()) !== 0) fail('artifact pane: choices options are selectable controls')
    else log('artifact pane: choices options are plain list items, not options to pick')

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

// ---- 8. Right rail: the same unified inbox, stacked, with no Inbox/Feed tabs ----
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

      const tabSelectors = [
        '[data-testid="inbox-rail-tab-inbox"]',
        '[data-testid="inbox-rail-tab-feed"]',
        '[role="tab"]',
        '[role="tablist"]',
      ]
      const tabs = await rail.locator(tabSelectors.join(', ')).count()
      if (tabs !== 0) fail(`rail-${width}: expected no Inbox/Feed tabs, found ${tabs}`)
      else log(`rail-${width}: no Inbox/Feed tabs`)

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

await browser.close()
if (failures.length) {
  console.error(`\n${failures.length} inbox Home gate failure(s)`)
  process.exit(1)
}
console.log('\ninbox Home gates passed')
