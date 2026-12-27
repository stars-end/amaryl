/**
 * Binding behavioural gate for the "While you were away" banner and the
 * degraded-source warning strip, against the synthetic fixture backend.
 *
 *   node e2e/awayBanner.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. a short absence (<5m) with a queue delta shows no banner;
 *   2. an absence of at least five minutes with a new Needs-you ask shows the
 *      deterministic "While you were away" banner in the expanded desktop Sidebar,
 *      exactly once (never duplicated by the shell), and Dismiss hides it;
 *   3. with the desktop Sidebar collapsed, the banner and degraded-source strip
 *      move into the app shell (visible, exactly once), and the away-banner host
 *      carries the pt-2 top padding;
 *   4. on a phone (390x844) the banner and degraded-source strip are visible in
 *      the app shell without opening the Sessions sheet, and desktop expanded
 *      keeps a single banner/host in the sidebar;
 *   5. active fixture soft alerts describing an unavailable source render the
 *      degraded-source warning strip through the real App -> AwayBanner wiring;
 *   6. no horizontal overflow and review PNGs at 3440x1440, 1440x900 and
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

/** A per-viewport indicator that the live queue absorbed the away-gate push. */
async function needsIndicator(page, { phone, collapsed = false }) {
  return page.evaluate(
    ({ isPhone, isCollapsed }) => {
      if (isPhone) {
        const el = document.querySelector('.am-tabbar > button:first-of-type span.absolute')
        return 'badge:' + (el ? (el.textContent || '').trim() : '')
      }
      if (!isCollapsed) {
        const el = document.querySelector('.am-sidebar [data-testid="inbox-count"]')
        if (el) return 'badge:' + (el.textContent || '').trim()
      }
      return 'rows:' + document.querySelectorAll('[data-testid="inbox-row"]').length
    },
    { isPhone: phone, isCollapsed: collapsed },
  )
}

async function waitForNeedsDelta(page, opts, previous) {
  await page.waitForFunction(
    ({ prev, isPhone, isCollapsed }) => {
      let now
      if (isPhone) {
        const el = document.querySelector('.am-tabbar > button:first-of-type span.absolute')
        now = 'badge:' + (el ? (el.textContent || '').trim() : '')
      } else if (!isCollapsed) {
        const el = document.querySelector('.am-sidebar [data-testid="inbox-count"]')
        if (el) now = 'badge:' + (el.textContent || '').trim()
      }
      if (now === undefined) now = 'rows:' + document.querySelectorAll('[data-testid="inbox-row"]').length
      return now !== prev && !now.endsWith(':') && now !== 'rows:0'
    },
    { prev: previous, isPhone: opts.phone, isCollapsed: opts.collapsed },
    { timeout: 10000 },
  )
}

async function bannerCounts(page) {
  return page.evaluate(() => ({
    banners: document.querySelectorAll('[data-testid="away-banner"]').length,
    hosts: document.querySelectorAll('[data-testid="away-banner-host"]').length,
    warnings: document.querySelectorAll('[data-testid="degraded-source-warning"]').length,
  }))
}

async function hostPaddingTop(page) {
  return page.evaluate(() => {
    const host = document.querySelector('[data-testid="away-banner-host"]')
    if (!host) return null
    const rootSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    return {
      hasPt2: host.classList.contains('pt-2'),
      padding: getComputedStyle(host).paddingTop,
      expected: `${rootSize * 0.5}px`,
    }
  })
}

