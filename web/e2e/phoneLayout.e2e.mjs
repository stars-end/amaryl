/**
 * Binding behavioural gate for the phone layout (390x844):
 *   - no slot layouts: the 1 | 2x1 | 4x1 | 2x2 presets, the split controls and the desktop
 *     pane headers are not rendered at all (not merely CSS-hidden), and one session is on
 *     screen whatever the phone profile held;
 *   - the session is full-screen: it fills the viewport, with no horizontal overflow;
 *   - the bottom tab bar stays on the session route, so the sidebar is one tap away, and
 *     tapping the Sessions tab while already on a session opens that sidebar sheet (the
 *     tab is never a no-op);
 *   - tapping the session title opens a bottom sheet of EVERY session, grouped by repo like
 *     the desktop dropdown: the open session's repo first, the other repos below it with
 *     their repo-hue dot headers; choosing a session from another repo switches to it;
 *   - that sheet dismisses the way a phone sheet must: a tap on the backdrop, a drag down
 *     that follows the pointer, and Escape each close it;
 *   - the composer placeholder stays on one line, unclipped (scrollWidth <= clientWidth and
 *     scrollHeight <= clientHeight).
 *
 * Desktop and laptop are unchanged: at 1440x900 the 2x1 pair and at 3440x1440 the 4x1 row
 * still render the toolbar, the layout presets and one session per column.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up repos and
 * leads only, no real session, path or host. The fixture serves four repos
 * (`lumen-park`, `quill-ferry`, `orchid-bay`, `sable-ridge`), each with one OpenCode lead and
 * one native agy buddy; two of them also carry a needs-you worker, which the list surfaces as
 * its own row.
 *
 *   node e2e/phoneLayout.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, seedSlots, slotsDoc } from './seedLayout.mjs'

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

const AGY = (repo) => ({ targetName: `${repo}:agy`, url: `agy-acp://${repo}%3Aagy`, kind: 'agy' })
const OC = (repo) => ({ targetName: `${repo}:oc`, url: `/session/ses_${repo.replace(/-/g, '_')}`, kind: 'opencode' })
const PHONE = { width: 390, height: 844 }
// The phone profile holds a two-slot layout: the gate must land on one session anyway.
const PAIR_DOC = slotsDoc({ visible: 2, preset: 'row', slots: [OC('lumen-park'), AGY('lumen-park')] })
const ROW_DOC = slotsDoc({ visible: 4, preset: 'row', slots: [AGY('lumen-park'), OC('lumen-park'), AGY('quill-ferry'), AGY('orchid-bay')] })

const TRIGGER = '[data-testid="session-switcher"]'
const SHEET = '[data-testid="phone-repo-sheet"]'
const ROW = '[data-testid="phone-repo-sheet-row"]'
/** The sidebar (the full Sessions sheet) on the phone: App's full-screen sheet, named Sessions.
 *  Scoped by its own class: the title's bottom sheet (SHEET) is a dialog named Sessions too. */
const SIDE_SHEET = '.am-sheet[role="dialog"][aria-label="Sessions"]'

/** The fixture's repos in sidebar (configured) order. */
const ALL_REPOS = ['lumen-park', 'quill-ferry', 'orchid-bay', 'sable-ridge']
/** The repos after the open session's: the list pins that one first, the rest keep sidebar order. */
const OTHER_REPOS = ALL_REPOS.filter((r) => r !== 'lumen-park')

/** Open the sessions sheet from the title and let its slide-in finish. Never throws: a sheet
 *  that did not open is reported by the caller, and returns false so it can skip what needs one. */
const openSheet = async (page) => {
  const opened = await page
    .locator('.oc-phone-bar ' + TRIGGER)
    .click({ timeout: 8000 })
    .then(() => page.locator(SHEET).waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))
    .catch(() => false)
  if (!opened) return false
  // Vaul slides the sheet in: measure once its transform is final.
  await page
    .waitForFunction(
      (sel) => {
        const el = document.querySelector(sel)
        return el && el.getAnimations().every((a) => a.playState === 'finished')
      },
      SHEET,
      { timeout: 5000 },
    )
    .catch(() => {})
  return true
}
const session = (page) => page.locator('.oc-phone-bar ' + TRIGGER).getAttribute('data-session')
const sheetFacts = (page) =>
  page.locator(SHEET).evaluate((el) => ({
    title: (el.querySelector('[data-testid="phone-repo-sheet-title"]')?.textContent || '').trim(),
    description: (el.querySelector('[data-slot="drawer-description"]')?.textContent || '').trim(),
    listLabel: el.querySelector('[role="listbox"]')?.getAttribute('aria-label') ?? null,
    // The repo groups in document order, each with its hue and its rows' keys.
    groups: [...el.querySelectorAll('[data-testid="phone-repo-sheet-group"]')].map((g) => ({
      repo: g.getAttribute('data-repo'),
      hue: g.style.getPropertyValue('--repo-h').trim(),
      header: (g.querySelector('[data-testid="phone-repo-sheet-group-name"]')?.textContent || '').trim(),
      hasDot: Boolean(g.querySelector('.am-switcher__dot')),
      rows: [...g.querySelectorAll('[role="option"]')].map((r) => r.getAttribute('data-key')),
    })),
    marked: [...el.querySelectorAll('[role="option"][aria-selected="true"]')].map((r) => r.getAttribute('data-key')),
  }))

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
 * Open Sessions on the phone with a seeded phone profile. The seed is the old flat key with a
 * two-slot layout and no profiles document, written before any app code runs. Readiness is only
 * "the app is up on the session route with slot 0's session on screen": how many slots it then
 * shows is the first gate's assertion, so the spec reports each behaviour's own failure.
 */
