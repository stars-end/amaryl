/**
 * Behavioural gate for lead capacity in the sidebar's Worker stats: coding workers, PRs in
 * CI or the merge queue, and deferred holds, each under its own label, beside the pool's
 * slot row; then one breakdown row per lead.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up repos,
 * leads and pool only, no real tracker, path or host.
 *
 *   node e2e/leadCapacity.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates, at 3440x1440, 1440x900 and 390x844:
 *   1. Worker stats shows the pool's slot row and, under it, three rows with distinct
 *      labels and exact values: Coding 4, In CI 3, Deferred 3. The two 3s are deliberate:
 *      a row set that summed two counts, or borrowed the pool's figures (5 / 12), cannot
 *      pass by accident;
 *   2. the free pool slots read 5 (12 minus 7 running), from /api/usage, not from the leads;
 *   3. one breakdown row per lead with work, in the order of the labelled rows, each read
 *      against a column header so no number depends on position alone;
 *   4. every row is single-line and nothing clips; every row's value ends on one shared right
 *      edge, and each lead's numbers sit under the header's keys;
 *   5. the collapsed Stats line is not truncated (it cannot hold slots plus three labelled counts,
 *      so the counts live in the rows and in the line's tooltip, which names all three).
 * Then, with the board carrying no lead counts (a board from before they existed, or still
 * loading):
 *   6. no capacity row is shown at all: never three made-up zeros; the slot row and the
 *      collapsed line are untouched.
 *
 * Writes element screenshots of the stats section at each viewport to SHOTS_DIR for lead
 * review; they are CI artifacts, never committed.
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

/** Where the sidebar lives: docked on a desktop, the sessions sheet on a phone. */
const rootFor = ([width]) => (width < 640 ? '.am-sheet' : '.am-sidebar[data-variant="side"]')
const STATS = '[data-testid="worker-stats"]'
/** Row key -> the value the fixture carries. Written out here, not read back from the fixture. */
const WANT = { 'lead-coding': '4', 'lead-pr-pending': '3', 'lead-deferred': '3' }
const WANT_FREE = '5'
/** slug -> [coding, in CI, deferred] per lead. */
const WANT_LEADS = { 'lumen-park': ['3', '2', '1'], 'orchid-bay': ['1', '1', '2'] }

const VIEWPORTS = [
  [3440, 1440],
  [1440, 900],
  [390, 844],
]

const browser = await chromium.launch()
const errors = []

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

/**
 * Open the sidebar at a viewport: Home on a desktop, where the sidebar is docked; the Sessions
 * route on a phone, where the sidebar is the sheet the title bar opens. Resolves once the
 * Worker stats section is on screen, or null when it never appears.
 */
async function openSidebar(page, [width, height], { capacity = true } = {}) {
  // Say explicitly which board this run wants; never depend on the block before it.
  await fetch(`${BASE}/__fixture/capacity${capacity ? '' : '?off=1'}`)
  if (width >= 640) {
    await page.goto(`${BASE}/?reload=${++loads}#/`)
    await page.locator('.am-app').waitFor({ timeout: 15000 })
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(300)
    await page.locator(rootFor([width])).waitFor({ timeout: 15000 })
    return page.locator(`${rootFor([width])} ${STATS}`).first()
  }
  await page.goto(`${BASE}/?reload=${++loads}#/s`)
  await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.locator('[data-testid="phone-sessions"]').click()
  const sheet = page.locator('.am-sheet')
  await sheet.waitFor({ state: 'visible', timeout: 5000 })
  // Vaul slides the sheet in: measure once its transform is final.
  await page
    .waitForFunction(
      () => {
        const el = document.querySelector('.am-sheet')
        return el && el.getAnimations().every((a) => a.playState === 'finished')
      },
      null,
      { timeout: 5000 },
    )
    .catch(() => {})
  return sheet.locator(STATS).first()
}

/** Expand the Worker stats section; a no-op when it is already open (tall desktops default open). */
async function expandStats(stats) {
  const toggle = stats.locator('[data-testid="section-toggle"][aria-expanded="false"]')
  if ((await toggle.count()) === 0) return
  await toggle.first().click()
  await stats.locator('[data-testid="section-toggle"][aria-expanded="true"]').waitFor({ timeout: 3000 })
}

/**
 * What the section shows, as a person reads it: the labelled capacity rows with their values,
 * the per-lead rows against the column header, the slot row, and the layout facts a
 * screenshot would show.
 */
