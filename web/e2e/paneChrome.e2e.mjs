/**
 * Binding behavioural gate for the pane chrome and the toolbar (spec section 3).
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos and leads only, no real session, path or host.
 *
 *   node e2e/paneChrome.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. every pane header is two rows (Row 1: switcher + 15px semibold title + actions; Row 2: controls),
 *      64px in the four-column row (60px elsewhere), and the Row 1 title is never hidden at any container
 *      tier (only Row 2's meta and the switcher's repo name give way below 400px / 280px);
 *   2. the desktop toolbar is 36px and holds only the layout switcher, the
 *      Cmd+K search and the Inbox toggle (no lead switch, no split, no per-slot dropdown),
 *      and its left cell has no slot 0 session title or Bead badge: empty when Sessions
 *      was opened directly, one Back button when the user arrived from Home (2b);
 *   3. "Open peer" from slot 1 lands in the first empty slot, never the active one;
 *   4. "Open peer" with no empty slot swaps agy <-> OpenCode into the adjacent
 *      right slot without moving a column width;
 *   5. Cmd+K opens the palette with the pane actions; Escape closes it;
 *   6. Cmd+J jumps to the next needs-you session;
 *   7. "Open peer" with one slot on screen becomes a split (lead stays, peer in slot 2).
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { EMPTY_SLOT as EMPTY, openSeededSessions, settleTier, slotsDoc } from './seedLayout.mjs'
import { READ_SLOTS_EXPR, hasSlot } from './slotsDocument.mjs'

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

/** Open Sessions at a fresh origin with the given slots; the seeded layout is on screen when it returns. */
async function openSessions(page, { visible, preset = 'row', slots }) {
  await openSeededSessions(page, `${BASE}/#/s`, slotsDoc({ visible, preset, slots }), {
    headerSelector: 'header[aria-label="Session"]',
    phoneSelector: '.am-sidebar[data-variant="side"]',
  })
}

/** A header's two rows and the Row 1 title's type, as painted. */
const headerRows = (page) =>
  page.locator('[data-pane-slot] .am-pane-hd').evaluateAll((els) =>
    els.map((el) => {
      const box = (x) => {
        const r = x.getBoundingClientRect()
        return { y: r.y, h: r.height, w: r.width }
      }
      // Row 1's identity: the adjacent title, or else the switcher trigger's label (the trigger is the
      // primary identity; the title is dropped when it repeats it). Never truncated: it fits its box.
      const titleEl = el.querySelector('.am-pane-hd__title')
      const title = titleEl && getComputedStyle(titleEl).display !== 'none' ? titleEl : el.querySelector('[data-testid="switcher-label"]')
      const r1 = el.querySelector('.am-pane-hd__r1')
      const r2 = el.querySelector('.am-pane-hd__r2')
      const cs = title ? getComputedStyle(title) : null
      return {
        w: Math.round(box(el).w),
        h: Math.round(box(el).h),
        rows: [r1, r2].filter(Boolean).length,
        r1Bottom: r1 ? box(r1).y + box(r1).h : null,
        r2Top: r2 ? box(r2).y : null,
        r2BelowR1: Boolean(r1 && r2) && box(r2).y >= box(r1).y + box(r1).h - 0.5,
        title: title
          ? {
              display: cs.display, visibility: cs.visibility, size: parseFloat(cs.fontSize), weight: Number(cs.fontWeight),
              shown: title.getClientRects().length > 0 && cs.display !== 'none' && cs.visibility !== 'hidden',
              text: (title.textContent || '').trim(),
              // The identity is cut off when its text needs more than its box (the trigger label truncates, the title ellipsises).
              truncated: title.scrollWidth > title.clientWidth + 1,
            }
          : null,
        // Row 2's secondary info badges (host, model): gone in a narrow column; the controls stay.
        meta: (el.querySelector('.am-pane-hd__r2 .am-pane-hd__info') ? getComputedStyle(el.querySelector('.am-pane-hd__r2 .am-pane-hd__info')).display : 'none'),
        // Row 2's controls (view select, text size) stay at every tier: never `display: none`.
        controls: [...el.querySelectorAll('.am-pane-hd__r2 [role="combobox"], .am-pane-hd__r2 [data-testid="transcript-size-toggle"]')].map((x) => getComputedStyle(x).display),
        hasControls: el.querySelectorAll('.am-pane-hd__r2 [role="combobox"], .am-pane-hd__r2 [data-testid="transcript-size-toggle"]').length > 0,
        label: getComputedStyle(el.querySelector('.am-role-badge__label') || el).display,
        // The header dropdown is the session identity now: its repo name is the "label" of the trigger.
        switcherLabel: getComputedStyle(el.querySelector('.am-switcher__repo') || el).display,
      }
    }),
  )