async function openPhone(page, doc = PAIR_DOC) {
  await seedSlots(page, doc)
  await page.goto(`${BASE}/#/s`)
  await page.locator('.oc-phone-bar').waitFor({ timeout: 15000 })
  // Slot 0's session is on screen (the phone shows slot 0 before and after the fix).
  await page.waitForFunction(
    (name) => document.querySelector('.oc-phone-bar [data-testid="session-switcher"]')?.getAttribute('data-session') === name,
    doc.slots[0].targetName,
    { timeout: 15000 },
  )
  await page.locator('textarea[data-composer]').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(400)
}

const shownCount = (page, sel) =>
  page.locator(sel).evaluateAll((els) => els.filter((el) => el.getClientRects().length > 0).length)
const noHorizontalOverflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

/** Every slot-layout control that must not exist in the phone DOM. */
const SLOT_CONTROLS = [
  '[data-testid="layout-1"]',
  '[data-testid="layout-2x1"]',
  '[data-testid="layout-4x1"]',
  '[data-testid="layout-2x2"]',
  '[data-testid="layout-switcher"]',
  '[data-testid="pane-menu"]',
  'header[aria-label="Session"]',
  '[data-testid="quad-grid"]',
  '[data-testid="layout-4x1-disabled-wrapper"]',
]

/** The composer placeholder: single line, neither horizontally nor vertically clipped. */
async function placeholderFacts(page) {
  const ta = page.locator('textarea[data-composer]:visible').first()
  await ta.waitFor({ state: 'visible', timeout: 8000 })
  return ta.evaluate((el) => ({
    text: el.placeholder,
    clientWidth: el.clientWidth,
    scrollWidth: el.scrollWidth,
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
    lineHeight: parseFloat(getComputedStyle(el).lineHeight),
    paddingY: parseFloat(getComputedStyle(el).paddingTop) + parseFloat(getComputedStyle(el).paddingBottom),
    whiteSpace: getComputedStyle(el).whiteSpace,
    overflowWrap: getComputedStyle(el).overflowWrap,
  }))
}

// ---- 1. Phone: no slot layouts, one session on screen ----
{
  const { ctx, page } = await newPage(PHONE)
  await openPhone(page)
  const dom = await page.evaluate((sels) => {
    const count = (sel) => document.querySelectorAll(sel).length
    const vis = (sel) => [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length > 0).length
    const session = document.querySelector('.oc-session')
    const panes = [...document.querySelectorAll('[data-pane-slot]')]
    return {
      present: Object.fromEntries(sels.map((s) => [s, count(s)])),
      onScreen: panes.filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0).length,
      paneCount: panes.length,
      slots: session?.getAttribute('data-slots'),
      quad: session?.getAttribute('data-quad'),
      maximized: session?.getAttribute('data-maximized'),
      resizeHandles: vis('[data-panel-resize-handle-id]'),
      toolbarVisible: vis('header[aria-label="Session"]'),
    }
  }, SLOT_CONTROLS)
  const present = Object.entries(dom.present).filter(([, n]) => n > 0).map(([s, n]) => `${s} x${n}`)
  if (present.length) fail(`phone: slot layout controls are in the DOM: ${present.join(', ')}`)
  else log('phone: no layout presets, split controls or desktop headers in the DOM')
  if (dom.onScreen !== 1) fail(`phone: ${dom.onScreen} sessions on screen, expected exactly one`)
  else log('phone: exactly one session on screen')
  if (dom.paneCount !== 1) fail(`phone: ${dom.paneCount} pane frames mounted, expected one`)
  if (dom.slots !== '1') fail(`phone: data-slots=${dom.slots} from a two-slot profile, expected 1`)
  if (dom.quad) fail(`phone: a four-slot grid is active (${dom.quad})`)
  if (dom.maximized) fail(`phone: a maximize override is active (${dom.maximized})`)
  if (dom.resizeHandles) fail(`phone: ${dom.resizeHandles} split resize handles are visible`)
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-layout-session-fullscreen-390x844.png') })
  // A four-slot phone profile lands on one session too.
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.waitForTimeout(900)
  await page.setViewportSize(PHONE)
  await page.waitForTimeout(900)
  const again = await page.locator('.oc-session').evaluate((el) => ({ slots: el.getAttribute('data-slots'), quad: el.getAttribute('data-quad') }))
  if (again.slots !== '1' || again.quad) fail(`phone: after a tier round trip data-slots=${again.slots} quad=${again.quad}`)
  await ctx.close()
}

