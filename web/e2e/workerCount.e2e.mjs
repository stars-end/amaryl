/**
 * Binding behavioural gate for active-worker counting and unreachable pool hosts.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos, workers and pool hosts only, no real session, path or host.
 *
 *   node e2e/workerCount.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. the `pool` mix carries nine active workers (more than the old eight-row
 *      cap), and the sidebar summary counts all nine;
 *   2. configured pool hosts `pool-a` (reachable) and `pool-b` (unreachable)
 *      arrive on `/api/review-targets`; the summary names `pool-b` as
 *      unreachable instead of claiming "all healthy", and never warns about
 *      the reachable host;
 *   3. the phone Sessions sheet carries the same warning and count;
 *   4. no horizontal overflow at 3440x1440, 1440x900 and 390x844.
 *
 * Writes PNGs (3440x1440, 1440x900, 390x844) to SHOTS_DIR for lead review;
 * they are CI artifacts, never committed.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

let loads = 0
const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => process.stdout.write(`  ok ${msg}\n`)

const browser = await chromium.launch()
const errors = []

const SIDE = '.am-sidebar[data-variant="side"]'
const SHEET = '.am-sheet'
const WORKERS = '[data-testid="active-workers"]'
const SUMMARY = '[data-testid="active-workers-summary"]'
const RUNNING = 9
const WANT_SUMMARY = `${RUNNING} workers · pool-b unreachable`

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

async function openRoute(page, hash) {
  await fetch(`${BASE}/__fixture/workers?mix=pool&pool=split`)
  await page.goto(`${BASE}/?reload=${++loads}#${hash}`)
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(300)
}

const noHorizontalOverflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

async function expandWorkers(page, root = SIDE) {
  const button = page.locator(`${root} [data-testid="worker-summary"]`)
  if ((await button.getAttribute('aria-expanded')) === 'false') await button.click()
  await page.waitForTimeout(200)
}

async function expandStats(page, root = SIDE) {
  const section = page.locator(`${root} [data-testid="worker-stats"]`)
  if ((await section.getAttribute('data-open')) !== 'true') {
    await page.locator(`${root} [data-testid="worker-stats-line"]`).click()
    await page.waitForTimeout(200)
  }
}

async function railFacts(page, root) {
  return page.locator(`${root} ${WORKERS}`).evaluate((el) => {
    const shown = (n) => n.getClientRects().length > 0
    const summaryEl = el.querySelector('[data-testid="active-workers-summary"]')
    return {
      summary: summaryEl?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
      clipped: summaryEl ? summaryEl.scrollWidth > summaryEl.clientWidth + 1 : false,
      unreachable: summaryEl?.getAttribute('data-unreachable') ?? '',
      warningBadge: el.querySelector('[data-unreachable]')?.getAttribute('data-unreachable') ?? '',
      healthyDot: Boolean(el.querySelector('[data-healthy-dot]')),
      rows: [...el.querySelectorAll('[data-worker-row]:not([data-worker-row$=":recent"])')].filter(shown).map((r) => r.getAttribute('data-worker-row')),
      capacities: [...el.querySelectorAll('[data-worker-row]:not([data-worker-row$=":recent"])')].filter(shown).map((r) => r.getAttribute('data-worker-capacity') || ''),
      capacityLabels: [...el.querySelectorAll('[data-worker-row]:not([data-worker-row$=":recent"])')].filter(shown).map((r) => r.querySelector('[data-worker-capacity-label]')?.textContent?.replace(/\s+/g, ' ').trim() || ''),
    }
  })
}

const CAPACITY_ORDER = ['producing_work', 'waiting_for_provider', 'running_tests', 'waiting_external', 'investigating', 'stalled']
const countStates = (states) => Object.fromEntries(CAPACITY_ORDER.map((s) => [s, states.filter((x) => x === s).length]).filter(([, n]) => n > 0))

function checkFacts(tag, facts) {
  if (facts.summary !== WANT_SUMMARY) fail(`${tag}: summary reads "${facts.summary}", expected "${WANT_SUMMARY}"`)
  else log(`${tag}: summary reads "${facts.summary}"`)
  if (/all healthy/i.test(facts.summary)) fail(`${tag}: unreachable pool host still claims "all healthy"`)
  if (facts.unreachable !== 'pool-b' || facts.warningBadge !== 'pool-b') fail(`${tag}: unreachable marker is ${JSON.stringify([facts.unreachable, facts.warningBadge])}, expected pool-b`)
  if (facts.clipped) fail(`${tag}: the warning summary clips (${facts.summary})`)
  if (facts.healthyDot) fail(`${tag}: the healthy dot is still shown beside an unreachable host`)
  if (/\bpool-a\b/.test(facts.summary)) fail(`${tag}: reachable host pool-a is named in the warning`)
  if (facts.capacities.some((c) => !c || c === 'unknown')) {
    fail(`${tag}: every running row carries an evidence-derived capacity state, got ${JSON.stringify(facts.capacities)}`)
  }
  if (facts.capacityLabels.some((l) => !l)) fail(`${tag}: a worker row is missing its capacity label`)
}

// ---- 1-2. Desktop: nine active workers, one unreachable pool host -------------------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openRoute(page, '/needs')
  const facts = await railFacts(page, SIDE)
  checkFacts('desktop-1440', facts)
  await expandWorkers(page)
  const open = await railFacts(page, SIDE)
  if (open.rows.length !== RUNNING) fail(`desktop-1440: expanded ${open.rows.length} rows, expected ${RUNNING}`)
  else log(`desktop-1440: all ${RUNNING} active workers are listed (none truncated at eight)`)
  const poolRows = open.rows.filter((k) => k.startsWith('worker:w_pool_'))
  if (poolRows.length !== 3) fail(`desktop-1440: pool-a workers listed ${poolRows.length}, expected 3`)
  else log('desktop-1440: the three workers hosted on reachable pool-a are listed')
  const wantCapacity = {
    producing_work: 2,
    waiting_for_provider: 1,
    running_tests: 1,
    waiting_external: 1,
    investigating: 1,
    stalled: 3,
  }
  const rowCapacity = countStates(open.capacities)
  if (JSON.stringify(rowCapacity) !== JSON.stringify(wantCapacity)) {
    fail(`desktop-1440: row capacity states ${JSON.stringify(rowCapacity)}, expected ${JSON.stringify(wantCapacity)}`)
  } else log(`desktop-1440: row capacity states ${JSON.stringify(rowCapacity)}`)
  await expandStats(page)
  const breakdown = await page.locator(`${SIDE} [data-testid="worker-stats"]`).evaluate((el) => ({
    total: el.querySelector('[data-stat="capacity-header"] [data-stat-value="capacity-total"]')?.textContent?.trim() ?? '',
    states: Object.fromEntries(
      [...el.querySelectorAll('[data-stat^="capacity-"]')]
        .filter((n) => n.getAttribute('data-stat') !== 'capacity-header')
        .map((n) => [String(n.getAttribute('data-stat')).replace(/^capacity-/, ''), Number(n.querySelector('[data-count]')?.getAttribute('data-count') ?? -1)]),
    ),
  }))
  if (breakdown.total !== String(RUNNING)) fail(`desktop-1440: capacity breakdown total is ${JSON.stringify(breakdown.total)}, expected ${RUNNING}`)
  else if (JSON.stringify(breakdown.states) !== JSON.stringify(wantCapacity)) {
    fail(`desktop-1440: capacity breakdown ${JSON.stringify(breakdown.states)}, expected ${JSON.stringify(wantCapacity)}`)
  } else log(`desktop-1440: capacity breakdown matches live evidence (${Object.entries(wantCapacity).map(([k, v]) => `${v} ${k}`).join(', ')})`)
  if (!(await noHorizontalOverflow(page))) fail('desktop-1440: horizontal overflow')
  else log('desktop-1440: no horizontal overflow')
  await ctx.close()
}

// ---- 3. Phone Sessions sheet carries the same warning and count ---------------------
{
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await openRoute(page, '/s')
  await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
  await page.locator('[data-testid="phone-sessions"]').click()
  const sheet = page.locator(SHEET)
  await sheet.waitFor({ state: 'visible', timeout: 5000 })
  await page.waitForTimeout(400)
  const facts = await railFacts(page, SHEET)
  checkFacts('phone-390', facts)
  await expandWorkers(page, SHEET)
  const open = await railFacts(page, SHEET)
  if (open.rows.length !== RUNNING) fail(`phone-390: expanded ${open.rows.length} rows, expected ${RUNNING}`)
  else log(`phone-390: all ${RUNNING} active workers are listed in the Sessions sheet`)
  if (!(await noHorizontalOverflow(page))) fail('phone-390: horizontal overflow')
  else log('phone-390: no horizontal overflow')
  await ctx.close()
}

// ---- 4. Screenshots for lead review -------------------------------------------------
if (SHOTS) {
  for (const [width, height] of [[3440, 1440], [1440, 900]]) {
    const { ctx, page } = await newPage({ width, height })
    await openRoute(page, '/needs')
    await page.locator(`${SIDE} ${SUMMARY}`).waitFor({ state: 'visible', timeout: 5000 })
    await page.waitForTimeout(450)
    await page.screenshot({ path: path.join(SHOTS, `worker-count-${width}x${height}.png`) })
    await ctx.close()
  }
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 })
    await openRoute(page, '/s')
    await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
    await page.locator('[data-testid="phone-sessions"]').click()
    await page.locator(SHEET).waitFor({ state: 'visible', timeout: 5000 })
    await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(SHOTS, 'worker-count-390x844.png') })
    await ctx.close()
  }
}

// Restore the fixture defaults so later specs in the same shard see the standard mix.
await fetch(`${BASE}/__fixture/reset`, { method: 'POST' }).catch(() => {})
await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nworker count e2e: all gates passed')
