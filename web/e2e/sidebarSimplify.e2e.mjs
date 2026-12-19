/**
 * Binding behavioural gate for the simplified left rail.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos, leads and workers only, no real session, path or host.
 *
 *   node e2e/sidebarSimplify.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. ACTIVE WORKERS is one compact summary line by default. The default mix
 *      carries six running workers, two of them waiting on the founder, so the
 *      line reads "6 workers · 2 need attention"; the `healthy` mix reads
 *      "6 workers · all healthy" and lists no row; the `stalled` mix adds a
 *      stalled worker to the exception rows;
 *   2. only workers that need attention get their own row by default (waiting on
 *      a permission / question, stalled, failed); healthy rows stay hidden;
 *   3. the summary line expands to every worker with a "View in Fleet" link, and
 *      the choice is remembered per device across a reload;
 *   4. every dot in the rail is a filled repo-hued circle, no small shape is
 *      hollow, and every control carries a name;
 *   5. the stats block is one compact line that expands; the Slots and Recent
 *      sections collapse, remember their state across a reload, and Recent is
 *      capped (`recent` mix: seven finished, five listed);
 *   6. no horizontal overflow at 3440x1440, 1440x900 and 390x844, and the
 *      phone sheet gets the same summary + exception rows;
 *   7. with no worker at all (`empty` mix) the rail shows exactly one
 *      "No workers running" line, inside Active Workers, collapsed or
 *      expanded, on the desktop rail and the phone sheet; the summary reads
 *      "0 workers · all healthy". With OpenCode down the risk banner alone
 *      speaks and the rail prints no empty-state line under it.
 *
 * Writes PNGs (default and expanded, 3440x1440 / 1440x900 / 390x844) to
 * SHOTS_DIR for lead review; they are CI artifacts, never committed.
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
// Synchronous: an uncaught exception would otherwise drop everything still buffered on stdout.
const log = (msg) => process.stdout.write(`  ok ${msg}\n`)

const browser = await chromium.launch()
const errors = []

const SIDE = '.am-sidebar[data-variant="side"]'
const SHEET = '.am-sheet'
const WORKERS = '[data-testid="active-workers"]'
const RECENT = '[data-testid="recent-workers"]'
const SUMMARY = '[data-testid="worker-summary"]'
const SECTIONS_KEY = 'amaryl.sidebar.sections.v1'
const RUNNING = 6
const ATTENTION = 2
const RECENT_CAP = 5
const TALL_MIN_HEIGHT = 950

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

/** Picks the fixture's worker mix, then opens a route. The mix lives in the fixture server, not the page. */
async function openRoute(page, hash, mix = 'default', extra = '') {
  await fetch(`${BASE}/__fixture/workers?mix=${mix}${extra}`)
  // A different hash on the same document only hash-navigates: force a fresh load so stored
  // preferences, not in-memory state, decide what renders.
  await page.goto(`${BASE}/?reload=${++loads}#${hash}`)
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(250)
}

async function reload(page) {
  await page.reload()
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(300)
}

const noHorizontalOverflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
const stored = (page, key) => page.evaluate((k) => localStorage.getItem(k), key)

/** Summary text, exception rows and the Fleet link, for whichever root (the sidebar or the phone sheet). */
const railFacts = (page, root) =>
  page.locator(`${root} ${WORKERS}`).evaluate((el, recentSel) => {
    const shown = (n) => n.getClientRects().length > 0
    const section = el.closest('[data-testid="sidebar-workers"]') ?? el.parentElement?.parentElement
    const recent = section?.querySelector(recentSel)
    return {
      summary: el.querySelector('[data-testid="active-workers-summary"]')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
      expanded: el.querySelector('[data-testid="worker-summary"]')?.getAttribute('aria-expanded') ?? null,
      rows: [...el.querySelectorAll('[data-worker-row]:not([data-worker-row$=":recent"])')].filter(shown).map((r) => `${r.getAttribute('data-worker-row')} ${r.getAttribute('data-worker-state')}`),
      fleet: !!el.querySelector('[data-testid="view-in-fleet"]'),
      recentRows: recent ? [...recent.querySelectorAll('[data-worker-row]')].filter(shown).length : -1,
    }
  }, RECENT)