/** Open Home. Phones stay in the shell (the Sessions sheet stays closed); desktop expands or collapses. */
async function openApp(page, width, { collapsed = false } = {}) {
  await page.goto(`${BASE}/#/home`)
  await page.locator('[data-testid="unified-inbox"]').first().waitFor({ state: 'visible', timeout: 15000 })
  if (width < 768) {
    await page.locator('.am-tabbar').waitFor({ state: 'visible', timeout: 15000 })
    if ((await page.locator('.am-sheet').count()) !== 0) fail('phone: the Sessions sheet opened by itself')
  } else {
    await page.locator('.am-sidebar[data-variant="side"]').waitFor({ state: 'visible', timeout: 15000 })
    if (collapsed) {
      await page.locator('.am-sidebar button[aria-label="Collapse sidebar"]').click()
      await page.locator('.am-sidebar[data-open="false"]').waitFor({ state: 'visible', timeout: 10000 })
    }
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
    await openApp(page, 1440)
    const before = await needsIndicator(page, { phone: false })
    await setHidden(page, true)
    await fixturePost('/__fixture/away-gate?on=1')
    await waitForNeedsDelta(page, { phone: false, collapsed: false }, before)
    await advanceAway(page, 30_000)
    await setHidden(page, false)
    await page.waitForTimeout(300)
    const counts = await bannerCounts(page)
    if (counts.banners !== 0) {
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

// ---- 2. Long absence shows the deterministic delta banner in the expanded sidebar, once
{
  await reset()
  const { ctx, page, errors } = await newPage(browser, 1440, 900)
  try {
    await openApp(page, 1440)
    const before = await needsIndicator(page, { phone: false })
    await setHidden(page, true)
    await fixturePost('/__fixture/away-gate?on=1')
    await waitForNeedsDelta(page, { phone: false, collapsed: false }, before)
    await advanceAway(page, 6 * 60_000)
    await setHidden(page, false)
    const banner = page.locator('.am-sidebar[data-variant="side"] [data-testid="away-banner"]')
    await banner.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const text = ((await banner.textContent().catch(() => '')) || '').trim()
    if (!/While you were away: 1 need you/.test(text)) {
      fail(`long-absence: away banner text was ${JSON.stringify(text)}`)
    } else {
      log(`long-absence: banner shows the deterministic delta ("${text}")`)
    }
    const counts = await bannerCounts(page)
    if (counts.banners !== 1 || counts.hosts !== 1) {
      fail(`long-absence: expected one banner and host, got ${JSON.stringify(counts)}`)
    } else {
      log('long-absence: the expanded sidebar renders one banner and host (no shell duplicate)')
    }
    if ((await page.locator('main.am-main [data-testid="away-banner"]').count()) !== 0) {
      fail('long-absence: the shell duplicated the banner while the desktop sidebar was open')
    }
    const pad = await hostPaddingTop(page)
    if (!pad || !pad.hasPt2 || pad.padding !== pad.expected) {
      fail(`long-absence: away-banner-host is missing pt-2 top padding (${JSON.stringify(pad)})`)
    } else {
      log('long-absence: away-banner-host carries pt-2 top padding')
    }
    await page.locator('.am-sidebar [data-testid="away-banner-dismiss"]').click().catch(() => {})
    await page.waitForTimeout(200)
    if ((await page.locator('[data-testid="away-banner"]').count()) !== 0) fail('long-absence: Dismiss did not hide the banner')
    else log('long-absence: Dismiss hides the banner')
    for (const e of errors) fail(`long-absence: ${e}`)
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 3. Desktop collapsed sidebar: shell hosts the degraded strip and the away banner once
{
  await reset()
  const { ctx, page, errors } = await newPage(browser, 1440, 900)
  try {
    await openApp(page, 1440, { collapsed: true })
    if ((await page.locator('.am-sidebar[data-variant="side"]').count()) !== 0) {
      fail('collapsed: the expanded desktop sidebar is still mounted')
    } else {
      log('collapsed: desktop sidebar is collapsed to its strip')
    }

    await fixturePost('/__fixture/soft-alerts?degraded=1')
    const warning = page.locator('main.am-main [data-testid="degraded-source-warning"]')
    await warning.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const warnText = ((await warning.textContent().catch(() => '')) || '').trim()
    if (!/Source degraded/.test(warnText) || !/fixture-sync: Fixture source unavailable/.test(warnText)) {
      fail(`collapsed: degraded-source strip missing from the shell (got ${JSON.stringify(warnText)})`)
    } else {
      log('collapsed: degraded-source strip renders in the shell')
    }
    const warnCounts = await bannerCounts(page)
    if (warnCounts.warnings !== 1 || warnCounts.hosts !== 1) {
      fail(`collapsed: expected one degraded warning and host, got ${JSON.stringify(warnCounts)}`)
    }
    const collapsedPad = await hostPaddingTop(page)
    if (!collapsedPad || !collapsedPad.hasPt2 || collapsedPad.padding !== collapsedPad.expected) {
      fail(`collapsed: away-banner-host is missing pt-2 (${JSON.stringify(collapsedPad)})`)
    } else {
      log('collapsed: away-banner-host carries pt-2 top padding')
    }
    await fixturePost('/__fixture/soft-alerts?degraded=0')
    await page
      .waitForFunction(() => !document.querySelector('[data-testid="degraded-source-warning"]'), null, { timeout: 5000 })
      .catch(() => {})

    const before = await needsIndicator(page, { phone: false, collapsed: true })
    await setHidden(page, true)
    await fixturePost('/__fixture/away-gate?on=1')
    await waitForNeedsDelta(page, { phone: false, collapsed: true }, before)
    await advanceAway(page, 6 * 60_000)
    await setHidden(page, false)
    const banner = page.locator('main.am-main [data-testid="away-banner"]')
    await banner.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const text = ((await banner.textContent().catch(() => '')) || '').trim()
    if (!/While you were away: 1 need you/.test(text)) {
      fail(`collapsed: away banner missing from the shell after 6m (got ${JSON.stringify(text)})`)
    } else {
      log('collapsed: away banner renders in the shell after a 6m absence with a new ask')
    }
    const counts = await bannerCounts(page)
    if (counts.banners !== 1 || counts.hosts !== 1) {
      fail(`collapsed: expected one banner and host, got ${JSON.stringify(counts)}`)
    } else {
      log('collapsed: exactly one away banner and host render')
    }
    if ((await page.locator('.am-sidebar [data-testid="away-banner"]').count()) !== 0) {
      fail('collapsed: the collapsed sidebar rendered a duplicate away banner')
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow) fail('collapsed: horizontal overflow with away banner')
    else log('collapsed: no horizontal overflow with away banner')
    await page.locator('main.am-main [data-testid="away-banner-dismiss"]').click().catch(() => {})
    await page.waitForTimeout(200)
    if ((await page.locator('[data-testid="away-banner"]').count()) !== 0) fail('collapsed: Dismiss did not hide the banner')
    else log('collapsed: Dismiss hides the banner')
    for (const e of errors) fail(`collapsed: ${e}`)
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 4 + 5. Per-viewport live wiring: degraded-source strip and away banner screenshots
const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]

for (const vp of VIEWPORTS) {
  await reset()
  const { ctx, page, errors } = await newPage(browser, vp.width, vp.height)
  const phone = vp.width < 768
  try {
    await openApp(page, vp.width)
    const scope = phone ? 'main.am-main' : '.am-sidebar[data-variant="side"]'

    // Degraded-source warning strip through the real App -> AwayBanner wiring.
    await fixturePost('/__fixture/soft-alerts?degraded=1')
    const warning = page.locator(`${scope} [data-testid="degraded-source-warning"]`)
    await warning.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const warnText = ((await warning.textContent().catch(() => '')) || '').trim()
    if (!/Source degraded/.test(warnText) || !/fixture-sync: Fixture source unavailable/.test(warnText)) {
      fail(`${vp.tag}: degraded-source warning strip missing (got ${JSON.stringify(warnText)})`)
    } else {
      log(`${vp.tag}: degraded-source warning strip renders from active fixture soft alerts`)
    }
    const warnCounts = await bannerCounts(page)
    if (warnCounts.warnings !== 1 || warnCounts.hosts !== 1) {
      fail(`${vp.tag}: expected one degraded warning and host, got ${JSON.stringify(warnCounts)}`)
    } else {
      log(`${vp.tag}: exactly one degraded-source warning and banner host render`)
    }
    if (!phone && (await page.locator('main.am-main [data-testid="degraded-source-warning"]').count()) !== 0) {
      fail(`${vp.tag}: the shell duplicated the degraded warning while the desktop sidebar was open`)
    }
    if (phone && (await page.locator('.am-sheet').count()) !== 0) {
      fail(`${vp.tag}: the Sessions sheet opened on phone`)
    }
    const pad1 = await hostPaddingTop(page)
    if (!pad1 || !pad1.hasPt2 || pad1.padding !== pad1.expected) {
      fail(`${vp.tag}: away-banner-host is missing pt-2 top padding (${JSON.stringify(pad1)})`)
    } else {
      log(`${vp.tag}: away-banner-host carries pt-2 top padding`)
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
    await page
      .waitForFunction(() => !document.querySelector('[data-testid="degraded-source-warning"]'), null, { timeout: 5000 })
      .catch(() => {})
    const before = await needsIndicator(page, { phone, collapsed: false })
    await setHidden(page, true)
    await fixturePost('/__fixture/away-gate?on=1')
    await waitForNeedsDelta(page, { phone, collapsed: false }, before)
    await advanceAway(page, 6 * 60_000)
    await setHidden(page, false)
    const banner = page.locator(`${scope} [data-testid="away-banner"]`)
    await banner.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const text = ((await banner.textContent().catch(() => '')) || '').trim()
    if (!/While you were away: 1 need you/.test(text)) {
      fail(`${vp.tag}: away banner missing after 6m (got ${JSON.stringify(text)})`)
    } else {
      log(`${vp.tag}: away banner renders after a 6m absence with a new ask`)
    }
    const counts = await bannerCounts(page)
    if (counts.banners !== 1 || counts.hosts !== 1) {
      fail(`${vp.tag}: expected one away banner and host, got ${JSON.stringify(counts)}`)
    } else {
      log(`${vp.tag}: exactly one away banner and banner host render`)
    }
    if (!phone && (await page.locator('main.am-main [data-testid="away-banner"]').count()) !== 0) {
      fail(`${vp.tag}: the shell duplicated the away banner while the desktop sidebar was open`)
    }
    if (phone && (await page.locator('.am-sheet').count()) !== 0) {
      fail(`${vp.tag}: the Sessions sheet opened on phone`)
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
console.log('away-banner: short absence suppressed, long absence banner (sidebar, collapsed shell, phone), and degraded-source warning wired live')
