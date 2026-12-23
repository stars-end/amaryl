/**
 * Binding privacy gate for Fleet -> Usage & Quotas logins: even when a synthetic
 * /api/usage payload carries email addresses in login-row accounts and details,
 * neither the Logins & Session Health list nor the sidebar host-status popover
 * renders an email at 3440x1440, 1440x900 or 390x844.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs) with a
 * synthetic payload from fleetUsageFixture.mjs (made-up @example.com addresses
 * only, never real emails).
 *
 *   node e2e/fleetUsageLoginsPrivacy.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Writes PNGs `fleet-usage-logins-privacy-<WxH>.png` (an element screenshot of
 * the logins list after scrolling it into view, so all rows are visible) and
 * `fleet-usage-logins-privacy-popover-<WxH>.png` (after the open animation has
 * settled and the popover is confirmed on top) to SHOTS_DIR when set.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fleetUsageEmailLoginsFixture } from './fleetUsageFixture.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const VIEWPORTS = [
  [3440, 1440],
  [1440, 900],
  [390, 844],
]

const EXAMPLE_DOMAIN = /example\.com/i
const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const browser = await chromium.launch()
const errors = []

async function open(viewport) {
  const ctx = await browser.newContext({
    viewport: { width: viewport[0], height: viewport[1] },
    deviceScaleFactor: 1,
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  const payload = fleetUsageEmailLoginsFixture()
  if (!JSON.stringify(payload.logins).includes('@')) fail('fixture logins payload has no email to hide')
  const fulfill = (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) })
  await page.route('**/api/usage', fulfill)
  await page.route('**/api/usage?*', fulfill)
  await page.goto(`${BASE}/#/fleet?tab=usage`)
  await page.locator('[data-card="llm-logins"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  return { ctx, page }
}

async function openSidebarSheetIfNeeded(page) {
  if (page.viewportSize().width > 700) return
  const sheet = page.locator('.am-sheet[role="dialog"][aria-label="Sessions"]')
  if (await sheet.isVisible().catch(() => false)) return
  const tab = page.locator('.am-tabbar button', { hasText: 'Sessions' })
  await tab.click()
  const opened = await sheet.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)
  if (!opened) {
    await tab.click()
    await sheet.waitFor({ state: 'visible', timeout: 5000 })
  }
}

async function assertNoHorizontalOverflow(locator, label, tag) {
  const dims = await locator.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }))
  if (dims.scrollWidth > dims.clientWidth + 1) {
    fail(`${tag}: ${label} overflows horizontally (${dims.scrollWidth} > ${dims.clientWidth})`)
  }
}

async function waitForPopoverSettled(page, popover) {
  const handle = await popover.elementHandle()
  if (!handle) {
    fail('host-status popover has no element handle')
    return
  }
  await page.waitForFunction(
    (el) => {
      if (!el || !el.isConnected) return false
      if (el.dataset.state && el.dataset.state !== 'open') return false
      const style = getComputedStyle(el)
      if (!(Number.parseFloat(style.opacity) >= 0.99)) return false
      if (style.scale && style.scale !== 'none') {
        const parts = style.scale.trim().split(/\s+/).map(Number)
        if (parts.some((part) => !Number.isFinite(part) || Math.abs(part - 1) > 0.01)) return false
      }
      const transform = style.transform
      if (transform && transform !== 'none') {
        const match = transform.match(/^matrix(3d)?\(([^)]+)\)$/)
        if (!match) return false
        const values = match[2].split(',').map(Number)
        if (values.length < 6) return false
        const sx = values[0]
        const sy = match[1] ? values[5] : values[3]
        const tx = match[1] ? values[12] : values[4]
        const ty = match[1] ? values[13] : values[5]
        if (Math.abs(sx - 1) > 0.01 || Math.abs(sy - 1) > 0.01) return false
        if (Math.abs(tx) > 0.5 || Math.abs(ty) > 0.5) return false
      }
      const translate = style.translate
      if (translate && translate !== 'none') {
        const offsets = translate.trim().split(/\s+/).map(Number.parseFloat)
        if (offsets.some((offset) => Number.isFinite(offset) && Math.abs(offset) > 0.5)) return false
      }
      return true
    },
    handle,
    { timeout: 5000 },
  )
  await handle.dispose()
  // Let any trailing compositor transition finish before capturing the screenshot.
  await page.waitForTimeout(150)
}

