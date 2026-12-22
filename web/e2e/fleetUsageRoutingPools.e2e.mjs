/**
 * Fleet -> Usage & Quotas Routing Pools & Overflow Chains card.
 *
 * Routes `/api/usage` to the synthetic Magpie fixture (invented group names,
 * provider ids already used on the screen) and checks that every
 * providers.json group renders as one row with a routing-mode badge, ordered
 * hop pills (serving / % left / locked out · resets / resting / overflow
 * standby) and recursively expanded nested group hops — calm tones, no
 * horizontal overflow at 3440x1440, 1440x900 and 390x844.
 *
 *   node e2e/fleetUsageRoutingPools.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Writes full-page PNGs `fleet-usage-routing-pools-<WxH>.png` plus scrolled-in
 * element screenshots of the card (`fleet-usage-routing-pools-card-<WxH>.png`),
 * the flat group row (`fleet-usage-routing-pools-flash-<WxH>.png`), the nested
 * group row (`fleet-usage-routing-pools-nested-<WxH>.png`) and the long-model-id
 * active hop row (`fleet-usage-routing-pools-long-hop-<WxH>.png`) at all three
 * viewports into SHOTS_DIR, which the existing e2e-shots CI artifact uploads.
 *
 * One group serves a hop with a long (invented) model id: its header badge and
 * pill must wrap inside the card on a 390px phone instead of running past the edge.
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

async function open(viewport, payload = fleetUsageFixture()) {
  const ctx = await browser.newContext({
    viewport: { width: viewport[0], height: viewport[1] },
    deviceScaleFactor: 1,
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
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

  const card = page.locator('[data-card="routing-pools"]')
  if ((await card.count()) !== 1) fail(`${tag}: Routing Pools card missing`)
  else if (!(await card.isVisible())) fail(`${tag}: Routing Pools card hidden`)
  const cardTestId = page.locator('[data-testid="routing-pools-card"]')
  if ((await cardTestId.count()) !== 1) fail(`${tag}: routing-pools-card test id missing`)

  const cardText = (await card.textContent()) ?? ''
  for (const expected of [
    'Routing Pools & Overflow Chains',
    'Studio Flash',
    'Studio Worker',
    'order · session',
    'weight · session',
    'Primary fast lane',
    'Nested worker chain',
    'locked out · resets 2h',
    'exhausted · 0% left',
    'resting · lifts 42m',
    'serving · 79% left',
    'overflow standby · unlimited',
  ]) {
    if (!cardText.includes(expected)) fail(`${tag}: Routing Pools card missing "${expected}"`)
  }
  if (/@/.test(cardText)) fail(`${tag}: Routing Pools card leaks an address`)

  const groupIds = await page
    .locator('[data-routing-group]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-routing-group')))
  if (groupIds.join(',') !== 'studio-flash,studio-worker,studio-long-hop') {
    fail(`${tag}: routing groups ${groupIds.join(',')} != studio-flash,studio-worker,studio-long-hop`)
  }

  const modeBadges = await page
    .locator('[data-routing-group] [data-testid="routing-mode-badge"]')
    .evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()))
  if (modeBadges.join('|') !== 'order · session|weight · session|order · session') {
    fail(`${tag}: routing mode badges ${modeBadges.join('|')} != order · session|weight · session|order · session`)
  }
  const summaries = await page
    .locator('[data-routing-group] > div [data-testid="routing-active-summary"]')
    .evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()))
  if (!summaries.includes('serving · Gemini') || !summaries.includes('serving · Studio Flash')) {
    fail(`${tag}: active summaries missing: ${summaries.join(' | ')}`)
  }
  // The long active hop must reach the header badge in full (no silent truncation of the label).
  const longSummary = summaries.find((text) => text.startsWith('serving · Lakeshore Quarry'))
  if (!longSummary || !longSummary.includes('lakeshore-quarry-ultra-long-context-reasoner-preview-2026-12-22-extended-thinking')) {
    fail(`${tag}: long-model active summary missing or cut: ${longSummary ?? 'none'}`)
  }

  // Flat group row: 6 ordered hops, each marked with its status and reason.
  const flashPills = await page
    .locator('[data-routing-group="studio-flash"] [data-testid="routing-hop-pill"][data-hop-depth="0"]')
    .evaluateAll((els) =>
      els.map((el) => ({
        id: el.getAttribute('data-hop-id'),
        status: el.getAttribute('data-hop-status'),
        reason: el.getAttribute('data-hop-reason'),
        text: (el.textContent ?? '').trim(),
        title: el.getAttribute('title') ?? '',
      })),
    )
  if (flashPills.map((p) => p.id).join(',') !== 'fireworks-nexus,commandcode,kiro,gemini,copilot,harbor-tail') {
    fail(`${tag}: studio-flash hop order ${flashPills.map((p) => p.id).join(',')}`)
  }
  if (flashPills.map((p) => p.status).join(',') !== 'skipped,skipped,skipped,serving,overflow,overflow') {
    fail(`${tag}: studio-flash hop statuses ${flashPills.map((p) => p.status).join(',')}`)
  }
  if (flashPills.slice(0, 3).map((p) => p.reason).join(',') !== 'locked_out,exhausted,resting') {
    fail(`${tag}: studio-flash skipped reasons ${flashPills.slice(0, 3).map((p) => p.reason).join(',')}`)
  }
  if (flashPills.slice(3).some((p) => p.reason)) {
    fail(`${tag}: servings/overflow hops must not carry a skip reason`)
  }
  for (const pill of flashPills) {
    if (!pill.title.includes(' · ')) fail(`${tag}: pill ${pill.id} missing tooltip detail`)
  }
  if (!flashPills[3].text.includes('serving · 79% left')) fail(`${tag}: serving pill missing % left`)
  if (!flashPills[4].text.includes('overflow standby · unlimited')) fail(`${tag}: unlimited standby pill wrong`)

  // Nested group hops: children are rendered recursively under their group pill.
  const nestedFlash = page.locator(
    '[data-routing-group="studio-worker"] [data-parent-hop="group/studio-flash"] [data-testid="routing-hop-pill"]',
  )
  const nestedLean = page.locator(
    '[data-routing-group="studio-worker"] [data-parent-hop="group/studio-lean"] [data-testid="routing-hop-pill"]',
  )
  if ((await nestedFlash.count()) !== 6) fail(`${tag}: nested studio-flash children = ${await nestedFlash.count()} != 6`)
  if ((await nestedLean.count()) !== 3) fail(`${tag}: nested studio-lean children = ${await nestedLean.count()} != 3`)
  const nestedDepths = await page
    .locator('[data-routing-group="studio-worker"] [data-testid="routing-hop-pill"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-hop-depth')))
  if (!nestedDepths.includes('1')) fail(`${tag}: nested hop pills missing depth=1`)
  const sailHop = page.locator('[data-routing-group="studio-worker"] [data-hop-id="sail/demo-max"]')
  if ((await sailHop.count()) !== 1) fail(`${tag}: nested model hop sail/demo-max missing`)
  else if (!((await sailHop.textContent()) ?? '').includes('locked out · resets 2h')) {
    fail(`${tag}: nested model hop missing lockout countdown`)
  }

  // Long active hop: the pill and the header badge both carry the full long label and must wrap, not clip.
  const longRow = page.locator('[data-routing-group="studio-long-hop"]')
  const longPill = longRow.locator('[data-testid="routing-hop-pill"]')
  if ((await longPill.count()) !== 1) fail(`${tag}: long-model serving hop pill missing`)
  else if (!((await longPill.textContent()) ?? '').includes('serving · 64% left')) {
    fail(`${tag}: long-model serving pill missing % left`)
  }
  const longSummaryBadge = longRow.locator('[data-testid="routing-active-summary"]')
  if ((await longSummaryBadge.count()) !== 1) fail(`${tag}: long-model active summary badge missing`)
  else if (!(await longSummaryBadge.getAttribute('title') ?? '').includes('lakeshore-quarry-ultra-long')) {
    fail(`${tag}: long-model active summary badge missing its full-label title tooltip`)
  }

  // Calm layout gate: nothing clips, nothing overflows horizontally, every badge and pill stays inside the card.
  // The header badges are measured too (against the card edge), not only the hop pills.
  const layout = await card.evaluate((el) => {
    const cardRect = el.getBoundingClientRect()
    const pills = [...el.querySelectorAll('[data-testid="routing-hop-pill"]')]
    const clipped = [...el.querySelectorAll('*')].filter(
      (node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).textOverflow !== 'ellipsis',
    )
    const spills = (node) => {
      const r = node.getBoundingClientRect()
      return r.width < 1 || r.height < 1 || r.left < cardRect.left - 1 || r.right > cardRect.right + 1
    }
    const outside = pills.filter(spills)
    const badges = [...el.querySelectorAll('[data-routing-group] [data-slot="badge"]')]
    const badgesOutside = badges.filter(spills)
    const rows = [...el.querySelectorAll('[data-routing-group]')].map((row) => {
      const rowRect = row.getBoundingClientRect()
      return {
        id: row.getAttribute('data-routing-group'),
        rowOverflow: row.scrollWidth > row.clientWidth + 1,
        inside: [...row.querySelectorAll('[data-slot="badge"]')].every((badge) => {
          const r = badge.getBoundingClientRect()
          return r.left >= rowRect.left - 1 && r.right <= rowRect.right + 1
        }),
      }
    })
    return {
      clipped: clipped.map((node) => (node.getAttribute('data-testid') || node.className || node.tagName).toString().slice(0, 80)),
      outside: outside.length,
      badgesOutside: badgesOutside.map((badge) => `${badge.getAttribute('data-testid') ?? 'badge'}:${(badge.textContent ?? '').trim().slice(0, 40)}`),
      rows: rows.filter((row) => row.rowOverflow || !row.inside).map((row) => row.id),
      pills: pills.length,
      badges: badges.length,
      cardOverflow: el.scrollWidth > el.clientWidth + 1,
      pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    }
  })
  if (layout.pageOverflow) fail(`${tag}: horizontal page overflow`)
  if (layout.cardOverflow) fail(`${tag}: Routing Pools card overflows horizontally`)
  if (layout.clipped.length) fail(`${tag}: ${layout.clipped.length} routing element(s) clip text: ${layout.clipped.slice(0, 3).join(' / ')}`)
  if (layout.outside) fail(`${tag}: ${layout.outside} hop pill(s) spill outside the card`)
  if (layout.badgesOutside.length) {
    fail(`${tag}: ${layout.badgesOutside.length} badge(s) spill outside the card: ${layout.badgesOutside.join(' | ')}`)
  }
  if (layout.rows.length) fail(`${tag}: badge(s) spill outside their pool row: ${layout.rows.join(', ')}`)
  if (layout.pills < 13) fail(`${tag}: expected at least 13 hop pills, got ${layout.pills}`)
  if (layout.badges < 8) fail(`${tag}: expected at least 8 badges in the card, got ${layout.badges}`)

  if (SHOTS) {
    await page.screenshot({
      path: path.join(SHOTS, `fleet-usage-routing-pools-${tag}.png`),
      fullPage: true,
    })
    await card.scrollIntoViewIfNeeded()
    await card.screenshot({
      path: path.join(SHOTS, `fleet-usage-routing-pools-card-${tag}.png`),
    })
    const flashRow = page.locator('[data-routing-group="studio-flash"]')
    await flashRow.scrollIntoViewIfNeeded()
    await flashRow.screenshot({
      path: path.join(SHOTS, `fleet-usage-routing-pools-flash-${tag}.png`),
    })
    const workerRow = page.locator('[data-routing-group="studio-worker"]')
    await workerRow.scrollIntoViewIfNeeded()
    await workerRow.screenshot({
      path: path.join(SHOTS, `fleet-usage-routing-pools-nested-${tag}.png`),
    })
    await longRow.scrollIntoViewIfNeeded()
    await longRow.screenshot({
      path: path.join(SHOTS, `fleet-usage-routing-pools-long-hop-${tag}.png`),
    })
  }

  log(`${tag}: 3 groups, 6 flat hops, nested 6+3 hops, long-model active hop, overflow=0`)
  await ctx.close()
}

// Opt-in gate: a payload without routing groups must not render the card at all.
{
  const payload = fleetUsageFixture()
  delete payload.routing_pools
  const { ctx, page } = await open([1440, 900], payload)
  if ((await page.locator('[data-card="routing-pools"]').count()) !== 0) {
    fail('1440x900: Routing Pools card rendered without groups')
  }
  if (/Routing Pools/.test(await page.locator('[data-testid="fleet-content"]').innerText())) {
    fail('1440x900: Routing Pools heading rendered without groups')
  }
  log('1440x900: card hidden when providers.json has no groups')
  await ctx.close()
}

await browser.close()
const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors: ${realErrors.slice(0, 3).join(' | ')}`)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('fleetUsageRoutingPools e2e: all gates green')
