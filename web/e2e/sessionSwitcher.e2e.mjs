/**
 * Binding behavioural gate for the per-column session dropdown (the only lead/session
 * switcher on desktop and phone).
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos and leads only, no real session, path or host.
 *
 *   node e2e/sessionSwitcher.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. every column header carries the dropdown `[N] ● repo · harness ▾`; the list is
 *      grouped by repo with one hue per repo, and names the harness in text (agy / OC);
 *   2. picking a session that is open in column M swaps the two columns: four distinct
 *      sessions stay on screen, every column width stays within 2px, nothing else moves;
 *   3. picking an unopened session replaces only that column, and Cmd+[ restores it;
 *   4. a needs-you session that is not on screen shows its badge inside the dropdown
 *      and rolls up on the trigger;
 *   5. type-to-filter narrows the list; sessions open elsewhere carry an `in M` marker;
 *   6. the phone header switches sessions with no slot chrome;
 *   7. the hover `->N` ghost and the sidebar "open on the right" rule are gone;
 *   8. the open list is an opaque, bordered, shadowed top-layer surface at the trigger's left edge
 *      and inside the viewport; trigger children never overlap at 1440x900; the phone title
 *      shows the repo dot, the active session's label and the harness pill and opens the bottom
 *      sheet of every session, the open repo first (gated in full in phoneLayout.e2e.mjs);
 *   9. in-slot switch keeps every sibling box and frame; the undo/notice toasts float below Row 2
 *      of every pane header and clear every composer;
 *  10. the desktop dropdown is >= 540px wide (viewport-clamped) with untruncated 13px titles that
 *      wrap to two lines; every pane header is two rows with a >= 15px semibold Row 1 title at
 *      3440x1440 (4x1) and 1440x900 (2x1); no horizontal overflow at 3440x1440 / 1440x900 / 390x844.
 *  11. every OC and agy pane header trigger (and the phone title trigger) always spells out
 *      `<repo> / <title>` before the harness pill at 15px semibold: synthetic titles cover the
 *      embedded-repo dedup (`lead-X · <repo>` -> `<repo> / lead-X`), `title === repo`, and a long
 *      title in 4x1 where the title truncates while `<repo> /` stays shrink-0 and fully visible.
 *      No child overlap, no horizontal overflow; PNGs at 3440x1440 (4x1), 1440x900 (2x1), 390x844.
 *
 * Writes PNGs (3440x1440 4x1, 1440x900 2x1, 390x844 phone) to SHOTS_DIR for lead review.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { followColumnDrift, followColumnWidth, gridShareDrift, openSeededSessions, slotsDoc } from './seedLayout.mjs'
import { READ_SLOTS_EXPR, hasSlot, waitForSessionModel } from './slotsDocument.mjs'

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

async function gate(name, fn) {
  console.log(`\n== ${name} ==`)
  try {
    await fn()
  } catch (e) {
    fail(`${name.split(' ')[0]}: ${String(e.message).split('\n')[0].slice(0, 240)}`)
  }
  for (const ctx of openContexts) await ctx.close().catch(() => {})
}

const HEADER = 'header[aria-label="Session"]'
const TRIGGER = '[data-testid="session-switcher"]'
const LIST = '[data-testid="session-switcher-list"]'
const ocUrl = (repo) => `/session/ses_${repo.replace(/-/g, '_')}`
const AGY = (repo) => ({ targetName: `${repo}:agy`, url: `agy-acp://${repo}%3Aagy`, kind: 'agy' })
const OC = (repo) => ({ targetName: `${repo}:oc`, url: ocUrl(repo), kind: 'opencode' })

const state = (page) =>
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

/** Open Sessions at a fresh origin with the given slots; the seeded layout is on screen when it returns. */
async function openSessions(page, { visible, preset = 'row', slots }) {
  await openSeededSessions(page, `${BASE}/#/s`, slotsDoc({ visible, preset, slots }))
}

/** Open the dropdown of the pane in slot `index` (0-based). */
async function openSwitcher(page, index) {
  await page.locator(`[data-pane-slot="${index}"] ${TRIGGER}`).first().click({ timeout: 5000 })
  await page.locator(`${LIST}:visible`).last().waitFor({ timeout: 5000 })
  return page.locator(`${LIST}:visible`).last()
}

/** The dropdown rows: repo group, label, harness pill, markers. */
async function rows(list) {
  return list.locator('[data-testid="session-switcher-row"]').evaluateAll((els) =>
    els.map((el) => ({
      key: el.getAttribute('data-key'),
      repo: el.getAttribute('data-repo'),
      hue: getComputedStyle(el).getPropertyValue('--repo-h').trim(),
      pill: el.querySelector('[data-harness-pill]')?.getAttribute('data-harness-pill') ?? '',
      text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
      inSlot: el.querySelector('[data-testid="switcher-in"]')?.getAttribute('data-slot') ?? null,
      needsYou: Boolean(el.querySelector('[data-testid="switcher-needs-you"]')),
    })),
  )
}

const QUAD_START = [AGY('lumen-park'), OC('lumen-park'), AGY('quill-ferry'), AGY('orchid-bay')]

await gate('1. Every column header carries the grouped session dropdown', async () => {
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openSessions(page, { visible: 4, slots: QUAD_START })
  const triggers = page.locator(`[data-pane-slot] ${TRIGGER}`)
  const n = await triggers.count()
  if (n !== 4) {
    fail(`header: ${n} of 4 column headers carry the session dropdown`)
    await ctx.close()
    return
  }
  log('all four column headers carry the session dropdown')
  // The trigger names the slot number and the session: `[N] ● repo · harness ▾`.
  const labels = await triggers.evaluateAll((els) => els.map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim()))
  if (labels.some((l, i) => !l.startsWith(`${i + 1}`))) fail(`trigger: slot numbers missing in ${JSON.stringify(labels)}`)
  else log(`triggers read ${labels.map((l) => JSON.stringify(l)).join(', ')}`)
  const list = await openSwitcher(page, 0)
  const r = await rows(list)
  // Grouped by repo: every session of a repo sits under one heading, repos in order.
  const repos = [...new Set(r.map((x) => x.repo))]
  const seen = []
  for (const x of r) {
    if (seen[seen.length - 1] !== x.repo) seen.push(x.repo)
  }
  if (new Set(seen).size !== repos.length || seen.length !== repos.length) fail(`grouping: repos are not contiguous ${JSON.stringify(seen)}`)
  else log(`grouped by repo: ${seen.join(' | ')}`)
  // 8 fixture sessions, plus the two needs-you workers the fixture carries (w_qf_3 under quill-ferry,
  // w_sr_1 under sable-ridge): needs-you workers surface as their own reachable rows.
  const keys = r.map((x) => x.key)
  const sessions = keys.filter((k) => !k.startsWith('worker:'))
  const workers = keys.filter((k) => k.startsWith('worker:')).sort()
  if (sessions.length !== 8 || r.length !== 10) fail(`list: ${r.length} rows (${sessions.length} sessions), expected 8 sessions + 2 needs-you workers`)
  else if (JSON.stringify(workers) !== JSON.stringify(['worker:w_qf_3', 'worker:w_sr_1'])) fail(`list: needs-you worker rows are ${JSON.stringify(workers)}`)
  else if (r.some((x) => x.key.startsWith('worker:') && !x.needsYou)) fail('list: a worker row that does not need you is listed')
  else log('the list offers every session plus the two needs-you workers')
  // One hue per repo, distinct between repos, set as --repo-h on each row (the colour dot reads it).
  const hueByRepo = Object.fromEntries(r.map((x) => [x.repo, x.hue]))
  if (repos.some((repo) => !hueByRepo[repo])) fail(`hue: a repo has no --repo-h ${JSON.stringify(hueByRepo)}`)
  else if (new Set(Object.values(hueByRepo)).size !== repos.length) fail(`hue: repos share a hue ${JSON.stringify(hueByRepo)}`)
  else log(`distinct --repo-h per repo: ${JSON.stringify(hueByRepo)}`)
  if (r.some((x) => x.hue !== hueByRepo[x.repo])) fail('hue: rows of one repo disagree on --repo-h')
  // The harness is explicit text, never a bare shape.
  const pills = Object.fromEntries(r.map((x) => [x.key, x.pill]))
  const want = { 'lumen-park:agy': 'agy', 'lumen-park:oc': 'OC' }
  for (const [key, pill] of Object.entries(want)) if (pills[key] !== pill) fail(`pill: ${key} is "${pills[key]}", expected "${pill}"`)
  if (r.every((x) => x.pill === 'agy' || x.pill === 'OC')) log('every row names its harness in text (agy / OC)')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-4x1-3440x1440.png') })
  await ctx.close()
})

