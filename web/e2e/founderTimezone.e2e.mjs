/**
 * Binding gate for the founder-facing timezone.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): the board
 * reports `internals.timezone` (America/Los_Angeles in the fixture) and the UI
 * must render that zone wherever it shows internals / timestamps, never the host
 * VM's zone (the host may be CET) and never a raw `UTC` fallback.
 *
 *   node e2e/founderTimezone.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates, at 3440x1440, 1440x900 and 390x844:
 *   1. the Settings > System panel names the configured zone (`America/Los_Angeles`)
 *      next to the version / refresh cadence internals (asks 15s, board 60s), never
 *      leaks a host or UTC marker, and the Shortcuts dialog no longer carries it;
 *   2. on phone the Settings dialog is topmost and the Sessions sheet closed;
 *   3. the Home "today" label is the Pacific calendar day (the browser context
 *      runs on a Europe/Berlin clock, like the host VM);
 *   4. an older backend that omits `internals.timezone` falls back to PT, not UTC.
 *
 * Writes PNGs to SHOTS_DIR for lead review; they are CI artifacts, never committed.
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

const VIEWPORTS = [
  { name: '3440x1440', width: 3440, height: 1440 },
  { name: '1440x900', width: 1440, height: 900 },
  { name: 'phone-390x844', width: 390, height: 844 },
]
const WANTED_ZONE = 'America/Los_Angeles'
/** Markers that only a non-PT host clock (or a UTC fallback) would print. */
const LEAK = /\b(CET|CEST|CEU|UTC|GMT[+-]?\d*|UTC[+-]?\d*)\b|\+01:00/

const browser = await chromium.launch({ timezoneId: 'Europe/Berlin' })

