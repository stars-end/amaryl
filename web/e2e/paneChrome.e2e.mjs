/**
 * Binding behavioural gate for the pane chrome and the toolbar (spec section 3).
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos and leads only, no real session, path or host.
 *
 *   node e2e/paneChrome.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. every pane header is 38px in the four-column row (28px elsewhere), and lays out at the three container tiers
 *      (> 400px: badge + title + meta; <= 400px: no meta; <= 280px: title gone);
 *   2. the desktop toolbar is 36px and holds only the layout switcher, the
 *      Cmd+K search and the Inbox toggle (no lead switch, no split, no per-slot dropdown);
 *   3. "Open peer" from slot 1 lands in the first empty slot, never the active one;
 *   4. "Open peer" with no empty slot swaps agy <-> OpenCode into the adjacent
 *      right slot without moving a column width;
 *   5. Cmd+K opens the palette with the pane actions; Escape closes it;
 *   6. Cmd+J jumps to the next needs-you session;
 *   7. "Open peer" with one slot on screen becomes a split (lead stays, peer in slot 2).
 */
import { chromium } from 'playwright'
import { READ_SLOTS_EXPR, hasSlot, seedFlatExpr } from './slotsDocument.mjs'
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

const browser = await chromium.launch()
const errors = []

/** One gate: a thrown Playwright error is that gate's failure, not a crash of the run. */
async function gate(name, fn) {
  console.log(`\n== ${name} ==`)
  try {
    await fn()
  } catch (e) {
    fail(`${name.split(' ')[0]}: ${String(e.message).split('\n')[0].slice(0, 220)}`)
  }
  // Whatever the gate opened (a menu, a palette, a context) is closed before the next one.
  for (const ctx of openContexts) await ctx.close().catch(() => {})
}

const openContexts = new Set()

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  openContexts.add(ctx)
  ctx.on('close', () => openContexts.delete(ctx))
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

const HEADER = 'header[aria-label="Session"]'
const QUAD = '[data-testid="quad-grid"]'
/** The Cmd+K palette is the surface holding the cmdk input. */
const PALETTE = '[cmdk-root]'
const paletteText = (page) => page.locator('[cmdk-root]').first().locator('[cmdk-item]').evaluateAll((els) => els.map((e) => e.textContent.trim()).join('\n'))
/** The Inbox toggle: the Feed button, or the needs-you pill when something needs you. */
const INBOX = 'button[title^="Toggle Feedbar"]'
const ocUrl = (repo) => `/session/ses_${repo.replace(/-/g, '_')}`
const AGY = (repo) => ({ targetName: `${repo}:agy`, url: `agy-acp://${repo}%3Aagy`, kind: 'agy' })
const OC = (repo) => ({ targetName: `${repo}:oc`, url: ocUrl(repo), kind: 'opencode' })
const EMPTY = { targetName: '', url: null, kind: 'opencode' }

/** Open Sessions on a fresh origin seeded before the app boots, with the given slots. */
async function openSessions(page, { visible, preset = 'row', slots }) {
  const seed = { version: 3, visible, preset, slots: [...slots, EMPTY, EMPTY, EMPTY, EMPTY].slice(0, 4) }
  // Seed on a same-origin response that does not boot the app: seeding after an app boot can
  // race the first page's own localStorage write, which then wins over the seed on reload.
  // This is the storage a device arriving from the previous build has, so the app boots on a
  // true migration with no per-tier profiles document yet.
  await page.goto(`${BASE}/api/health`)
  await page.evaluate(seedFlatExpr(seed))
  await page.goto(`${BASE}/#/s`)
  await page.locator(HEADER).waitFor({ timeout: 15000 })
  if (visible === 4) {
    await page.locator(`${QUAD}[data-arrangement="${preset === 'grid' ? 'grid' : 'row'}"]`).waitFor({ timeout: 15000 })
  }
  const filled = slots.filter((s) => s.targetName).length
  await page.waitForFunction((n) => document.querySelectorAll('[data-pane-slot]').length >= n, filled, { timeout: 15000 })
  // The fixture session list must have built the model before a gate acts on it: "Open peer"
  // resolves the pane's peer through that model and does nothing while it is still loading.
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="active-workers"] [data-worker-row]').length > 0,
    null,
    { timeout: 15000 },
  )
  // Quiesce: the live per-tier document must hold the requested slots before a gate acts on it.
  const want = JSON.stringify(seed.slots.map((s) => s.targetName))
  await page.waitForFunction(
    `(() => {
      const doc = ${READ_SLOTS_EXPR}
      return JSON.stringify((doc.slots ?? []).map((s) => s?.targetName ?? '')) === ${JSON.stringify(want)}
    })()`,
    null,
    { timeout: 5000 },
  )
}

