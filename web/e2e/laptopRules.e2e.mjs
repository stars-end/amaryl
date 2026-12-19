/**
 * Binding behavioural gate for the laptop rules:
 *   - under 1600px the unified inbox rail is an overlay, closed by default, toggled by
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
  // Seed the docked rail's persisted pin preference to prove the overlay never rewrites it.
  await page.addInitScript(() => {
    try {
      localStorage.setItem('amaryl.feed.pinned.v1', '1')
    } catch {
      /* ignore */
    }
  })
  await openPair(page)
  const pinnedPref = () => page.evaluate(() => localStorage.getItem('amaryl.feed.pinned.v1'))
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
    // The overlay has a close button but never the docked rail's unpin control, and never writes its pin pref.
    if ((await page.locator(RAIL).locator('button[aria-label="Unpin feedbar"]').count()) !== 0) {
      fail('overlay-1440: the Unpin feedbar control is rendered in the overlay')
    } else if ((await page.locator(RAIL).locator('button[title="Unpin the rail"]').count()) !== 0) {
      fail('overlay-1440: the Unpin the rail control is rendered in the overlay')
    } else {
      log('overlay-1440: the unpin control is hidden while the rail is an overlay')
    }
    if ((await page.locator(RAIL).locator('button[aria-label="Close feedbar"]').count()) !== 1) {
      fail('overlay-1440: the overlay rail is missing its Close control')
    } else {
      log('overlay-1440: the Close control stays available on the overlay')
    }
    if ((await pinnedPref()) !== '1') fail(`overlay-1440: opening the overlay rewrote the pinned preference (${await pinnedPref()})`)
  }

  await page.keyboard.press('Escape')
  await page.waitForTimeout(250)
  if ((await page.locator(RAIL).count()) !== 0) fail('overlay-1440: Escape did not close the overlay')
  else log('overlay-1440: Escape closes the overlay')
  if ((await pinnedPref()) !== '1') fail(`overlay-1440: closing the overlay with Escape rewrote the pinned preference (${await pinnedPref()})`)

  // Cmd+I also opens it (Meta+i on the desktop shortcut), and a click outside closes it.
  await page.keyboard.press('Meta+i')
  await page.locator(RAIL).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('overlay-1440: Cmd+I did not open the rail'))
  if ((await page.locator(RAIL).count()) === 0) {
    fail('overlay-1440: rail missing after Cmd+I')
  } else {
    log('overlay-1440: Cmd+I opens the rail')
    // The rail has no Inbox/Feed tabs. Selecting a row is overlay state and must not touch
    // the pinned preference or reveal the docked unpin control.
    const rail = page.locator(RAIL)
    const tabCount = await rail.locator('[data-testid="inbox-rail-tab-inbox"], [data-testid="inbox-rail-tab-feed"], [role="tab"]').count()
    if (tabCount !== 0) fail(`overlay-1440: Inbox/Feed tabs still render in the rail (${tabCount})`)
    const briefRow = rail.locator('[data-testid="inbox-brief-row"]').first()
    if ((await briefRow.count()) !== 1) {
      fail('overlay-1440: unified inbox brief row missing from the overlay rail')
    } else {
      await briefRow.locator('button').first().click()
      await rail
        .locator('[data-testid="inbox-reading-pane"]')
        .waitFor({ state: 'visible', timeout: 5000 })
        .catch(() => fail('overlay-1440: selecting a row did not open the pane below the list'))
      await page.waitForTimeout(150)
    }
    if ((await pinnedPref()) !== '1') fail(`overlay-1440: selecting an overlay row rewrote the pinned preference (${await pinnedPref()})`)
    if ((await rail.locator('button[aria-label="Unpin feedbar"]').count()) !== 0) {
      fail('overlay-1440: the Unpin feedbar control appeared on the overlay rail')
    }
    await page.mouse.click(40, 300)
    await page.waitForTimeout(250)
    if ((await page.locator(RAIL).count()) !== 0) fail('overlay-1440: clicking outside did not close the overlay')
    else log('overlay-1440: clicking outside closes the overlay')
    if ((await pinnedPref()) !== '1') fail(`overlay-1440: clicking outside rewrote the pinned preference (${await pinnedPref()})`)
  }

  // The X close button dismisses the overlay without writing the pinned preference either.
  await page.keyboard.press('Meta+i')
  await page.locator(RAIL).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('overlay-1440: Cmd+I did not reopen the rail'))
  if ((await page.locator(RAIL).count()) > 0) {
    await page.locator(RAIL).locator('button[aria-label="Close feedbar"]').click()
    await page.waitForTimeout(250)
    if ((await page.locator(RAIL).count()) !== 0) fail('overlay-1440: the Close button did not close the overlay')
    else log('overlay-1440: the Close button closes the overlay')
    if ((await pinnedPref()) !== '1') fail(`overlay-1440: closing the overlay with X rewrote the pinned preference (${await pinnedPref()})`)
  }
  await ctx.close()
}