// ---- 2. Phone: the session is full-screen and nothing overflows ----
{
  const { ctx, page } = await newPage(PHONE)
  await openPhone(page)
  const box = await page.evaluate(() => {
    const r = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const b = el.getBoundingClientRect()
      return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom }
    }
    return { session: r('.oc-session'), bar: r('.oc-phone-bar'), tabbar: r('.am-tabbar'), main: r('.am-main'), canvas: r('.am-canvas'), vw: innerWidth, vh: innerHeight }
  })
  // Full-screen: the session spans the whole main column, from its top to the bottom tab bar.
  const s = box.session
  const m = box.main
  const bottom = box.tabbar ? box.tabbar.y : box.vh
  // The session spans the main column edge to edge; its top is the canvas's (an app status
  // banner may sit above it) and its bottom is the tab bar's.
  if (!s || !m || Math.abs(s.x) > 1 || Math.abs(s.y - box.canvas.y) > 1 || Math.abs(s.w - box.vw) > 1 || Math.abs(s.right - box.vw) > 1) {
    fail(`phone: the session is not full-width (${JSON.stringify(s)} of ${box.vw}x${box.vh})`)
  } else if (Math.abs(s.bottom - bottom) > 1) {
    fail(`phone: the session does not reach the tab bar (${JSON.stringify(s)}, tab bar top ${bottom})`)
  } else if (box.tabbar && Math.abs(box.tabbar.bottom - box.vh) > 1) {
    fail(`phone: the tab bar does not reach the bottom edge (${JSON.stringify(box.tabbar)})`)
  } else log(`phone: the session fills the screen above the tab bar (${s.w | 0}x${s.h | 0} at ${s.x | 0},${s.y | 0})`)
  if (box.bar && box.bar.x < -1) fail(`phone: the session bar leaves the viewport (${JSON.stringify(box.bar)})`)
  if (!(await noHorizontalOverflow(page))) fail('phone: horizontal overflow on the session route')
  else log('phone: no horizontal overflow on the session route')
  await ctx.close()
}

// ---- 3. Phone: the sidebar stays one tab away on the session route ----
{
  const { ctx, page } = await newPage(PHONE)
  await openPhone(page)
  const tabbar = page.locator('nav[aria-label="Primary"]')
  if ((await tabbar.count()) === 0) fail('phone: the bottom tab bar is missing on the session route')
  else {
    const b = await tabbar.boundingBox()
    if (!b || Math.abs(b.y + b.height - PHONE.height) > 1 || Math.abs(b.x) > 1 || Math.abs(b.width - PHONE.width) > 1) {
      fail(`phone: the tab bar is not docked across the bottom edge (${JSON.stringify(b)})`)
    } else log('phone: the tab bar is docked across the bottom edge of the session')
    const sessions = tabbar.locator('button', { hasText: 'Sessions' })
    if ((await sessions.getAttribute('aria-current')) !== 'page') fail('phone: the Sessions tab is not marked current on the session route')
    else log('phone: the Sessions tab is marked current')
    // The composer still sits above the tab bar, not underneath it.
    const composer = await page.locator('textarea[data-composer]:visible').first().boundingBox()
    if (composer && b && composer.y + composer.height > b.y + 1) fail(`phone: the composer (bottom ${composer.y + composer.height | 0}) is under the tab bar (top ${b.y | 0})`)
    else log('phone: the composer sits above the tab bar')
    // One tap on Home leaves the session; one tap on Sessions returns to it, same session.
    await tabbar.locator('button', { hasText: 'Home' }).click()
    await page.waitForFunction(() => document.querySelector('.am-app')?.getAttribute('data-route') !== 'session', null, { timeout: 5000 })
    await tabbar.locator('button', { hasText: 'Sessions' }).click()
    await page.waitForFunction(() => document.querySelector('.am-app')?.getAttribute('data-route') === 'session', null, { timeout: 5000 })
    const name = await page.locator(`${TRIGGER}:visible`).first().getAttribute('data-session')
    if (name !== 'lumen-park:oc') fail(`phone: returning through the tab bar landed on ${JSON.stringify(name)}, expected the open session`)
    else log('phone: Home and back through the tab bar returns to the open session')
    // Already on a session: the Sessions tab is not a no-op, it opens the full Sessions sheet
    // (the sidebar) over the session, which stays on screen underneath.
    await tabbar.locator('button', { hasText: 'Sessions' }).click()
    const sideSheet = page.locator(SIDE_SHEET)
    const sideOpened = await sideSheet.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
    if (!sideOpened) fail('phone: tapping the Sessions tab while on a session did not open the Sessions sheet')
    else {
      const side = await sideSheet.evaluate((el) => {
        const b = el.getBoundingClientRect()
        return { x: b.x, y: b.y, w: b.width, h: b.height, vw: innerWidth, vh: innerHeight, sidebar: Boolean(el.querySelector('.am-sidebar')) }
      })
      if (Math.abs(side.x) > 1 || Math.abs(side.y) > 1 || Math.abs(side.w - side.vw) > 1) fail(`phone: the Sessions sheet does not cover the screen (${JSON.stringify(side)})`)
      else if (!side.sidebar) fail('phone: the Sessions sheet is not the sidebar')
      else log(`phone: the Sessions tab opens the full Sessions sheet over the session (${side.w | 0}x${side.h | 0})`)
      if ((await page.locator('.am-app').getAttribute('data-route')) !== 'session') fail('phone: opening the Sessions sheet left the session route')
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-layout-sessions-tab-sheet-390x844.png') })
      // It closes the way the phone sheets do (Escape; the sidebar's own Close button) and leaves the session on screen.
      await page.keyboard.press('Escape').catch(() => {})
      const byEscape = await sideSheet.waitFor({ state: 'detached', timeout: 2500 }).then(() => true, () => false)
      if (!byEscape) {
        // The sidebar sheet has a Close button; a tap on it is its own dismissal.
        const close = sideSheet.locator('button[aria-label="Close"]')
        if ((await close.count()) > 0) await close.first().click({ timeout: 2500 }).catch(() => {})
      }
      const gone = await sideSheet.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false)
      if (!gone) fail('phone: the Sessions sheet opened from the tab stays open after Escape / Close')
      else log(`phone: the Sessions sheet opened from the tab closes (${byEscape ? 'Escape' : 'its Close button'})`)
      if ((await session(page)) !== 'lumen-park:oc') fail(`phone: opening the Sessions sheet from the tab changed the session to ${await session(page)}`)
      else log('phone: the Sessions tab left the open session on screen')
      if (!(await noHorizontalOverflow(page))) fail('phone: horizontal overflow after closing the Sessions sheet')
    }
    // From another route the tab still navigates to the session (it never opens the sheet over Home).
    await tabbar.locator('button', { hasText: 'Home' }).click()
    await page.waitForFunction(() => document.querySelector('.am-app')?.getAttribute('data-route') !== 'session', null, { timeout: 5000 })
    await tabbar.locator('button', { hasText: 'Sessions' }).click()
    await page.waitForFunction(() => document.querySelector('.am-app')?.getAttribute('data-route') === 'session', null, { timeout: 5000 })
    if ((await sideSheet.count()) !== 0) fail('phone: the Sessions tab left the Sessions sheet open after navigating from Home')
    else log('phone: from Home the Sessions tab still navigates to the session')
  }
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-layout-tabbar-390x844.png') })
  await ctx.close()
}