async function requireHeaders(page, label) {
  const n = await page.locator('[data-pane-slot] .am-pane-hd').count()
  if (n === 0) {
    fail(`${label}: no pane has the two-row header (.am-pane-hd); the old header is still rendered`)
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
  // A plain spot on the header, present at every container tier (the left edge is the session
  // dropdown trigger and the title is a child of the header, so search for a bare patch). Any real click on the frame makes the pane
  // active, so click a point whose topmost element is the header itself, never a button or trigger.
  const spot = await page.locator(`[data-pane-slot="${index}"] .am-pane-hd`).first().evaluate((el) => {
    const r = el.getBoundingClientRect()
    for (let y = r.bottom - 1; y >= r.top; y -= 2) {
      for (let x = r.left + r.width / 2; x < r.right; x += 3) {
        if (document.elementFromPoint(x, y) === el) return { x, y }
      }
    }
    return null
  })
  if (!spot) throw new Error(`activate: no plain header spot in pane ${index}`)
  await page.mouse.click(spot.x, spot.y)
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

await gate('1. Two-row headers: 15px semibold title in Row 1 of every column, controls in Row 2, nothing hidden at the wide tier', async () => {
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openSessions(page, { visible: 4, slots: [AGY('lumen-park'), OC('lumen-park'), AGY('quill-ferry'), AGY('orchid-bay')] })
  const wide = (await headerRows(page)).filter((t) => t.h > 0)
  if (wide.length !== 4) fail(`header: ${wide.length} of 4 panes render the pane header (.am-pane-hd)`)
  else {
    // The four-column row is the ultrawide band: the two-row header is 64px (60-72px band) in every scheme.
    if (wide.some((t) => t.h < 60 || t.h > 72)) fail(`header height: ${wide.map((t) => t.h).join('/')} (expected four 60-72px two-row headers in the row)`)
    else log(`every pane header is ${wide[0].h}px at 4x1 (60-72px, two rows)`)
    if (wide.some((t) => t.rows !== 2 || !t.r2BelowR1)) fail(`header rows: ${JSON.stringify(wide.map((t) => ({ rows: t.rows, r2BelowR1: t.r2BelowR1 })))}`)
    else log(`every header is two distinct stacked rows (Row 1 then Row 2)`)
    // Row 1's title: >= 15px, semibold, painted, in all four columns (the old header hid it at 4x1).
    const bad = wide.filter((t) => !t.title || !t.title.shown || t.title.size < 15 || t.title.weight < 600 || t.title.truncated)
    if (bad.length) fail(`Row 1 title: ${bad.length} of 4 columns miss the >= 15px semibold title ${JSON.stringify(bad.map((t) => t.title))}`)
    else log(`Row 1: every column shows its identity (${wide.map((t) => t.title.text).join(' | ')}) at ${wide[0].title.size}px weight ${wide[0].title.weight}, none truncated`)
    if (wide.some((t) => t.w <= 400)) fail(`header tiers: 4x1 at 3440px did not reach the wide tier (${wide.map((t) => t.w).join('/')})`)
    else if (wide.some((t) => t.title.display === 'none' || t.label === 'none' || t.switcherLabel === 'none' || (t.hasControls && t.controls.some((d) => d === 'none'))))
      fail(`header tiers: wide tier hides something ${JSON.stringify(wide)}`)
    else log(`wide tier (> 400px): badge, title, dropdown repo and Row 2 controls shown (${wide.map((t) => t.w).join('/')}px)`)
    // Row 2 holds the controls (view, text size): it is a strip, never empty.
    const r2 = await page.locator('[data-pane-slot] .am-pane-hd__r2').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))
    if (r2.length !== 4 || r2.some((h) => h < 20 || h > 30)) fail(`Row 2: not a compact strip in every column ${JSON.stringify(r2)}`)
    else log(`Row 2: a compact ${r2[0].toFixed(0)}px controls strip in every column`)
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
  const mid = (await headerRows(page)).filter((t) => t.w <= 400 && t.w > 280)
  if (mid.length === 0) fail('header tiers: no 2x2 column landed in the 280-400px band')
  else if (mid.some((t) => t.meta !== 'none' || t.label === 'none' || t.switcherLabel === 'none')) fail(`header tiers: middle tier wrong ${JSON.stringify(mid)}`)
  else if (mid.some((t) => !t.title?.shown || t.title.size < 15)) fail(`middle tier: the Row 1 identity is hidden or small ${JSON.stringify(mid.map((t) => t.title))}`)
  else if (mid.some((t) => t.hasControls && t.controls.some((d) => d === 'none'))) fail(`middle tier: Row 2 lost its controls ${JSON.stringify(mid.map((t) => t.controls))}`)
  else log(`middle tier (<= 400px): Row 2 info badges gone and controls kept, badge and dropdown repo kept, the Row 1 identity still shown at ${mid[0].title.size}px (${mid.map((t) => t.w).join('/')}px)`)

  // Narrow tier (<= 280px): 4x1 is disabled below 1800px, so reach four narrow
  // columns through 2x2 at 768px (the desktop shell is still on above 767px).
  await page.setViewportSize({ width: 768, height: 800 })
  await settleTier(page, 'phone')
  await page.locator('[data-testid="layout-2x2"]').click()
  await page.locator(`${QUAD}[data-arrangement="grid"]`).waitFor({ timeout: 5000 })
  await page.waitForTimeout(500)
  const narrow = (await headerRows(page)).filter((t) => t.w <= 280)
  if (narrow.length === 0) fail('header tiers: 2x2 at 768px did not reach the narrow tier')
  else if (narrow.some((t) => t.switcherLabel === 'none')) fail(`header tiers: narrow tier hides the switcher repo/title ${JSON.stringify(narrow)}`)
  else if (narrow.some((t) => !t.title?.shown || t.title.size < 15 || t.title.weight < 600)) fail(`narrow tier: the Row 1 identity is hidden or small ${JSON.stringify(narrow.map((t) => t.title))}`)
  else if (narrow.some((t) => !/\b\w[\w-]* \/ /.test(t.title.text))) fail(`narrow tier: the trigger no longer spells <repo> / <title> ${JSON.stringify(narrow.map((t) => t.title?.text))}`)
  else log(`narrow tier (<= 280px): the trigger still spells <repo> / <title> at ${narrow[0].title.size}px with the title truncating inside its span (${narrow.map((t) => t.w).join('/')}px)`)
  await ctx.close()
})
/** Row 1 identity, as painted: the switcher label's type, and whether anything in the strip is cut off. */
const row1Identity = (page) =>
  page.locator('[data-pane-slot] .am-pane-hd__r1').evaluateAll((els) =>
    els.filter((el) => el.getBoundingClientRect().height > 0).map((el) => {
      const label = el.querySelector('[data-testid="switcher-label"]')
      const pill = el.querySelector('.am-switcher__pill')
      const title = el.querySelector('.am-pane-hd__title')
      const lead = el.querySelector('.am-pane-hd__lead')
      const whole = (x) => Boolean(x) && x.scrollWidth <= x.clientWidth + 1
      // An element that paints past its Row 1 lead (through the actions on the right) is cut off too.
      const inside = (x) => {
        if (!x || getComputedStyle(x).display === 'none') return true
        const r = x.getBoundingClientRect()
        const l = lead.getBoundingClientRect()
        return r.left >= l.left - 0.5 && r.right <= l.right + 0.5
      }
      return {
        slot: el.closest('[data-pane-slot]')?.getAttribute('data-pane-slot'),
        labelSize: label ? parseFloat(getComputedStyle(label).fontSize) : 0,
        labelWeight: label ? Number(getComputedStyle(label).fontWeight) : 0,
        triggerHeight: label?.closest('[data-testid="session-switcher"]').getBoundingClientRect().height ?? 0,
        pillSize: pill ? parseFloat(getComputedStyle(pill).fontSize) : null,
        labelWhole: whole(label),
        pillWhole: whole(pill),
        titleShown: Boolean(title) && getComputedStyle(title).display !== 'none',
        titleText: (title?.textContent || '').trim(),
        titleWhole: whole(title),
        leadWhole: whole(lead),
        leadInside: inside(label) && inside(title),
      }
    }),
  )

await gate('1b. Row 1 identity: the switcher trigger is >= 15px semibold and nothing in Row 1 is cut off (3440x1440 4x1, 1440x900 2x1)', async () => {
  const cases = [
    { name: '4x1', viewport: { width: 3440, height: 1440 }, visible: 4, slots: [AGY('lumen-park'), OC('lumen-park'), AGY('quill-ferry'), AGY('orchid-bay')] },
    { name: '2x1', viewport: { width: 1440, height: 900 }, visible: 2, slots: [OC('lumen-park'), AGY('lumen-park')] },
  ]
  for (const c of cases) {
    const { ctx, page } = await newPage(c.viewport)
    await openSessions(page, { visible: c.visible, slots: c.slots })
    const row1 = await row1Identity(page)
    if (row1.length !== c.visible) fail(`identity ${c.name}: ${row1.length} of ${c.visible} Row 1 strips measured`)
    else {
      const small = row1.filter((t) => t.labelSize < 15 || t.labelWeight < 600 || t.triggerHeight < 28 || (t.pillSize !== null && (t.pillSize < 11 || t.pillSize > 12)))
      if (small.length) fail(`identity ${c.name}: the switcher is not a >= 15px semibold h-7 trigger with an 11-12px pill ${JSON.stringify(small)}`)
      else log(`${c.name}: every switcher label is ${row1[0].labelSize}px weight ${row1[0].labelWeight} in a ${row1[0].triggerHeight.toFixed(0)}px trigger, harness pill ${row1[0].pillSize}px`)
      const cut = row1.filter((t) => !t.labelWhole || !t.pillWhole || !t.titleWhole || !t.leadWhole || !t.leadInside)
      if (cut.length) fail(`identity ${c.name}: a Row 1 identity is cut off ${JSON.stringify(cut)}`)
      else log(`${c.name}: no Row 1 identity is truncated (scrollWidth <= clientWidth); the adjacent title is ${row1.every((t) => !t.titleShown) ? 'dropped as a repeat of the trigger' : 'shown only where it adds to the trigger'}`)
    }
    await ctx.close()
  }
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
    // The left cell holds no session title, no Bead badge and no worker-to-lead breadcrumb: each column's
    // Row 1 switcher is its identity, and a slot 0 title in the toolbar confused multi-column views.
    leadTitle: el.querySelectorAll('.am-toolbar__lead').length,
    badges: el.querySelectorAll('[class*="badge"], [data-testid="toolbar-bead"]').length,
    leadBack: [...el.querySelectorAll('button[title^="Back to"]')].filter((b) => b.querySelector('svg')).length,
    separators: [...el.children[0].querySelectorAll('span[aria-hidden]')].length,
  }))
  if (Object.values(removed).some((n) => n > 0)) fail(`toolbar: removed controls still present ${JSON.stringify(removed)}`)
  else log('toolbar: no OpenCode|agy|Both switch, no "Sessions" title, no split button, no per-slot dropdown, no lead title, no Bead badge')
  if ((await toolbar.locator('[data-testid="toolbar-search"]').count()) !== 1) fail('toolbar: Cmd+K search button missing')
  else log('toolbar: Cmd+K search button present')
  if ((await toolbar.locator(INBOX).count()) !== 1) fail('toolbar: Inbox toggle missing')
  else log('toolbar: Inbox toggle present')
  if ((await page.locator('[data-pane-slot] [data-testid="pane-menu"]').count()) !== 2) fail('toolbar: each pane should have one overflow menu')
  else log('each pane has its overflow menu')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'pane-chrome-2x1-1440x900.png') })
  await ctx.close()
})