// ---- 1b. At >= 1600px the unified inbox rail docks when open (including 1600-2199) ----
for (const width of [1600, 1728, 2000]) {
  const { ctx, page } = await newPage({ width, height: 900 })
  await page.addInitScript(() => {
    try {
      // Pinned preference set: the docked rail must still be the one Inbox | Feed rail, never
      // double-rendered with the legacy Feed drawer.
      localStorage.setItem('amaryl.feed.pinned.v1', '1')
    } catch {
      /* ignore */
    }
  })
  await openRoute(page, '/needs')
  if ((await page.locator(RAIL).count()) !== 0) fail(`docked-${width}: rail is not closed by default`)
  else log(`docked-${width}: rail starts closed`)

  await page.keyboard.press('Control+i')
  await page.locator(RAIL).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`docked-${width}: Ctrl+I did not open the docked rail`))
  if ((await page.locator(RAIL).count()) !== 1) {
    fail(`docked-${width}: expected one tabbed Inbox rail after Ctrl+I, found ${await page.locator(RAIL).count()}`)
  } else {
    const pos = await railPosition(page)
    if (pos === 'fixed') fail(`docked-${width}: rail is fixed instead of docked`)
    else log(`docked-${width}: Ctrl+I opens the rail docked (position ${pos})`)
    if ((await page.locator(RAIL).getAttribute('data-docked')) !== 'true') fail(`docked-${width}: docked rail is not marked data-docked=true`)
    if ((await page.locator(RAIL).getAttribute('data-overlay')) === 'true') fail(`docked-${width}: docked rail is marked as an overlay`)
    const box = await railBox(page)
    if (!box || box.width < 440 || box.width > 481 || Math.abs(box.x + box.width - width) > 1) {
      fail(`docked-${width}: rail not 440-480px flush right (${JSON.stringify(box)})`)
    } else {
      log(`docked-${width}: docked rail sits flush right`)
    }
    const rails = await page.locator('aside[aria-label="Decisions and recent activity"]').count()
    if (rails !== 1) fail(`docked-${width}: expected exactly one right rail, found ${rails} (legacy Feed drawer double-render?)`)
    if (!(await noHorizontalOverflow(page))) fail(`docked-${width}: horizontal overflow with the docked rail open`)
    else log(`docked-${width}: no horizontal overflow with the docked rail open`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `laptop-rules-rail-docked-open-${width}x900.png`) })
  }

  // Cmd+I still toggles the docked rail closed and back open.
  await page.keyboard.press('Meta+i')
  await page.waitForTimeout(300)
  if ((await page.locator(RAIL).count()) !== 0) fail(`docked-${width}: Cmd+I did not close the docked rail`)
  else log(`docked-${width}: Cmd+I closes the docked rail`)
  await page.keyboard.press('Meta+i')
  await page.locator(RAIL).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`docked-${width}: Cmd+I did not reopen the docked rail`))
  if ((await page.locator(RAIL).count()) === 1) log(`docked-${width}: Cmd+I reopens the docked rail`)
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
      // Capture the tooltip only after its fade/zoom animation has finished at full opacity.
      await page
        .waitForFunction(
          () => {
            const el = document.querySelector('[data-testid="layout-4x1-tooltip"]')
            if (!el) return false
            const s = getComputedStyle(el)
            const animations = el.getAnimations ? el.getAnimations({ subtree: true }) : []
            return s.opacity === '1' && s.visibility !== 'hidden' && animations.every((a) => a.playState === 'finished')
          },
          null,
          { timeout: 5000 },
        )
        .catch(() => fail('quad-1440: tooltip did not finish its fade-in at opacity 1'))
      const paint = await tip.evaluate((el) => {
        const s = getComputedStyle(el)
        const parse = (c) => {
          const m = c.match(/rgba?\(([^)]+)\)/)
          if (!m) return null
          const parts = m[1].split(/[,\s/]+/).map(Number)
          return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 }
        }
        const lum = ({ r, g, b }) => {
          const [R, G, B] = [r, g, b].map((v) => {
            const n = v / 255
            return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4)
          })
          return 0.2126 * R + 0.7152 * G + 0.0722 * B
        }
        const fg = parse(s.color)
        const bg = parse(s.backgroundColor)
        const L1 = fg ? lum(fg) : 0
        const L2 = bg ? lum(bg) : 0
        return {
          opacity: Number(s.opacity),
          color: s.color,
          backgroundColor: s.backgroundColor,
          bgAlpha: bg ? bg.a : 0,
          contrast: fg && bg ? (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05) : 0,
        }
      })
      if (paint.opacity !== 1) fail(`quad-1440: tooltip screenshot would catch opacity ${paint.opacity}`)
      if (paint.bgAlpha < 1) fail(`quad-1440: tooltip background is not solid (${paint.backgroundColor})`)
      if (paint.contrast < 4.5) fail(`quad-1440: tooltip contrast ${paint.contrast.toFixed(2)} is below 4.5 (${paint.color} on ${paint.backgroundColor})`)
      else log(`quad-1440: tooltip settled at opacity ${paint.opacity} with solid contrast ${paint.contrast.toFixed(1)}:1`)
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
