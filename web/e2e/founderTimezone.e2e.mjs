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
 *   1. the Shortcuts dialog's internals line names the configured zone
 *      (`America/Los_Angeles`) and never contains `UTC`;
 *   2. the Home "today" label is the Pacific calendar day (the browser context
 *      runs on a Europe/Berlin clock, like the host VM).
 *
 * Writes PNGs (3440x1440, 1440x900, 390x844 phone) to SHOTS_DIR for lead
 * review; they are CI artifacts, never committed.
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
  return { ctx, page }
}

for (const vp of VIEWPORTS) {
  console.log(`\n== ${vp.name} ==`)
  const { ctx, page } = await openPage(vp)
  try {
    // 1. internals line
    // Phone: the sidebar is the Sessions sheet, so open it first (as sidebar.e2e.mjs does).
    if (vp.width <= 390) {
      await page.goto(`${BASE}/#/s`)
      await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
      await page.locator('[data-testid="phone-sessions"]').click()
      await page.locator('.am-sheet').waitFor({ state: 'visible', timeout: 5000 })
    }
    const trigger = page.locator('[aria-label="Shortcuts and help"], button:has-text("Shortcuts")').first()
    await trigger.click()
    // On phone the sidebar sheet is also a dialog; the Shortcuts dialog is the one with the title.
    const dialog = page.locator('[role="dialog"]').filter({ has: page.locator('text=Shortcuts').first() }).last()
    await dialog.waitFor({ state: 'visible', timeout: 5000 })
    // On phone the Sessions sheet is a fixed full-screen layer; the dialog must be
    // the topmost element (it closes the sheet on open, and dialogs stack above it).
    if (vp.width <= 390) {
      const topmost = await dialog.evaluate((el) => {
        const content = el.matches('[data-slot="dialog-content"]') ? el : el.querySelector('[data-slot="dialog-content"]') || el
        const r = content.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        const sheet = document.querySelector('.am-sheet')
        return { hitSelf: !!hit && content.contains(hit), sheetOpen: !!sheet && getComputedStyle(sheet).display !== 'none' }
      })
      if (topmost.hitSelf && !topmost.sheetOpen) log('Shortcuts dialog is topmost and the phone sheet is closed')
      else fail(`${vp.name}: Shortcuts dialog is not topmost (hit self: ${topmost.hitSelf}, sheet open: ${topmost.sheetOpen})`)
    }
    // Wait for the open fade/zoom animation to finish so screenshots are not mid-fade.
    await dialog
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
    // The internals line arrives with the first board fetch; wait for it rather than racing it.
    const lineLocator = dialog.locator('text=asks every')
    await lineLocator.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {})
    const line = (await dialog.innerText()).split('\n').find((l) => l.includes('asks every')) ?? ''
    if (line.includes(WANTED_ZONE)) log(`internals line names the configured zone: ${line.trim()}`)
    else fail(`${vp.name}: internals line does not name ${WANTED_ZONE}: "${line}"`)
    if (LEAK.test(line)) fail(`${vp.name}: internals line leaks a host/UTC marker: "${line}"`)
    else log('internals line has no UTC/CET leak')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `founder-tz-shortcuts-${vp.name}.png`) })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})

    if (vp.width <= 390) {
      await page.goto(`${BASE}/#/`)
      await page.locator('[data-testid="home-today"], main').first().waitFor({ timeout: 15000 })
    }

    // 2. The Home "today" label is the Pacific calendar day even though the browser
    //    runs on a Berlin clock (context timezoneId). Around a date boundary in PT
    //    the two differ; either way the label must equal the PT date.
    // The fixture serves a stable updated_at per process; read it through the page's
    // request context (same-origin, no ambient proxy/headers differences).
    const productUpdatedAt = (await (await page.request.get(`${BASE}/api/scopes`)).json()).products[0]?.updated_at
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
    // 3. A product card's brief clock (desktop header only) is PT too. The fixture
    //    product's updated_at is 20 minutes before page load, so the rendered clock must
    //    equal the Pacific wall time of that instant, never the Berlin one.
    if (vp.width > 390) {
      const expectedClock = await page.evaluate(
        (iso) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso)),
        productUpdatedAt,
      )
      const briefClock = await page.locator('section[data-repo="acme/widgets"]').first().evaluate((el) => {
        const node = [...el.querySelectorAll('*')].reverse().find((n) => /\b\d{1,2}:\d{2} (AM|PM)\b/.test(n.textContent || ''))
        return node ? (node.textContent || '').trim() : ''
      })
      if (briefClock.endsWith(expectedClock) && !LEAK.test(briefClock)) log(`Home product brief clock is the PT time: ${briefClock}`)
      else fail(`${vp.name}: Home product brief clock is "${briefClock}", expected it to end with the PT time "${expectedClock}"`)
    }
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
    await page.locator('[aria-label="Shortcuts and help"], button:has-text("Shortcuts")').first().click()
    const dialog = page.locator('[role="dialog"]').filter({ has: page.locator('text=Shortcuts').first() }).last()
    await dialog.waitFor({ state: 'visible', timeout: 5000 })
    await dialog.locator('text=asks every').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {})
    await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished))).catch(() => {})
    await page.waitForFunction(() => {
      const content = document.querySelector('[data-slot="dialog-content"]')
      const overlay = document.querySelector('[data-slot="dialog-overlay"]')
      return [content, overlay].every((el) => el && getComputedStyle(el).opacity === '1')
    }, null, { timeout: 5000 }).catch(() => {})
    const line = (await dialog.innerText()).split('\n').find((l) => l.includes('asks every')) ?? ''
    if (line.includes(WANTED_ZONE) && !line.includes('UTC')) log(`without internals.timezone the internals line falls back to ${WANTED_ZONE}, not UTC`)
    else fail(`fallback: internals line is "${line}", expected ${WANTED_ZONE}`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'founder-tz-shortcuts-fallback-1440x900.png') })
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