// ---- 4. Phone: tapping the title opens the sessions sheet: every repo, the open one first; a pick switches ----
{
  const { ctx, page } = await newPage(PHONE)
  await openPhone(page)
  if ((await page.locator(SHEET).count()) !== 0) fail('phone: the sessions sheet is rendered before the title is tapped')
  const openedFirst = await openSheet(page)
  const sheet = page.locator(SHEET)
  if (!openedFirst) fail('phone: tapping the session title did not open the sessions sheet')
  if (openedFirst) {
    // A bottom sheet: pinned to the bottom edge, not a menu under the trigger, and never
    // over the title bar.
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel)
        return el && Math.abs(el.getBoundingClientRect().bottom - innerHeight) < 1
      },
      SHEET,
      { timeout: 5000 },
    ).catch(() => {})
    const b = await sheet.boundingBox()
    if (!b || Math.abs(b.y + b.height - PHONE.height) > 1 || b.x < -1 || b.right > PHONE.width + 1) {
      fail(`phone: the sessions sheet is not a bottom sheet (${JSON.stringify(b)})`)
    } else log(`phone: the sessions sheet is docked to the bottom edge (${b.width | 0}x${b.height | 0})`)
    // Tall enough to read as the full list (at least 65% of the screen), still leaving the title bar visible.
    if (b && b.height < PHONE.height * 0.65 - 1) fail(`phone: the sessions sheet is too short to list every repo (${b.height | 0}px of ${PHONE.height})`)
    if (b && b.y < PHONE.height * 0.15) fail(`phone: the sessions sheet covers the session title bar (top ${b.y | 0})`)
    if (!(await noHorizontalOverflow(page))) fail('phone: horizontal overflow with the sessions sheet open')
    await page.locator(ROW).first().waitFor({ timeout: 5000 }).catch(() => {})
    const facts = await sheetFacts(page)
    // Grouped by repo, the open session's repo first, the rest in sidebar order.
    const gotRepos = facts.groups.map((g) => g.repo)
    const wantRepos = ['lumen-park', ...OTHER_REPOS]
    if (JSON.stringify(gotRepos) !== JSON.stringify(wantRepos)) fail(`phone: the sheet's repo groups are ${JSON.stringify(gotRepos)}, expected the open repo first then ${JSON.stringify(OTHER_REPOS)}`)
    else log(`phone: the sheet groups ${gotRepos.length} repos, the open session's first (${gotRepos.join(' | ')})`)
    // Every group has its own hue dot and names the repo (the rows do not repeat it).
    const nameless = facts.groups.filter((g) => !g.hasDot || g.header !== g.repo)
    if (nameless.length) fail(`phone: repo groups without a hue dot header naming the repo: ${JSON.stringify(nameless)}`)
    // Each repo wears its own hue (the sidebar palette by position: no two groups share one).
    const hues = facts.groups.map((g) => g.hue)
    if (facts.groups.length === 0) fail('phone: the sheet has no repo group headers at all')
    else if (nameless.length) fail(`phone: repo groups without a hue dot header naming the repo: ${JSON.stringify(nameless)}`)
    // Each repo wears its own hue (the sidebar palette by position: no two groups share one).
    else if (hues.some((h) => !h) || new Set(hues).size !== hues.length) fail(`phone: repo group hues ${JSON.stringify(hues)} are not one distinct hue per repo`)
    else log(`phone: every repo group has its own hue dot header (${hues.join(', ')})`)
    // The rows: every session the fixture serves, each under its repo, in the order the desktop list uses.
    const lumen = facts.groups[0]?.rows ?? []
    if (JSON.stringify(lumen) !== JSON.stringify(['lumen-park:agy', 'lumen-park:oc'])) fail(`phone: the open repo lists ${JSON.stringify(lumen)}, expected its two sessions`)
    else log('phone: the open repo\'s sessions are listed first')
    const wantRows = {
      'quill-ferry': ['quill-ferry:agy', 'quill-ferry:oc', 'worker:w_qf_3'],
      'orchid-bay': ['orchid-bay:agy', 'orchid-bay:oc'],
      'sable-ridge': ['sable-ridge:agy', 'sable-ridge:oc', 'worker:w_sr_1'],
    }
    const wrongRows = Object.entries(wantRows).filter(([repo, want]) => {
      const got = facts.groups.find((g) => g.repo === repo)?.rows
      return JSON.stringify(got) !== JSON.stringify(want)
    })
    if (wrongRows.length) {
      for (const [repo, want] of wrongRows) fail(`phone: ${repo} lists ${JSON.stringify(facts.groups.find((g) => g.repo === repo)?.rows)}, expected ${JSON.stringify(want)}`)
    } else log('phone: the other repos\' sessions are listed below the open repo (needs-you workers included)')
    // The header names the sheet a sessions switcher (not one repo).
    if (facts.title !== 'Sessions') fail(`phone: the sheet title is ${JSON.stringify(facts.title)}, expected "Sessions"`)
    if (facts.description !== 'Switch session') fail(`phone: the sheet description is ${JSON.stringify(facts.description)}, expected "Switch session"`)
    if (facts.listLabel !== 'Sessions') fail(`phone: the list aria-label is ${JSON.stringify(facts.listLabel)}, expected "Sessions"`)
    if (facts.title === 'Sessions' && facts.description === 'Switch session' && facts.listLabel === 'Sessions') log('phone: the sheet is headed "Sessions" and describes itself as "Switch session"')
    // The open session is marked, exactly once, in its repo's group.
    if (JSON.stringify(facts.marked) !== JSON.stringify(['lumen-park:oc'])) fail(`phone: the sheet marks ${JSON.stringify(facts.marked)}, expected only the open session`)
    else log('phone: the sheet marks the open session')
    // The list body is the scroll container and nothing is cut off: every row is whole inside it
    // (it scrolls once a board has more sessions than fit), and the last row keeps clear of the
    // screen's bottom edge so it never sits under a home indicator.
    const scroll = await page.locator(`${SHEET} [role="listbox"]`).evaluate((el) => {
      const l = el.getBoundingClientRect()
      const rows = [...el.querySelectorAll('[role="option"]')].map((r) => r.getBoundingClientRect())
      return {
        client: el.clientHeight,
        scroll: el.scrollHeight,
        overflowY: getComputedStyle(el).overflowY,
        clipped: rows.filter((r) => r.bottom > l.bottom + 0.5 || r.top < l.top - 0.5).length,
        lastRowToEdge: innerHeight - (rows.at(-1)?.bottom ?? innerHeight),
        rowRight: Math.max(...rows.map((r) => r.right)),
        rowLeft: Math.min(...rows.map((r) => r.left)),
      }
    })
    if (!/auto|scroll/.test(scroll.overflowY)) fail(`phone: the sheet's list does not scroll (overflow-y ${scroll.overflowY})`)
    if (scroll.scroll < scroll.client) fail(`phone: the list is shorter than its window (${scroll.scroll} < ${scroll.client}): the sheet is padded out, not filled with rows`)
    if (scroll.clipped > 0) fail(`phone: ${scroll.clipped} row(s) are cut off by the list body before it can scroll`)
    if (scroll.lastRowToEdge < 8) fail(`phone: the last row sits ${scroll.lastRowToEdge | 0}px from the screen's bottom edge (under a home indicator)`)
    if (scroll.rowRight > PHONE.width || scroll.rowLeft < 0) fail(`phone: a row leaves the viewport (${scroll.rowLeft | 0}..${scroll.rowRight | 0} of ${PHONE.width})`)
    else log(`phone: the list scrolls inside the sheet (${scroll.client}px window, ${scroll.lastRowToEdge | 0}px under the last row), nothing cut off`)
    // A short screen (landscape-ish) cannot fit every row: the body then really scrolls, the sheet
    // shrinks to stay under the title bar, and the last row is still reachable in one scroll.
    await page.setViewportSize({ width: PHONE.width, height: 420 })
    await page.waitForTimeout(500)
    const short = await page.locator(`${SHEET} [role="listbox"]`).evaluate(async (el) => {
      const before = el.scrollTop
      el.scrollTop = el.scrollHeight
      // `scroll-smooth` animates: wait for the scroll to settle at the end.
      await new Promise((done) => {
        const tick = () => (el.scrollTop + el.clientHeight >= el.scrollHeight - 1 ? done() : requestAnimationFrame(tick))
        tick()
      })
      const l = el.getBoundingClientRect()
      const last = el.querySelectorAll('[role="option"]')
      const lastBox = last[last.length - 1].getBoundingClientRect()
      const sheet = el.closest('[data-testid="phone-repo-sheet"]').getBoundingClientRect()
      const trigger = document.querySelector('.oc-phone-bar [data-testid="session-switcher"]').getBoundingClientRect()
      return { before, after: el.scrollTop, client: el.clientHeight, scroll: el.scrollHeight, lastRowInside: lastBox.bottom <= l.bottom + 0.5 && lastBox.top >= l.top - 0.5, sheetTop: sheet.top, triggerBottom: trigger.bottom }
    })
    if (short.after <= short.before) fail(`phone: on a short screen the list does not scroll (${short.before} -> ${short.after}, ${short.scroll}px of rows in ${short.client}px)`)
    if (!short.lastRowInside) fail('phone: on a short screen the last row cannot be scrolled fully into view')
    if (short.sheetTop < short.triggerBottom - 1) fail(`phone: on a short screen the sheet covers the title bar (sheet top ${short.sheetTop | 0}, title bar bottom ${short.triggerBottom | 0})`)
    if (short.after > short.before && short.lastRowInside && short.sheetTop >= short.triggerBottom - 1) log(`phone: on a short screen the list scrolls to its last row and the sheet stays under the title bar (${short.client}px window, ${short.scroll}px of rows)`)
    await page.setViewportSize(PHONE)
    await page.waitForTimeout(500)
    // This is the phone's own sheet, never the desktop dropdown.
    if ((await page.locator('[data-testid="session-switcher-list"]').count()) !== 0) fail('phone: the title opened the all-sessions dropdown, not the phone sheet')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-layout-sessions-sheet-390x844.png') })
    // Pick a session of ANOTHER repo: the sheet closes and the phone slot switches to it.
    const pick = sheet.locator(`${ROW}[data-key="quill-ferry:agy"]`)
    await pick.scrollIntoViewIfNeeded().catch(() => {})
    // The scrolled shot is only a different frame when the list really overflows its window.
    if (SHOTS && scroll.scroll > scroll.client + 1) await page.screenshot({ path: path.join(SHOTS, 'phone-layout-sessions-sheet-scrolled-390x844.png') })
    await pick.click({ timeout: 5000 }).catch((e) => fail(`phone: picking another repo's session failed: ${e.message.split('\n').slice(0, 2).join(' ')}`))
    const closedAfterPick = await sheet.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false)
    if (!closedAfterPick) fail('phone: the sessions sheet stayed open after a pick')
    await page.waitForFunction(() => document.querySelector('.oc-phone-bar [data-testid="session-switcher"]')?.getAttribute('data-session') === 'quill-ferry:agy', null, { timeout: 8000 }).catch(() => {})
    const after = await session(page)
    if (after !== 'quill-ferry:agy') fail(`phone: picking another repo's session left the title on ${JSON.stringify(after)}`)
    else log('phone: picking a session from another repo switched to it')
    const agy = await page.locator('[data-testid="agy-native-pane"]:visible, .agy-feed:visible').first().isVisible().catch(() => false)
    if (!agy) fail('phone: the picked agy session is not on screen after the pick')
    const live = await page.evaluate(() => JSON.parse(window.localStorage.getItem('amaryl.cockpit.profiles.v1') || 'null')?.profiles?.phone)
    if (live?.visible !== 1 || live?.slots?.[0]?.targetName !== 'quill-ferry:agy') fail(`phone: the phone profile is ${JSON.stringify(live?.visible)} / ${live?.slots?.[0]?.targetName}`)
    // The title now names `<repo> / <title>` and its repo's hue; the repo prefix stays shrink-0/visible.
    const trig = await page.locator('.oc-phone-bar ' + TRIGGER).evaluate((el) => {
      const label = el.querySelector('[data-testid="switcher-label"]')
      const prefix = el.querySelector('[data-testid="switcher-repo"]')
      const title = el.querySelector('[data-testid="switcher-title"]')
      const t = el.getBoundingClientRect()
      const p = prefix?.getBoundingClientRect()
      return {
        repo: el.getAttribute('data-repo'),
        label: (label?.textContent || '').replace(/\s+/g, ' ').trim(),
        prefix: (prefix?.textContent || '').trim(),
        title: (title?.textContent || '').trim(),
        prefixShrink: prefix ? getComputedStyle(prefix).flexShrink : '',
        prefixInside: Boolean(p) && p.x >= t.x - 0.5 && p.right <= t.right + 0.5 && p.x >= -0.5 && p.right <= innerWidth + 0.5,
      }
    })
    if (trig.repo !== 'quill-ferry') fail(`phone: the title names repo ${JSON.stringify(trig.repo)} after the pick, expected quill-ferry`)
    if (trig.label !== 'quill-ferry / buddy' || trig.prefix !== 'quill-ferry /' || trig.title !== 'buddy') fail(`phone: the title is ${JSON.stringify(trig.label)} (${JSON.stringify(trig.prefix)} + ${JSON.stringify(trig.title)}), expected "quill-ferry / buddy"`)
    else if (trig.prefixShrink !== '0' || !trig.prefixInside) fail(`phone: the repo prefix is not shrink-0/inside the trigger (${JSON.stringify(trig)})`)
    else log(`phone: the title reads ${JSON.stringify(trig.label)} with its shrink-0 repo prefix inside the trigger`)
    // Reopened, the sheet now pins the NEW session's repo first and marks the new session. Only
    // reached when the pick closed the sheet (a sheet still open blocks its own title).
    if (!closedAfterPick) fail('phone: skipped the reopen check: the sheet never closed after the pick')
    else {
      const reopenedOk = await openSheet(page)
      if (!reopenedOk) fail('phone: the title did not reopen the sheet after the pick')
      else {
        const reopened = await sheetFacts(page)
        const reRepos = reopened.groups.map((g) => g.repo)
        if (JSON.stringify(reRepos) !== JSON.stringify(['quill-ferry', ...ALL_REPOS.filter((r) => r !== 'quill-ferry')])) fail(`phone: reopened, the sheet groups ${JSON.stringify(reRepos)}, expected the new repo first`)
        else log('phone: reopened, the sheet pins the new session\'s repo first')
        if (JSON.stringify(reopened.marked) !== JSON.stringify(['quill-ferry:agy'])) fail(`phone: reopened, the sheet marks ${JSON.stringify(reopened.marked)}`)
        else log('phone: reopened, the sheet marks the new session')
        // Escape closes without a pick.
        await page.keyboard.press('Escape')
        await sheet.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail('phone: Escape did not close the sessions sheet'))
      }
      if ((await session(page)) !== 'quill-ferry:agy') fail('phone: closing the sheet changed the session')
      if (!(await noHorizontalOverflow(page))) fail('phone: horizontal overflow after switching to another repo')
    }
  }
  // A failed pick may leave the sheet up: close it so the next section starts from a closed one.
  if ((await page.locator(SHEET).count()) > 0) {
    await page.keyboard.press('Escape')
    await page.locator(SHEET).waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
  }
  await ctx.close()
}

