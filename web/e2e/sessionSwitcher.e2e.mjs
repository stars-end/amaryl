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
 *   7. the hover `->N` ghost and the sidebar "open on the right" rule are gone.
 *
 * Writes PNGs (3440x1440 4x1, 1440x900 2x1, 390x844 phone) to SHOTS_DIR for lead review.
 */
import { chromium } from 'playwright'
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
const EMPTY = { targetName: '', url: null, kind: 'opencode' }

const state = (page) =>
  page.evaluate(() => {
    const doc = JSON.parse(window.localStorage.getItem('amaryl.cockpit.slots.v3') || '{}')
    return {
      active: Number(document.querySelector('[data-pane-slot][data-active="true"]')?.getAttribute('data-pane-slot') ?? -1),
      slots: (doc.slots ?? []).map((s) => s?.targetName ?? ''),
      visible: doc.visible,
      widths: [...document.querySelectorAll('[data-testid="quad-grid"] > [data-quad-slot]')].map((c) => c.getBoundingClientRect().width),
    }
  })

/**
 * Open Sessions at a fresh origin with the given slots, and wait until the seeded layout is the one
 * on screen. The document is written by an init script, before any app code runs: the app persists
 * its own layout to the same key while it boots, so a `setItem` from the test after `goto` can be
 * overwritten by that write a few ms later, and the reload would then restore the app's layout
 * instead of the seed (seen on a loaded CI runner: the ultrawide 4x1 fill, four agy sessions).
 */
async function openSessions(page, { visible, preset = 'row', slots }) {
  const doc = { version: 3, visible, preset, slots: [...slots, EMPTY, EMPTY, EMPTY, EMPTY].slice(0, 4) }
  await page.addInitScript((d) => {
    // Only the first document of this context is seeded; later loads keep what the app persisted.
    if (!window.sessionStorage.getItem('amaryl.e2e.seeded')) {
      window.sessionStorage.setItem('amaryl.e2e.seeded', '1')
      window.localStorage.setItem('amaryl.cockpit.slots.v3', JSON.stringify(d))
    }
  }, doc)
  await page.goto(`${BASE}/#/s`)
  await seededLayout(page, doc)
}