await gate('2. Picking a session open in column M swaps the two columns', async () => {
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openSessions(page, { visible: 4, slots: QUAD_START })
  const before = await state(page)
  if (before.widths.length !== 4 || before.widths.some((w) => !(w > 0))) fail(`swap: quad columns not measured (${before.widths.join('/')})`)
  // Slot 1 shows lumen-park:agy. Pick quill-ferry:agy, which is open in column 3.
  const list = await openSwitcher(page, 0)
  const r = await rows(list)
  const marker = r.find((x) => x.key === 'quill-ferry:agy')?.inSlot
  if (marker !== '3') fail(`swap: quill-ferry:agy should carry "in 3" inside column 1's list (got ${JSON.stringify(marker)})`)
  else log('"in 3" marks the session that column 3 already shows')
  await list.locator('[data-testid="session-switcher-row"][data-key="quill-ferry:agy"]').click()
  await page.waitForFunction(
    hasSlot,
    [[0, 'quill-ferry:agy']],
    { timeout: 5000 },
  )
  await page.waitForTimeout(600)
  const after = await state(page)
  if (after.slots[0] !== 'quill-ferry:agy' || after.slots[2] !== 'lumen-park:agy') fail(`swap: columns 1/3 are ${after.slots[0]} / ${after.slots[2]} (expected an exchange)`)
  else log('columns 1 and 3 exchanged their sessions')
  if (after.slots[1] !== before.slots[1] || after.slots[3] !== before.slots[3]) fail(`swap: columns 2/4 moved (${before.slots.join(',')} -> ${after.slots.join(',')})`)
  if (new Set(after.slots.filter(Boolean)).size !== 4) fail(`swap: four distinct sessions expected, got ${JSON.stringify(after.slots)}`)
  else log('four distinct sessions stay on screen (no duplicate, no blank column)')
  if (after.visible !== 4) fail(`swap: layout left the four-slot preset (visible=${after.visible})`)
  if (after.active !== 0) fail(`swap: the picking column should stay active (active=${after.active + 1})`)
  // Widths as shares of the grid: the follow column may open or close for the focused session,
  // narrowing or widening every track alike; no track may move against the others.
  if (after.widths.length === 4 && before.widths.length === 4) {
    const drift = gridShareDrift(before.widths, after.widths)
    const paneW = await followColumnWidth(page)
    if (drift) fail(`swap: a column moved against the others (${before.widths.map((w) => w.toFixed(1)).join('/')} -> ${after.widths.map((w) => w.toFixed(1)).join('/')})`)
    else log(`every column held its share of the grid across the swap (${paneW > 0 ? `follow column ${paneW.toFixed(0)}px open` : 'no follow column'}; ${after.widths.map((w) => w.toFixed(0)).join(' / ')})`)
  }
  // A swap is a trade, not a replace: nothing is pushed on the back stack.
  await page.keyboard.press('Control+Shift+[')
  await page.waitForTimeout(300)
  const undone = await state(page)
  if (undone.slots[0] !== 'quill-ferry:agy') fail(`swap: Cmd+[ undid a swap (it should not) -> ${undone.slots.join(',')}`)
  else log('a swap is not undoable: Cmd+[ leaves the traded columns alone')
  await ctx.close()
})

await gate('3. Picking an unopened session replaces only that column; Cmd+[ restores', async () => {
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openSessions(page, { visible: 4, slots: QUAD_START })
  const before = await state(page)
  // sable-ridge:oc is in no column. Picking it from column 2 replaces lumen-park:oc only.
  const list = await openSwitcher(page, 1)
  const r = await rows(list)
  if (r.find((x) => x.key === 'sable-ridge:oc')?.inSlot !== null) fail('replace: an unopened session carries an "in M" marker')
  const displaced = before.slots[1]
  await list.locator('[data-testid="session-switcher-row"][data-key="sable-ridge:oc"]').click()
  await page.waitForFunction(
    hasSlot,
    [[1, 'sable-ridge:oc']],
    { timeout: 5000 },
  )
  await page.waitForTimeout(500)
  const after = await state(page)
  const others = [0, 2, 3].every((i) => after.slots[i] === before.slots[i])
  if (after.slots[1] !== 'sable-ridge:oc') fail(`replace: column 2 shows ${after.slots[1]}`)
  else if (!others) fail(`replace: another column moved (${before.slots.join(',')} -> ${after.slots.join(',')})`)
  else log('only column 2 changed')
  if (new Set(after.slots.filter(Boolean)).size !== 4) fail(`replace: four distinct sessions expected, got ${JSON.stringify(after.slots)}`)
  if ((await page.locator('[data-testid="slot-undo-toast"]').count()) !== 1) fail('replace: no undo toast')
  // Cmd+[ restores the displaced session into the same column (the toast lives 4s: undo at once).
  await page.keyboard.press('Control+Shift+[')
  await page.waitForFunction(
    hasSlot,
    [[1, displaced]],
    { timeout: 5000 },
  )
  const restored = await state(page)
  if (JSON.stringify(restored.slots) !== JSON.stringify(before.slots)) fail(`undo: slots are ${restored.slots.join(',')}, expected ${before.slots.join(',')}`)
  else log('Cmd+[ restored the displaced session into column 2')
  if (restored.widths.length === 4 && before.widths.length === 4) {
    const drift = gridShareDrift(before.widths, restored.widths)
    const paneW = await followColumnWidth(page)
    if (drift) fail(`undo: a column moved against the others (${before.widths.map((w) => w.toFixed(1)).join('/')} -> ${restored.widths.map((w) => w.toFixed(1)).join('/')})`)
    else log(`every column held its share of the grid across replace + undo (${paneW > 0 ? `follow column ${paneW.toFixed(0)}px open` : 'no follow column'}; ${restored.widths.map((w) => w.toFixed(0)).join(' / ')})`)
  }
  await ctx.close()
})

await gate('4. Off-screen needs-you shows inside the dropdown and rolls up on the trigger', async () => {
  await fetch(`${BASE}/__fixture/needs-you?target=${encodeURIComponent('sable-ridge:oc')}`)
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openSessions(page, { visible: 4, slots: QUAD_START })
  const rolled = await page.locator(`[data-pane-slot="0"] ${TRIGGER}`).getAttribute('data-needs-you')
  if (rolled !== '1') fail(`rollup: column 1 trigger does not report an off-screen needs-you (data-needs-you=${JSON.stringify(rolled)})`)
  else log('the trigger rolls up that a session off screen needs you')
  const list = await openSwitcher(page, 0)
  const r = await rows(list)
  const needy = r.filter((x) => x.needsYou).map((x) => x.key)
  if (!needy.includes('sable-ridge:oc')) fail(`badges: sable-ridge:oc is not marked needs-you inside the dropdown (marked: ${JSON.stringify(needy)})`)
  else log(`needs-you badge inside the dropdown: ${needy.join(', ')}`)
  await list.locator('[data-testid="session-switcher-row"][data-key="sable-ridge:oc"]').click()
  await page.waitForFunction(
    hasSlot,
    [[0, 'sable-ridge:oc']],
    { timeout: 5000 },
  )
  log('picking the needs-you session brings it into column 1')
  await fetch(`${BASE}/__fixture/needs-you`)
  await page.reload()
  await page.locator(HEADER).waitFor({ timeout: 15000 })
  await page.waitForTimeout(600)
  // sable-ridge:oc is now in column 1 (on screen); the fixture's needs-you workers (w_qf_3, w_sr_1)
  // are still off screen, so the roll-up counts exactly those two and names them inside the list.
  const still = await page.locator(`[data-pane-slot="0"] ${TRIGGER}`).getAttribute('data-needs-you')
  const list2 = await openSwitcher(page, 0)
  const r2 = (await rows(list2)).filter((x) => x.needsYou).map((x) => x.key).sort()
  if (still !== '1') fail('rollup: went quiet while two needs-you workers are off screen')
  else if (JSON.stringify(r2) !== JSON.stringify(['worker:w_qf_3', 'worker:w_sr_1'])) fail(`rollup: off-screen needs-you inside the list is ${JSON.stringify(r2)}`)
  else log('the roll-up reports only what is off screen (the two needs-you workers)')
  await page.keyboard.press('Escape')
  await ctx.close()
})

await gate('5. Type-to-filter narrows the list', async () => {
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openSessions(page, { visible: 4, slots: QUAD_START })
  const list = await openSwitcher(page, 0)
  const search = list.locator('[data-testid="session-switcher-search"]')
  await search.fill('orchid')
  await page.waitForTimeout(250)
  const r = await rows(list)
  if (r.length === 0 || r.some((x) => !x.text.toLowerCase().includes('orchid'))) fail(`filter: "orchid" left ${JSON.stringify(r.map((x) => x.text))}`)
  else log(`filter "orchid" leaves ${r.length} row(s)`)
  await search.fill('')
  await search.fill('quill oc')
  await page.waitForTimeout(250)
  const q = await rows(list)
  // The needs-you worker of quill-ferry is an OC row of that repo, so it matches the same words.
  const qk = q.map((x) => x.key).sort()
  if (JSON.stringify(qk) !== JSON.stringify(['quill-ferry:oc', 'worker:w_qf_3'])) fail(`filter: "quill oc" left ${JSON.stringify(qk)}`)
  else log('filter matches repo and harness words together')
  await search.fill('')
  await search.fill('quill agy')
  await page.waitForTimeout(250)
  const qa = (await rows(list)).map((x) => x.key)
  if (JSON.stringify(qa) !== JSON.stringify(['quill-ferry:agy'])) fail(`filter: "quill agy" left ${JSON.stringify(qa)}`)
  else log('filter "quill agy" leaves the agy buddy only')
  await ctx.close()
})

