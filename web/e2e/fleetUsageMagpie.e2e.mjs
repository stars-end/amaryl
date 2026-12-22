/**
 * Binding gate for Fleet -> Usage & Quotas (#/fleet?tab=usage) with the real
 * Magpie shapes: balance-backed Vercel windows, Copilot Unlimited, merged
 * CommandCode plan + balance, active lockouts/rests, >6 providers/logins and
 * the Pay-as-you-go & Overflow sub-section with 24h traffic chips.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs) with a
 * synthetic `/api/usage` payload from fleetUsageFixture.mjs (made-up account
 * labels only, never real emails).
 *
 *   node e2e/fleetUsageMagpie.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Writes full-page PNGs `fleet-usage-magpie-<WxH>.png` plus scrolled-in
 * element screenshots of the provider/logins card (`fleet-usage-magpie-providers-<WxH>.png`),
 * lockouts card (`fleet-usage-magpie-lockouts-<WxH>.png`), the Pay-as-you-go &
 * Overflow section (`fleet-usage-magpie-payg-<WxH>.png`) and the logins list
 * (`fleet-usage-magpie-logins-<WxH>.png`) at 3440x1440, 1440x900 and 390x844,
 * and the sidebar quota rail at 3440x1440
 * (`fleet-usage-magpie-sidebar-quota-3440x1440.png`), all in SHOTS_DIR which
 * the existing e2e-shots CI artifact uploads.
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

const PROVIDER_LABELS = Object.fromEntries(
  fleetUsageFixture().gateway.providers.map((p) => [p.id, p.label]),
)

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

  const providerCards = await page.locator('[data-provider-id]').evaluateAll((els) =>
    els.map((el) => ({ id: el.getAttribute('data-provider-id'), text: el.innerText })),
  )
  for (const card of providerCards) {
    const name = PROVIDER_LABELS[card.id]
    if (!name) fail(`${tag}: unexpected provider card ${card.id}`)
    else if (!card.text.includes(name)) fail(`${tag}: provider card ${card.id} missing its name "${name}"`)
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
  if ((await loginItems.count()) !== 15) fail(`${tag}: expected all 15 login rows, got ${await loginItems.count()}`)
  const loginsText = await page.locator('[data-testid="logins-list"]').innerText()
  // fireworks-nexus is locked out in this payload, so its login row carries the redacted state (asserted below).
  for (const expected of ['acct-agy', 'acct-opencode', 'acct-vercel', 'Fireworks Nexus']) {
    if (!loginsText.includes(expected)) fail(`${tag}: logins list missing "${expected}"`)
  }
  // Pay-as-you-go / overflow providers exist only in the traffic block: redacted login rows, never an address.
  for (const expected of ['Sail', 'api key · locked out', 'Harbor Tail', 'api key · active', 'Quiet Relay', 'api key · idle', 'no calls in 24h']) {
    if (!loginsText.includes(expected)) fail(`${tag}: logins list missing "${expected}"`)
  }
  if (/@/.test(loginsText)) fail(`${tag}: logins list leaks an address`)

  // Pay-as-you-go & Overflow sub-section: quota-less providers with 24h chips and no percentage bars.
  const paygSection = page.locator('[data-testid="payg-traffic"]')
  if ((await paygSection.count()) !== 1) fail(`${tag}: Pay-as-you-go & Overflow section missing`)
  else {
    if (!(await paygSection.isVisible())) fail(`${tag}: Pay-as-you-go & Overflow section hidden`)
    const paygIds = await page.locator('[data-payg-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-payg-id')))
    if (paygIds.join(',') !== 'sail,harbor-tail,quiet-relay') fail(`${tag}: pay-as-you-go rows ${paygIds.join(',')} != sail,harbor-tail,quiet-relay`)
    // `textContent` keeps the heading's source casing; `innerText` would apply its CSS `uppercase`.
    const paygText = (await paygSection.textContent()).toLowerCase()
    for (const expected of ['pay-as-you-go & overflow', 'last 24h', 'api key', 'locked out', 'resets in 2h', '9.3k calls', '163×429', 'last served', 'no calls in 24h']) {
      if (!paygText.includes(expected)) fail(`${tag}: Pay-as-you-go section missing "${expected}"`)
    }
    if (/% left|progressbar/.test(await paygSection.innerHTML())) fail(`${tag}: Pay-as-you-go section must not render quota bars`)
    // Rows must fit their column: no clipped text and no horizontal overflow at any viewport tier.
    const paygLayout = await paygSection.evaluate((el) => ({
      clipped: [...el.querySelectorAll('*')].filter((c) => c.scrollWidth > c.clientWidth + 1 && getComputedStyle(c).textOverflow !== 'ellipsis').length,
      overflows: el.scrollWidth > el.clientWidth + 1 || document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    }))
    if (paygLayout.clipped) fail(`${tag}: ${paygLayout.clipped} Pay-as-you-go element(s) clip their text`)
    if (paygLayout.overflows) fail(`${tag}: Pay-as-you-go section overflows horizontally`)
  }

  // Every quota-backed provider with 24h traffic carries its chips inside its own card.
  for (const [id, chips] of [
    ['claude', ['812 calls', '9×429', '4 err']],
    ['openai', ['1.1K calls', '21×429', '2 err']],
    ['fireworks-nexus', ['16.5K calls', '97×429', '14 err']],
  ]) {
    const card = page.locator(`[data-provider-id="${id}"]`)
    const chipsInCard = card.locator('[data-testid="provider-traffic-chips"]')
    if ((await chipsInCard.count()) !== 1) fail(`${tag}: ${id} card expected one 24h chip row, got ${await chipsInCard.count()}`)
    const cardText = await card.innerText()
    for (const expected of chips) {
      if (!cardText.includes(expected)) fail(`${tag}: ${id} card missing chip "${expected}"`)
    }
  }
  if ((await page.locator('[data-provider-id="vercel"] [data-testid="provider-traffic-chips"]').count()) !== 0) {
    fail(`${tag}: Vercel has no traffic row and must not get a chip row`)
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

  if (tag === '3440x1440') {
    const sidebarQuota = page.locator('[data-testid="sidebar-quota-pool"]')
    if ((await sidebarQuota.count()) !== 1) fail(`${tag}: sidebar quota rail missing`)
    else if (!(await sidebarQuota.isVisible())) fail(`${tag}: sidebar quota rail hidden`)
    else {
      const sidebarRows = await page.locator('[data-testid="quota-provider-row"]').evaluateAll((els) =>
        els.map((el) => {
          const labelEl = el.querySelector('[data-testid="quota-provider-label"]')
          const summaryEl = el.querySelector('[data-testid="quota-provider-summary"]')
          return {
            provider: el.getAttribute('data-provider'),
            label: labelEl?.textContent?.trim() ?? '',
            summary: summaryEl?.textContent?.trim() ?? '',
            labelWidth: labelEl?.getBoundingClientRect().width ?? 0,
            labelClipped: labelEl ? labelEl.scrollWidth > labelEl.clientWidth + 1 : true,
            summaryOverflow: summaryEl ? getComputedStyle(summaryEl).textOverflow : '',
          }
        }),
      )
      if (sidebarRows.length !== 10) fail(`${tag}: sidebar quota rail expected 10 rows, got ${sidebarRows.length}`)
      for (const row of sidebarRows) {
        const id = row.provider?.split(':').pop() ?? ''
        const name = PROVIDER_LABELS[id]
        if (!name || row.label !== name) fail(`${tag}: sidebar quota row ${row.provider} label "${row.label}" != "${name}"`)
        if (!(row.labelWidth > 0)) fail(`${tag}: sidebar quota row ${row.provider} label is not visible`)
        if (row.labelClipped) fail(`${tag}: sidebar quota row ${row.provider} label is clipped`)
        if (row.summaryOverflow !== 'ellipsis') fail(`${tag}: sidebar quota row ${row.provider} summary does not ellipsize`)
      }
      const copilotRow = sidebarRows.find((r) => r.provider === 'gateway:copilot')
      if (!copilotRow || copilotRow.summary !== 'Unlimited') {
        fail(`${tag}: sidebar Copilot row should show Unlimited, got "${copilotRow?.summary ?? 'missing'}"`)
      }
      const vercelRow = sidebarRows.find((r) => r.provider === 'gateway:vercel')
      if (!vercelRow || !vercelRow.summary.includes('Token Pass')) {
        fail(`${tag}: sidebar Vercel row summary missing Token Pass, got "${vercelRow?.summary ?? 'missing'}"`)
      }
    }
  }

  if (SHOTS) {
    await page.screenshot({
      path: path.join(SHOTS, `fleet-usage-magpie-${tag}.png`),
      fullPage: true,
    })
    const providersCard = page.locator('[data-card="llm-logins"]')
    await providersCard.scrollIntoViewIfNeeded()
    await providersCard.screenshot({
      path: path.join(SHOTS, `fleet-usage-magpie-providers-${tag}.png`),
    })
    const lockoutsCard = page.locator('[data-testid="capacity-card"]')
    await lockoutsCard.scrollIntoViewIfNeeded()
    await lockoutsCard.screenshot({
      path: path.join(SHOTS, `fleet-usage-magpie-lockouts-${tag}.png`),
    })
    // Fleet Usage scrolls inside an inner container, so scroll the element into view before shooting it.
    const paygSection = page.locator('[data-testid="payg-traffic"]')
    await paygSection.scrollIntoViewIfNeeded()
    await paygSection.screenshot({
      path: path.join(SHOTS, `fleet-usage-magpie-payg-${tag}.png`),
    })
    const loginsList = page.locator('[data-testid="logins-list"]')
    await loginsList.scrollIntoViewIfNeeded()
    await loginsList.screenshot({
      path: path.join(SHOTS, `fleet-usage-magpie-logins-${tag}.png`),
    })
    if (tag === '3440x1440') {
      const sidebarQuota = page.locator('[data-testid="sidebar-quota-pool"]')
      await sidebarQuota.scrollIntoViewIfNeeded()
      await sidebarQuota.screenshot({
        path: path.join(SHOTS, 'fleet-usage-magpie-sidebar-quota-3440x1440.png'),
      })
    }
  }
  log(`${tag}: 10 providers, 3 pay-as-you-go/overflow, 8 in-flight, 6 lockouts, 15 logins, overflow=0`)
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
