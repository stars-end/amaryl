/**
 * Binding gate for Fleet -> Shipping Speed (#/fleet?tab=speed) against the synthetic
 * fixture backend (e2e/fixture-server.mjs): made-up repos only, no real snapshot.
 *
 *   node e2e/fleetSpeed.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates (3440x1440, 1440x900, 390x844):
 *   1. the tab is reachable from #/fleet?tab=speed and is the selected sub-tab;
 *   2. zero horizontal overflow, and no element inside the content clips its text;
 *   3. the banner is driven by the snapshot: the worst primitive is named with its reason;
 *   4. all five primitive panels are present; an all-unknown one is one muted line,
 *      never an empty card;
 *   5. null renders as "unknown", never 0 (the fixture carries both);
 *   6. the window toggle refetches: the sample count follows the window;
 *   7. a missing snapshot (fixture mode `missing`) shows one clear "not available" line.
 *
 * Writes PNGs to SHOTS_DIR for lead review (a CI artifact; never committed).
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'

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

async function open(viewport, mode) {
  const ctx = await browser.newContext({ viewport: { width: viewport[0], height: viewport[1] }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  if (mode) await page.route('**/api/shipping-speed?*', (route) => route.fulfill({ json: mode }))
  await page.goto(`${BASE}/#/fleet?tab=speed`)
  await page.locator('[data-testid="fleet-speed-content"]').waitFor({ timeout: 15000 })
  return { ctx, page }
}