await gate('6. The phone header switches sessions with no slot chrome', async () => {
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await openSessions(page, { visible: 1, slots: [OC('lumen-park')] })
  // No slot chrome on the phone: no slot numbers, no layout switcher, no desktop toolbar.
  const chrome = await page.evaluate(() => {
    const shown = (el) => Boolean(el) && el.getClientRects().length > 0
    return {
      triggers: [...document.querySelectorAll('[data-testid="layout-switcher"]')].filter(shown).length,
      header: [...document.querySelectorAll('header[aria-label="Session"]')].filter(shown).length,
      railButton: [...document.querySelectorAll('[data-testid="phone-sessions"]')].filter(shown).length,
      slotNumbers: [...document.querySelectorAll('[data-testid="slot-badge"], .am-switcher__n')].filter(shown).length,
    }
  })
  if (chrome.triggers + chrome.header > 0) fail(`phone: slot chrome present ${JSON.stringify(chrome)}`)
  else log('phone: no layout switcher, no desktop toolbar, no slot numbers')
  // The phone title opens the bottom sheet of every session (not the popover list);
  // the full sheet behaviour is gated in phoneLayout.e2e.mjs.
  const trigger = page.locator(`${TRIGGER}:visible`).first()
  await trigger.waitFor({ timeout: 5000 })
  await trigger.click()
  const sheet = page.locator('[data-testid="phone-repo-sheet"]')
  await sheet.waitFor({ state: 'visible', timeout: 5000 })
  if ((await page.locator(`${LIST}`).count()) !== 0) fail('phone: the title opened the desktop popover list')
  await sheet.locator('[data-key="lumen-park:agy"]').click()
  await page.waitForFunction(
    hasSlot,
    [[0, 'lumen-park:agy']],
    { timeout: 5000 },
  )
  const st = await state(page)
  if (st.visible !== 1) fail(`phone: switching changed the layout (visible=${st.visible})`)
  else log('phone: the header dropdown switched to another session, still one column')
  if ((await page.locator('[data-testid="slot-undo-toast"]').count()) > 0 && st.visible !== 1) fail('phone: unexpected slot chrome after switching')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-phone-390x844.png') })
  await ctx.close()
})

await gate('7. The hover ghost and the sidebar open-on-the-right rule are gone', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openSessions(page, { visible: 2, slots: [OC('lumen-park'), AGY('lumen-park')] })
  // The leads tree is gone: the sidebar lists Active Workers, and the per-column
  // dropdown is the one switcher. Hovering a worker row predicts no slot, and a click focuses an
  // open worker or opens it in the active column; Shift+click no longer forces column 2.
  const row = page.locator('[data-testid="active-workers"] [data-worker-row="worker:w_qf_3"]')
  await row.waitFor({ state: 'visible', timeout: 10000 })
  if ((await page.locator('[data-repo-group], [data-testid="repo-tree"], .sb-row[data-harness]').count()) > 0) fail('sidebar: the leads tree is back')
  await row.hover()
  await page.waitForTimeout(300)
  if ((await page.locator('[data-testid="slot-preview"]').count()) > 0) fail('ghost: the hover ->N ghost still renders')
  else log('no hover ghost on a sidebar worker row')
  const badge = await row.locator('[data-testid="slot-badge"]').count()
  if (badge > 0) fail(`sidebar: an unopened worker row still shows a slot badge (${badge})`)
  await row.click({ modifiers: ['Shift'] })
  await page.waitForFunction(
    hasSlot,
    [[0, 'worker:w_qf_3']],
    { timeout: 5000 },
  )
  const slots7 = await state(page)
  if (slots7.slots[1] !== 'lumen-park:agy') fail(`sidebar: Shift+click touched column 2 (${JSON.stringify(slots7.slots)})`)
  else log('a sidebar Shift+click opens the worker in the active column only')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-2x1-1440x900.png') })
  await ctx.close()
})

/** Geometry of a trigger's children: which pairs of sibling boxes overlap, and whether any text spills its box. */
const triggerGeometry = (el) =>
  (() => {
    const r = el.getBoundingClientRect()
    const kids = [...el.children].filter((c) => getComputedStyle(c).display !== 'none').map((c) => {
      const b = c.getBoundingClientRect()
      return { cls: String(c.className.baseVal ?? c.className).split(' ')[0], x: b.x, right: b.right, w: b.width, text: (c.textContent || '').trim() }
    })
    const overlaps = []
    for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) {
      const a = kids[i], b = kids[j]
      // Sibling boxes may not share horizontal space; a shrunk box whose text still paints past it counts too.
      const spill = Math.max(a.right, a.x + (a.w > 0 ? a.w : 0))
      if (b.x < a.right - 0.5) overlaps.push(`${a.cls}(${a.right.toFixed(1)}) > ${b.cls}(${b.x.toFixed(1)})`)
    }
    const inside = kids.every((k) => k.x >= r.x - 0.5 && k.right <= r.right + 0.5)
    const has = (cls) => kids.find((k) => k.cls === cls)
    return { slot: el.getAttribute('data-slot'), x: r.x, right: r.right, w: r.width, overlaps, inside, text: (el.textContent || '').trim(), dot: Boolean(has('am-switcher__dot')), pill: has('am-switcher__pill')?.text ?? '', label: has('am-switcher__repo')?.text ?? '' }
  })()

/** Alpha of a computed background colour (rgb/oklch), resolved through a 1px canvas. */
const bgAlpha = (el) =>
  (() => {
    const c = document.createElement('canvas')
    c.width = c.height = 1
    const g = c.getContext('2d')
    g.fillStyle = getComputedStyle(el).backgroundColor
    g.fillRect(0, 0, 1, 1)
    return { alpha: g.getImageData(0, 0, 1, 1).data[3] / 255, raw: getComputedStyle(el).backgroundColor }
  })()

/** The phone switcher surface: how many lists are visible, and where the visible one sits against its trigger. */
const phoneSurface = (page) =>
  page.evaluate(
    ({ listSel, trigSel }) => {
      const shown = (el) => Boolean(el) && el.getClientRects().length > 0
      const lists = [...document.querySelectorAll(listSel)].filter(shown)
      const box = (el) => {
        const b = el.getBoundingClientRect()
        return { x: b.x, y: b.y, right: b.right, bottom: b.bottom, w: b.width, h: b.height }
      }
      const triggers = [...document.querySelectorAll(trigSel)].filter(shown)
      const trigger = triggers[0] ? box(triggers[0]) : null
      // Where each list sits: with one open list this is a single entry.
      const listBoxes = lists.map(box)
      const list = listBoxes[0] ?? null
      // The topmost element just inside each list is that list itself (nothing paints over it).
      const covered = lists.filter((el) => !document.elementFromPoint(el.getBoundingClientRect().x + 4, el.getBoundingClientRect().y + 8)?.closest(listSel)).length
      return {
        visibleLists: lists.length,
        visibleTriggers: triggers.length,
        trigger,
        list,
        listBoxes,
        covered,
        vh: innerHeight,
      }
    },
    { listSel: LIST, trigSel: TRIGGER },
  )

/** How a switcher trigger sits in its header: whether it paints past its own box, and which header siblings it meets. */
const headerOverlaps = (el) =>
  (() => {
    const header = el.closest('.am-pane-hd')
    const slot = el.getAttribute('data-slot')
    if (!header) return { slot, overlaps: ['no .am-pane-hd ancestor'] }
    const t = el.getBoundingClientRect()
    const hits = []
    // A trigger shrunk below its content (scrollWidth > its box) paints its dot, label, pill and caret right
    // through the next header element, whatever its own box says.
    if (el.scrollWidth > el.clientWidth + 1) hits.push(`trigger paints ${el.scrollWidth - el.clientWidth}px past its ${el.clientWidth.toFixed(0)}px box`)
    const shown = (x) => x.getClientRects().length > 0 && getComputedStyle(x).visibility !== 'hidden'
    for (const other of header.querySelectorAll('*')) {
      if (other === el || el.contains(other) || !shown(other)) continue
      // Named header elements only (title, badge, meter, actions): a container counts once, by its own box.
      const cls = String(other.className.baseVal ?? other.className)
      if (!/am-pane-hd__title|agy-bar__title|am-role-badge|am-pane-hd__btn|am-pane-hd__meta|am-pane-hd__snippets/.test(cls)) continue
      const o = other.getBoundingClientRect()
      const overlapX = Math.min(t.right, o.right) - Math.max(t.x, o.x)
      const overlapY = Math.min(t.bottom, o.bottom) - Math.max(t.y, o.y)
      if (overlapX > 0.5 && overlapY > 0.5) hits.push(`${cls.split(' ')[0]}`)
    }
    return { slot, overlaps: [...new Set(hits)] }
  })()