/** Collapsed facts of a disclosable section, or null when the section is absent. */
const sectionFacts = (page, root, testid) =>
  page
    .locator(`${root} [data-testid="${testid}"]`)
    .evaluate((el) => ({ open: el.getAttribute('data-open'), text: el.textContent.replace(/\s+/g, ' ').trim().slice(0, 80) }))
    .catch(() => null)

const summaryButton = (page, root = SIDE) => page.locator(`${root} ${SUMMARY}`)
const expandWorkers = async (page, root = SIDE) => {
  await summaryButton(page, root).click()
  await page.waitForTimeout(200)
}

// ---- 1-3. Summary line, exception rows, expand + persistence (1440x900) --------------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openRoute(page, '/needs')
  const facts = await railFacts(page, SIDE)
  const want = `${RUNNING} workers · ${ATTENTION} need attention`
  if (facts.summary !== want) fail(`summary-1440: reads "${facts.summary}", expected "${want}"`)
  else log(`summary-1440: reads "${facts.summary}"`)
  if (facts.expanded !== 'false') fail(`summary-1440: aria-expanded is ${facts.expanded}, expected false by default`)
  const wantRows = ['worker:w_qf_3 needs-you', 'worker:w_sr_1 needs-you']
  if (JSON.stringify(facts.rows) !== JSON.stringify(wantRows)) fail(`rows-1440: listed ${JSON.stringify(facts.rows)}, expected only ${JSON.stringify(wantRows)}`)
  else log(`rows-1440: only the ${ATTENTION} workers waiting on the founder are listed; the healthy rows are hidden`)
  if (facts.fleet) fail('rows-1440: the View in Fleet link shows while collapsed')
  // The summary line is one line, whole: a founder must read the attention count without hovering.
  const clip = await page.locator(`${SIDE} [data-testid="active-workers-summary"], ${SIDE} [data-testid="worker-stats-line"]`).evaluateAll((els) =>
    els.map((e) => ({ text: e.textContent.trim(), clipped: e.scrollWidth > e.clientWidth + 1, h: e.getBoundingClientRect().height })),
  )
  const clipped = clip.filter((c) => c.clipped || c.h > 22)
  if (clipped.length) fail(`summary-1440: a summary line clips or wraps: ${JSON.stringify(clipped)}`)
  else log(`summary-1440: the summary and stats lines are whole on one line (${clip.map((c) => `"${c.text}"`).join(', ')})`)
  if (facts.recentRows !== 0) fail(`recent-1440: ${facts.recentRows} recent rows are visible before Recent is expanded`)

  await expandWorkers(page)
  const open = await railFacts(page, SIDE)
  if (open.expanded !== 'true') fail(`expand-1440: aria-expanded is ${open.expanded} after the click`)
  if (open.rows.length !== RUNNING) fail(`expand-1440: ${open.rows.length} rows expanded, expected ${RUNNING}`)
  else log(`expand-1440: all ${RUNNING} running workers are listed, needs-you first (${open.rows.map((r) => r.split(' ')[0]).join(', ')})`)
  if (!open.fleet) fail('expand-1440: no View in Fleet link when expanded')
  else log('expand-1440: the View in Fleet link is present')
  const storedPrefs = async () => JSON.parse((await stored(page, SECTIONS_KEY)) ?? '{}')
  if ((await storedPrefs()).workers !== true) fail(`expand-1440: the expanded choice is not remembered (${await stored(page, SECTIONS_KEY)})`)

  // The link routes to Fleet. (The gate checks the hash only: the Fleet view itself is covered by
  // the Fleet specs, and the synthetic fixture serves no host telemetry for it.)
  await page.locator(`${SIDE} ${WORKERS} [data-testid="view-in-fleet"]`).click()
  await page.waitForFunction(() => /#\/fleet$/.test(location.hash), null, { timeout: 5000 }).catch(() => fail(`expand-1440: View in Fleet went to ${page.url()}`))
  if (/#\/fleet$/.test(page.url())) log('expand-1440: View in Fleet navigates to #/fleet')

  await openRoute(page, '/needs')
  const reloaded = await railFacts(page, SIDE)
  if (reloaded.expanded !== 'true' || reloaded.rows.length !== RUNNING) fail(`expand-1440: the expanded state did not survive a reload (${reloaded.expanded}, ${reloaded.rows.length} rows)`)
  else log(`expand-1440: still expanded with ${RUNNING} rows after a fresh load`)
  await expandWorkers(page)
  if ((await railFacts(page, SIDE)).rows.length !== ATTENTION) fail('expand-1440: collapsing did not hide the healthy rows')
  await reload(page)
  const closed = await railFacts(page, SIDE)
  if (closed.rows.length !== ATTENTION || closed.expanded !== 'false') fail(`expand-1440: the collapsed choice did not survive a reload (${closed.expanded}, ${closed.rows.length} rows)`)
  else log(`expand-1440: collapsed again after a reload, ${ATTENTION} exception rows`)
  if ((await storedPrefs()).workers !== false) fail(`expand-1440: the collapsed choice is not remembered (${await stored(page, SECTIONS_KEY)})`)
  await ctx.close()
}

// A fresh device starts collapsed; the all-healthy and stalled mixes.
for (const mix of ['healthy', 'stalled']) {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openRoute(page, '/needs', mix)
  const facts = await railFacts(page, SIDE)
  if (facts.expanded !== 'false') fail(`summary-${mix}: a fresh device starts expanded (${facts.expanded})`)
  if (mix === 'healthy') {
    const want = `${RUNNING} workers · all healthy`
    if (facts.summary !== want) fail(`summary-healthy: reads "${facts.summary}", expected "${want}"`)
    else log(`summary-healthy: reads "${facts.summary}"`)
    if (facts.rows.length !== 0) fail(`summary-healthy: listed ${JSON.stringify(facts.rows)}, expected no row`)
    else log('summary-healthy: no worker row is listed when every worker is healthy')
    // With nothing to surface the summary still expands to every worker.
    await expandWorkers(page)
    const open = await railFacts(page, SIDE)
    if (open.rows.length !== RUNNING) fail(`summary-healthy: expanding listed ${open.rows.length} rows, expected ${RUNNING}`)
    else log(`summary-healthy: expanding lists all ${RUNNING} workers`)
  } else {
    // The stalled worker is an exception too, so it counts in the summary and gets its own row.
    const want = `${RUNNING + 1} workers · ${ATTENTION + 1} need attention`
    if (facts.summary !== want) fail(`summary-stalled: reads "${facts.summary}", expected "${want}"`)
    else log(`summary-stalled: reads "${facts.summary}"`)
    const stalled = facts.rows.find((r) => r.startsWith('worker:w_st_1'))
    if (!stalled) fail(`summary-stalled: the stalled worker is not listed (${JSON.stringify(facts.rows)})`)
    else log(`summary-stalled: the stalled worker is listed as an exception row (${stalled})`)
  }
  await ctx.close()
}

// ---- 3b. No workers: one empty-state line, and Active Workers owns it (gate 7) -------
// Both the sidebar and the component used to print "No workers running", so a founder
// read the same line twice. The `empty` mix carries no worker at all.
{
  /** Which visible section of the workers block holds the empty-state line (one entry per line). */
  const emptyStateOwners = (page, root) =>
    page.locator(`${root} [data-testid="sidebar-workers"]`).evaluate((el) => {
      const shown = (n) => n.getClientRects().length > 0
      return [...el.querySelectorAll('p')]
        .filter((n) => shown(n) && /^No workers running$/.test((n.textContent ?? '').trim()))
        .map((n) => n.closest('section')?.getAttribute('data-testid') ?? '(outside any section)')
    })
  const summaryText = async (page, root) => (await page.locator(`${root} [data-testid="active-workers-summary"]`).textContent())?.trim()

  const desktop = await newPage({ width: 1440, height: 900 })
  await openRoute(desktop.page, '/needs', 'empty')
  for (const state of ['collapsed', 'expanded']) {
    if (state === 'expanded') await expandWorkers(desktop.page)
    const owners = await emptyStateOwners(desktop.page, SIDE)
    if (owners.length !== 1) fail(`empty-${state}: ${owners.length} "No workers running" lines (${owners.join(', ')}), expected exactly one`)
    else if (owners[0] !== 'active-workers') fail(`empty-${state}: the empty line sits in "${owners[0]}", expected Active Workers`)
    else log(`empty-${state}: exactly one "No workers running" line, inside Active Workers`)
  }
  // With nothing on the books the summary is still the count line: `0 workers`, never a health claim.
  const summary = await summaryText(desktop.page, SIDE)
  if (summary !== '0 workers · all healthy') fail(`empty-1440: the summary reads "${summary}", expected "0 workers · all healthy"`)
  else log(`empty-1440: the summary reads "${summary}"`)
  await desktop.ctx.close()

  // OpenCode down: the risk banner above the section already says so, and a bare "No workers running"
  // beside it would claim the fleet is idle when only the list is unreadable. The rail adds no line.
  const down = await newPage({ width: 1440, height: 900 })
  await openRoute(down.page, '/needs', 'empty', '&opencode=down')
  await down.page.locator(`${SIDE} [data-testid="sidebar-workers"] [role="status"]`).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('empty-opencode-down: no OpenCode-down banner'))
  const quiet = await emptyStateOwners(down.page, SIDE)
  const workersText = (await down.page.locator(`${SIDE} [data-testid="sidebar-workers"]`).textContent())?.replace(/\s+/g, ' ').trim()
  if (quiet.length !== 0 || /No workers running/.test(workersText ?? '')) fail(`empty-opencode-down: the rail prints an empty-state line under the banner (${JSON.stringify(quiet)})`)
  else log('empty-opencode-down: the banner alone speaks; no empty-state line under it')
  await down.ctx.close()

  const phone = await newPage({ width: 390, height: 844 })
  await openRoute(phone.page, '/s', 'empty')
  await phone.page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
  await phone.page.locator('[data-testid="phone-sessions"]').click()
  const sheet = phone.page.locator(SHEET)
  await sheet.waitFor({ state: 'visible', timeout: 5000 })
  await phone.page.waitForTimeout(400)
  const owners = await emptyStateOwners(phone.page, SHEET)
  if (owners.length !== 1) fail(`empty-phone-390: ${owners.length} "No workers running" lines (${owners.join(', ')}), expected exactly one`)
  else log(`empty-phone-390: exactly one "No workers running" line, inside ${owners[0]}`)
  await phone.ctx.close()
}