// ---- 5. Phone: the sessions sheet dismisses on a backdrop tap and on a drag down ----
{
  const { ctx, page } = await newPage(PHONE)
  await openPhone(page)
  const sheet = page.locator(SHEET)
  const open = async () => {
    // The slide-in has finished once openSheet resolves (vaul ignores a press inside its open animation).
    const ok = await openSheet(page)
    if (!ok) fail('phone: the title did not open the sessions sheet')
    return ok
  }
  /** A gesture that should have closed the sheet; a sheet that survived is a failure, and is
   *  then closed with Escape so the next gesture starts from the same closed state. */
  const dismissed = async (what) => {
    const gone = await sheet.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false)
    if (!gone) {
      fail(`phone: ${what} did not close the sessions sheet`)
      await page.keyboard.press('Escape')
      await sheet.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
    } else log(`phone: ${what} closes the sessions sheet`)
    return gone
  }

  // A tap above the sheet lands on the dimmed session, not on the sheet: that is the dismiss gesture.
  await open()
  await page.mouse.click(PHONE.width / 2, PHONE.height * 0.1)
  await dismissed('a tap on the backdrop')
  if ((await session(page)) !== 'lumen-park:oc') fail(`phone: the backdrop tap changed the session to ${await session(page)}`)

  // A drag down from the sheet's grab handle follows the pointer, then lets go and dismisses.
  await open()
  const start = await sheet.boundingBox()
  if (!start) fail('phone: the sessions sheet has no box to drag')
  else {
    const x = start.x + start.width / 2
    const y = start.y + Math.min(14, start.height / 4)
    await page.mouse.move(x, y)
    await page.mouse.down()
    // Past vaul's drag threshold and well down the screen, in steps so each pointermove is a real event.
    const dragTo = y + PHONE.height * 0.4
    await page.mouse.move(x, y + 20, { steps: 4 })
    await page.mouse.move(x, dragTo, { steps: 10 })
    const mid = await sheet.boundingBox()
    if (!mid) fail('phone: the sessions sheet unmounted while it was still being dragged')
    else if (mid.y < start.y + (dragTo - y) * 0.5) {
      fail(`phone: dragging the sessions sheet down does not move it (top ${start.y | 0} -> ${mid.y | 0}, pointer moved ${(dragTo - y) | 0}px)`)
    } else log(`phone: the sessions sheet follows a drag down (top ${start.y | 0} -> ${mid.y | 0})`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-layout-sessions-sheet-drag-390x844.png') })
    await page.mouse.up()
    await dismissed('a drag down')
    // The slide-out takes half a second; capture the session once the overlay has gone too.
    if (SHOTS) {
      await page.waitForTimeout(700)
      await page.screenshot({ path: path.join(SHOTS, 'phone-layout-sessions-sheet-dismissed-390x844.png') })
    }
  }
  if ((await session(page)) !== 'lumen-park:oc') fail(`phone: the drag dismissal changed the session to ${await session(page)}`)
  else log('phone: dismissing the sheet leaves the open session on screen')
  // Dismissing by drag leaves no stuck pointer or drag state behind: the title opens it again.
  await open()
  if ((await sheet.count()) !== 1) fail('phone: the sessions sheet does not reopen after a drag dismissal')
  await page.keyboard.press('Escape')
  await sheet.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail('phone: Escape did not close the reopened sheet'))
  await ctx.close()
}

