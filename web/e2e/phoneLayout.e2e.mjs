/**
 * Binding behavioural gate for the phone layout (390x844):
 *   - no slot layouts: the 1 | 2x1 | 4x1 | 2x2 presets, the split controls and the desktop
 *     pane headers are not rendered at all (not merely CSS-hidden), and one session is on
 *     screen whatever the phone profile held;
 *   - the session is full-screen: it fills the viewport, with no horizontal overflow;
 *   - the bottom tab bar stays on the session route, so the sidebar is one tap away;
 *   - tapping the session title opens a bottom sheet of the sibling sessions in the same
 *     repo; choosing one switches to it;
 *   - that sheet dismisses the way a phone sheet must: a tap on the backdrop closes it, and a
 *     drag down follows the pointer and closes it when let go;
 *   - the composer placeholder stays on one line, unclipped (scrollWidth <= clientWidth and
 *     scrollHeight <= clientHeight).
 *
 * Desktop and laptop are unchanged: at 1440x900 the 2x1 pair and at 3440x1440 the 4x1 row
 * still render the toolbar, the layout presets and one session per column.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up repos and
 * leads only, no real session, path or host.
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
  }
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-layout-tabbar-390x844.png') })
  await ctx.close()
}

// ---- 4. Phone: tapping the title opens the repo's sibling sheet; a pick switches ----
{
  const { ctx, page } = await newPage(PHONE)
  await openPhone(page)
  if ((await page.locator(SHEET).count()) !== 0) fail('phone: the sibling sheet is rendered before the title is tapped')
  const trigger = page.locator('.oc-phone-bar ' + TRIGGER)
  await trigger.click()
  const sheet = page.locator(SHEET)
  await sheet.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('phone: tapping the session title did not open the sibling sheet'))
  if ((await sheet.count()) > 0) {
    // A bottom sheet: pinned to the bottom edge, not a menu under the trigger.
    // Vaul slides the sheet in: measure once its transform is final.
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel)
        return el && el.getAnimations().every((a) => a.playState === 'finished') && Math.abs(el.getBoundingClientRect().bottom - innerHeight) < 1
      },
      SHEET,
      { timeout: 5000 },
    ).catch(() => {})
    const b = await sheet.boundingBox()
    if (!b || Math.abs(b.y + b.height - PHONE.height) > 1 || b.x < -1 || b.right > PHONE.width + 1) {
      fail(`phone: the sibling sheet is not a bottom sheet (${JSON.stringify(b)})`)
    } else log(`phone: the sibling sheet is docked to the bottom edge (${b.width | 0}x${b.height | 0})`)
    if (b.y < PHONE.height * 0.2) fail(`phone: the sibling sheet covers the session (top ${b.y | 0})`)
    const rows = sheet.locator('[data-testid="phone-repo-sheet-row"]')
    await rows.first().waitFor({ timeout: 5000 }).catch(() => {})
    const keys = await rows.evaluateAll((els) => els.map((el) => ({ key: el.getAttribute('data-key'), repo: el.getAttribute('data-repo'), label: (el.textContent || '').replace(/\s+/g, ' ').trim() })))
    const got = keys.map((k) => k.key).sort()
    const want = ['lumen-park:agy', 'lumen-park:oc'].sort()
    if (JSON.stringify(got) !== JSON.stringify(want)) fail(`phone: the sheet lists ${JSON.stringify(got)}, expected only the repo's sessions ${JSON.stringify(want)}`)
    else if (keys.some((k) => k.repo !== 'lumen-park')) fail(`phone: a row names another repo (${JSON.stringify(keys)})`)
    else log(`phone: the sheet lists only the siblings in the same repo (${keys.map((k) => k.label).join(' | ')})`)
    const title = await sheet.locator('[data-testid="phone-repo-sheet-title"]').innerText().catch(() => '')
    if (!/lumen-park/.test(title)) fail(`phone: the sheet title ${JSON.stringify(title)} does not name the repo`)
    else log(`phone: the sheet is titled with the repo (${JSON.stringify(title.trim())})`)
    const current = await sheet.locator('[role="option"][aria-selected="true"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-key')))
    if (JSON.stringify(current) !== '["lumen-park:oc"]') fail(`phone: the sheet does not mark the open session (${JSON.stringify(current)})`)
    else log('phone: the sheet marks the open session')
    // Sibling repos' sessions are not offered here.
    if ((await page.locator('[data-testid="session-switcher-list"]').count()) !== 0) fail('phone: the title opened the all-sessions dropdown, not the sibling sheet')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-layout-sibling-sheet-390x844.png') })
    await page.locator(`${SHEET} [data-key="lumen-park:agy"]`).click({ timeout: 5000 }).catch((e) => fail(`phone: picking the sibling row failed: ${e.message.split('\n').slice(0, 2).join(' ')}`))
    await page.locator(SHEET).waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail('phone: the sibling sheet stayed open after a pick'))
    await page.waitForFunction(() => document.querySelector('.oc-phone-bar [data-testid="session-switcher"]')?.getAttribute('data-session') === 'lumen-park:agy', null, { timeout: 8000 }).catch(() => {})
    const after = await page.locator('.oc-phone-bar ' + TRIGGER).getAttribute('data-session')
    if (after !== 'lumen-park:agy') fail(`phone: picking the sibling left the title on ${JSON.stringify(after)}`)
    else log('phone: picking a sibling switched the session to it')
    const agy = await page.locator('[data-testid="agy-native-pane"]:visible, .agy-feed:visible').first().isVisible().catch(() => false)
    if (!agy) fail('phone: the agy sibling is not on screen after the pick')
    const live = await page.evaluate(() => JSON.parse(window.localStorage.getItem('amaryl.cockpit.profiles.v1') || 'null')?.profiles?.phone)
    if (live?.visible !== 1 || live?.slots?.[0]?.targetName !== 'lumen-park:agy') fail(`phone: the phone profile is ${JSON.stringify(live?.visible)} / ${live?.slots?.[0]?.targetName}`)
    // The sheet now offers the siblings of the new session (same repo, the other harness marked).
    await page.locator('.oc-phone-bar ' + TRIGGER).click()
    await sheet.waitFor({ state: 'visible', timeout: 5000 })
    const marked = await sheet.locator('[role="option"][aria-selected="true"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-key')))
    if (JSON.stringify(marked) !== '["lumen-park:agy"]') fail(`phone: reopened, the sheet marks ${JSON.stringify(marked)}`)
    else log('phone: reopened, the sheet marks the new session')
    // Escape closes without a pick.
    await page.keyboard.press('Escape')
    await page.locator(SHEET).waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail('phone: Escape did not close the sibling sheet'))
    if (await page.locator('.oc-phone-bar ' + TRIGGER).getAttribute('data-session') !== 'lumen-park:agy') fail('phone: closing the sheet changed the session')
  }
  await ctx.close()
}

// ---- 5. Phone: the sibling sheet dismisses on a backdrop tap and on a drag down ----
{
  const { ctx, page } = await newPage(PHONE)
  await openPhone(page)
  const sheet = page.locator(SHEET)
  const open = async () => {
    await page.locator('.oc-phone-bar ' + TRIGGER).click()
    await sheet.waitFor({ state: 'visible', timeout: 5000 })
    // Let the slide-in finish: vaul ignores a press that lands inside its open animation.
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel)
        return el && el.getAnimations().every((a) => a.playState === 'finished')
      },
      SHEET,
      { timeout: 5000 },
    ).catch(() => {})
  }
  const session = () => page.locator('.oc-phone-bar ' + TRIGGER).getAttribute('data-session')
  /** A gesture that should have closed the sheet; a sheet that survived is a failure, and is
   *  then closed with Escape so the next gesture starts from the same closed state. */
  const dismissed = async (what) => {
    const gone = await sheet.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false)
    if (!gone) {
      fail(`phone: ${what} did not close the sibling sheet`)
      await page.keyboard.press('Escape')
      await sheet.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
    } else log(`phone: ${what} closes the sibling sheet`)
    return gone
  }

  // A tap above the sheet lands on the dimmed session, not on the sheet: that is the dismiss gesture.
  await open()
  await page.mouse.click(PHONE.width / 2, PHONE.height * 0.1)
  await dismissed('a tap on the backdrop')
  if ((await session()) !== 'lumen-park:oc') fail(`phone: the backdrop tap changed the session to ${await session()}`)

  // A drag down from the sheet's grab handle follows the pointer, then lets go and dismisses.
  await open()
  const start = await sheet.boundingBox()
  if (!start) fail('phone: the sibling sheet has no box to drag')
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
    if (!mid) fail('phone: the sibling sheet unmounted while it was still being dragged')
    else if (mid.y < start.y + (dragTo - y) * 0.5) {
      fail(`phone: dragging the sibling sheet down does not move it (top ${start.y | 0} -> ${mid.y | 0}, pointer moved ${(dragTo - y) | 0}px)`)
    } else log(`phone: the sibling sheet follows a drag down (top ${start.y | 0} -> ${mid.y | 0})`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-layout-sibling-sheet-drag-390x844.png') })
    await page.mouse.up()
    await dismissed('a drag down')
    // The slide-out takes half a second; capture the session once the overlay has gone too.
    if (SHOTS) {
      await page.waitForTimeout(700)
      await page.screenshot({ path: path.join(SHOTS, 'phone-layout-sibling-sheet-dismissed-390x844.png') })
    }
  }
  if ((await session()) !== 'lumen-park:oc') fail(`phone: the drag dismissal changed the session to ${await session()}`)
  else log('phone: dismissing the sheet leaves the open session on screen')
  // Dismissing by drag leaves no stuck pointer or drag state behind: the title opens it again.
  await open()
  if ((await sheet.count()) !== 1) fail('phone: the sibling sheet does not reopen after a drag dismissal')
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
  // The agy buddy's composer too.
  await page.locator('.oc-phone-bar ' + TRIGGER).click()
  await page.locator(SHEET).waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
  const buddy = page.locator(SHEET).locator('[data-key="lumen-park:agy"]')
  if ((await buddy.count()) > 0) {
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