for (const [w, h] of VIEWPORTS) {
  const tag = `${w}x${h}`
  const { ctx, page } = await open([w, h])
  await page.locator('[data-speed-panel="control_plane"]').waitFor()

  const selected = await page.locator('[role="tab"][data-state="active"]').innerText()
  if (!selected.includes('Shipping Speed')) fail(`${tag}: Shipping Speed is not the selected sub-tab (got "${selected}")`)

  const layout = await page.evaluate(() => {
    const content = document.querySelector('[data-testid="fleet-speed-content"]')
    const clipped = [...content.querySelectorAll('*')].filter(
      (el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow !== 'ellipsis',
    )
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      clipped: clipped.map((el) => el.className.toString().slice(0, 60)),
    }
  })
  if (layout.overflow) fail(`${tag}: horizontal overflow`)
  if (layout.clipped.length) fail(`${tag}: ${layout.clipped.length} element(s) clip their text: ${layout.clipped.slice(0, 3).join(' / ')}`)

  const banner = await page.locator('[data-testid="fleet-speed-banner"]').evaluate((el) => ({
    status: el.dataset.status,
    text: el.innerText,
  }))
  if (banner.status !== 'red') fail(`${tag}: banner status is "${banner.status}", expected red`)
  const bn = await page.locator('[data-testid="fleet-speed-bottleneck"]').innerText()
  if (!bn.includes('oldest_open_pr_age_red')) fail(`${tag}: banner does not name the queue_capacity reason (got "${bn}")`)
  if (bn.includes('oldest_open_pr_age_s_red')) fail(`${tag}: banner shows the stale rule name (got "${bn}")`)
  if (!bn.includes('pool_saturated_warn 120 ≥ 50')) fail(`${tag}: count reason is not plain numbers (got "${bn}")`)
  if (bn.includes('2m ≥ 50')) fail(`${tag}: count reason formatted as a duration (got "${bn}")`)
  if (!banner.text.includes('Queue vs Capacity')) fail(`${tag}: banner does not name the bottleneck primitive`)

  const panels = await page.locator('[data-speed-panel]').evaluateAll((els) => els.map((e) => [e.dataset.speedPanel, e.dataset.status, Math.round(e.getBoundingClientRect().height)]))
  const names = panels.map((p) => p[0]).join(',')
  if (names !== 'waterfall,ci_burn,queue_capacity,friction,control_plane') fail(`${tag}: panels are "${names}"`)
  for (const [name, , height] of panels) {
    if (height < 40) fail(`${tag}: panel ${name} is an empty card (${height}px)`)
  }
  const cpHeight = panels.find((p) => p[0] === 'control_plane')?.[2] ?? 0
  if (cpHeight > 120) fail(`${tag}: the no-data control_plane panel is a full card (${cpHeight}px)`)
  const cpText = await page.locator('[data-speed-panel="control_plane"]').innerText()
  if (!cpText.includes('No control-plane') || !cpText.includes('unavailable')) fail(`${tag}: control_plane does not explain its missing source`)

  const body = await page.locator('[data-testid="fleet-speed-content"]').innerText()
  // faithful passthrough of the three fields that may currently be wrong in production
  for (const expected of ['Blocked', '22.4%', 'Ready P0', 'Ready P1']) {
    if (!body.includes(expected)) fail(`${tag}: "${expected}" missing from the page`)
  }
  for (const expected of [
    'ci_burn_repo_unavailable_warn 2/3 ≥ 3',
    'first_pass_clean_below_warn 55% ≤ 60%',
    'blocked_pct_warn 22.4% ≥ 15.0%',
    'friction_backfilling 88.4% ≥ 100.0%',
  ]) {
    if (!body.includes(expected)) fail(`${tag}: live reason chip "${expected}" missing from the page`)
  }
  const ciStage = await page.locator('[data-speed-panel="waterfall"] [data-stage="ci"]').getAttribute('data-status')
  if (ciStage !== 'ok') fail(`${tag}: the aggregate ci stage is "${ciStage}", expected ok`)
  if (!body.includes('no pr check runs')) fail(`${tag}: a repo's unknown ci stage does not show its reason`)
  if (!body.includes('unknown')) fail(`${tag}: no "unknown" rendered though the fixture carries nulls`)
  if (/\bNaN\b/.test(body)) fail(`${tag}: NaN rendered`)
  // the fixture's worker_tool_errors is null: it must not read as 0
  const wte = await page.locator('[data-speed-panel="friction"]').evaluate((el) => {
    const label = [...el.querySelectorAll('span')].find((s) => s.textContent === 'Worker tool errors')
    return label?.nextElementSibling?.textContent ?? ''
  })
  if (!wte.startsWith('unknown')) fail(`${tag}: worker tool errors render as "${wte}", expected unknown`)
  // live producer shape: source_errors is a dict {source: message}, not string[]
  if (!body.includes('source: git_history: missing')) fail(`${tag}: waterfall dict source_errors not rendered`)
  const wteEmpty = await page.locator('[data-speed-panel="friction"] [data-testid="speed-list-top-worker-tool-errors"]').innerText()
  if (!wteEmpty.includes('worker DB source is unavailable')) fail(`${tag}: worker_db source_errors key not checked safely (got "${wteEmpty}")`)
  // live producer shape: top_synthetic_wakes is {count, top_sessions:[{session,count}]}, not an array
  const wakes = await page.locator('[data-speed-panel="friction"] [data-testid="speed-list-top-synthetic-wakes"]').innerText()
  for (const expected of ['6', 'wakes', 'lead-one', 'lead-two', '4', '2']) {
    if (!wakes.includes(expected)) fail(`${tag}: synthetic wakes missing "${expected}" (got "${wakes}")`)
  }
  // live producer shape: top_thrashing_beads items carry bead_id, not bead
  const thrash = await page.locator('[data-speed-panel="friction"] [data-testid="speed-list-top-thrashing-beads"]').innerText()
  if (!thrash.includes('bead-alpha') || !thrash.includes('bead-beta') || !thrash.includes('14')) {
    fail(`${tag}: thrashing beads missing bead_id/score (got "${thrash}")`)
  }

  await page.screenshot({ path: SHOTS ? path.join(SHOTS, `shipping-speed-${w}x${h}.png`) : undefined, fullPage: true }).catch(() => {})

  // window toggle refetches
  const before = await page.locator('[data-testid="fleet-speed-provenance"]').innerText()
  await page.getByRole('button', { name: '7d', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="fleet-speed-provenance"]')?.textContent?.startsWith('168'), null, { timeout: 8000 })
  const after = await page.locator('[data-testid="fleet-speed-provenance"]').innerText()
  if (before === after) fail(`${tag}: the window toggle did not change the rollup`)
  const pressed = await page.getByRole('button', { name: '7d', exact: true }).getAttribute('aria-pressed')
  if (pressed !== 'true') fail(`${tag}: 7d is not pressed after the click`)
  if ((await page.evaluate(() => location.hash)) !== '#/fleet?tab=speed') fail(`${tag}: the toggle navigated away`)
  log(`${tag}: tab, banner, 5 panels, nulls, overflow=0, toggle "${before}" -> "${after}"`)
  await ctx.close()
}

// A missing snapshot: a clear not-available line, not an empty page and not an error.
{
  const { ctx, page } = await open([1440, 900], { available: false, reason: 'missing', window: '24h', snapshot: null, window_rollup: null })
  const banner = page.locator('[data-testid="fleet-speed-banner"]')
  if ((await banner.getAttribute('data-status')) !== 'unavailable') fail('missing: banner is not "unavailable"')
  const text = await banner.innerText()
  if (!text.includes('not available') || !text.includes('no snapshot')) fail(`missing: unclear message "${text}"`)
  if ((await page.locator('[data-testid="fleet-speed-content"]').innerText()).includes('NaN')) fail('missing: NaN rendered')
  log(`missing: "${text.slice(0, 60)}…"`)
  await ctx.close()
}

// A corrupt snapshot, same story, different reason.
{
  const { ctx, page } = await open([390, 844], { available: false, reason: 'corrupt', window: '24h', snapshot: null, window_rollup: null })
  const text = await page.locator('[data-testid="fleet-speed-banner"]').innerText()
  if (!text.includes('could not be read')) fail(`corrupt: unclear message "${text}"`)
  log('corrupt: explained')
  await ctx.close()
}

await browser.close()
// Same filter as every other spec: the fixture does not route every resource the app probes.
const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors: ${realErrors.slice(0, 3).join(' | ')}`)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('fleetSpeed e2e: all gates green')