const statsFacts = (stats) =>
  stats.evaluate((sec) => {
    const shown = (n) => n.getClientRects().length > 0
    const box = (n) => n.getBoundingClientRect()
    const text = (n) => (n.textContent || '').replace(/\s+/g, ' ').trim()
    const rows = [...sec.querySelectorAll('[data-stat]')].filter((n) => n.children.length > 0 && shown(n))
    const secBox = box(sec)
    const rowBoxes = rows.map(box)
    return {
      capacity: Object.fromEntries(
        rows
          .filter((r) => ['lead-coding', 'lead-pr-pending', 'lead-deferred'].includes(r.getAttribute('data-stat')))
          .map((r) => [r.getAttribute('data-stat'), text(r.querySelector('[data-stat-value]'))]),
      ),
      labels: rows.filter((r) => r.getAttribute('data-stat')?.startsWith('lead-') && r.getAttribute('data-stat') !== 'lead-row' && r.getAttribute('data-stat') !== 'lead-header').map((r) => text(r.firstElementChild)),
      slots: text(sec.querySelector('[data-stat="slots"]') ?? { textContent: '' }),
      header: [...sec.querySelectorAll('[data-stat="lead-header"] [data-col]')].map((n) => text(n)),
      leads: [...sec.querySelectorAll('[data-stat="lead-row"]')].map((r) => [
        r.getAttribute('data-lead'),
        [...r.querySelectorAll('[data-count]')].map((n) => text(n)),
      ]),
      line: text(sec.querySelector('[data-testid="worker-stats-line"]')),
      // Every row's last part ends on one shared right edge (the SLOTS value's); the per-lead
      // columns sit under the header's keys.
      rights: rows.map((r) => box(r.lastElementChild).right),
      columns: [...sec.querySelectorAll('[data-stat="lead-header"] [data-col]')].map((n) => box(n).right),
      leadColumns: [...sec.querySelectorAll('[data-stat="lead-row"]')].map((r) => [...r.querySelectorAll('[data-count]')].map((n) => box(n).right)),
      // Layout: one line per row, nothing painting past its row or past the section.
      multiLine: rows
        .filter((r) => new Set([...r.querySelectorAll('*')].filter((x) => [...x.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())).map((x) => Math.round(box(x).top))).size > 1)
        .map((r) => r.getAttribute('data-stat')),
      clipped: rowBoxes.filter((b, i) => b.right > secBox.right + 1 || b.left < secBox.left - 1).map((b) => rows[rowBoxes.indexOf(b)].getAttribute('data-stat')),
      tall: rows.filter((r, i) => rowBoxes[i].height > 22).map((r) => r.getAttribute('data-stat')),
      overflowing: sec.scrollWidth > sec.clientWidth + 1,
    }
  })

function checkCapacity(tag, f) {
  const got = f.capacity
  for (const [key, value] of Object.entries(WANT)) {
    if (got[key] !== value) fail(`${tag}: ${key} reads ${JSON.stringify(got[key])}, expected ${value}`)
    else log(`${tag}: ${key} reads ${value}`)
  }
  const extra = Object.keys(got).filter((k) => !(k in WANT))
  if (extra.length) fail(`${tag}: unexpected capacity row(s) ${extra.join(', ')}`)
  if (f.labels.length === 3 && new Set(f.labels).size !== 3) fail(`${tag}: the three capacity rows share a label: ${f.labels.join(', ')}`)
  else if (f.labels.length === 3) log(`${tag}: three distinct labels: ${f.labels.join(' | ')}`)
}

function checkLayout(tag, f) {
  if (f.multiLine.length) fail(`${tag}: text wraps onto several lines in ${f.multiLine.join(', ')}`)
  if (f.clipped.length) fail(`${tag}: rows paint past the section: ${f.clipped.join(', ')}`)
  if (f.tall.length) fail(`${tag}: rows taller than one line: ${f.tall.join(', ')}`)
  if (f.overflowing) fail(`${tag}: the stats section overflows horizontally`)
  // One right edge for every row's value, the rule the whole section keeps.
  if (new Set(f.rights.map((x) => Math.round(x))).size > 1) fail(`${tag}: row values do not share a right edge: ${f.rights.map((x) => x.toFixed(1)).join(', ')}`)
  // Each lead's three numbers sit under the header's three keys (within a pixel).
  const misaligned = f.leadColumns.filter((cols) => cols.length !== f.columns.length || cols.some((x, i) => Math.abs(x - f.columns[i]) > 1))
  if (f.leadColumns.length && misaligned.length) fail(`${tag}: ${misaligned.length} lead row(s) whose numbers are not under the column keys`)
  if (!f.multiLine.length && !f.clipped.length && !f.tall.length && !f.overflowing && !misaligned.length) log(`${tag}: every stats row is one line, values share a right edge, lead numbers sit under their keys, none clipped`)
}

async function shoot(page, stats, root, name) {
  if (!SHOTS) return
  await stats.scrollIntoViewIfNeeded()
  await page.waitForTimeout(250)
  await stats.screenshot({ path: path.join(SHOTS, `lead-capacity-stats-${name}.png`) })
  // The whole sidebar, so a reviewer sees the section in place.
  await page.locator(root).first().screenshot({ path: path.join(SHOTS, `lead-capacity-sidebar-${name}.png`) })
}