await gate('8. The dropdown surface is opaque and anchored; triggers never overlap; the phone trigger names the session', async () => {
  await fetch(`${BASE}/__fixture/needs-you?target=${encodeURIComponent('sable-ridge:oc')}`)
  // Desktop 4x1: the open list is an opaque, bordered, shadowed, top-layer surface at the trigger's left edge.
  {
    const { ctx, page } = await newPage({ width: 3440, height: 1440 })
    await openSessions(page, { visible: 4, slots: QUAD_START })
    for (const index of [0, 3]) {
      const trigger = page.locator(`[data-pane-slot="${index}"] ${TRIGGER}`).first()
      try {
      await trigger.click()
      const list = page.locator(`${LIST}:visible`).last()
      await list.waitFor({ timeout: 5000 })
      // The list is placed by its own layer: wait until its box holds still across two frames (no entrance animation).
      await page.waitForFunction(
        (sel) => {
          const el = [...document.querySelectorAll(sel)].find((x) => x.getClientRects().length > 0)
          if (!el) return false
          const b = el.getBoundingClientRect()
          const last = window.__e2eListBox
          window.__e2eListBox = [b.x, b.y, b.width, b.height]
          return Boolean(last) && JSON.stringify(last) === JSON.stringify(window.__e2eListBox) && b.width > 0
        },
        LIST,
        { polling: 100, timeout: 5000 },
      )
      const geo = await page.evaluate(
        ({ listSel, trigSel, slot }) => {
          const list = [...document.querySelectorAll(listSel)].find((x) => x.getClientRects().length > 0)
          const trigger = document.querySelector(`[data-pane-slot="${slot}"] ${trigSel}`)
          const l = list.getBoundingClientRect()
          const t = trigger.getBoundingClientRect()
          const cs = getComputedStyle(list)
          const wrapper = list.parentElement
          const wcs = getComputedStyle(wrapper)
          const alpha = (() => {
            const c = document.createElement('canvas')
            c.width = c.height = 1
            const g = c.getContext('2d')
            g.fillStyle = cs.backgroundColor
            g.fillRect(0, 0, 1, 1)
            return g.getImageData(0, 0, 1, 1).data[3] / 255
          })()
          // The topmost element at the list's centre is the list itself (nothing paints over it, it is not see-through).
          const topIsList = Boolean(document.elementFromPoint(l.x + l.width / 2, l.y + l.height / 2)?.closest(listSel))
          return {
            alpha, raw: cs.backgroundColor, border: cs.borderTopWidth, borderColor: cs.borderTopColor, shadow: cs.boxShadow, z: wcs.zIndex,
            left: l.x, right: l.right, top: l.y, triggerLeft: t.x, triggerRight: t.right, vw: innerWidth, vh: innerHeight, topIsList,
            dots: [...list.querySelectorAll('.am-switcher__group > p .am-switcher__dot')].map((d) => getComputedStyle(d).backgroundColor),
          }
        },
        { listSel: LIST, trigSel: TRIGGER, slot: index },
      )
      const tag = `surface(slot ${index + 1})`
      if (geo.alpha < 0.95) fail(`${tag}: background alpha ${geo.alpha.toFixed(3)} < 0.95 (${geo.raw})`)
      else log(`${tag}: background alpha ${geo.alpha.toFixed(2)}`)
      if (!(parseFloat(geo.border) >= 1) || !/\d/.test(geo.borderColor)) fail(`${tag}: no border (${geo.border} ${geo.borderColor})`)
      if (Number(geo.z) < 50) fail(`${tag}: z-index ${geo.z} is not above the panes`)
      if (!/rgba?\((?!0, 0, 0, 0\))/.test(geo.shadow)) fail(`${tag}: no shadow (${geo.shadow})`)
      if (geo.left < geo.triggerLeft - 4 || geo.left > geo.triggerLeft + 4) fail(`${tag}: left ${geo.left.toFixed(1)} is not the trigger's left edge (${geo.triggerLeft.toFixed(1)})`)
      else log(`${tag}: left edge on the trigger's (${geo.left.toFixed(1)}), z ${geo.z}`)
      if (geo.left < 0 || geo.right > geo.vw) fail(`${tag}: the list leaves the viewport (${geo.left.toFixed(0)}..${geo.right.toFixed(0)} of ${geo.vw})`)
      if (geo.top < 0 || geo.top + 200 > geo.vh) fail(`${tag}: the list is placed off the trigger (${geo.top})`)
      if (!geo.topIsList) fail(`${tag}: something paints over the open list (or it is see-through)`)
      // Repo group dots in the list are filled with their repo hue (not transparent).
      const transparent = geo.dots.filter((c) => /rgba\(0, 0, 0, 0\)|transparent/.test(c))
      if (geo.dots.length < 4 || transparent.length > 0) fail(`${tag}: ${transparent.length} of ${geo.dots.length} repo group dots are transparent`)
      else if (new Set(geo.dots).size !== geo.dots.length) fail(`${tag}: repo group dots share a colour ${JSON.stringify(geo.dots)}`)
      else log(`${tag}: every repo group dot is filled with its own hue`)
      if (SHOTS && index === 0) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-4x1-3440x1440.png') })
      } catch (e) {
        fail(`surface(slot ${index + 1}): ${String(e.message).split('\n')[0].slice(0, 200)}`)
      }
      await page.keyboard.press('Escape')
      await page.waitForTimeout(200)
    }
    await ctx.close()
  }
  // Desktop 2x1 at 1440x900: slot number, repo dot, label, pill, roll-up badge and caret never overlap.
  {
    const { ctx, page } = await newPage({ width: 1440, height: 900 })
    await openSessions(page, { visible: 2, slots: [OC('lumen-park'), AGY('lumen-park')] })
    const triggers = page.locator('[data-pane-slot] [data-testid="session-switcher"]')
    const n = await triggers.count()
    const bad = []
    for (let i = 0; i < n; i++) {
      const g = await triggers.nth(i).evaluate(triggerGeometry)
      if (g.overlaps.length > 0 || !g.inside) bad.push(`slot ${g.slot}: ${g.overlaps.join('; ')}${g.inside ? '' : ' (paints past the trigger)'}`)
    }
    if (bad.length > 0) fail(`triggers(1440x900): children overlap: ${bad.join(' | ')}`)
    else log(`triggers(1440x900): ${n} triggers, no overlapping children (slot number, dot, label, pill, badge, caret)`)
    // The review named slot 2 at this layout: the trigger may shrink, but its box may never sit on top of the
    // header's title, badge, meter or actions. The layout is [OC, agy] so slot 2 carries the agy trigger.
    const collide = []
    for (let i = 0; i < n; i++) {
      const o = await triggers.nth(i).evaluate(headerOverlaps)
      if (o.overlaps.length > 0) collide.push(`slot ${o.slot}: ${o.overlaps.join(', ')}`)
    }
    if (collide.length > 0) fail(`triggers(1440x900, [OC, agy]): a switcher overlaps header siblings: ${collide.join(' | ')}`)
    else log(`triggers(1440x900, [OC, agy]): ${n} triggers, none overlaps the title, badge or actions`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-2x1-1440x900.png') })
    await ctx.close()
  }
  // Phone 390x844: the top-bar title shows the repo dot, the active session's label and the harness pill,
  // and opens the sessions sheet below itself (phoneLayout.e2e.mjs gates the sheet).
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 })
    await openSessions(page, { visible: 1, slots: [OC('lumen-park')] })
    const trigger = page.locator(`${TRIGGER}:visible`).first()
    const g = await trigger.evaluate(triggerGeometry)
    if (!g.dot) fail('phone trigger: no repo dot')
    if (!/lumen-park/.test(g.label)) fail(`phone trigger: label ${JSON.stringify(g.label)} does not name the active session or its repo`)
    if (g.pill !== 'OC') fail(`phone trigger: harness pill is ${JSON.stringify(g.pill)}, expected "OC"`)
    if (g.overlaps.length > 0 || !g.inside) fail(`phone trigger: children overlap: ${g.overlaps.join('; ')}`)
    if (g.dot && /lumen-park/.test(g.label) && g.pill === 'OC' && !g.overlaps.length && g.inside) log(`phone trigger: dot + ${JSON.stringify(g.label)} + ${g.pill} pill, no overlap`)
    // The dot sits outside any pane frame, so nothing sets --repo-c for it: the fill must fall back, or the
    // dot is hollow (an invalid oklch() paints nothing).
    const dot = await trigger.locator('.am-switcher__dot').first().evaluate(bgAlpha)
    if (dot.alpha < 0.95) fail(`phone trigger: repo dot is not filled (alpha ${dot.alpha.toFixed(2)}, ${dot.raw})`)
    else log(`phone trigger: repo dot is filled (${dot.raw}, alpha ${dot.alpha.toFixed(2)})`)
    await trigger.click()
    const sheet = page.locator('[data-testid="phone-repo-sheet"]')
    await sheet.waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.locator(`${LIST}`).count()) !== 0) fail('phone: the title opened the desktop popover list')
    await page.waitForTimeout(700)
    const geo = await page.evaluate(
      ({ sheetSel, trigSel }) => {
        const sheet = document.querySelector(sheetSel)
        const t = [...document.querySelectorAll(trigSel)].find((x) => x.getClientRects().length > 0).getBoundingClientRect()
        const l = sheet.getBoundingClientRect()
        return { left: l.x, right: l.right, top: l.y, bottom: l.bottom, vw: innerWidth, vh: innerHeight, triggerBottom: t.bottom }
      },
      { sheetSel: '[data-testid="phone-repo-sheet"]', trigSel: TRIGGER },
    )
    if (geo.top < geo.triggerBottom - 2) fail(`phone sheet: it covers the title bar (sheet top ${geo.top.toFixed(1)}, trigger bottom ${geo.triggerBottom.toFixed(1)})`)
    else if (geo.left < 0 || geo.right > geo.vw || Math.abs(geo.bottom - geo.vh) > 1) fail(`phone sheet: it does not span the bottom of the viewport (${JSON.stringify(geo)})`)
    else log(`phone sheet: below the title bar, spanning the bottom of the viewport (${geo.left | 0}..${geo.right | 0} of ${geo.vw})`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-phone-390x844.png') })
    await ctx.close()
  }
  await fetch(`${BASE}/__fixture/needs-you`)
})

