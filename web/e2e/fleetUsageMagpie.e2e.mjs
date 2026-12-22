/**
 * Binding gate for Fleet -> Usage & Quotas (#/fleet?tab=usage) with the real
 * Magpie shapes: balance-backed Vercel windows, Copilot Unlimited, merged
 * CommandCode plan + balance, active lockouts/rests and >6 providers/logins.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs) with a
 * synthetic `/api/usage` payload from fleetUsageFixture.mjs (made-up account
 * labels only, never real emails).
 *
 *   node e2e/fleetUsageMagpie.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Writes PNGs `fleet-usage-magpie-<WxH>.png` (3440x1440, 1440x900, 390x844)
 * to SHOTS_DIR, which the existing e2e-shots CI artifact uploads.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fleetUsageFixture } from './fleetUsageFixture.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const VIEWPORTS = [
  [3440, 1440],
  [1440, 900],
  [390, 844],
]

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
  const payload = fleetUsageFixture()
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

for (const viewport of VIEWPORTS) {
  const tag = `${viewport[0]}x${viewport[1]}`
  const { ctx, page } = await open(viewport)

  const body = await page.locator('[data-testid="fleet-content"]').innerText()
  for (const expected of [
    'Vercel',
    'Pro',
    '$5.00 left',
    'Token Pass · 5h',
    '$0.09 / $1 USD',
    'Copilot',
    'Business',
    'Unlimited',
    'CommandCode',
    'GOAT',
    '$0.00 left',
    'Fireworks Nexus',
    'Kiro Power',
    'ZCode',
  ]) {
    if (!body.includes(expected)) fail(`${tag}: "${expected}" missing from Fleet Usage`)
  }

  const providerIds = await page.locator('[data-provider-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-provider-id')))
  if (providerIds.length !== 10) fail(`${tag}: expected all 10 provider cards, got ${providerIds.length}`)
  for (const id of ['vercel', 'copilot', 'commandcode', 'kiro', 'zcode', 'fireworks-nexus']) {
    if (!providerIds.includes(id)) fail(`${tag}: provider card ${id} missing`)
  }

  const vercel = await page.locator('[data-provider-id="vercel"]').innerText()
  for (const expected of ['Token Pass', '$0.09 / $1 USD', '$5.00 left', 'Pro']) {
    if (!vercel.includes(expected)) fail(`${tag}: Vercel card missing "${expected}"`)
  }

  const copilot = await page.locator('[data-provider-id="copilot"]').innerText()
  for (const expected of ['Business', 'Unlimited', 'Chat requests']) {
    if (!copilot.includes(expected)) fail(`${tag}: Copilot card missing "${expected}"`)
  }

  const commandCard = await page.locator('[data-provider-id="commandcode"]').innerText()
  for (const expected of ['GOAT', '$0.00 left', 'credit', 'resets']) {
    if (!commandCard.includes(expected)) fail(`${tag}: CommandCode card missing "${expected}"`)
  }

  const fireworksCard = await page.locator('[data-provider-id="fireworks-nexus"]').innerText()
  for (const expected of ['Fireworks Nexus', 'upstream 429', 'resets']) {
    if (!fireworksCard.includes(expected)) fail(`${tag}: Fireworks Nexus card missing "${expected}"`)
  }

  const lockouts = page.locator('[data-testid="capacity-lockout"]')
  if ((await lockouts.count()) !== 6) fail(`${tag}: expected all 6 active lockouts, got ${await lockouts.count()}`)
  const lockoutText = await page.locator('[data-testid="capacity-lockouts"]').innerText()
  for (const expected of ['Fireworks Nexus', 'upstream 429', 'CommandCode', 'credit', 'resets']) {
    if (!lockoutText.includes(expected)) fail(`${tag}: Active lockouts missing "${expected}"`)
  }

  const inFlight = page.locator('[data-testid="capacity-provider"]')
  if ((await inFlight.count()) !== 8) fail(`${tag}: expected all 8 in-flight providers, got ${await inFlight.count()}`)
  if (!(await page.locator('[data-testid="capacity-providers"]').innerText()).includes('route-prov-8')) {
    fail(`${tag}: eighth in-flight provider missing`)
  }

  const loginItems = page.locator('[data-testid="login-item"]')
  if ((await loginItems.count()) !== 12) fail(`${tag}: expected all 12 login rows, got ${await loginItems.count()}`)
  const loginsText = await page.locator('[data-testid="logins-list"]').innerText()
  for (const expected of ['acct-agy', 'acct-opencode', 'acct-vercel', 'acct-fireworks-nexus']) {
    if (!loginsText.includes(expected)) fail(`${tag}: logins list missing "${expected}"`)
  }

  const layout = await page.evaluate(() => {
    const content = document.querySelector('[data-testid="fleet-content"]')
    const clipped = [...content.querySelectorAll('*')].filter(
      (el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow !== 'ellipsis',
    )
    const loginsList = document.querySelector('[data-testid="logins-list"]')
    const loginsRect = loginsList?.getBoundingClientRect()
    const items = [...document.querySelectorAll('[data-testid="login-item"]')]
    const hiddenItems = items.filter((el) => {
      const r = el.getBoundingClientRect()
      return r.width < 1 || r.height < 1 || r.bottom > loginsRect.bottom + 1
    })
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      clipped: clipped.map((el) => (el.className || el.tagName).toString().slice(0, 80)),
      hiddenLogins: hiddenItems.length,
    }
  })
  if (layout.overflow) fail(`${tag}: horizontal overflow`)
  if (layout.clipped.length) {
    fail(`${tag}: ${layout.clipped.length} element(s) clip their text: ${layout.clipped.slice(0, 3).join(' / ')}`)
  }
  if (layout.hiddenLogins) fail(`${tag}: ${layout.hiddenLogins} login row(s) clipped out of the list`)

  if (SHOTS) {
    await page.screenshot({
      path: path.join(SHOTS, `fleet-usage-magpie-${tag}.png`),
      fullPage: true,
    })
  }
  log(`${tag}: 10 providers, 8 in-flight, 6 lockouts, 12 logins, overflow=0`)
  await ctx.close()
}

await browser.close()
const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors: ${realErrors.slice(0, 3).join(' | ')}`)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('fleetUsageMagpie e2e: all gates green')