async function assertPopoverNotCovered(page, popover, tag, isPhone) {
  const result = await popover.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) return { ok: false, reason: 'empty box' }
    const x = rect.left + rect.width / 2
    const points = [
      [x, rect.top + Math.min(12, rect.height / 2)],
      [x, rect.top + rect.height / 2],
      [x, rect.bottom - Math.min(12, rect.height / 2)],
    ]
    for (const [px, py] of points) {
      if (px < 0 || py < 0 || px >= window.innerWidth || py >= window.innerHeight) continue
      const hit = document.elementFromPoint(px, py)
      if (!hit || !(hit === el || el.contains(hit))) {
        const className = typeof hit?.className === 'string' ? hit.className.slice(0, 60) : ''
        return {
          ok: false,
          reason: `${hit?.tagName || 'none'} ${className} at ${Math.round(px)},${Math.round(py)}`,
        }
      }
    }
    return { ok: true, zIndex: Number.parseInt(getComputedStyle(el).zIndex || '0', 10) }
  })
  if (!result.ok) {
    fail(`${tag}: host-status popover is covered or behind the sidebar sheet (${result.reason})`)
    return
  }
  if (isPhone) {
    const sheet = page.locator('.am-sheet[role="dialog"][aria-label="Sessions"]')
    const sheetCount = await sheet.count()
    if (sheetCount > 0) {
      const sheetZ = await sheet.evaluate((el) => Number.parseInt(getComputedStyle(el).zIndex || '0', 10))
      if (result.zIndex <= sheetZ) {
        fail(`${tag}: host-status popover z-index ${result.zIndex} is not above the sidebar sheet z-index ${sheetZ}`)
      }
    }
  }
}

for (const viewport of VIEWPORTS) {
  const tag = `${viewport[0]}x${viewport[1]}`
  const isPhone = viewport[0] <= 700
  const { ctx, page } = await open(viewport)

  const loginItems = page.locator('[data-testid="login-item"]')
  if ((await loginItems.count()) !== 15) fail(`${tag}: expected all 15 login rows, got ${await loginItems.count()}`)
  const loginsList = page.locator('[data-testid="logins-list"]')
  const loginsText = await loginsList.innerText()
  if (loginsText.includes('@')) fail(`${tag}: Logins & Session Health list leaks an email address`)
  if (EXAMPLE_DOMAIN.test(loginsText)) fail(`${tag}: logins list leaks an example.com address`)
  for (const expected of ['signed in', 'active', 'locked out']) {
    if (!loginsText.includes(expected)) fail(`${tag}: logins list missing sanitized "${expected}"`)
  }
  await loginsList.scrollIntoViewIfNeeded()
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  )
  await assertNoHorizontalOverflow(loginsList, 'logins list', tag)
  if (SHOTS) {
    await loginsList.screenshot({
      path: path.join(SHOTS, `fleet-usage-logins-privacy-${tag}.png`),
    })
  }

  await openSidebarSheetIfNeeded(page)
  const trigger = page.locator('button[aria-label="Compute, quotas and logins"]')
  await trigger.waitFor({ state: 'visible', timeout: 10000 })
  await trigger.click()
  const popover = page.locator('[role="region"][aria-label="Compute quotas and login status"]')
  await popover.waitFor({ state: 'visible', timeout: 10000 })
  await popover.getByText(/Logins ·/).first().waitFor({ state: 'visible', timeout: 5000 })
  await waitForPopoverSettled(page, popover)
  const popoverText = await popover.innerText()
  if (popoverText.includes('@')) fail(`${tag}: host-status popover leaks an email address`)
  if (EXAMPLE_DOMAIN.test(popoverText)) fail(`${tag}: host-status popover leaks an example.com address`)
  for (const expected of ['signed in', 'active']) {
    if (!popoverText.includes(expected)) fail(`${tag}: host-status popover missing sanitized "${expected}"`)
  }
  await assertNoHorizontalOverflow(popover, 'host-status popover', tag)
  await assertPopoverNotCovered(page, popover, tag, isPhone)
  if (SHOTS) {
    await page.screenshot({
      path: path.join(SHOTS, `fleet-usage-logins-privacy-popover-${tag}.png`),
    })
  }
  log(`${tag}: logins list and host-status popover hide every login email`)
  await ctx.close()
}

await browser.close()
const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors: ${realErrors.slice(0, 3).join(' | ')}`)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('fleetUsageLoginsPrivacy e2e: all gates green')