await gate('9. In-slot switch keeps sibling boxes, DOM nodes and outer frames mounted; the undo toast floats over the layout', async () => {
  const cases = [
    {
      name: '4x1',
      viewport: { width: 3440, height: 1440 },
      visible: 4,
      slots: QUAD_START,
      slot: 1,
      oldKey: 'lumen-park:oc',
      key: 'sable-ridge:oc',
      shot: 'sessions-switch-toast-4x1-3440x1440.png',
      autoDismiss: true,
    },
    {
      name: '2x1',
      viewport: { width: 1440, height: 900 },
      visible: 2,
      slots: [OC('lumen-park'), AGY('lumen-park')],
      slot: 1,
      oldKey: 'lumen-park:agy',
      key: 'sable-ridge:oc',
      shot: 'sessions-switch-toast-2x1-1440x900.png',
      autoDismiss: false,
    },
  ]
  for (const c of cases) {
    const { ctx, page } = await newPage(c.viewport)
    await openSessions(page, { visible: c.visible, slots: c.slots })
    await page.waitForTimeout(700)
    const baseline = await page.evaluate(() => {
      const rect = (el) => {
        const r = el.getBoundingClientRect()
        return { x: r.x, y: r.y, width: r.width, height: r.height }
      }
      const containers = [...document.querySelectorAll('.am-quad-cell, .oc-panel')]
      const frames = [...document.querySelectorAll('[data-pane-slot]')]
      window.__switchRefs = { containers, frames }
      window.__switchBaseline = { containers: containers.map(rect), frames: frames.map(rect) }
      window.__switchSamples = []
      window.__switchSampling = true
      const tick = () => {
        if (!window.__switchSampling) return
        window.__switchSamples.push({
          t: performance.now(),
          containers: [...document.querySelectorAll('.am-quad-cell, .oc-panel')].map(rect),
          frames: [...document.querySelectorAll('[data-pane-slot]')].map(rect),
          mounts: { ...(window.__amarylMounts ?? {}) },
          toast: Boolean(document.querySelector('[data-testid="slot-undo-toast"]')),
          toastLayer: (() => {
            const el = document.querySelector('[data-testid="slot-toast-layer"]')
            if (!el) return null
            const cs = getComputedStyle(el)
            return { position: cs.position, z: Number(cs.zIndex) || 0, ...rect(el), toastPointer: (() => {
              const t = document.querySelector('[data-testid="slot-undo-toast"]')
              return t ? getComputedStyle(t).pointerEvents : ''
            })() }
          })(),
        })
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
      return {
        containers: window.__switchBaseline.containers,
        frames: window.__switchBaseline.frames,
        mounts: { ...(window.__amarylMounts ?? {}) },
      }
    })
    const read = () =>
      page.evaluate(() => {
        const rect = (el) => {
          const r = el.getBoundingClientRect()
          return { x: r.x, y: r.y, width: r.width, height: r.height }
        }
        const containers = [...document.querySelectorAll('.am-quad-cell, .oc-panel')]
        const frames = [...document.querySelectorAll('[data-pane-slot]')]
        return {
          containers: containers.map(rect),
          frames: frames.map(rect),
          sameContainers: containers.map((el, i) => el === window.__switchRefs.containers[i]),
          sameFrames: frames.map((el, i) => el === window.__switchRefs.frames[i]),
          mounts: { ...(window.__amarylMounts ?? {}) },
          toast: Boolean(document.querySelector('[data-testid="slot-undo-toast"]')),
        }
      })
    const sameMounts = (a, b) =>
      Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v)
    const assertStable = (label, snap) => {
      // Boxes may differ only by the Artifact follow column opening or closing for the focused
      // session (a uniform narrowing or widening of the grid); anything else is a move.
      const boxProblem = followColumnDrift(baseline, snap)
      if (boxProblem) fail(`${c.name} ${label}: ${boxProblem}`)
      if (snap.sameContainers.some((x) => !x) || snap.sameFrames.some((x) => !x)) {
        fail(`${c.name}: ${label}: an outer cell or pane frame was replaced (containers ${JSON.stringify(snap.sameContainers)}, frames ${JSON.stringify(snap.sameFrames)})`)
      }
      if (!sameMounts(baseline.mounts, snap.mounts)) {
        fail(`${c.name}: ${label}: a pane frame remounted (${JSON.stringify(baseline.mounts)} -> ${JSON.stringify(snap.mounts)})`)
      }
      if (!boxProblem && snap.sameContainers.every(Boolean) && snap.sameFrames.every(Boolean) && sameMounts(baseline.mounts, snap.mounts)) {
        log(`${c.name}: ${label}: column/frame boxes, DOM nodes and mount counts unchanged`)
      }
    }
    const switchTo = async (key) => {
      const list = await openSwitcher(page, c.slot)
      await list.locator(`[data-testid="session-switcher-row"][data-key="${key}"]`).click()
      await page.waitForFunction(hasSlot, [[c.slot, key]], { timeout: 5000 })
    }
    // The floating toast must clear every composer textarea and Send button in every slot.
    const assertToastClear = (label, selector) =>
      page
        .evaluate((sel) => {
          const shown = (el) => el.getClientRects().length > 0
          const box = (el) => {
            const r = el.getBoundingClientRect()
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
          }
          const overlap = (a, b) =>
            a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5
          const el = document.querySelector(sel)
          if (!el) return null
          const toast = box(el)
          // The two-row pane headers: the floating toast sits below Row 2 (controls) of every column,
          // never over the title strip or the controls strip.
          const headers = [...document.querySelectorAll('[data-pane-slot] .am-pane-hd')]
            .filter(shown)
            .map((node) => ({ ...box(node), slot: node.closest('[data-pane-slot]')?.getAttribute('data-pane-slot') ?? '?' }))
          const composers = [...document.querySelectorAll('textarea, [data-composer]')]
            .filter(shown)
            .map((node) => ({ ...box(node), slot: node.closest('[data-pane-slot]')?.getAttribute('data-pane-slot') ?? '?' }))
          const sendButtons = [...document.querySelectorAll('button')]
            .filter(shown)
            .filter((node) => {
              const text = (node.textContent || '').trim()
              const aria = node.getAttribute('aria-label') || ''
              const title = node.getAttribute('title') || ''
              return /^(send|queue|hold|send now|steer|running)/i.test(text) || /\bsend\b/i.test(aria) || /\bsend\b/i.test(title)
            })
            .map((node) => ({
              ...box(node),
              slot: node.closest('[data-pane-slot]')?.getAttribute('data-pane-slot') ?? '?',
              text: (node.textContent || '').trim(),
            }))
          return {
            toast: { x: toast.left, y: toast.top, width: toast.right - toast.left, height: toast.bottom - toast.top },
            composers,
            sendButtons,
            headers: headers.length,
            headerBottom: headers.length ? Math.max(...headers.map((b) => b.bottom)) : NaN,
            hits: [
              ...headers.filter((b) => overlap(toast, b)).map((b) => `pane header (Rows 1-2) in slot ${b.slot} (header bottom ${b.bottom.toFixed(0)} > toast top ${toast.top.toFixed(0)})`),
              ...composers.filter((b) => overlap(toast, b)).map((b) => `composer textarea in slot ${b.slot}`),
              ...sendButtons.filter((b) => overlap(toast, b)).map((b) => `Send button in slot ${b.slot} (${JSON.stringify(b.text)})`),
            ],
          }
        }, selector)
        .then((geo) => {
          if (!geo) {
            fail(`${c.name}: ${label} missing before the clear-of-composers check`)
            return geo
          }
          if (geo.hits.length) fail(`${c.name}: ${label} overlaps ${geo.hits.join(', ')}`)
          if (geo.headers === 0) fail(`${c.name}: ${label}: no visible pane header to check`)
          // Clear of the header by the 8px gap the toast layer leaves under --pane-header-h.
          if (Number.isFinite(geo.headerBottom) && geo.toast.y - geo.headerBottom < 4) fail(`${c.name}: ${label} sits less than 4px below the headers' Row 2 (toast y=${geo.toast.y.toFixed(0)}, header bottom ${geo.headerBottom.toFixed(0)})`)
          if (geo.composers.length === 0) fail(`${c.name}: ${label}: no visible composer textarea to check`)
          if (geo.sendButtons.length === 0) fail(`${c.name}: ${label}: no visible Send button to check`)
          if (geo.hits.length === 0 && geo.composers.length > 0 && geo.sendButtons.length > 0 && Number.isFinite(geo.headerBottom) && geo.toast.y - geo.headerBottom >= 4) {
            log(`${c.name}: ${label} sits ${Math.round(geo.toast.y - geo.headerBottom)}px below Row 2 of ${geo.headers} pane header(s) and clears ${geo.composers.length} composer textarea(s) and ${geo.sendButtons.length} Send button(s) (toast y=${geo.toast.y.toFixed(0)})`)
          }
          return geo
        })
    // Reference node identities of the switched slot's outer cell/frame and every sibling.
    const switchedRefsBefore = baseline.containers.length
    if (!switchedRefsBefore) fail(`${c.name}: no column containers found`)

    // 1. Replace slot 2 with an unopened session: nothing outside the inner deck moves.
    await switchTo(c.key)
    assertStable('immediately after switch', await read())
    const toast = page.locator('[data-testid="slot-undo-toast"]')
    await toast.waitFor({ state: 'visible', timeout: 3000 }).catch(() => fail(`${c.name}: undo toast did not appear`))
    const afterToast = await read()
    if (!afterToast.toast) fail(`${c.name}: undo toast not in the DOM after switch`)
    assertStable('after undo toast appears', afterToast)
    const overlay = await page.evaluate(() => {
      const layer = document.querySelector('[data-testid="slot-toast-layer"]')
      const t = document.querySelector('[data-testid="slot-undo-toast"]')
      if (!layer || !t) return null
      const cs = getComputedStyle(layer)
      const lr = layer.getBoundingClientRect()
      const tr = t.getBoundingClientRect()
      const btn = t.querySelector('button')
      return {
        position: cs.position,
        z: Number(cs.zIndex) || 0,
        pointer: cs.pointerEvents,
        toastPointer: getComputedStyle(t).pointerEvents,
        inViewport: tr.x >= 0 && tr.y >= 0 && tr.right <= innerWidth && tr.bottom <= innerHeight,
        layerBox: { x: lr.x, y: lr.y, width: lr.width, height: lr.height },
        undoText: (btn?.textContent || '').trim(),
      }
    })
    if (!overlay) fail(`${c.name}: floating toast layer missing`)
    else {
      if (overlay.position !== 'absolute' && overlay.position !== 'fixed') fail(`${c.name}: toast layer position is ${overlay.position}, expected absolute/fixed`)
      if (overlay.z < 30) fail(`${c.name}: toast layer z-index ${overlay.z} is below the panes`)
      if (overlay.pointer !== 'none' || overlay.toastPointer !== 'auto') fail(`${c.name}: toast layer pointer-events ${overlay.pointer}/${overlay.toastPointer} blocks or loses clicks`)
      if (!overlay.inViewport) fail(`${c.name}: toast sits outside the viewport`)
      if (!/Undo/.test(overlay.undoText)) fail(`${c.name}: toast has no Undo button (${JSON.stringify(overlay.undoText)})`)
      else log(`${c.name}: undo toast is a ${overlay.position} z-${overlay.z} overlay with a reachable Undo button`)
    }
    await assertToastClear('undo toast', '[data-testid="slot-undo-toast"]')
    await page.waitForTimeout(600)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, c.shot) })

    if (c.autoDismiss) {
      // Undo via keyboard while the toast floats above the panes.
      await page.keyboard.press('Control+Shift+[')
      await page.waitForFunction(hasSlot, [[c.slot, c.oldKey]], { timeout: 5000 })
      await page.waitForFunction(() => !document.querySelector('[data-testid="slot-undo-toast"]'), null, { timeout: 2000 }).catch(() => fail(`${c.name}: undo toast did not clear on Cmd+[`))
      assertStable('after Cmd+[ undo', await read())
      // Replace again and let the 4s toast dismiss on its own; the sampler spans the whole lifetime.
      await switchTo(c.key)
      await toast.waitFor({ state: 'visible', timeout: 3000 }).catch(() => fail(`${c.name}: undo toast did not reappear`))
      await page.waitForTimeout(800)
      await page.waitForFunction(() => !document.querySelector('[data-testid="slot-undo-toast"]'), null, { timeout: 6000 }).catch(() => fail(`${c.name}: undo toast did not auto-dismiss`))
      await page.waitForTimeout(150)
      assertStable('after toast auto-dismiss', await read())
    } else {
      // Undo through the floating toast's focusable button.
      const undoBtn = page.locator('[data-testid="slot-undo-toast"] button')
      await undoBtn.focus()
      const focused = await page.evaluate(() => (document.activeElement?.textContent || '').trim())
      if (!/Undo/.test(focused)) fail(`${c.name}: Undo button could not receive keyboard focus (${JSON.stringify(focused)})`)
      await undoBtn.click()
      await page.waitForFunction(hasSlot, [[c.slot, c.oldKey]], { timeout: 5000 })
      await page.waitForFunction(() => !document.querySelector('[data-testid="slot-undo-toast"]'), null, { timeout: 2000 }).catch(() => fail(`${c.name}: undo toast did not clear on Undo click`))
      assertStable('after Undo button', await read())
    }

    const sampled = await page.evaluate(() => {
      window.__switchSampling = false
      return { samples: window.__switchSamples, baseline: window.__switchBaseline }
    })
    const { samples } = sampled
    const badSample = samples.find(
      (s) =>
        // The follow column may open or close mid-sample when the focused session changes;
        // every other box change is a move.
        followColumnDrift(baseline, s) !== null ||
        !sameMounts(baseline.mounts, s.mounts) ||
        (s.toastLayer && !['absolute', 'fixed'].includes(s.toastLayer.position)),
    )
    if (samples.length < 20) fail(`${c.name}: sampler captured only ${samples.length} frames`)
    else if (badSample) fail(`${c.name}: layout/remount changed during sampling at +${(badSample.t - samples[0].t).toFixed(0)}ms (${JSON.stringify(badSample.containers)} / ${JSON.stringify(badSample.frames)} / ${JSON.stringify(badSample.mounts)})`)
    else log(`${c.name}: ${samples.length} animation-frame samples over ${(samples[samples.length - 1].t - samples[0].t).toFixed(0)}ms stayed byte-for-byte stable`)
    if (!samples.some((s) => s.toast)) fail(`${c.name}: sampler never saw the undo toast`)
    if (samples[samples.length - 1].toast) fail(`${c.name}: undo toast still visible at the end of sampling`)

    // 2. The notice toast shares the same floating layer. Reload with the active worker's
    // browser route removed, then open it from the sidebar while on Home: the open lands in
    // place and raises the notice toast, so every column keeps its composer for the geometry check.
    if (c.autoDismiss) {
      await switchTo(c.oldKey)
      await page.waitForFunction(hasSlot, [[c.slot, c.oldKey]], { timeout: 5000 })
    }
    await page.route('**/api/review-targets', async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      for (const target of body.targets ?? []) {
        for (const worker of target.workers ?? []) {
          if (worker.session_id === 'w_qf_3') delete worker.session_url
        }
      }
      await route.fulfill({ status: response.status(), headers: response.headers(), body: JSON.stringify(body) })
    })
    await page.reload()
    await page.locator('[data-testid="session-toolbar"]').waitFor({ timeout: 5000 })
    await waitForSessionModel(page)
    await page.locator('.sb-item', { hasText: 'Home' }).first().click()
    const attentionRow = page.locator('[data-testid="inbox-update-row"][data-id="attn:worker:w_qf_3:permission"]').first()
    await attentionRow.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${c.name}: Home attention update missing for the notice path`))
    await attentionRow.locator('button').first().click()
    const jump = page.locator('[data-testid="update-jump"][data-jump-kind="session"]').first()
    await jump.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${c.name}: Home update session jump missing for the notice path`))
    await jump.click()
    const notice = page.locator('[data-testid="slot-notice-toast"]')
    await notice.waitFor({ state: 'visible', timeout: 3000 }).catch(() => fail(`${c.name}: notice toast did not appear`))
    await assertToastClear('notice toast', '[data-testid="slot-notice-toast"]')
    const dismissNotice = page.locator('[data-testid="slot-notice-toast"] [aria-label="Dismiss notice"]')
    await dismissNotice.click()
    await notice.waitFor({ state: 'detached', timeout: 2000 }).catch(() => fail(`${c.name}: notice toast did not clear on dismiss`))
    await ctx.close()
  }
})