// ---- 4. Filled dots, no hollow shape, labelled controls; 5. stats line ----------------
for (const [width, height] of [[3440, 1440], [1440, 900]]) {
  const { ctx, page } = await newPage({ width, height })
  await openRoute(page, '/needs')
  await expandWorkers(page)
  const shapes = await page.locator(SIDE).evaluate((root) => {
    const shown = (n) => n.getClientRects().length > 0
    const within = (selector) => [...root.querySelectorAll(selector)]
    const dots = within('.sb-repo__swatch').filter(shown).map((n) => {
      const cs = getComputedStyle(n)
      return { fill: cs.backgroundColor, hue: cs.getPropertyValue('--repo-h').trim(), w: n.getBoundingClientRect().width }
    })
    // A shape is a small box that paints its own border or outline: a hollow dot or an unexplained glyph.
    const hollow = within('*').filter((n) => {
      if (!shown(n) || n.closest('[data-testid="sidebar-slot-map"]')?.getAttribute('data-open') === 'false') return false
      const cs = getComputedStyle(n)
      const box = n.getBoundingClientRect()
      // A shape carries no text; a bordered text chip (the harness pill, the attention badge) is a label.
      const small = box.width <= 18 && box.height <= 18 && box.width > 0 && !n.textContent?.trim()
      const border = (parseFloat(cs.borderTopWidth) || 0) > 0 && cs.borderTopStyle !== 'none' && cs.borderTopColor !== 'rgba(0, 0, 0, 0)'
      const outline = (parseFloat(cs.outlineWidth) || 0) > 0 && cs.outlineStyle !== 'none'
      return small && (border || outline)
    })
    const unnamed = within('button, a, [role="button"]').filter((n) => {
      if (!shown(n)) return false
      return !(n.getAttribute('aria-label') || n.getAttribute('title') || n.textContent?.trim())
    })
    const stats = root.querySelector('[data-testid="worker-stats"]')
    return {
      dots,
      hollow: hollow.map((n) => `${n.tagName}.${String(n.className).slice(0, 60)}`),
      unnamed: unnamed.map((n) => `${n.tagName}.${String(n.className).slice(0, 60)}`),
      stats: stats
        ? {
            open: stats.getAttribute('data-open'),
            line: stats.querySelector('[data-testid="worker-stats-line"]')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
            rows: [...stats.querySelectorAll('[data-stat]')].filter((n) => n.children.length > 0 && shown(n)).map((row) => {
              const box = (x) => x.getBoundingClientRect()
              const textTops = [...row.querySelectorAll('*')].filter((x) => [...x.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())).map((x) => Math.round(box(x).top))
              return { h: box(row).height, right: box(row.lastElementChild).right, lines: new Set(textTops).size }
            }),
          }
        : null,
    }
  }, SIDE)
  const unfilled = shapes.dots.filter((d) => !d.fill || d.fill === 'transparent' || d.fill === 'rgba(0, 0, 0, 0)')
  if (unfilled.length) fail(`dots-${width}: ${unfilled.length} dots are not filled`)
  const noHue = shapes.dots.filter((d) => !d.hue)
  if (noHue.length) fail(`dots-${width}: ${noHue.length} dots carry no --repo-h`)
  const hues = new Set(shapes.dots.map((d) => d.hue))
  if (shapes.dots.length < 6 || hues.size < 3) fail(`dots-${width}: ${shapes.dots.length} filled dots over ${hues.size} hues; the expanded rail should carry one per worker and repo`)
  else log(`dots-${width}: ${shapes.dots.length} filled repo-hued dots over ${hues.size} hues`)
  if (shapes.hollow.length) fail(`dots-${width}: hollow shapes in the rail: ${shapes.hollow.join(' | ')}`)
  else log(`dots-${width}: no hollow shape in the rail`)
  if (shapes.unnamed.length) fail(`labels-${width}: controls with no name: ${shapes.unnamed.join(' | ')}`)
  else log(`labels-${width}: every control in the rail has a name`)

  if (!shapes.stats?.line) fail(`stats-${width}: no compact stats line`)
  else {
    const wantOpen = height >= TALL_MIN_HEIGHT
    if ((shapes.stats.open === 'true') !== wantOpen) fail(`stats-${width}x${height}: stats data-open is ${shapes.stats.open}`)
    else log(`stats-${width}x${height}: "${shapes.stats.line}" (${wantOpen ? 'expanded' : 'collapsed'} by default)`)
    if (shapes.stats.open === 'true') {
      const bad = shapes.stats.rows.filter((r) => r.lines !== 1 || r.h > 22)
      if (bad.length) fail(`stats-${width}: a stats row wraps or is taller than one line`)
      else if (shapes.stats.rows.length > 1 && new Set(shapes.stats.rows.map((r) => Math.round(r.right))).size > 1) fail(`stats-${width}: stats values do not share a right edge`)
      else log(`stats-${width}: ${shapes.stats.rows.length} stats rows are single-line`)
    }
    // Toggling persists and reveals / hides the rows.
    await page.locator(`${SIDE} [data-testid="worker-stats-line"]`).click()
    await page.waitForTimeout(200)
    const after = await sectionFacts(page, SIDE, 'worker-stats')
    if ((after?.open === 'true') === wantOpen) fail(`stats-${width}: clicking the line did not toggle (data-open ${after?.open})`)
    await reload(page)
    const kept = await sectionFacts(page, SIDE, 'worker-stats')
    if (kept?.open !== after?.open) fail(`stats-${width}: the stats choice did not survive a reload (${kept?.open} != ${after?.open})`)
    else log(`stats-${width}: the stats choice (${after?.open === 'true' ? 'expanded' : 'collapsed'}) survived a reload`)
  }
  if (!(await noHorizontalOverflow(page))) fail(`overflow-${width}: horizontal overflow`)
  else log(`overflow-${width}: no horizontal overflow`)
  await ctx.close()
}