/**
 * The toolbar's left cell: nothing when Sessions was opened directly (no slot 0 title, no Bead badge,
 * no separator); the one Back button when the user arrived from Home. The switcher + search stay
 * centred in the toolbar whatever the left cell holds, and the right cell keeps its controls.
 * PNGs at 3440x1440 (4x1), 1440x900 (2x1) and 390x844 (phone) go to SHOTS_DIR for lead review.
 */
async function readToolbar(page) {
  return page.locator(HEADER).evaluate((el) => {
    const cell = (i) => el.children[i]
    const box = (x) => {
      const r = x.getBoundingClientRect()
      return { l: r.left, r: r.right, cx: (r.left + r.right) / 2, w: r.width, h: r.height }
    }
    const vis = (x) => [...x.querySelectorAll('*')].filter((c) => c.getClientRects().length > 0)
    const self = box(el)
    return {
      w: self.w,
      cx: self.cx,
      left: box(cell(0)),
      center: box(cell(1)),
      right: box(cell(2)),
      leftText: (cell(0).textContent || '').trim(),
      leftShown: vis(cell(0)).length,
      rightShown: vis(cell(2)).length,
      back: cell(0).querySelectorAll('[data-testid="session-back-breadcrumb"]').length,
      title: cell(0).querySelectorAll('.am-toolbar__lead').length,
      // A Bead id is the only mono outline chip the old cell had; any badge-shaped chip fails.
      badges: cell(0).querySelectorAll('[class*="badge"], [class*="Badge"]').length,
      separators: [...cell(0).querySelectorAll('span')].filter((x) => x.getAttribute('aria-hidden')).length,
      search: cell(1).querySelectorAll('[data-testid="toolbar-search"]').length,
      switcher: cell(1).querySelectorAll('[data-testid^="layout-"]').length,
    }
  })
}