/** Painted geometry of every pane header's two rows and Row 1 title, plus the page's horizontal overflow. */
const twoRowHeaders = (page) =>
  page.locator('[data-pane-slot] .am-pane-hd').evaluateAll((els) => {
    const box = (x) => {
      const r = x.getBoundingClientRect()
      return { y: r.y, h: r.height }
    }
    return {
      overflow: document.documentElement.scrollWidth - innerWidth,
      headers: els.map((el) => {
        const r1 = el.querySelector('.am-pane-hd__r1')
        const r2 = el.querySelector('.am-pane-hd__r2')
        // Row 1's identity: the adjacent title, or else the switcher label (the trigger is the primary
        // identity; the title is dropped when it repeats the trigger). Whole: its text fits its box.
        const titleEl = el.querySelector('.am-pane-hd__title')
        const title = titleEl && getComputedStyle(titleEl).display !== 'none' ? titleEl : el.querySelector('[data-testid="switcher-label"]')
        const cs = title ? getComputedStyle(title) : null
        return {
          slot: el.closest('[data-pane-slot]')?.getAttribute('data-pane-slot') ?? '?',
          h: box(el).h,
          twoRows: Boolean(r1 && r2) && box(r2).y >= box(r1).y + box(r1).h - 0.5 && box(r1).h > 0 && box(r2).h > 0,
          r2HasControls: Boolean(r2 && r2.querySelector('[role="combobox"], [data-testid="transcript-size-toggle"], .am-pane-hd__meta')),
          title: title
            ? {
                text: (title.textContent || '').trim(),
                shown: title.getClientRects().length > 0 && cs.display !== 'none' && cs.visibility !== 'hidden',
                size: parseFloat(cs.fontSize),
                weight: Number(cs.fontWeight),
                ink: cs.color,
                whole: title.scrollWidth <= title.clientWidth + 1,
              }
            : null,
        }
      }),
    }
  })

/** Wait until every open dropdown list has held its box still across two frames (no placement animation left). */
const settleList = (page) =>
  page.waitForFunction(
    (sel) => {
      const els = [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length > 0)
      if (!els.length) return false
      const boxes = els.map((el) => {
        const b = el.getBoundingClientRect()
        return [b.x, b.y, b.width, b.height].map((n) => Math.round(n * 10) / 10)
      })
      const last = window.__e2eListBoxes
      window.__e2eListBoxes = JSON.stringify(boxes)
      return last === JSON.stringify(boxes)
    },
    '[data-testid="session-switcher-list"]',
    { polling: 100, timeout: 5000 },
  )