async function openPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, timezoneId: 'Europe/Berlin' })
  const page = await ctx.newPage()
  await page.goto(`${BASE}/#/`)
  await page.locator('.am-sidebar[data-variant="side"], section[aria-label="Home"], main').first().waitFor({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  return { ctx, page }
}

async function openSettings(page, phone) {
  if (phone) {
    // The phone sidebar is the Sessions sheet; its footer Settings gear closes the sheet first.
    await page.goto(`${BASE}/#/s`)
    await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
    await page.waitForLoadState('networkidle')
    await page.locator('[data-testid="phone-sessions"]').click()
    await page.locator('.am-sheet').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('.am-sheet [data-testid="settings-open-footer"]').first().click()
  } else {
    await page.locator('.am-sidebar[data-variant="side"] [data-testid="settings-open-footer"]').first().click()
  }
  const dialog = page.locator('[data-testid="settings-dialog"]')
  await dialog.waitFor({ state: 'visible', timeout: 5000 })
  // Settings opens on its grouped tab list; System lives in the Diagnostics & Telemetry tab.
  await dialog.locator('[data-testid="settings-tab-system"]').click()
  await dialog.locator('[data-testid="system-section"]').waitFor({ state: 'visible', timeout: 5000 })
  return dialog
}

async function settleDialog(page) {
  await page
    .locator('[data-slot="dialog-content"]')
    .evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
    .catch(() => {})
  await page
    .waitForFunction(
      () => {
        const content = document.querySelector('[data-slot="dialog-content"]')
        const overlay = document.querySelector('[data-slot="dialog-overlay"]')
        return [content, overlay].every((el) => el && getComputedStyle(el).opacity === '1')
      },
      null,
      { timeout: 5000 },
    )
    .catch(() => {})
}

async function assertSystemZone(page, label, wantVersion = true) {
  const system = page.locator('[data-testid="system-section"]')
  await system.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: System section missing from Settings`))
  const timezone = system.locator('[data-testid="settings-timezone"]')
  await timezone.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: board timezone row missing`))
  // The board arrives with the first fetch; wait for the configured zone rather than racing it.
  await page
    .waitForFunction(
      (want) => (document.querySelector('[data-testid="settings-timezone"]')?.textContent || '').includes(want),
      WANTED_ZONE,
      { timeout: 10000 },
    )
    .catch(() => {})
  const zoneText = (await timezone.innerText().catch(() => '')).trim()
  if (zoneText.includes(WANTED_ZONE)) log(`${label}: System board timezone names ${WANTED_ZONE} (${zoneText})`)
  else fail(`${label}: board timezone row does not name ${WANTED_ZONE}: "${zoneText}"`)

  const internals = system.locator('[data-testid="settings-internals"]')
  await internals.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: version/refresh internals missing`))
  if (wantVersion) {
    await page
      .waitForFunction(
        () => (document.querySelector('[data-testid="settings-internals"]')?.textContent || '').includes('fixture'),
        null,
        { timeout: 10000 },
      )
      .catch(() => {})
  }
  const internalsText = (await internals.innerText().catch(() => '')).replace(/\s+/g, ' ').trim()
  if (/asks every 15s, board every 60s/.test(internalsText)) log(`${label}: internals line shows ${internalsText}`)
  else fail(`${label}: internals line does not show the refresh cadence: "${internalsText}"`)
  if (wantVersion && !internalsText.includes('fixture')) fail(`${label}: internals line does not name the board version: "${internalsText}"`)

  const systemText = await system.innerText().catch(() => '')
  if (LEAK.test(systemText)) fail(`${label}: System leaks a host/UTC marker: "${systemText.slice(0, 220)}"`)
  else log(`${label}: System has no UTC/CET leak`)
}

for (const vp of VIEWPORTS) {
  console.log(`\n== ${vp.name} ==`)
  const { ctx, page } = await openPage(vp)
  try {
    const phone = vp.width <= 390
    const dialog = await openSettings(page, phone)
    if (phone) {
      // On phone the Sessions sheet is a fixed full-screen layer; the dialog must be
      // the topmost element (it closes the sheet on open, and dialogs stack above it).
      const topmost = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="settings-dialog"]')
        const content = el?.closest('[data-slot="dialog-content"]') || el
        if (!content) return { hitSelf: false, sheetOpen: false }
        const r = content.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        const sheet = document.querySelector('.am-sheet')
        return { hitSelf: !!hit && content.contains(hit), sheetOpen: !!sheet && getComputedStyle(sheet).display !== 'none' }
      })
      if (topmost.hitSelf && !topmost.sheetOpen) log('Settings dialog is topmost and the phone sheet is closed')
      else fail(`${vp.name}: Settings dialog is not topmost (hit self: ${topmost.hitSelf}, sheet open: ${topmost.sheetOpen})`)
    }
    await settleDialog(page)
    await assertSystemZone(page, vp.name)
    const system = page.locator('[data-testid="system-section"]')
    await system.scrollIntoViewIfNeeded().catch(() => {})
    await settleDialog(page)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `founder-tz-settings-${vp.name}.png`) })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})

    // The Shortcuts dialog lists keyboard shortcuts only: no internals/zone line.
    if (!phone) {
      await page.locator('[aria-label="Shortcuts and help"]').first().click()
      const help = page.locator('[role="dialog"]').filter({ has: page.locator('text=Shortcuts').first() }).last()
      await help.waitFor({ state: 'visible', timeout: 5000 })
      const helpText = await help.innerText()
      if (helpText.includes('asks every') || helpText.includes(WANTED_ZONE) || helpText.includes('Usage telemetry')) {
        fail(`${vp.name}: Shortcuts dialog still carries internals/telemetry`)
      } else {
        log(`${vp.name}: Shortcuts dialog lists keyboard shortcuts only`)
      }
      await page.keyboard.press('Escape')
      await help.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
    }

    if (phone) {
      await page.goto(`${BASE}/#/`)
      await page.locator('[data-testid="home-today"], main').first().waitFor({ timeout: 15000 })
    }

    // 2. The Home "today" label is the Pacific calendar day even though the browser
    //    runs on a Berlin clock (context timezoneId). Around a date boundary in PT
    //    the two differ; either way the label must equal the PT date.
    const today = (await page.locator('[data-testid="home-today"]').first().innerText()).trim()
    const ptToday = await page.evaluate(
      () =>
        new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date()),
    )
    const hostToday = await page.evaluate(
      () => new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).format(new Date()),
    )
    if (today === ptToday) log(`Home today label is the PT date (${today}; host says ${hostToday})`)
    else fail(`${vp.name}: Home today label is "${today}", expected the PT date "${ptToday}" (host: ${hostToday})`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `founder-tz-home-${vp.name}.png`) })
  } catch (e) {
    fail(`${vp.name}: ${String(e.message).split('\n')[0].slice(0, 220)}`)
  }
  await ctx.close()
}

// ---- Fallback: an older backend that reports no timezone -------------------------------------
console.log('\n== no server zone (fallback) ==')
{
  const { ctx, page } = await openPage(VIEWPORTS[1])
  try {
    await page.route('**/api/board', async (route) => {
      const res = await route.fetch()
      const body = await res.json()
      if (body.internals) delete body.internals.timezone
      await route.fulfill({ response: res, json: body })
    })
    await page.reload()
    await page.locator('.am-app').waitFor({ timeout: 15000 })
    await page.waitForLoadState('networkidle')
    const dialog = await openSettings(page, false)
    await settleDialog(page)
    await assertSystemZone(page, 'fallback', false)
    const zoneText = (await dialog.locator('[data-testid="settings-timezone"]').innerText()).trim()
    if (zoneText.includes(WANTED_ZONE)) log(`without internals.timezone the System row falls back to ${WANTED_ZONE}, not UTC`)
    else fail(`fallback: board timezone row is "${zoneText}", expected ${WANTED_ZONE}`)
    const system = dialog.locator('[data-testid="system-section"]')
    await system.scrollIntoViewIfNeeded().catch(() => {})
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'founder-tz-settings-fallback-1440x900.png') })
  } catch (e) {
    fail(`fallback: ${String(e.message).split('\n')[0].slice(0, 220)}`)
  }
  await ctx.close()
}

await browser.close()
if (failures.length) {
  console.error(`\n${failures.length} founder-timezone gate(s) failed`)
  process.exit(1)
}
console.log('\nfounder-timezone gates passed')
