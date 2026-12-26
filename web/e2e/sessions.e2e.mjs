/**
 * Binding behavioural gate for the live multi-column Sessions view.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos and leads only, no real session, path or host.
 *
 *   node e2e/sessions.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. every repo hue on screen (the sidebar's worker dots) is distinct;
 *   2. with slot 3 active, streaming + auto-scroll in slot 1 leaves slot 3
 *      active and slots 3-4 mounted exactly once;
 *   3. swapping agy <-> OpenCode through the pane overflow menu reflows no column
 *      (beyond the Artifact follow column opening for the focused OpenCode lead);
 *   4. clicking an already-open worker in Active Workers changes no slot.
 *
 * The sidebar itself (no leads tree, Active Workers rows, stats, right-edge
 * clipping) is gated by e2e/sidebar.e2e.mjs.
 *
 * Also writes PNGs (3440x1440 4x1, 1440x900 2x1, 390x844 phone) to SHOTS_DIR
 * for lead review; they are CI artifacts, never committed.
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, settleTier, slotsDoc } from './seedLayout.mjs'
import { READ_SLOTS_EXPR, expandWorkers, hasSlot } from './slotsDocument.mjs'

/** The four fixture sessions, one per column, so no gate depends on rank order. */
const QUAD_DOC = slotsDoc({
  visible: 4,
  preset: 'row',
  slots: [
    { targetName: 'lumen-park:agy', url: 'agy-acp://lumen-park%3Aagy', kind: 'agy' },
    { targetName: 'lumen-park:oc', url: '/session/ses_lumen_park', kind: 'opencode' },
    { targetName: 'quill-ferry:agy', url: 'agy-acp://quill-ferry%3Aagy', kind: 'agy' },
    { targetName: 'orchid-bay:agy', url: 'agy-acp://orchid-bay%3Aagy', kind: 'agy' },
  ],
})

/** Two-pane layout for the laptop review PNG (4x1 is disabled below 1800px). */
const PAIR_DOC = slotsDoc({ visible: 2, preset: 'row', slots: QUAD_DOC.slots.slice(0, 2) })

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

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

/** Open Sessions at a fresh origin with the four fixture sessions in 4x1; the seeded layout is on screen when it returns. */
async function openQuad(page) {
  await openSeededSessions(page, `${BASE}/#/s`, QUAD_DOC, { headerSelector: 'header[aria-label="Session"]', phoneSelector: '.am-nav' })
}

async function openSessionsPhone(page) {
  await page.goto(`${BASE}/#/s`)
  await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
}

const slotState = (page) =>
  // A template literal, so the imported reader's own source is expanded here in Node and
  // travels into the page: Playwright evaluates the resulting string in the browser.
  page.evaluate(`(() => {
    // The live document: the active tier's profile once the app has saved one.
    const doc = ${READ_SLOTS_EXPR}
    return {
      active: Number(document.querySelector('[data-pane-slot][data-active="true"]')?.getAttribute('data-pane-slot') ?? -1),
      /** Session per slot, from the persisted slots document (the source of truth). */
      slots: (doc.slots ?? []).map((s) => s?.targetName ?? ''),
      visible: doc.visible,
      widths: [...document.querySelectorAll('[data-testid="quad-grid"] > [data-quad-slot]')].map((c) => c.getBoundingClientRect().width),
      mounts: { ...(window.__amarylMounts ?? {}) },
    }
  })()`)

// ---- 1. Distinct repo colours ---------------------------------------------------
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openQuad(page)
  // The sidebar carries no repo groups any more: a repo's colour is its workers' dots (summary unfolded).
  await expandWorkers(page)
  const dots = await page.locator('[data-testid="active-workers"] [data-worker-dot]').evaluateAll((els) =>
    els.map((el) => ({ color: getComputedStyle(el).backgroundColor, hue: getComputedStyle(el).getPropertyValue('--repo-h').trim() })),
  )
  const uniq = new Set(dots.map((d) => d.color))
  if (dots.length < 4) fail(`repo colours: only ${dots.length} worker dots on screen`)
  else if (uniq.size < 4) fail(`repo colours: ${dots.length} worker dots share ${uniq.size} colours: ${[...uniq].join(', ')}`)
  else log(`repo colours: ${uniq.size} distinct among ${dots.length} worker dots (${[...uniq].join(', ')})`)
  // Two repos never share a hue even if their dots render identically at low chroma.
  const hues = [...new Set(dots.map((d) => d.hue))]
  if (hues.length < 4) fail(`repo hues collide: ${hues.join(', ')}`)
  else log(`repo hues distinct by configured order: ${hues.join(', ')}`)
  await ctx.close()
}

