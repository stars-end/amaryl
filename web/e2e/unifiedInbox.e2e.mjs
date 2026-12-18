/**
 * Binding gate for Home as the Unified Priority Inbox.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos, leads and gates only, no real session, path or host.
 *
 *   node e2e/inboxHome.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. `#/home` and `#/needs` land on the same inbox; Needs Decision sits above
 *      Updates and gates are ordered Priority then Everything else, oldest wait
 *      first, then Updates newest first;
 *   2. selecting a gate opens the existing decision card and Approve still
 *      requires the passkey confirmation (no `/api/answer` write before confirm);
 *   3. selecting an Update opens a compact receipt with its PR/session link;
 *   4. an empty Needs Decision section collapses to the one-line `0 gates` pill;
 *   5. phone is list -> detail with a Back control for gates and updates;
 *   6. zero horizontal overflow and review PNGs at 3440x1440, 1440x900, 390x844
 *      after animations have settled: inbox-home-3440x1440.png,
 *      inbox-home-1440x900.png, inbox-home-390x844-list.png and
 *      inbox-home-390x844-detail.png.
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
  await page.locator('[data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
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
    const sections = await page
      .locator('[data-testid="inbox-section-decisions"], [data-testid="inbox-section-updates"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-section')))
    if (JSON.stringify(sections) !== JSON.stringify(['decisions', 'updates'])) {
      fail(`sections: expected Needs Decision then Updates, got ${JSON.stringify(sections)}`)
    } else {
      log('sections: Needs Decision then Updates')
    }
    const headings = await page
      .locator('[data-testid="inbox-section-decisions"] h2, [data-testid="inbox-section-updates"] h2')
      .evaluateAll((els) => els.map((el) => (el.textContent || '').trim()))
    if (!headings.includes('Needs Decision') || !headings.includes('Updates')) {
      fail(`sections: headings missing ${JSON.stringify(headings)}`)
    } else {
      log('sections: headings read Needs Decision and Updates')
    }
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
    if ((await page.locator('[data-testid="update-receipt"]').count()) !== 1) {
      fail('empty gates: reading pane should fall back to the first update')
    } else {
      log('empty gates: reading pane falls back to the first update')
    }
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

// ---- 6. No horizontal overflow + review PNGs across viewports ----------------------
{
  const VIEWPORTS = [
    { name: '3440x1440', width: 3440, height: 1440 },
    { name: '1440x900', width: 1440, height: 900 },
    { name: '390x844', width: 390, height: 844 },
  ]
  for (const vp of VIEWPORTS) {
    const { ctx, page, errors } = await openInbox({ width: vp.width, height: vp.height }, '#/home')
    try {
      const overflow = await OVERFLOW(page)
      if (overflow) fail(`${vp.name} home: horizontal overflow (${overflow})`)
      else log(`${vp.name} home: no horizontal overflow`)
      if (SHOTS) {
        const shot = vp.width === 390 ? 'inbox-home-390x844-list.png' : `inbox-home-${vp.name}.png`
        await page.screenshot({ path: path.join(SHOTS, shot) })
      }

      if (vp.width > 768) {
        const update = page.locator('[data-testid="inbox-update-row"][data-id="shipped:fx-shipped-1"]')
        await update.scrollIntoViewIfNeeded()
        await update.locator('button').click()
        await page.locator('[data-testid="update-receipt"]').waitFor({ state: 'visible', timeout: 5000 })
        await settle(page)
        const detailOverflow = await OVERFLOW(page)
        if (detailOverflow) fail(`${vp.name} update detail: horizontal overflow (${detailOverflow})`)
        else log(`${vp.name} update detail: no horizontal overflow`)
      } else {
        await page.locator('[data-testid="inbox-row"][data-id="fx-gate-other"] button').click()
        await page.locator('[data-testid="inbox-reading-pane"]').waitFor({ state: 'visible', timeout: 5000 })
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