// ---- 6. Phone: the composer placeholder is one line and unclipped ----
{
  const { ctx, page } = await newPage(PHONE)
  await openPhone(page)
  const f = await placeholderFacts(page)
  if (f.scrollWidth > f.clientWidth + 1) fail(`phone: placeholder is clipped horizontally (${f.scrollWidth} > ${f.clientWidth}): ${JSON.stringify(f.text)}`)
  else log(`phone: placeholder scrollWidth ${f.scrollWidth} <= clientWidth ${f.clientWidth}`)
  // One line: the text needs no more height than the box gives, and the box holds exactly one line of text.
  const lines = (f.clientHeight - f.paddingY) / f.lineHeight
  if (f.scrollHeight > f.clientHeight + 1) fail(`phone: placeholder wraps and is clipped (${f.scrollHeight} > ${f.clientHeight}): ${JSON.stringify(f.text)}`)
  else if (Math.abs(lines - 1) > 0.15) fail(`phone: the composer box holds ${lines.toFixed(2)} lines at rest (expected one)`)
  else log(`phone: placeholder stays on one line, unclipped (${f.clientHeight}px box, one ${f.lineHeight}px line)`)
  if (/\n/.test(f.text)) fail('phone: the placeholder carries a line break')
  if (SHOTS) await page.locator('textarea[data-composer]:visible').first().scrollIntoViewIfNeeded().catch(() => {})
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-layout-composer-390x844.png') })
  // Typing still grows the composer to several lines: the one-line rule is the placeholder's only.
  const ta = page.locator('textarea[data-composer]:visible').first()
  const before = (await ta.boundingBox()).height
  await ta.fill('one\n two\n three\n four')
  await page.waitForTimeout(200)
  const grown = await page.locator('textarea[data-composer]:visible').first().boundingBox()
  if (!grown || grown.height <= before + f.lineHeight) fail(`phone: the composer no longer grows with typed text (${before} -> ${grown?.height})`)
  else log(`phone: typed text still grows the composer (${before | 0} -> ${grown.height | 0})`)
  // The agy buddy's composer too (picked through the sessions sheet: the open repo's rows sit first).
  await openSheet(page)
  const buddy = page.locator(SHEET).locator(`${ROW}[data-key="lumen-park:agy"]`)
  if ((await buddy.count()) === 0) fail('phone: the sheet does not offer the open repo\'s agy buddy')
  else {
    await buddy.scrollIntoViewIfNeeded().catch(() => {})
    await buddy.click()
    await page.waitForFunction(() => document.querySelector('.oc-phone-bar [data-testid="session-switcher"]')?.getAttribute('data-session') === 'lumen-park:agy', null, { timeout: 8000 }).catch(() => {})
    await page.waitForTimeout(500)
    const g = await placeholderFacts(page)
    if (g.scrollWidth > g.clientWidth + 1 || g.scrollHeight > g.clientHeight + 1) fail(`phone: the agy composer placeholder is clipped (${JSON.stringify(g)})`)
    else log(`phone: the agy composer placeholder is one line too (${JSON.stringify(g.text)})`)
  }
  await ctx.close()
}