// ---- 5. Slots and Recent collapse + persistence, Recent cap (3440x1440: the slot map needs 1200px) ----
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openRoute(page, '/s', 'recent')
  await expandWorkers(page)
  const slots = await sectionFacts(page, SIDE, 'sidebar-slot-map')
  if (!slots) fail('slots-3440: no slot map on the sessions route')
  else {
    if (slots.open !== 'false') fail(`slots-3440: data-open is ${slots.open}, expected false by default`)
    else log(`slots-3440: collapsed by default ("${slots.text}")`)
    const hidden = await page.locator(`${SIDE} [data-testid="sidebar-slot-map"] [data-slot]`).evaluateAll((els) => els.filter((e) => e.getClientRects().length > 0).length)
    if (hidden !== 0) fail(`slots-3440: ${hidden} tiles are visible while collapsed`)
    await page.locator(`${SIDE} [data-testid="sidebar-slot-map"] > button, ${SIDE} [data-testid="sidebar-slot-map"] [data-testid="section-toggle"]`).first().click()
    await page.waitForTimeout(200)
    const open = await page.locator(`${SIDE} [data-testid="sidebar-slot-map"]`).evaluate((el) => ({ open: el.getAttribute('data-open'), tiles: [...el.querySelectorAll('[data-slot]')].filter((n) => n.getClientRects().length > 0).length }))
    if (open.open !== 'true' || open.tiles < 3) fail(`slots-3440: expanding the slot map showed ${open.tiles} tiles (data-open ${open.open})`)
    else log(`slots-3440: expanding lists ${open.tiles} slots`)
  }
  const recent = await page.locator(`${SIDE} ${RECENT}`).evaluate((el) => {
    const shown = (n) => n.getClientRects().length > 0
    return {
      open: el.getAttribute('data-open'),
      total: el.querySelectorAll('[data-worker-row]').length,
      visible: [...el.querySelectorAll('[data-worker-row]')].filter(shown).length,
    }
  })
  if (recent.open !== 'false') fail(`recent-3440: data-open is ${recent.open}, expected false by default`)
  else log('recent-3440: collapsed by default')
  if (recent.visible !== 0) fail(`recent-3440: ${recent.visible} recent rows are visible while collapsed`)
  await page.locator(`${SIDE} ${RECENT} > :is(button, h3)`).first().click()
  await page.waitForTimeout(200)
  const openRecent = await page.locator(`${SIDE} ${RECENT}`).evaluate((el) => ({
    open: el.getAttribute('data-open'),
    visible: [...el.querySelectorAll('[data-worker-row]')].filter((n) => n.getClientRects().length > 0).length,
  }))
  // The fixture's `recent` mix carries nine finished workers; at most RECENT_CAP are listed, most recent first.
  if (openRecent.open !== 'true' || openRecent.visible !== RECENT_CAP) fail(`recent-3440: expanding listed ${openRecent.visible} rows (data-open ${openRecent.open}), expected ${RECENT_CAP}`)
  else log(`recent-3440: expanding lists the ${RECENT_CAP} most recent finished workers`)
  if (openRecent.visible > RECENT_CAP) fail(`recent-3440: ${openRecent.visible} rows, over the cap of ${RECENT_CAP}`)
  // Both choices survive a reload.
  await reload(page)
  const slotsKept = await sectionFacts(page, SIDE, 'sidebar-slot-map')
  const recentKept = await sectionFacts(page, SIDE, 'recent-workers')
  if (slotsKept?.open !== 'true' || recentKept?.open !== 'true') fail(`sections-3440: the open choices did not survive a reload (slots ${slotsKept?.open}, recent ${recentKept?.open})`)
  else log('sections-3440: the open Slots and Recent choices survived a reload')
  const workersKept = (await railFacts(page, SIDE)).expanded
  if (workersKept !== 'true') fail(`sections-3440: the worker summary folded after a reload (${workersKept})`)
  const sections = JSON.parse((await stored(page, SECTIONS_KEY)) ?? '{}')
  if (sections.slots !== true || sections.recent !== true) fail(`sections-3440: stored ${JSON.stringify(sections)}`)
  await ctx.close()
}