await gate('2b. Toolbar left cell: no session title or Bead badge; Back only when arriving from Home; centre stays centred (3440x1440 4x1, 1440x900 2x1, 390x844)', async () => {
  const cases = [
    { name: '4x1', viewport: { width: 3440, height: 1440 }, visible: 4, slots: [AGY('lumen-park'), OC('lumen-park'), AGY('quill-ferry'), OC('orchid-bay')], shot: 'toolbar-4x1-3440x1440.png' },
    { name: '2x1', viewport: { width: 1440, height: 900 }, visible: 2, slots: [OC('lumen-park'), AGY('lumen-park')], shot: 'toolbar-2x1-1440x900.png' },
  ]
  for (const c of cases) {
    const { ctx, page } = await newPage(c.viewport)
    await openSessions(page, { visible: c.visible, slots: c.slots })
    await page.locator(HEADER).waitFor({ timeout: 5000 })
    const t = await readToolbar(page)
    if (t.title > 0 || t.badges > 0) fail(`${c.name}: the toolbar left cell still holds a session title or Bead badge (${JSON.stringify(t)})`)
    else if (t.leftText !== '' || t.separators > 0) fail(`${c.name}: the toolbar left cell is not empty (text ${JSON.stringify(t.leftText)})`)
    else log(`${c.name}: no session title, no Bead badge, no separator in the toolbar left cell`)
    if (t.search !== 1 || t.switcher < 1) fail(`${c.name}: the centre lost its switcher or search (${JSON.stringify(t)})`)
    if (t.rightShown < 1) fail(`${c.name}: the right cell lost its controls`)
    // Centre is centred on the toolbar whatever the side cells hold.
    if (Math.abs(t.center.cx - t.cx) > 1) fail(`${c.name}: the centre cell is ${Math.abs(t.center.cx - t.w / 2).toFixed(1)}px off the toolbar centre`)
    else log(`${c.name}: switcher + search centred (±1px), right controls present`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, c.shot) })

    // Opened directly, the left cell never shows Back.
    if (t.back !== 0) fail(`${c.name}: Back is shown although Sessions was opened directly`)

    // Arrive from Home through a session jump: exactly one Back button, labelled with the origin,
    // and still no title, badge or separator beside it.
    await page.locator('.sb-item', { hasText: 'Home' }).first().click()
    const attentionRow = page.locator('[data-testid="inbox-update-row"][data-id^="attn:worker:"] button').first()
    await attentionRow.waitFor({ state: 'visible', timeout: 8000 })
    await attentionRow.click()
    const jump = page.locator('[data-testid="update-jump"][data-jump-kind="session"]').first()
    await jump.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${c.name}: no session jump on the Home attention row (url ${page.url()})`))
    await jump.click()
    await page.locator('[data-testid="session-back-breadcrumb"]').waitFor({ timeout: 5000 }).catch(() => fail(`${c.name}: no Back button after the Home jump (url ${page.url()})`))
    const back = await readToolbar(page)
    if (back.back !== 1) fail(`${c.name}: ${back.back} Back buttons (expected 1)`)
    else if (back.title > 0 || back.badges > 0 || back.separators > 0) fail(`${c.name}: a title, badge or separator sits beside the Back button (${JSON.stringify(back)})`)
    else if (!/Home/.test(back.leftText)) fail(`${c.name}: Back reads ${JSON.stringify(back.leftText)}, expected the origin label`)
    else log(`${c.name}: one Back button labelled with the origin, nothing beside it`)
    if (Math.abs(back.center.cx - back.cx) > 1) fail(`${c.name}: the centre moved off centre with Back shown`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, c.shot.replace('.png', '-back.png')) })
    // Back returns to the origin and clears the button for the next direct visit.
    await page.locator('[data-testid="session-back-breadcrumb"]').click()
    await page.locator('.am-home-scroll, main').first().waitFor({ timeout: 5000 })
    await page.locator('.sb-item', { hasText: 'Sessions' }).first().click()
    await page.locator(HEADER).waitFor({ timeout: 5000 })
    const after = await readToolbar(page)
    if (after.back !== 0 || after.leftText !== '') fail(`${c.name}: the left cell still reads ${JSON.stringify(after.leftText)} after returning`)
    else log(`${c.name}: Back returns to Home and the left cell is empty again on the next visit`)
    await ctx.close()
  }

  // Phone: there is no desktop toolbar at all. The header is either not mounted (the phone
  // layout unmounts it) or CSS-hidden (`display: none`); either way nothing may show, and the
  // gate must not wait on an element that is correctly absent.
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await page.goto(`${BASE}/#/s`)
  await page.locator('.oc-phone-bar').waitFor({ timeout: 15000 })
  const toolbarOnPhone = page.locator(HEADER)
  const mounted = await toolbarOnPhone.count()
  const shown = mounted === 0 ? 0 : await toolbarOnPhone.evaluateAll((els) => els.filter((el) => getComputedStyle(el).display !== 'none').length)
  if (shown !== 0) fail(`phone: the desktop toolbar is shown (${mounted} mounted, ${shown} visible; expected none)`)
  else log(`phone: no desktop toolbar (${mounted === 0 ? 'not mounted' : 'display: none'})`)
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'toolbar-phone-390x844.png') })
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
    // The swap itself must not reflow the grid. Beside the grid the Artifact pane follows the
    // focused session on an ultrawide, and opening the OpenCode peer focuses it; the seeded
    // gallery's newest artifact ("Pricing spec") is its own, so the follow column opens and
    // narrows every track by the same quarter of its width. Any other move, or an uneven one,
    // is a reflow bug.
    const sidePane = page.locator('[data-testid="artifact-side-pane"]')
    const paneW = (await sidePane.count()) ? ((await sidePane.boundingBox())?.width ?? 0) : 0
    const delta = before.widths[0] - after.widths[0]
    const uniform = [1, 2, 3].every((i) => Math.abs((before.widths[i] - after.widths[i]) - delta) < 1)
    if (!uniform || Math.abs(delta - paneW / 4) >= 2) {
      fail(`open peer swap: a column moved ${Math.max(...after.widths.map((w, i) => Math.abs(w - before.widths[i]))).toFixed(2)}px (follow column ${paneW.toFixed(0)}px, delta ${delta.toFixed(2)}px)`)
    } else {
      log(`every column held across the swap (${paneW > 0 ? `the follow column opened at ${paneW.toFixed(0)}px, each track -${delta.toFixed(2)}px` : 'no follow column, tracks unmoved'}; ${after.widths.map((w) => w.toFixed(0)).join(' / ')})`)
    }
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