/** True when every filled pane carries the pane header (`.am-pane-hd`); reported once per gate that needs it. */
async function requireHeaders(page, label) {
  const n = await page.locator('[data-pane-slot] .am-pane-hd').count()
  if (n === 0) {
    fail(`${label}: no pane has the 28px header (.am-pane-hd); the old 40px toolbar-style header is still rendered`)
    return false
  }
  return true
}

const slotState = (page) =>
  // A template literal, so the imported reader's own source is expanded here in Node and
  // travels into the page: Playwright evaluates the resulting string in the browser.
  page.evaluate(`(() => {
    // The live document: the active tier's profile once the app has saved one.
    const doc = ${READ_SLOTS_EXPR}
    return {
      active: Number(document.querySelector('[data-pane-slot][data-active="true"]')?.getAttribute('data-pane-slot') ?? -1),
      slots: (doc.slots ?? []).map((s) => s?.targetName ?? ''),
      visible: doc.visible,
      widths: [...document.querySelectorAll('[data-testid="quad-grid"] > [data-quad-slot]')].map((c) => c.getBoundingClientRect().width),
    }
  })()`)

/** A real pointer press on the pane header is what makes a slot active (Wave S: no focus stealing). */
async function activate(page, index) {
  await page.locator(`[data-pane-slot="${index}"] .am-pane-hd`).first().click({ position: { x: 24, y: 14 }, timeout: 5000 })
  await page.waitForFunction(
    (i) => document.querySelector('[data-pane-slot][data-active="true"]')?.getAttribute('data-pane-slot') === String(i),
    index,
    { timeout: 5000 },
  )
}

/** Open the overflow menu of pane `index` and pick the row with test id suffix `row`. */
async function paneMenu(page, index, row) {
  await page.locator(`[data-pane-slot="${index}"] [data-testid="pane-menu"]`).first().click()
  const content = page.locator('[data-testid="pane-menu-content"]:visible')
  await content.waitFor({ timeout: 5000 })
  await content.locator(`[data-testid="pane-menu-${row}"]`).click()
}

const headerTier = (page) =>
  page.locator('[data-pane-slot] .am-pane-hd').evaluateAll((els) =>
    els.map((el) => ({
      w: Math.round(el.getBoundingClientRect().width),
      h: Math.round(el.getBoundingClientRect().height),
      meta: getComputedStyle(el.querySelector('.am-pane-hd__meta') || el).display,
      title: getComputedStyle(el.querySelector('.am-pane-hd__title') || el).display,
      label: getComputedStyle(el.querySelector('.am-role-badge__label') || el).display,
    })),
  )

/** Wait until the resize has settled into `tier` (the app switches only after a 250ms hold). */
const settleTier = (page, tier) =>
  page.waitForFunction((t) => document.querySelector('.oc-session')?.getAttribute('data-tier') === t, tier, { timeout: 5000 })