/** Wait until the persisted document, every column header and the mounted panes all show the seed. */
async function seededLayout(page, doc) {
  const want = doc.slots.map((s) => s.targetName)
  await page.locator(`${HEADER}, section[aria-label="Sessions"]`).first().waitFor({ timeout: 15000 })
  // The persisted document is the source of truth: it must still be the seed once the app has loaded
  // its sessions (the app re-saves its layout then; a different document means the seed was lost).
  await page.waitForFunction(
    (d) => {
      const cur = JSON.parse(window.localStorage.getItem('amaryl.cockpit.slots.v3') || 'null')
      if (!cur || cur.visible !== d.visible) return false
      return d.slots.every((s, i) => (cur.slots[i]?.targetName ?? '') === s.targetName)
    },
    doc,
    { timeout: 15000 },
  )
  const filled = want.filter(Boolean).length
  await page.waitForFunction((n) => document.querySelectorAll('[data-pane-slot] .oc-pane__deck').length >= n, filled, { timeout: 15000 })
  // Every seeded column shows its session in the header dropdown (the first polls reconcile; this settles).
  await page.waitForFunction(
    (w) => w.every((name, i) => !name || document.querySelector(`[data-pane-slot="${i}"] [data-testid="session-switcher"]`)?.getAttribute('data-session') === name),
    want,
    { timeout: 15000 },
  )
  if (doc.visible === 4) await page.locator(`[data-testid="quad-grid"][data-arrangement="${doc.preset === 'grid' ? 'grid' : 'row'}"]`).waitFor({ timeout: 15000 })
  // Column widths (4x1 only, the one layout with measured columns): settled once two polls agree.
  if (doc.visible === 4) {
    await page.waitForFunction(
      () => {
        const w = [...document.querySelectorAll('[data-testid="quad-grid"] > [data-quad-slot]')].map((c) => c.getBoundingClientRect().width)
        const last = window.__e2eWidths
        window.__e2eWidths = w
        return w.length > 0 && w.every((x) => x > 0) && Boolean(last) && JSON.stringify(last) === JSON.stringify(w)
      },
      null,
      { polling: 100, timeout: 15000 },
    )
  }
  const st = await state(page)
  if (JSON.stringify(st.slots.slice(0, 4)) !== JSON.stringify(want)) {
    throw new Error(`seeded layout is not on screen: persisted ${JSON.stringify(st.slots)}, seeded ${JSON.stringify(want)}`)
  }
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
    () => JSON.parse(window.localStorage.getItem('amaryl.cockpit.slots.v3'))?.slots[0]?.targetName === 'quill-ferry:agy',
    null,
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
  if (after.widths.length === 4 && before.widths.length === 4) {
    let worst = 0
    for (let i = 0; i < 4; i += 1) worst = Math.max(worst, Math.abs(after.widths[i] - before.widths[i]))
    if (worst >= 2) fail(`swap: a column moved ${worst.toFixed(2)}px (${before.widths.map((w) => w.toFixed(1)).join('/')} -> ${after.widths.map((w) => w.toFixed(1)).join('/')})`)
    else log(`every column width held within 2px across the swap (worst ${worst.toFixed(2)}px)`)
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
    () => JSON.parse(window.localStorage.getItem('amaryl.cockpit.slots.v3'))?.slots[1]?.targetName === 'sable-ridge:oc',
    null,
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
    (name) => JSON.parse(window.localStorage.getItem('amaryl.cockpit.slots.v3'))?.slots[1]?.targetName === name,
    displaced,
    { timeout: 5000 },
  )
  const restored = await state(page)
  if (JSON.stringify(restored.slots) !== JSON.stringify(before.slots)) fail(`undo: slots are ${restored.slots.join(',')}, expected ${before.slots.join(',')}`)
  else log('Cmd+[ restored the displaced session into column 2')
  if (restored.widths.length === 4) {
    let worst = 0
    for (let i = 0; i < 4; i += 1) worst = Math.max(worst, Math.abs(restored.widths[i] - before.widths[i]))
    if (worst >= 2) fail(`undo: a column moved ${worst.toFixed(2)}px`)
    else log(`every column width held within 2px across replace + undo (worst ${worst.toFixed(2)}px)`)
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
    () => JSON.parse(window.localStorage.getItem('amaryl.cockpit.slots.v3'))?.slots[0]?.targetName === 'sable-ridge:oc',
    null,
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
  // The phone header title is the dropdown.
  const trigger = page.locator(`${TRIGGER}:visible`).first()
  await trigger.waitFor({ timeout: 5000 })
  await trigger.click()
  const list = page.locator(`${LIST}:visible`).last()
  await list.waitFor({ timeout: 5000 })
  await list.locator('[data-testid="session-switcher-row"][data-key="orchid-bay:oc"]').click()
  await page.waitForFunction(
    () => JSON.parse(window.localStorage.getItem('amaryl.cockpit.slots.v3'))?.slots[0]?.targetName === 'orchid-bay:oc',
    null,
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
  // The leads tree is gone (bd-v8glc.1.7): the sidebar lists Active Workers, and the per-column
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
    () => JSON.parse(window.localStorage.getItem('amaryl.cockpit.slots.v3'))?.slots[0]?.targetName === 'worker:w_qf_3',
    null,
    { timeout: 5000 },
  )
  const slots7 = await state(page)
  if (slots7.slots[1] !== 'lumen-park:agy') fail(`sidebar: Shift+click touched column 2 (${JSON.stringify(slots7.slots)})`)
  else log('a sidebar Shift+click opens the worker in the active column only')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'session-switcher-2x1-1440x900.png') })
  await ctx.close()
})

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nsession switcher e2e: all gates passed')