// ---- 2. Streaming in slot 1 never steals the active slot or remounts slots 3-4 --
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openQuad(page)
  const before = await slotState(page)
  if (before.mounts[2] !== 1 || before.mounts[3] !== 1) fail(`mount baseline: slots 3/4 mounted ${before.mounts[2]}/${before.mounts[3]} times, expected 1/1`)
  // Make slot 3 (index 2) active with a real pointer click inside the pane.
  await page.locator('[data-quad-slot="2"] [data-pane-slot]').click({ position: { x: 40, y: 40 } })
  await page.waitForFunction(() => document.querySelector('[data-pane-slot][data-active="true"]')?.getAttribute('data-pane-slot') === '2', null, { timeout: 5000 })
  log('slot 3 is active before streaming')
  // Stream into slot 1 (index 0): the feed grows and auto-scrolls.
  for (let round = 0; round < 4; round += 1) {
    await page.request.post(`${BASE}/__fixture/emit?target=${encodeURIComponent('lumen-park:agy')}&n=6`)
    await page.waitForTimeout(250)
  }
  const scrolled = await page.evaluate(() => {
    const feed = document.querySelector('[data-pane-slot="0"] [data-scroll-area], [data-pane-slot="0"] .agy-feed, [data-pane-slot="0"] [class*="overflow-y-auto"]')
    return feed ? { top: feed.scrollTop, height: feed.scrollHeight, client: feed.clientHeight } : null
  })
  if (!scrolled || scrolled.height <= scrolled.client) fail(`streaming: slot 1 feed did not grow (${JSON.stringify(scrolled)})`)
  else log(`slot 1 feed grew to scrollHeight ${scrolled.height} and auto-scrolled to ${scrolled.top}`)
  await page.waitForTimeout(600)
  const after = await slotState(page)
  if (after.active !== 2) fail(`active slot moved during streaming: was slot 3, now slot ${after.active + 1}`)
  else log('active slot stayed on slot 3 while slot 1 streamed')
  if (after.mounts[2] !== 1 || after.mounts[3] !== 1) fail(`slots 3/4 remounted during streaming: ${JSON.stringify(after.mounts)}`)
  else log('slots 3 and 4 stayed mounted exactly once')
  if (JSON.stringify(after.slots) !== JSON.stringify(before.slots)) fail(`slot contents changed during streaming: ${before.slots.join(',')} -> ${after.slots.join(',')}`)
  else log('no slot changed occupant during streaming')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'sessions-4x1-3440x1440.png') })
  await ctx.close()
}

/** Pane overflow menu: "Move to slot N" for the pane in slot `from` (both 0-based). */
async function moveToSlot(page, from, to) {
  await page.locator(`[data-pane-slot="${from}"] [data-testid="pane-menu"]`).click()
  const content = page.locator('[data-testid="pane-menu-content"]:visible').last()
  await content.waitFor({ timeout: 5000 })
  await content.getByRole('menuitem', { name: 'Move to slot' }).hover()
  await page.getByRole('menuitem', { name: `Slot ${to + 1}`, exact: true }).click()
}