// ---- 7. Desktop unchanged: 1440x900 2x1 and 3440x1440 4x1 keep the toolbar and presets ----
for (const [width, height, doc, columns, tag] of [
  [1440, 900, PAIR_DOC, 2, '1440x900'],
  [3440, 1440, ROW_DOC, 4, '3440x1440'],
]) {
  const { ctx, page } = await newPage({ width, height })
  await openSeededSessions(page, `${BASE}/#/s`, doc, { headerSelector: 'header[aria-label="Session"]' })
  await page.waitForTimeout(500)
  const d = await page.evaluate(() => {
    const vis = (sel) => [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length > 0).length
    const session = document.querySelector('.oc-session')
    return {
      toolbar: vis('header[aria-label="Session"]'),
      presets: ['layout-1', 'layout-2x1', 'layout-4x1', 'layout-2x2'].map((t) => vis(`[data-testid="${t}"]`)).reduce((a, b) => a + b, 0),
      headers: vis('.am-pane-hd'),
      panes: [...document.querySelectorAll('[data-pane-slot]')].filter((el) => el.getBoundingClientRect().width > 0).length,
      slots: session?.getAttribute('data-slots'),
      quad: session?.getAttribute('data-quad-arrangement'),
      tabbar: vis('nav[aria-label="Primary"]'),
      phoneBar: vis('.oc-phone-bar'),
      sheet: vis('[data-testid="phone-repo-sheet"]'),
      overflow: document.documentElement.scrollWidth > innerWidth + 1,
    }
  })
  const want = { toolbar: 1, presets: 4, headers: columns, panes: columns, slots: String(columns), tabbar: 0, phoneBar: 0, sheet: 0, overflow: false }
  const bad = Object.entries(want).filter(([k, v]) => d[k] !== v).map(([k, v]) => `${k}=${d[k]} (expected ${v})`)
  if (bad.length) fail(`${tag}: desktop changed: ${bad.join(', ')}`)
  else log(`${tag}: toolbar, four presets, ${columns} column headers and ${columns} sessions, no phone chrome`)
  if (width >= 1800 && d.quad !== 'row') fail(`${tag}: the 4x1 row is not active (arrangement ${d.quad})`)
  const ph = await page.evaluate(() => {
    const el = document.querySelector('textarea[data-composer]')
    return el ? { text: el.placeholder, cw: el.clientWidth, sw: el.scrollWidth, ch: el.clientHeight, sh: el.scrollHeight } : null
  })
  if (ph && (ph.sw > ph.cw + 1 || ph.sh > ph.ch + 1)) fail(`${tag}: the desktop placeholder is clipped (${JSON.stringify(ph)})`)
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `phone-layout-desktop-${columns === 2 ? '2x1' : '4x1'}-${tag}.png`) })
  await ctx.close()
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nphone layout e2e: all gates passed')