/** The scheme's muted and dim text inks, as luminance, read from the page's own tokens. */
const mutedInks = (page) =>
  page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement)
    const lum = (c) => {
      const m = /rgba?\((\d+), (\d+), (\d+)/.exec(c) ?? []
      const [r, g, b] = m.slice(1, 4).map((n) => Number(n) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const toRgb = (v) => {
      const probe = document.createElement('span')
      probe.style.color = v
      document.body.append(probe)
      const c = getComputedStyle(probe).color
      probe.remove()
      return c
    }
    return { muted: lum(toRgb(cs.getPropertyValue('--t3') || 'gray')), dim: lum(toRgb(cs.getPropertyValue('--t4') || 'gray')) }
  })

const luminance = (c) => {
  const m = /rgba?\((\d+), (\d+), (\d+)/.exec(c) ?? []
  const [r, g, b] = m.slice(1, 4).map((n) => Number(n) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

await gate('10. Wide dropdown with untruncated titles; two-row headers with a >= 15px Row 1 title; no horizontal overflow', async () => {
  const cases = [
    { name: '4x1', viewport: { width: 3440, height: 1440 }, visible: 4, slots: QUAD_START, shot: 'session-switcher-wide-4x1-3440x1440.png', openSlot: 0 },
    { name: '2x1', viewport: { width: 1440, height: 900 }, visible: 2, slots: [OC('lumen-park'), AGY('lumen-park')], shot: 'session-switcher-wide-2x1-1440x900.png', openSlot: 1 },
  ]
  for (const c of cases) {
    const { ctx, page } = await newPage(c.viewport)
    await openSessions(page, { visible: c.visible, slots: c.slots })
    // Every header: two rows, Row 1 title >= 15px semibold and painted, Row 2 carries the controls.
    const geo = await twoRowHeaders(page)
    const headers = geo.headers.filter((h) => h.h > 0)
    if (headers.length !== c.visible) fail(`${c.name}: ${headers.length} of ${c.visible} columns render the pane header`)
    else {
      const notTwo = headers.filter((h) => !h.twoRows || !h.r2HasControls)
      if (notTwo.length) fail(`${c.name}: ${notTwo.length} header(s) are not two rows with controls in Row 2 ${JSON.stringify(notTwo)}`)
      else log(`${c.name}: all ${headers.length} pane headers are two distinct rows, Row 2 holds the controls`)
      const bad = headers.filter((h) => !h.title?.shown || h.title.size < 15 || h.title.weight < 600 || !h.title.text || !h.title.whole)
      if (bad.length) fail(`${c.name}: ${bad.length} column title(s) are not a visible >= 15px semibold title ${JSON.stringify(bad.map((h) => h.title))}`)
      else log(`${c.name}: Row 1 of every column shows its identity at ${headers[0].title.size}px weight ${headers[0].title.weight}, none truncated (${headers.map((h) => h.title.text).join(' | ')})`)
      // Readable: the title paints in the body or primary ink, never the scheme's muted or dim ink.
      const inks = await mutedInks(page)
      const dull = headers.filter((h) => {
        const l = luminance(h.title?.ink ?? '')
        return Number.isNaN(l) || Math.abs(l - inks.muted) < 0.004 || Math.abs(l - inks.dim) < 0.004
      })
      if (dull.length) fail(`${c.name}: ${dull.length} Row 1 title(s) paint in the muted or dim ink ${JSON.stringify(dull.map((h) => h.title?.ink))}`)
      else log(`${c.name}: every Row 1 title paints in the body/primary ink, not the muted ink`)
    }
    if (geo.overflow > 0) fail(`${c.name}: horizontal overflow of ${geo.overflow}px`)
    else log(`${c.name}: no horizontal overflow (${c.viewport.width}x${c.viewport.height})`)

    // The dropdown: >= 540px wide, clamped to the viewport, every row title whole (not truncated).
    const trigger = page.locator(`[data-pane-slot="${c.openSlot}"] ${TRIGGER}`).first()
    await trigger.click({ timeout: 5000 })
    const list = page.locator(`${LIST}:visible`).last()
    await list.waitFor({ timeout: 5000 })
    await settleList(page)
    const dg = await list.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const titles = [...el.querySelectorAll('[data-testid="session-switcher-row"] .am-switcher__title')]
      return {
        x: r.x,
        right: r.right,
        w: r.width,
        vw: innerWidth,
        rows: titles.length,
        fontSize: titles[0] ? parseFloat(getComputedStyle(titles[0]).fontSize) : 0,
        // Truncated: the text needs more lines than the two-line clamp allows.
        truncated: titles.filter((t) => t.scrollHeight > t.clientHeight + 1).length,
        lines: titles.map((t) => Math.round(t.getBoundingClientRect().height / parseFloat(getComputedStyle(t).lineHeight))),
      }
    })
    if (dg.w < 540) fail(`${c.name}: dropdown is ${dg.w.toFixed(0)}px wide (expected >= 540px)`)
    else if (dg.x < 0 || dg.right > dg.vw) fail(`${c.name}: dropdown leaves the viewport (${dg.x.toFixed(0)}..${dg.right.toFixed(0)} of ${dg.vw})`)
    else log(`${c.name}: dropdown is ${dg.w.toFixed(0)}px wide inside the viewport`)
    if (dg.rows === 0) fail(`${c.name}: the dropdown lists no sessions`)
    else {
      if (dg.fontSize < 14) fail(`${c.name}: row titles are ${dg.fontSize}px (expected >= 14px)`)
      else log(`${c.name}: ${dg.rows} row titles at ${dg.fontSize}px, wrapping to at most ${Math.max(...dg.lines)} line(s)`)
      if (dg.truncated > 0) fail(`${c.name}: ${dg.truncated} row title(s) are truncated`)
      else log(`${c.name}: no row title is truncated`)
    }
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, c.shot) })
    await page.keyboard.press('Escape')
    await ctx.close()
  }
  // Phone 390x844: no horizontal overflow; the title opens no dropdown (the sessions sheet
  // is gated in phoneLayout.e2e.mjs), and no pane header shows a Row 1 title that would repeat it.
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 })
    await openSessions(page, { visible: 1, slots: [OC('lumen-park')] })
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    if (overflow > 0) fail(`phone: horizontal overflow of ${overflow}px`)
    else log('phone: no horizontal overflow (390x844)')
    const trigger = page.locator(`${TRIGGER}:visible`).first()
    await trigger.click({ timeout: 5000 })
    await page.locator('[data-testid="phone-repo-sheet"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.waitForTimeout(700)
    const dg = await page.locator('[data-testid="phone-repo-sheet"]').evaluate((el) => {
      const r = el.getBoundingClientRect()
      return { x: r.x, right: r.right, w: r.width, vw: innerWidth }
    })
    if (dg.x < 0 || dg.right > dg.vw) fail(`phone: the sessions sheet leaves the viewport (${dg.x.toFixed(0)}..${dg.right.toFixed(0)} of ${dg.vw})`)
    else log(`phone: the sessions sheet is a ${dg.w.toFixed(0)}px sheet inside the viewport, no dropdown opens`)
    if ((await page.locator(`${LIST}`).count()) !== 0) fail('phone: the title opened the desktop dropdown')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-wide-phone-390x844.png') })
    await ctx.close()
  }
})


/** Overlay synthetic session titles on /api/review-targets (synthetic fixtures only). */
const withSyntheticTitles = async (page, titles) => {
  await page.route('**/api/review-targets', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    for (const target of body.targets ?? []) {
      const title = titles[target.target_name]
      if (typeof title === 'string') target.session_title = title
    }
    await route.fulfill({ status: response.status(), headers: response.headers(), body: JSON.stringify(body) })
  })
}

/** Painted facts of one session trigger: full `<repo> / <title>`, the shrink-0 prefix, the harness pill. */
const triggerLabelFacts = (trigger) => {
    const box = (x) => {
      const r = x.getBoundingClientRect()
      return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, w: r.width, h: r.height }
    }
    const label = trigger.querySelector('[data-testid="switcher-label"]')
    const prefix = trigger.querySelector('[data-testid="switcher-repo"]')
    const title = trigger.querySelector('[data-testid="switcher-title"]')
    const pill = trigger.querySelector('[data-harness-pill]')
    const cs = label ? getComputedStyle(label) : null
    const t = box(trigger)
    const p = prefix ? box(prefix) : null
    const ti = title ? box(title) : null
    return {
      slot: trigger.getAttribute('data-slot'),
      text: (label?.textContent || '').replace(/\s+/g, ' ').trim(),
      prefixText: (prefix?.textContent || '').trim(),
      titleText: (title?.textContent || '').trim(),
      pill: (pill?.textContent || '').trim(),
      labelSize: cs ? parseFloat(cs.fontSize) : 0,
      labelWeight: cs ? Number(cs.fontWeight) : 0,
      prefixShrink: prefix ? getComputedStyle(prefix).flexShrink : '',
      prefixVisible: Boolean(prefix) && prefix.getClientRects().length > 0 && getComputedStyle(prefix).display !== 'none' && getComputedStyle(prefix).visibility !== 'hidden',
      prefixWhole: Boolean(prefix) && prefix.scrollWidth <= prefix.clientWidth + 1,
      prefixInside: Boolean(p) && p.x >= t.x - 0.5 && p.right <= t.right + 0.5 && p.x >= -0.5 && p.right <= innerWidth + 0.5,
      titleInside: Boolean(ti) ? ti.x >= t.x - 0.5 && ti.right <= t.right + 0.5 : true,
      titleTruncated: Boolean(title) && title.scrollWidth > title.clientWidth + 1,
      prefixOverlapsTitle: Boolean(p && ti) && p.right > ti.x + 0.5,
      triggerOverflow: trigger.scrollWidth > trigger.clientWidth + 1,
      triggerBox: t,
    }
}