// ---- 3. agy <-> OpenCode swap keeps every column width within 2px --------------
// The toolbar lead switch is gone (spec section 3): the user swaps through the pane overflow menu.
// The agy buddy (slot 2) parks in slot 4, the OpenCode lead (slot 1) moves to slot 2, the buddy
// takes slot 1. Every step is one reducer `place`; nothing else may move.
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openQuad(page)
  const before = await slotState(page)
  if (before.widths.length !== 4 || before.widths.some((w) => !(w > 0))) fail(`swap: quad columns not measured (${before.widths.join('/')})`)
  if (before.slots[0] !== 'lumen-park:agy' || before.slots[1] !== 'lumen-park:oc') fail(`swap: unexpected starting pair (${before.slots[0]} / ${before.slots[1]})`)
  if ((await page.locator('header[aria-label="Session"] [aria-label="Show"]').count()) > 0) fail('swap: a lead switch is still in the toolbar')
  const expect = (slot, name) => page.waitForFunction(hasSlot, [slot, name], { timeout: 5000 })
  await moveToSlot(page, 1, 3)
  await expect(3, 'lumen-park:oc')
  await moveToSlot(page, 0, 1)
  await expect(1, 'lumen-park:agy')
  await moveToSlot(page, 3, 0)
  await expect(0, 'lumen-park:oc')
  await page.waitForTimeout(600)
  const after = await slotState(page)
  const t0 = after.slots[0]
  const t1 = after.slots[1]
  if (t0 !== 'lumen-park:oc' || t1 !== 'lumen-park:agy') fail(`swap: slots 1/2 did not exchange (${t0} / ${t1})`)
  else log(`slots 1/2 exchanged agy <-> OpenCode (${t0} / ${t1})`)
  if (after.slots[2] !== before.slots[2] || after.slots[3] !== '') fail(`swap: slots 3/4 changed (${after.slots.join(',')})`)
  if (after.visible !== 4) fail(`swap: layout left the four-slot preset (visible=${after.visible})`)
  if (after.visible === 4 && after.widths.length === 4) {
    // The swap itself must not reflow the grid. The last "Move to slot" click lands in the pane
    // it moved, so the OpenCode lead is focused at the end, and on an ultrawide the Artifact pane
    // follows it: the seeded gallery's newest artifact ("Pricing spec") is its own, so the follow
    // column opens and narrows every track by the same quarter of its width. Any other move, or
    // an uneven one, is a reflow bug.
    const sidePane = page.locator('[data-testid="artifact-side-pane"]')
    const paneW = (await sidePane.count()) ? ((await sidePane.boundingBox())?.width ?? 0) : 0
    const delta = before.widths[0] - after.widths[0]
    const uniform = [1, 2, 3].every((i) => Math.abs((before.widths[i] - after.widths[i]) - delta) < 1)
    if (!uniform || Math.abs(delta - paneW / 4) >= 2) {
      fail(`swap: a column moved (${before.widths.map((w) => w.toFixed(1)).join('/')} -> ${after.widths.map((w) => w.toFixed(1)).join('/')}; follow column ${paneW.toFixed(0)}px, delta ${delta.toFixed(2)}px)`)
    } else {
      log(`every column held across the swap (${paneW > 0 ? `the follow column opened at ${paneW.toFixed(0)}px, each track -${delta.toFixed(2)}px` : 'no follow column, tracks unmoved'}; ${after.widths.map((w) => w.toFixed(0)).join(' / ')})`)
    }
  }
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'sessions-4x1-3440x1440.png') })
  await ctx.close()
}

// ---- 4. Clicking an already-open worker changes no slot --------------------------
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  // Column 4 holds a running worker; its Active Workers row is then clicked.
  const key = 'worker:w_lp_1'
  const workerDoc = { ...QUAD_DOC, slots: QUAD_DOC.slots.map((s, i) => (i === 3 ? { targetName: key, url: '/session/w_lp_1', kind: 'opencode' } : s)) }
  await openSeededSessions(page, `${BASE}/#/s`, workerDoc, { headerSelector: 'header[aria-label="Session"]', phoneSelector: '.am-nav' })
  const beforeOpen = await slotState(page)
  await expandWorkers(page)
  const row = page.locator(`[data-testid="active-workers"] [data-worker-row="${key}"]`)
  await row.waitFor({ timeout: 5000 }).catch(() => fail(`already-open: worker row ${key} missing`))
  if (!beforeOpen.slots.includes(key)) fail(`already-open: row ${key} is not open (${beforeOpen.slots.join(',')})`)
  await row.click()
  await page.waitForTimeout(500)
  const after = await slotState(page)
  if (JSON.stringify(after.slots) !== JSON.stringify(beforeOpen.slots)) {
    fail(`already-open click changed slots: ${beforeOpen.slots.join(',')} -> ${after.slots.join(',')}`)
  } else log(`clicking already-open row ${key} changed no slot (active is now slot ${after.active + 1})`)
  await ctx.close()
}

// ---- Screenshots for lead review ------------------------------------------------
if (SHOTS) {
  {
    const { ctx, page } = await newPage({ width: 1440, height: 900 })
    await openSeededSessions(page, `${BASE}/#/s`, PAIR_DOC, { headerSelector: 'header[aria-label="Session"]', phoneSelector: '.am-nav' })
    await page.locator('[data-pane-slot="0"] .am-pane-hd').first().waitFor({ timeout: 15000 })
    await page.waitForTimeout(800)
    await page.screenshot({ path: path.join(SHOTS, 'sessions-2x1-1440x900.png') })
    await ctx.close()
  }
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 })
    await openSessionsPhone(page)
    await page.waitForTimeout(800)
    await page.screenshot({ path: path.join(SHOTS, 'sessions-phone-390x844.png') })
    await ctx.close()
  }
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
const summary = 'sessions e2e: all gates passed'
console.log(`\n${summary}`)
if (SHOTS) writeFileSync(path.join(SHOTS, 'summary.txt'), `${summary}\n`)
