/**
 * Binding behavioural gate for the "While you were away" banner and the
 * degraded-source warning strip, against the synthetic fixture backend.
 *
 *   node e2e/awayBanner.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. a short absence (<5m) with a queue delta shows no banner;
 *   2. an absence of at least five minutes with a new Needs-you ask shows the
 *      deterministic "While you were away" banner in the real Sidebar, and
 *      Dismiss hides it;
 *   3. active fixture soft alerts describing an unavailable source render the
 *      degraded-source warning strip through the real App -> Sidebar -> AwayBanner
 *      wiring;
 *   4. no horizontal overflow and review PNGs at 3440x1440, 1440x900 and
 *      390x844 in SHOTS_DIR (away-banner-<WxH>.png, degraded-source-<WxH>.png).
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

const reset = () => fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
const fixturePost = (p) => fetch(`${BASE}${p}`, { method: 'POST' })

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

/** Deterministic visibility and clock control, installed before app scripts run. */
async function installAwayClock(page) {
  await page.addInitScript(() => {
    let hidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') })
    const realNow = Date.now.bind(Date)
    const state = {
      offsetMs: 0,
      setHidden(next) {
        hidden = next
        document.dispatchEvent(new Event('visibilitychange'))
      },
    }
    window.__e2eAway = state
    Date.now = () => realNow() + state.offsetMs
  })
}

const setHidden = (page, hidden) => page.evaluate((h) => window.__e2eAway.setHidden(h), hidden)
const advanceAway = (page, ms) => page.evaluate((n) => { window.__e2eAway.offsetMs += n }, ms)

/** Wait until the live queue has been pushed and the Sidebar's needs badge changed. */
async function waitForSidebarCount(page, previous) {
  await page.waitForFunction(
    ({ prev }) => {
      const el = document.querySelector('.am-sidebar [data-testid="inbox-count"]')
      const text = el ? (el.textContent || '').trim() : ''
      return text !== prev && text !== ''
    },
    { prev: previous },
    { timeout: 10000 },
  )
}

async function sidebarCount(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.am-sidebar [data-testid="inbox-count"]')
    return el ? (el.textContent || '').trim() : ''
  })
}

/** Open Home and make the Sidebar visible (on a phone, open the Sessions sheet). */
async function openAppWithSidebar(page, width) {
  await page.goto(`${BASE}/#/home`)
  await page.locator('.am-sidebar[data-variant="side"]').waitFor({ timeout: 15000 }).catch(() => {})
  if (width < 768) {
    const sessions = page.locator('nav[aria-label="Primary"] button', { hasText: 'Sessions' }).first()
    await sessions.waitFor({ timeout: 15000 })
    await sessions.click()
    const sheet = page.locator('.am-sidebar[data-variant="sheet"]')
    if (!(await sheet.isVisible().catch(() => false))) {
      await page.waitForTimeout(250)
      await sessions.click()
    }
    await sheet.waitFor({ state: 'visible', timeout: 10000 })
  } else {
    await page.locator('.am-sidebar[data-variant="side"]').waitFor({ state: 'visible', timeout: 15000 })
  }
  await settle(page)
}

async function newPage(browser, width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  await installAwayClock(page)
  return { ctx, page, errors }
}

const browser = await chromium.launch()

// ---- 1. Short absence with a delta stays silent
{
  await reset()
  const { ctx, page, errors } = await newPage(browser, 1440, 900)
  try {
    await openAppWithSidebar(page, 1440)
    const before = await sidebarCount(page)
    await setHidden(page, true)
    await fixturePost('/__fixture/away-gate?on=1')
    await waitForSidebarCount(page, before)
    await advanceAway(page, 30_000)
    await setHidden(page, false)
    await page.waitForTimeout(300)
    if (await page.locator('[data-testid="away-banner"]').count()) {
      fail('short-absence: a <5m absence still showed the away banner')
    } else {
      log('short-absence: a <5m absence with a queue delta shows no banner')
    }
    for (const e of errors) fail(`short-absence: ${e}`)
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 2. Long absence shows the deterministic delta banner and Dismiss hides it
{
  await reset()
  const { ctx, page, errors } = await newPage(browser, 1440, 900)
  try {
    await openAppWithSidebar(page, 1440)
    const before = await sidebarCount(page)
    await setHidden(page, true)
    await fixturePost('/__fixture/away-gate?on=1')
    await waitForSidebarCount(page, before)
    await advanceAway(page, 6 * 60_000)
    await setHidden(page, false)
    const banner = page.locator('.am-sidebar [data-testid="away-banner"]')
    await banner.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const text = ((await banner.textContent().catch(() => '')) || '').trim()
    if (!/While you were away: 1 need you/.test(text)) {
      fail(`long-absence: away banner text was ${JSON.stringify(text)}`)
    } else {
      log(`long-absence: banner shows the deterministic delta ("${text}")`)
    }
    await page.locator('.am-sidebar [data-testid="away-banner-dismiss"]').click().catch(() => {})
    await page.waitForTimeout(200)
    if (await banner.count()) fail('long-absence: Dismiss did not hide the banner')
    else log('long-absence: Dismiss hides the banner')
    for (const e of errors) fail(`long-absence: ${e}`)
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 3 + 4. Per-viewport live wiring: degraded-source strip and away banner screenshots
const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]

for (const vp of VIEWPORTS) {
  await reset()
  const { ctx, page, errors } = await newPage(browser, vp.width, vp.height)
  try {
    await openAppWithSidebar(page, vp.width)

    // Degraded-source warning strip through the real App/Sidebar wiring.
    await fixturePost('/__fixture/soft-alerts?degraded=1')
    const warning = page.locator('.am-sidebar [data-testid="degraded-source-warning"]')
    await warning.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const warnText = ((await warning.textContent().catch(() => '')) || '').trim()
    if (!/Source degraded/.test(warnText) || !/fixture-sync: Fixture source unavailable/.test(warnText)) {
      fail(`${vp.tag}: degraded-source warning strip missing (got ${JSON.stringify(warnText)})`)
    } else {
      log(`${vp.tag}: degraded-source warning strip renders from active fixture soft alerts`)
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow) fail(`${vp.tag}: horizontal overflow with degraded warning`)
    else log(`${vp.tag}: no horizontal overflow with degraded warning`)
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, `degraded-source-${vp.tag}.png`) })
    }

    // Away banner after a >=5m absence with a queue delta.
    await fixturePost('/__fixture/soft-alerts?degraded=0')
    await warning.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
    const before = await sidebarCount(page)
    await setHidden(page, true)
    await fixturePost('/__fixture/away-gate?on=1')
    await waitForSidebarCount(page, before)
    await advanceAway(page, 6 * 60_000)
    await setHidden(page, false)
    const banner = page.locator('.am-sidebar [data-testid="away-banner"]')
    await banner.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const text = ((await banner.textContent().catch(() => '')) || '').trim()
    if (!/While you were away: 1 need you/.test(text)) {
      fail(`${vp.tag}: away banner missing after 6m (got ${JSON.stringify(text)})`)
    } else {
      log(`${vp.tag}: away banner renders after a 6m absence with a new ask`)
    }
    const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow2) fail(`${vp.tag}: horizontal overflow with away banner`)
    else log(`${vp.tag}: no horizontal overflow with away banner`)
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, `away-banner-${vp.tag}.png`) })
    }
    for (const e of errors) fail(`${vp.tag}: ${e}`)
  } finally {
    await ctx.close()
    await reset()
  }
}

await browser.close()
if (failures.length) {
  console.error(`away-banner: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('away-banner: short absence suppressed, long absence banner, and degraded-source warning wired live')