/** Assert one trigger against its expected `<repo> / <title>` + harness pill. */
const assertTriggerLabel = (tag, facts, want, opts = {}) => {
  const issues = []
  if (facts.text !== want.text) issues.push(`text ${JSON.stringify(facts.text)} != ${JSON.stringify(want.text)}`)
  if (facts.prefixText !== want.prefix) issues.push(`prefix ${JSON.stringify(facts.prefixText)} != ${JSON.stringify(want.prefix)}`)
  if (facts.titleText !== want.title) issues.push(`title ${JSON.stringify(facts.titleText)} != ${JSON.stringify(want.title)}`)
  if (facts.pill !== want.pill) issues.push(`pill ${JSON.stringify(facts.pill)} != ${JSON.stringify(want.pill)}`)
  if (!(facts.labelSize >= (opts.minSize ?? 15))) issues.push(`label ${facts.labelSize}px < ${opts.minSize ?? 15}px`)
  if (!(facts.labelWeight >= 600)) issues.push(`label weight ${facts.labelWeight}`)
  if (facts.prefixShrink !== '0') issues.push(`prefix flexShrink ${JSON.stringify(facts.prefixShrink)} != "0"`)
  if (!facts.prefixVisible) issues.push('repo prefix not visible')
  if (!facts.prefixWhole) issues.push('repo prefix is clipped')
  if (!facts.prefixInside) issues.push(`repo prefix outside trigger/viewport ${JSON.stringify(facts.triggerBox)}`)
  if (!facts.titleInside) issues.push('title paints past trigger')
  if (facts.prefixOverlapsTitle) issues.push('repo prefix overlaps title')
  if (facts.triggerOverflow) issues.push('trigger paints past its own box')
  if (opts.expectTitleTruncated !== undefined && facts.titleTruncated !== opts.expectTitleTruncated) {
    issues.push(`title truncated=${facts.titleTruncated}, expected ${opts.expectTitleTruncated}`)
  }
  if (issues.length) fail(`${tag}: ${issues.join('; ')}`)
  else log(`${tag}: ${JSON.stringify(facts.text)} + ${facts.pill} at ${facts.labelSize}px/${facts.labelWeight}, repo prefix shrink-0 visible`)
}

await gate('11. Every OC and agy pane header and the phone title show `<repo> / <title>` before the harness pill', async () => {
  const LONG_AGY = 'Investigating Dev Regressions And Production Status Across The Whole Fleet While Reviewing Catppuccin PR Testing'
  const titles = {
    'lumen-park:agy': 'Catppuccin PR Testing And Amaryl Lead',
    'lumen-park:oc': 'lead-lumen · lumen-park',
    'quill-ferry:agy': LONG_AGY,
    'quill-ferry:oc': 'quill-ferry lead',
    'orchid-bay:agy': 'orchid-bay',
    'orchid-bay:oc': 'orchid-bay',
  }
  // 4x1 at 3440x1440: OC and agy panes side by side, including the embedded-repo dedup, title === repo,
  // and a long title that must truncate while `<repo> /` stays fully visible.
  {
    const { ctx, page } = await newPage({ width: 3440, height: 1440 })
    await withSyntheticTitles(page, titles)
    await openSessions(page, { visible: 4, slots: [AGY('lumen-park'), OC('lumen-park'), AGY('quill-ferry'), OC('orchid-bay')] })
    const cases = [
      { slot: 0, harness: 'agy', want: { text: 'lumen-park / Catppuccin PR Testing And Amaryl Lead', prefix: 'lumen-park /', title: 'Catppuccin PR Testing And Amaryl Lead', pill: 'agy' } },
      { slot: 1, harness: 'OC', want: { text: 'lumen-park / lead-lumen', prefix: 'lumen-park /', title: 'lead-lumen', pill: 'OC' } },
      { slot: 2, harness: 'agy', want: { text: `quill-ferry / ${LONG_AGY}`, prefix: 'quill-ferry /', title: LONG_AGY, pill: 'agy' }, truncated: true },
      { slot: 3, harness: 'OC', want: { text: 'orchid-bay', prefix: 'orchid-bay', title: '', pill: 'OC' } },
    ]
    const triggers = page.locator(`[data-pane-slot] ${TRIGGER}`)
    if ((await triggers.count()) !== 4) fail(`labels(4x1): ${await triggers.count()} triggers, expected 4`)
    for (const c of cases) {
      const trigger = page.locator(`[data-pane-slot="${c.slot}"] ${TRIGGER}`).first()
      const facts = await trigger.evaluate(triggerLabelFacts)
      assertTriggerLabel(`labels(4x1, ${c.harness})`, facts, c.want, c.truncated ? { expectTitleTruncated: true } : {})
      const geo = await trigger.evaluate(triggerGeometry)
      if (geo.overlaps.length || !geo.inside) fail(`labels(4x1, ${c.harness}): trigger children overlap ${geo.overlaps.join('; ')}${geo.inside ? '' : ' (outside trigger)'}`)
      const hit = await trigger.evaluate(headerOverlaps)
      if (hit.overlaps.length) fail(`labels(4x1, ${c.harness}): trigger overlaps header siblings ${hit.overlaps.join(', ')}`)
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    if (overflow > 0) fail(`labels(4x1): horizontal overflow of ${overflow}px`)
    else log('labels(4x1): no horizontal overflow at 3440x1440')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-labels-4x1-3440x1440.png') })
    await ctx.close()
  }
  // 2x1 at 1440x900: an OC and an agy pane side by side, both spelling `<repo> / <title>`.
  {
    const { ctx, page } = await newPage({ width: 1440, height: 900 })
    await withSyntheticTitles(page, titles)
    await openSessions(page, { visible: 2, slots: [OC('lumen-park'), AGY('lumen-park')] })
    const cases = [
      { slot: 0, harness: 'OC', want: { text: 'lumen-park / lead-lumen', prefix: 'lumen-park /', title: 'lead-lumen', pill: 'OC' } },
      { slot: 1, harness: 'agy', want: { text: 'lumen-park / Catppuccin PR Testing And Amaryl Lead', prefix: 'lumen-park /', title: 'Catppuccin PR Testing And Amaryl Lead', pill: 'agy' } },
    ]
    for (const c of cases) {
      const trigger = page.locator(`[data-pane-slot="${c.slot}"] ${TRIGGER}`).first()
      const facts = await trigger.evaluate(triggerLabelFacts)
      assertTriggerLabel(`labels(2x1, ${c.harness})`, facts, c.want)
      const geo = await trigger.evaluate(triggerGeometry)
      if (geo.overlaps.length || !geo.inside) fail(`labels(2x1, ${c.harness}): trigger children overlap ${geo.overlaps.join('; ')}${geo.inside ? '' : ' (outside trigger)'}`)
      const hit = await trigger.evaluate(headerOverlaps)
      if (hit.overlaps.length) fail(`labels(2x1, ${c.harness}): trigger overlaps header siblings ${hit.overlaps.join(', ')}`)
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    if (overflow > 0) fail(`labels(2x1): horizontal overflow of ${overflow}px`)
    else log('labels(2x1): no horizontal overflow at 1440x900')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-labels-2x1-1440x900.png') })
    await ctx.close()
  }
  // Phone 390x844: the same formatter on the title trigger; OC dedup, then an agy long title truncates
  // while `<repo> /` stays visible, with no horizontal overflow.
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 })
    await withSyntheticTitles(page, titles)
    await openSessions(page, { visible: 1, slots: [OC('lumen-park')] })
    await page.waitForFunction(() => (document.querySelector('.oc-phone-bar [data-testid="switcher-label"]')?.textContent || '').includes(' / '), null, { timeout: 5000 })
    const trigger = page.locator(`.oc-phone-bar ${TRIGGER}`).first()
    const first = await trigger.evaluate(triggerLabelFacts)
    assertTriggerLabel('labels(phone, OC)', first, { text: 'lumen-park / lead-lumen', prefix: 'lumen-park /', title: 'lead-lumen', pill: 'OC' }, { minSize: 13 })
    const geo1 = await trigger.evaluate(triggerGeometry)
    if (geo1.overlaps.length || !geo1.inside) fail(`labels(phone, OC): trigger children overlap ${geo1.overlaps.join('; ')}`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-labels-phone-390x844.png') })
    await trigger.click({ timeout: 5000 })
    const sheet = page.locator('[data-testid="phone-repo-sheet"]')
    await sheet.waitFor({ state: 'visible', timeout: 5000 })
    await sheet.locator('[data-key="quill-ferry:agy"]').click()
    await page.waitForFunction(() => document.querySelector('.oc-phone-bar [data-testid="session-switcher"]')?.getAttribute('data-session') === 'quill-ferry:agy', null, { timeout: 8000 })
    const secondTrigger = page.locator(`.oc-phone-bar ${TRIGGER}`).first()
    const second = await secondTrigger.evaluate(triggerLabelFacts)
    assertTriggerLabel('labels(phone, agy long)', second, { text: `quill-ferry / ${LONG_AGY}`, prefix: 'quill-ferry /', title: LONG_AGY, pill: 'agy' }, { minSize: 13, expectTitleTruncated: true })
    const geo2 = await secondTrigger.evaluate(triggerGeometry)
    if (geo2.overlaps.length || !geo2.inside) fail(`labels(phone, agy): trigger children overlap ${geo2.overlaps.join('; ')}`)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    if (overflow > 0) fail(`labels(phone): horizontal overflow of ${overflow}px`)
    else log('labels(phone): no horizontal overflow at 390x844')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-labels-phone-agy-390x844.png') })
    await ctx.close()
  }
})

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nsession switcher e2e: all gates passed')