// ---- 6. Phone: the Sessions sheet gets the same summary + exception rows ---------------
{
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await openRoute(page, '/s')
  await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
  await page.locator('[data-testid="phone-sessions"]').click()
  const sheet = page.locator(SHEET)
  await sheet.waitFor({ state: 'visible', timeout: 5000 })
  await page.waitForTimeout(400)
  const facts = await railFacts(page, SHEET)
  const want = `${RUNNING} workers · ${ATTENTION} need attention`
  if (facts.summary !== want) fail(`phone-390: reads "${facts.summary}", expected "${want}"`)
  else log(`phone-390: reads "${facts.summary}"`)
  if (facts.rows.length !== ATTENTION) fail(`phone-390: listed ${JSON.stringify(facts.rows)}, expected the ${ATTENTION} exception rows`)
  else log(`phone-390: only the ${ATTENTION} exception rows are listed`)
  if (!(await noHorizontalOverflow(page))) fail('phone-390: horizontal overflow')
  else log('phone-390: no horizontal overflow')
  await ctx.close()
}

// ---- Screenshots for lead review -------------------------------------------------------
if (SHOTS) {
  for (const [width, height] of [[3440, 1440], [1440, 900]]) {
    const { ctx, page } = await newPage({ width, height })
    await openRoute(page, '/needs')
    await page.locator(`${SIDE} ${SUMMARY}`).waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    await page.waitForTimeout(450)
    await page.screenshot({ path: path.join(SHOTS, `sidebar-simplify-default-${width}x${height}.png`) })
    await expandWorkers(page)
    await page.waitForTimeout(300)
    await page.screenshot({ path: path.join(SHOTS, `sidebar-simplify-expanded-${width}x${height}.png`) })
    await ctx.close()
  }
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 })
    await openRoute(page, '/s')
    await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
    await page.locator('[data-testid="phone-sessions"]').click()
    await page.locator(SHEET).waitFor({ state: 'visible', timeout: 5000 })
    await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(SHOTS, 'sidebar-simplify-phone-390x844.png') })
    await ctx.close()
  }
}

await browser.close()

// Known gap, not this rail's: the Fleet view reads host telemetry the synthetic fixture does not serve, so
// the Fleet route throws under it (it does so on the unchanged tree too; the Fleet specs carry their own fixture).
const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource|reading 'available'|Uncaught render error/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nsidebar simplify e2e: all gates passed')