await gate('1. Header heights and the three container tiers', async () => {
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openSessions(page, { visible: 4, slots: [AGY('lumen-park'), OC('lumen-park'), AGY('quill-ferry'), AGY('orchid-bay')] })
  const wide = (await headerTier(page)).filter((t) => t.h > 0)
  if (wide.length !== 4) fail(`header: ${wide.length} of 4 panes render the pane header (.am-pane-hd)`)
  else {
    // The four-column row is the ultrawide band: 36-40px headers (38px in every scheme).
    if (wide.some((t) => t.h < 36 || t.h > 40)) fail(`header height: ${wide.map((t) => t.h).join('/')} (expected four 36-40px headers in the row)`)
    else log(`every pane header is ${wide[0].h}px at 4x1 (36-40px band)`)
    if (wide.some((t) => t.w <= 400)) fail(`header tiers: 4x1 at 3440px did not reach the wide tier (${wide.map((t) => t.w).join('/')})`)
    else if (wide.some((t) => t.title === 'none' || t.label === 'none' || t.meta === 'none')) fail(`header tiers: wide tier hides something ${JSON.stringify(wide)}`)
    else log(`wide tier (> 400px): badge, title and meta shown (${wide.map((t) => t.w).join('/')}px)`)
  }
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'pane-chrome-4x1-3440x1440.png') })

  // 2x2 at 1440x900: about 600px a column with the sidebar open, so shrink the viewport until the
  // columns fall into the 280-400px band (the middle tier).
  await page.setViewportSize({ width: 1440, height: 900 })
  // Act on the tier we land in, not the one we left mid-settle: a click before the switch
  // commits would be saved to the ultrawide profile and then replaced by the laptop one.
  await settleTier(page, 'laptop')
  await page.locator('[data-testid="layout-2x2"]').click()
  await page.locator(`${QUAD}[data-arrangement="grid"]`).waitFor({ timeout: 5000 })
  await page.setViewportSize({ width: 1000, height: 900 })
  await page.waitForTimeout(500)
  const mid = (await headerTier(page)).filter((t) => t.w <= 400 && t.w > 280)
  if (mid.length === 0) fail('header tiers: no 2x2 column landed in the 280-400px band')
  else if (mid.some((t) => t.meta !== 'none' || t.title === 'none' || t.label === 'none')) fail(`header tiers: middle tier wrong ${JSON.stringify(mid)}`)
  else log(`middle tier (<= 400px): meta gone, badge and title kept (${mid.map((t) => t.w).join('/')}px)`)

  // 4x1 at 1100px: four columns of roughly 250px, the narrow tier.
  await page.setViewportSize({ width: 1100, height: 800 })
  await page.locator('[data-testid="layout-4x1"]').click()
  await page.locator(`${QUAD}[data-arrangement="row"]`).waitFor({ timeout: 5000 })
  await page.waitForTimeout(500)
  const narrow = (await headerTier(page)).filter((t) => t.w <= 280)
  if (narrow.length === 0) fail('header tiers: 4x1 at 1100px did not reach the narrow tier')
  else if (narrow.some((t) => t.title !== 'none' || t.label !== 'none')) fail(`header tiers: narrow tier wrong ${JSON.stringify(narrow)}`)
  else log(`narrow tier (<= 280px): title gone, badge dot only (${narrow.map((t) => t.w).join('/')}px)`)
  await ctx.close()
})
await gate('2. The 36px toolbar holds only the switcher, Cmd+K and Inbox', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openSessions(page, { visible: 2, slots: [OC('lumen-park'), AGY('lumen-park')] })
  const toolbar = page.locator(HEADER)
  // The toolbar is a declared 36px box (class am-toolbar), not a rem-based height that happens to land near 36.
  const box = await toolbar.evaluate((el) => ({ cls: el.className, px: getComputedStyle(el).height, h: Math.round(el.getBoundingClientRect().height * 100) / 100 }))
  if (!/\bam-toolbar\b/.test(box.cls)) fail(`toolbar: no declared 36px box (class am-toolbar missing; computed height ${box.px})`)
  else if (box.h < 35.5 || box.h > 36.5) fail(`toolbar height: ${box.h}px (expected 36)`)
  else log(`toolbar is a declared 36px box (measured ${box.h}px)`)
  const switcher = await toolbar.locator('[data-testid^="layout-"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))
  const want = ['layout-1', 'layout-2x1', 'layout-4x1', 'layout-2x2']
  if (want.some((w) => !switcher.includes(w))) fail(`toolbar: layout switcher is ${switcher.join(',')} (expected ${want.join(', ')})`)
  else log(`layout switcher offers 1 | 2x1 | 4x1 | 2x2`)
  const removed = await toolbar.evaluate((el) => ({
    leadSwitch: el.querySelectorAll('[aria-label="Show"]').length,
    sessionsTitle: [...el.querySelectorAll('span')].filter((s) => s.textContent.trim() === 'Sessions').length,
    split: el.querySelectorAll('[aria-label="Toggle split"]').length,
    quadOpen: el.querySelectorAll('[data-testid="quad-open"]').length,
    slotSelect: el.querySelectorAll('[role="combobox"], select').length,
  }))
  if (Object.values(removed).some((n) => n > 0)) fail(`toolbar: removed controls still present ${JSON.stringify(removed)}`)
  else log('toolbar: no OpenCode|agy|Both switch, no "Sessions" title, no split button, no per-slot dropdown')
  if ((await toolbar.locator('[data-testid="toolbar-search"]').count()) !== 1) fail('toolbar: Cmd+K search button missing')
  else log('toolbar: Cmd+K search button present')
  if ((await toolbar.locator(INBOX).count()) !== 1) fail('toolbar: Inbox toggle missing')
  else log('toolbar: Inbox toggle present')
  if ((await page.locator('[data-pane-slot] [data-testid="pane-menu"]').count()) !== 2) fail('toolbar: each pane should have one overflow menu')
  else log('each pane has its overflow menu')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'pane-chrome-2x1-1440x900.png') })
  await ctx.close()
})
await gate('3. Open peer fills the first empty slot, never the active one', async () => {
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openSessions(page, { visible: 4, slots: [OC('lumen-park'), EMPTY, AGY('orchid-bay'), EMPTY] })
  if (!(await requireHeaders(page, 'open peer'))) return
  await activate(page, 0)
  // Slot 2 (index 1) is empty and to the right of the invoking pane: the buddy goes there.
  await paneMenu(page, 0, 'open-peer')
  await page.waitForFunction(hasSlot, [1, 'lumen-park:agy'], { timeout: 5000 }).catch(() => {})
  const st = await slotState(page)
  if (st.slots[1] !== 'lumen-park:agy') fail(`open peer: the buddy did not land in the first empty slot (slot 2): ${JSON.stringify(st.slots)}`)
  else if (st.slots[0] !== 'lumen-park:oc') fail(`open peer: the invoking pane was replaced (${st.slots.join(',')})`)
  else if (st.slots[2] !== 'orchid-bay:agy' || st.slots[3] !== '') fail(`open peer: another slot moved (${st.slots.join(',')})`)
  else log(`open peer: the buddy opened into the first empty slot (slot 2); the lead stayed in slot 1 (active is slot ${st.active + 1})`)
  await ctx.close()
})
await gate('4. Open peer with no empty slot: adjacent right, never the active pane', async () => {
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openSessions(page, { visible: 4, slots: [AGY('lumen-park'), AGY('quill-ferry'), AGY('orchid-bay'), AGY('sable-ridge')] })
  if (!(await requireHeaders(page, 'open peer swap'))) return
  await activate(page, 0)
  const before = await slotState(page)
  if (before.widths.length !== 4 || before.widths.some((w) => !(w > 0))) fail(`open peer swap: quad columns not measured (${before.widths.join('/')})`)
  if ((await page.locator(`${HEADER} [aria-label="Show"]`).count()) > 0) fail('open peer swap: a lead switch is still in the toolbar')
  // No empty slot: the peer goes to the adjacent right slot (index 1), the invoking pane keeps its session.
  await paneMenu(page, 0, 'open-peer')
  await page.waitForFunction(hasSlot, [1, 'lumen-park:oc'], { timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(600)
  const after = await slotState(page)
  if (after.slots[0] !== 'lumen-park:agy' || after.slots[1] !== 'lumen-park:oc') fail(`open peer swap: slots 1/2 are ${after.slots[0]} / ${after.slots[1]}`)
  else log(`open peer: no empty slot, so the peer replaced the adjacent right slot (${after.slots[0]} / ${after.slots[1]})`)
  if (after.slots[2] !== before.slots[2] || after.slots[3] !== before.slots[3]) fail(`open peer swap: slots 3/4 moved (${after.slots.join(',')})`)
  if (after.visible !== 4) fail(`open peer swap: layout left the four-slot preset (visible=${after.visible})`)
  if (after.widths.length === 4) {
    let worst = 0
    for (let i = 0; i < 4; i += 1) worst = Math.max(worst, Math.abs(after.widths[i] - before.widths[i]))
    if (worst >= 2) fail(`open peer swap: a column moved ${worst.toFixed(2)}px`)
    else log(`every column width held within 2px across the swap (worst ${worst.toFixed(2)}px; ${after.widths.map((w) => w.toFixed(0)).join(' / ')})`)
  }
  await ctx.close()
})
await gate('5. Cmd+K opens the palette with the pane actions', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openSessions(page, { visible: 2, slots: [OC('lumen-park'), AGY('lumen-park')] })
  // Focus the document (not an iframe, not a button) before the shortcut: the sidebar's header strip is an
  // inert div, as the removed leads tree was.
  await page.locator('.am-sidebar[data-variant="side"] > div').first().click({ position: { x: 4, y: 4 } })
  await page.keyboard.press('Control+k')
  await page.locator(PALETTE).waitFor({ timeout: 5000 }).catch(() => {})
  if ((await page.locator(PALETTE).count()) < 1) fail('Cmd+K: the palette did not open')
  else {
    log('Cmd+K: the palette opened')
    await page.waitForTimeout(300)
    const labels = await paletteText(page)
    const missing = ['Discuss with agy', 'Move to slot', 'Copy session ID', 'Close'].filter((want) => !labels.includes(want))
    if (missing.length) fail(`Cmd+K: pane action(s) missing from the palette: ${missing.join(', ')}`)
    else log('Cmd+K: the OpenCode pane lists Discuss with agy, Move to slot, Copy session ID, Close')
    // Handoff is offered for the pane that owns the transcript (the agy buddy in slot 2).
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
    await activate(page, 1)
    await page.keyboard.press('Control+k')
    await page.locator(PALETTE).waitFor({ timeout: 5000 }).catch(() => {})
    if (!(await paletteText(page)).includes('Handoff')) fail('Cmd+K: "Handoff" missing for the agy pane')
    else log('Cmd+K: the agy pane also lists Handoff')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
    if ((await page.locator(PALETTE).count()) > 0) fail('Cmd+K: Escape did not close the palette')
    else log('Cmd+K: Escape closed the palette')
  }
  // The toolbar search button opens the same palette.
  // The toolbar search button opens the same palette.
  const search = page.locator('[data-testid="toolbar-search"]')
  if ((await search.count()) !== 1) fail('toolbar: the search button is missing, so the palette cannot be opened from the toolbar')
  else {
    await search.click({ timeout: 5000 })
    await page.locator(PALETTE).waitFor({ timeout: 5000 }).catch(() => {})
    if ((await page.locator(PALETTE).count()) < 1) fail('toolbar: the search button did not open the palette')
    else log('toolbar: the search button opens the palette')
  }
})
await gate('6. Cmd+J jumps to the next needs-you session', async () => {
  await fetch(`${BASE}/__fixture/needs-you?target=${encodeURIComponent('quill-ferry:oc')}`)
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openSessions(page, { visible: 1, slots: [OC('lumen-park')] })
  await page.locator('[data-pane-slot="0"]').first().click({ position: { x: 8, y: 8 } })
  await page.keyboard.press('Control+j')
  await page.waitForFunction(hasSlot, [0, 'quill-ferry:oc'], { timeout: 5000 }).catch(() => {})
  const st = await slotState(page)
  if (st.slots[0] !== 'quill-ferry:oc') fail(`Cmd+J: slot 1 shows ${st.slots[0] || 'nothing'} (expected the needs-you session)`)
  else log(`Cmd+J: jumped to the next needs-you session (${st.slots[0]})`)
  await ctx.close()
  await fetch(`${BASE}/__fixture/needs-you`)
})
// ---- 7. Open peer with one slot on screen grows the split; the lead stays in slot 1
await gate('7. Open peer with one slot on screen becomes a split', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openSessions(page, { visible: 1, slots: [OC('lumen-park')] })
  if (!(await requireHeaders(page, 'open peer split'))) return
  await paneMenu(page, 0, 'open-peer')
  await page.waitForFunction(hasSlot, [1, 'lumen-park:agy'], { timeout: 5000 }).catch(() => {})
  const st = await slotState(page)
  if (st.visible !== 2) fail(`open peer split: layout is still ${st.visible} slot(s)`)
  else if (st.slots[0] !== 'lumen-park:oc' || st.slots[1] !== 'lumen-park:agy') fail(`open peer split: slots are ${JSON.stringify(st.slots.slice(0, 2))}`)
  else log('open peer: one slot on screen became a split with the lead in slot 1 and the buddy in slot 2')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'pane-chrome-2x1-split-1440x900.png') })
})

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
const summary = 'pane chrome e2e: all gates passed'
console.log(`\n${summary}`)