// ---- 1-5. Labelled counts beside the pool slots, at every viewport ----------------------
for (const [width, height] of VIEWPORTS) {
  const tag = `${width}x${height}`
  const { ctx, page } = await newPage({ width, height })
  const stats = await openSidebar(page, [width, height])
  if (!stats || (await stats.count()) === 0) {
    fail(`${tag}: no Worker stats section in the sidebar`)
    await ctx.close()
    continue
  }
  await expandStats(stats)
  const f = await statsFacts(stats)
  checkCapacity(tag, f)
  // 2. Free pool slots: 12 - 7 from /api/usage, stated by the existing slot row.
  if (!/12/.test(f.slots) || !/^7\s*\/\s*12/.test(f.slots)) fail(`${tag}: the slot row does not read the pool's 7 / 12: "${f.slots}"`)
  else log(`${tag}: slot row reads "${f.slots}"; ${WANT_FREE} free`)
  // 3. Per-lead rows against a column header, in the labelled rows' order.
  if (JSON.stringify(f.header) !== JSON.stringify(['code', 'CI', 'def'])) fail(`${tag}: column header is ${JSON.stringify(f.header)}`)
  const gotLeads = Object.fromEntries(f.leads)
  for (const [slug, counts] of Object.entries(WANT_LEADS)) {
    if (JSON.stringify(gotLeads[slug]) !== JSON.stringify(counts)) fail(`${tag}: lead ${slug} reads ${JSON.stringify(gotLeads[slug])}, expected ${JSON.stringify(counts)}`)
    else log(`${tag}: ${slug} reads coding ${counts[0]} · CI ${counts[1]} · deferred ${counts[2]}`)
  }
  const unexpectedLeads = Object.keys(gotLeads).filter((s) => !(s in WANT_LEADS))
  if (unexpectedLeads.length) fail(`${tag}: breakdown rows for leads with no work: ${unexpectedLeads.join(', ')}`)
  // 4. Layout.
  checkLayout(tag, f)
  await shoot(page, stats, rootFor([width]), `${width}x${height}`)
  await ctx.close()
}

/** A desktop page with the sidebar open and its Worker stats section; null (and a failure) when there is none. */
async function desktopStats(page, tag, opts) {
  const stats = await openSidebar(page, [1440, 900], opts)
  if (!stats) fail(`${tag}: no Worker stats section in the sidebar`)
  return stats
}

// ---- 5. The collapsed line stays whole: it is not truncated, and its tooltip carries the counts --
for (const [width, height] of [[1440, 900]]) {
  const { ctx, page } = await newPage({ width, height })
  const stats = await desktopStats(page, 'collapsed line')
  if (stats) {
    // The 135px line cannot hold slots plus three labelled counts (~400px), so the counts live in
    // the expanded rows and in the tooltip. What must never happen is a line cut mid-count.
    const f = await stats.evaluate((sec) => {
      const line = sec.querySelector('[data-testid="worker-stats-line"]')
      return {
        text: (line.textContent || '').replace(/\s+/g, ' ').trim(),
        truncated: line.scrollWidth > line.clientWidth + 1,
        visibleChars: line.clientWidth,
        tooltip: line.getAttribute('title') || '',
      }
    })
    if (f.truncated) fail(`collapsed line is truncated (${f.text.length} chars in ${f.visibleChars}px): "${f.text}"`)
    else log(`collapsed line is whole: "${f.text}"`)
    for (const needle of ['4 coding', '3 PRs in CI or merge queue', '3 deferred holds']) {
      if (!f.tooltip.includes(needle)) fail(`collapsed tooltip omits "${needle}": "${f.tooltip}"`)
      else log(`collapsed tooltip names "${needle}"`)
    }
    if (SHOTS) {
      const toggle = stats.locator('[data-testid="section-toggle"][aria-expanded="true"]')
      if ((await toggle.count()) > 0) await toggle.first().click()
      await stats.screenshot({ path: path.join(SHOTS, 'lead-capacity-stats-collapsed-1440x900.png') })
    }
  }
  await ctx.close()
}

// ---- 6. A board without lead counts shows no capacity rows, never made-up zeros ----------
for (const [width, height] of [[1440, 900]]) {
  const { ctx, page } = await newPage({ width, height })
  // The default fixture board carries no lead counts (as before this change).
  const stats = await desktopStats(page, 'no-counts', { capacity: false })
  if (stats) {
    await expandStats(stats)
    const f = await statsFacts(stats)
    const rows = Object.keys(f.capacity)
    if (rows.length) fail(`no-counts: capacity rows rendered for a board without lead counts: ${rows.join(', ')}`)
    else log('no-counts: no capacity rows for a board without lead counts')
    if (f.leads.length) fail(`no-counts: breakdown rows rendered: ${f.leads.map(([s]) => s).join(', ')}`)
    if (/coding|deferred|CI/.test(f.line)) fail(`no-counts: the collapsed line mentions lead counts: "${f.line}"`)
    else log(`no-counts: the collapsed line names no lead count: "${f.line}"`)
    if (!/\/ 8 slots/.test(f.slots)) fail(`no-counts: the slot row is not the default pool's: "${f.slots}"`)
    else log(`no-counts: the slot row is untouched: "${f.slots}"`)
  }
  await ctx.close()
}

// Restore the fixture defaults so later specs in the same shard see the standard board.
await fetch(`${BASE}/__fixture/reset`, { method: 'POST' }).catch(() => {})
await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nlead capacity e2e: all gates passed')
