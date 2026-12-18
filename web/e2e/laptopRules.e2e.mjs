/**
 * Binding behavioural gate for the laptop rules:
 *   - under 1600px the Inbox rail is an overlay, closed by default, toggled by
 *     Cmd+I / Ctrl+I, closed by Escape or a click outside, and it never causes
 *     horizontal overflow (including the 390x844 phone);
 *   - at >= 1600px the rail stays docked as before;
 *   - the 4x1 layout option is disabled under 1800px with a tooltip, and an
 *     active 4x1 layout falls back to an allowed layout when the window shrinks
 *     below 1800px;
 *   - no horizontal overflow at 1440x900, 2560x1440 and 390x844.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos and leads only, no real session, path or host.
 *
 *   node e2e/laptopRules.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, slotsDoc } from './seedLayout.mjs'
import { READ_SLOTS_EXPR } from './slotsDocument.mjs'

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

const PAIR = slotsDoc({
  visible: 2,
  preset: 'row',
  slots: [
    { targetName: 'lumen-park:oc', url: '/session/ses_lumen_park', kind: 'opencode' },
    { targetName: 'lumen-park:agy', url: 'agy-acp://lumen-park%3Aagy', kind: 'agy' },
  ],
})
const QUAD = slotsDoc({
  visible: 4,
  preset: 'row',
  slots: [
    { targetName: 'lumen-park:agy', url: 'agy-acp://lumen-park%3Aagy', kind: 'agy' },
    { targetName: 'lumen-park:oc', url: '/session/ses_lumen_park', kind: 'opencode' },
    { targetName: 'quill-ferry:agy', url: 'agy-acp://quill-ferry%3Aagy', kind: 'agy' },
    { targetName: 'orchid-bay:agy', url: 'agy-acp://orchid-bay%3Aagy', kind: 'agy' },
  ],
})

const RAIL = '[data-testid="inbox-rail"]'
const LAYOUT_4X1 = '[data-testid="layout-4x1"]'

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

async function openPair(page) {
  await openSeededSessions(page, `${BASE}/#/s`, PAIR, {
    headerSelector: 'header[aria-label="Session"]',
    phoneSelector: '.oc-phone-bar',
  })
}

async function openQuad(page) {
  await openSeededSessions(page, `${BASE}/#/s`, QUAD, {
    headerSelector: 'header[aria-label="Session"]',
    phoneSelector: '.oc-phone-bar',
  })
}

async function openRoute(page, hash) {
  await page.goto(`${BASE}/#${hash}`)
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(250)
}

const railBox = (page) => page.locator(RAIL).boundingBox()
const railPosition = (page) => page.locator(RAIL).evaluate((el) => getComputedStyle(el).position)
const noHorizontalOverflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

// ---- 1. Overlay under 1600px: closed by default, Cmd/Ctrl+I, Esc, click outside ----
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openPair(page)
  if ((await page.locator(RAIL).count()) !== 0) fail('overlay-1440: rail is not closed by default')
  else log('overlay-1440: rail starts closed')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'laptop-rules-rail-overlay-closed-1440x900.png') })

  await page.keyboard.press('Control+i')
  await page.locator(RAIL).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('overlay-1440: Ctrl+I did not open the rail'))
  if ((await page.locator(RAIL).count()) === 0) {
    fail('overlay-1440: rail missing after Ctrl+I')
  } else {
    if ((await railPosition(page)) !== 'fixed') fail(`overlay-1440: rail position is ${await railPosition(page)}, expected fixed overlay`)
    else log('overlay-1440: Ctrl+I opens the rail as a fixed overlay')
    const box = await railBox(page)
    if (!box || box.x < -1 || box.x + box.width > 1441) fail(`overlay-1440: overlay extends outside the viewport (${JSON.stringify(box)})`)
    else log('overlay-1440: overlay sits inside the viewport')
    if ((await page.locator(RAIL).getAttribute('data-docked')) === 'true') fail('overlay-1440: overlay rail is marked data-docked=true')
    if ((await page.locator(RAIL).getAttribute('data-overlay')) !== 'true') fail('overlay-1440: overlay rail is not marked data-overlay=true')
    if (!(await noHorizontalOverflow(page))) fail('overlay-1440: horizontal overflow with the overlay open')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'laptop-rules-rail-overlay-open-1440x900.png') })
  }

  await page.keyboard.press('Escape')
  await page.waitForTimeout(250)
  if ((await page.locator(RAIL).count()) !== 0) fail('overlay-1440: Escape did not close the overlay')
  else log('overlay-1440: Escape closes the overlay')

  // Cmd+I also opens it (Meta+i on the desktop shortcut), and a click outside closes it.
  await page.keyboard.press('Meta+i')
  await page.locator(RAIL).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('overlay-1440: Cmd+I did not open the rail'))
  if ((await page.locator(RAIL).count()) === 0) {
    fail('overlay-1440: rail missing after Cmd+I')
  } else {
    log('overlay-1440: Cmd+I opens the rail')
    await page.mouse.click(40, 300)
    await page.waitForTimeout(250)
    if ((await page.locator(RAIL).count()) !== 0) fail('overlay-1440: clicking outside did not close the overlay')
    else log('overlay-1440: clicking outside closes the overlay')
  }
  await ctx.close()
}

// ---- 2. Phone 390x844: the same overlay, clamped inside the viewport ----
{
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await openRoute(page, '/needs')
  if ((await page.locator(RAIL).count()) !== 0) fail('overlay-390: rail is not closed by default')
  if (!(await noHorizontalOverflow(page))) fail('overlay-390: horizontal overflow with the overlay closed')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'laptop-rules-rail-overlay-closed-390x844.png') })

  await page.keyboard.press('Control+i')
  await page.locator(RAIL).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('overlay-390: Ctrl+I did not open the rail'))
  if ((await page.locator(RAIL).count()) > 0) {
    if ((await railPosition(page)) !== 'fixed') fail(`overlay-390: rail position is ${await railPosition(page)}, expected fixed overlay`)
    const box = await railBox(page)
    if (!box || box.x < -1 || box.x + box.width > 391) fail(`overlay-390: overlay extends outside the 390px viewport (${JSON.stringify(box)})`)
    else log('overlay-390: overlay fits inside the 390px viewport')
    if (!(await noHorizontalOverflow(page))) fail('overlay-390: horizontal overflow with the overlay open')
    else log('overlay-390: no horizontal overflow with the overlay open')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'laptop-rules-rail-overlay-open-390x844.png') })
    await page.keyboard.press('Escape')
    await page.waitForTimeout(250)
    if ((await page.locator(RAIL).count()) !== 0) fail('overlay-390: Escape did not close the overlay')
    else log('overlay-390: Escape closes the overlay')
  }
  await ctx.close()
}

// ---- 3. At >= 1600px the rail stays docked as before (ultrawide) ----
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openQuad(page)
  if ((await page.locator(RAIL).count()) !== 1) fail('docked-3440: expected one docked rail by default')
  else {
    const pos = await railPosition(page)
    if (pos === 'fixed') fail('docked-3440: rail is fixed instead of docked')
    else log(`docked-3440: rail is docked (position ${pos})`)
    if ((await page.locator(RAIL).getAttribute('data-docked')) !== 'true') fail('docked-3440: docked rail is not marked data-docked=true')
    if ((await page.locator(RAIL).getAttribute('data-overlay')) === 'true') fail('docked-3440: docked rail is marked as an overlay')
    const box = await railBox(page)
    if (!box || box.width < 440 || box.width > 481 || Math.abs(box.x + box.width - 3440) > 1) fail(`docked-3440: rail not 440-480px flush right (${JSON.stringify(box)})`)
    if (!(await noHorizontalOverflow(page))) fail('docked-3440: horizontal overflow with the docked rail open')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'laptop-rules-rail-docked-open-3440x1440.png') })
  }

  // Cmd+I still toggles the docked rail closed and back open.
  await page.keyboard.press('Control+i')
  await page.waitForTimeout(300)
  if ((await page.locator(RAIL).count()) !== 0) fail('docked-3440: Ctrl+I did not close the docked rail')
  else log('docked-3440: Ctrl+I closes the docked rail')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'laptop-rules-rail-docked-closed-3440x1440.png') })
  await page.keyboard.press('Control+i')
  await page.locator(RAIL).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('docked-3440: Ctrl+I did not reopen the docked rail'))
  if ((await page.locator(RAIL).count()) === 1) log('docked-3440: Ctrl+I reopens the docked rail')

  // 4x1 is enabled at 3440 (>= 1800).
  if (await page.locator(LAYOUT_4X1).isDisabled().catch(() => true)) fail('docked-3440: 4x1 control is disabled at 3440')
  else log('docked-3440: 4x1 control is enabled')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'laptop-rules-4x1-enabled-3440x1440.png') })
  await ctx.close()
}

// ---- 4. 4x1 disabled under 1800px with a tooltip; shrink falls back ----
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openPair(page)
  const btn = page.locator(LAYOUT_4X1)
  if ((await btn.count()) !== 1) {
    fail('quad-1440: layout-4x1 control missing')
  } else if (!(await btn.isDisabled())) {
    fail('quad-1440: 4x1 control is still enabled at 1440')
  } else {
    log('quad-1440: 4x1 control is disabled at 1440')
    const title = await btn.getAttribute('title')
    if (!/1800/.test(title || '')) fail(`quad-1440: disabled 4x1 title does not explain the 1800px minimum (${JSON.stringify(title)})`)
    await page.locator('[data-testid="layout-4x1-disabled-wrapper"]').hover()
    const tip = page.locator('[data-testid="layout-4x1-tooltip"]')
    await tip.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('quad-1440: tooltip did not appear on hover'))
    if ((await tip.count()) > 0) {
      const text = await tip.innerText()
      if (!/1800/.test(text) || !/wide|wider|window|screen/i.test(text)) fail(`quad-1440: tooltip copy does not explain the minimum (${JSON.stringify(text)})`)
      else log(`quad-1440: tooltip explains the minimum (${JSON.stringify(text)})`)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'laptop-rules-4x1-disabled-tooltip-1440x900.png') })
    }
  }
  // The other layout choices stay available.
  for (const choice of ['1', '2x1', '2x2']) {
    if (await page.locator(`[data-testid="layout-${choice}"]`).isDisabled().catch(() => true)) fail(`quad-1440: layout ${choice} should stay enabled`)
  }
  if ((await page.locator('.oc-session').getAttribute('data-slots')) !== '2') fail('quad-1440: disabled 4x1 changed the active layout')
  await ctx.close()
}

// ---- 5. Active 4x1 shrinks below 1800: fall back to the next allowed layout ----
{
  const { ctx, page } = await newPage({ width: 1800, height: 1000 })
  await openPair(page)
  if (await page.locator(LAYOUT_4X1).isDisabled().catch(() => true)) fail('shrink-1800: 4x1 is disabled at exactly 1800')
  else {
    await page.locator(LAYOUT_4X1).click()
    await page.locator('[data-testid="quad-grid"][data-arrangement="row"]').waitFor({ timeout: 5000 }).catch(() => fail('shrink-1800: 4x1 did not activate at 1800'))
    log('shrink-1800: 4x1 activates at 1800')
  }
  await page.setViewportSize({ width: 1600, height: 900 })
  await page.waitForTimeout(500)
  if (!(await page.locator(LAYOUT_4X1).isDisabled().catch(() => false))) fail('shrink-1600: 4x1 control did not become disabled at 1600')
  if ((await page.locator('.oc-session').getAttribute('data-slots')) !== '2') {
    fail(`shrink-1600: active 4x1 did not fall back to a two-pane layout (data-slots=${await page.locator('.oc-session').getAttribute('data-slots')})`)
  } else if ((await page.locator('[data-testid="quad-grid"][data-arrangement="row"]').count()) !== 0) {
    fail('shrink-1600: the four-across grid is still rendered below 1800')
  } else {
    log('shrink-1600: active 4x1 fell back to 2x1 below 1800')
  }
  const persisted = await page.evaluate(READ_SLOTS_EXPR)
  if (persisted?.visible === 4 && persisted?.preset !== 'grid') fail(`shrink-1600: persisted laptop profile still holds 4x1 (${JSON.stringify(persisted?.visible)})`)
  else log('shrink-1600: the laptop profile no longer holds 4x1')
  if (!(await noHorizontalOverflow(page))) fail('shrink-1600: horizontal overflow after the fallback')
  await ctx.close()
}

// ---- 6. Shared no-horizontal-overflow smoke at the three sizes ----
{
  for (const [width, height] of [[1440, 900], [2560, 1440], [390, 844]]) {
    const { ctx, page } = await newPage({ width, height })
    for (const hash of ['/', '/needs', '/s']) {
      await openRoute(page, hash)
      if (!(await noHorizontalOverflow(page))) fail(`overflow-${width}: ${hash} has horizontal overflow`)
      if (width < 1600) {
        await page.keyboard.press('Control+i')
        await page.locator(RAIL).waitFor({ state: 'visible', timeout: 4000 }).catch(() => {})
        if ((await page.locator(RAIL).count()) > 0) {
          if (!(await noHorizontalOverflow(page))) fail(`overflow-${width}: ${hash} has horizontal overflow with the overlay open`)
          await page.keyboard.press('Escape')
          await page.waitForTimeout(150)
        }
      }
    }
    log(`overflow-${width}: no horizontal overflow across routes`)
    await ctx.close()
  }
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nlaptop rules e2e: all gates passed')
