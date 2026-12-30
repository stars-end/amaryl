/**
 * Binding behavioural gate for the collapsed sidebar strip.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos and leads only, no real session, path or host.
 *
 *   node e2e/sidebarCollapse.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. Cmd/Ctrl+Backslash and the "Collapse sidebar" control collapse the
 *      desktop sidebar to a 48px strip; the same shortcut and "Expand sidebar"
 *      restore the full 220px sidebar;
 *   2. the strip is one filled repo-hued dot per repo, each keyboard focusable
 *      with the repo as its accessible name, and no expanded-only content;
 *   3. the collapsed state is remembered per device: a reload starts collapsed,
 *      and a fresh device starts expanded;
 *   4. no horizontal overflow collapsed or expanded at 1440x900, 2560x1440
 *      and 390x844, and the phone never renders the strip;
 *   5. the under-1600px Inbox overlay never writes the stored Feed preferences
 *      (the save guard must key on the viewport width, not on the overlay being
 *      open at the moment of the write).
 *
 * Writes PNGs (collapsed / expanded at 3440x1440 and 1440x900, phone at
 * 390x844) to SHOTS_DIR for lead review; they are CI artifacts, never committed.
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
// Synchronous: an uncaught exception would otherwise drop everything still buffered on stdout.
const log = (msg) => process.stdout.write(`  ok ${msg}\n`)

const browser = await chromium.launch()
const errors = []

const SIDE = '.am-sidebar[data-variant="side"]'
const STRIP = '.am-sidebar[data-open="false"]'
const SIDEBAR_KEY = 'amaryl.sidebar.collapsed'
const FEED_KEYS = ['amaryl.feed.closed.v1', 'amaryl.feed.pinned.v1']
const STRIP_WIDTH = 48
const EXPANDED_WIDTH = 220

async function newPage(viewport, init) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  if (init) await page.addInitScript(init)
  return { ctx, page }
}

async function openRoute(page, hash) {
  await page.goto(`${BASE}/#${hash}`)
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(250)
}

/** Width of whichever sidebar is mounted (the expanded column or the strip). */
const sidebarWidth = (page) =>
  page
    .locator('.am-sidebar')
    .first()
    .evaluate((el) => el.getBoundingClientRect().width)
    .catch(() => NaN)
const isCollapsed = async (page) => (await page.locator(STRIP).count()) === 1
const storedCollapsed = (page) => page.evaluate((k) => localStorage.getItem(k), SIDEBAR_KEY)
const noHorizontalOverflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
/** Lets the strip width transition settle before a measurement or a screenshot. */
const settle = (page) => page.waitForTimeout(450)

/** The strip's facts: width, dots, their names and colours, and focusability. */
async function stripFacts(page) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return null
    const dots = [...el.querySelectorAll('.sb-repo__rail')]
    return {
      width: el.getBoundingClientRect().width,
      scroll: el.scrollWidth,
      client: el.clientWidth,
      dots: dots.map((d) => ({
        name: d.getAttribute('aria-label'),
        hue: getComputedStyle(d).getPropertyValue('--repo-h').trim(),
        fill: getComputedStyle(d.querySelector('.sb-repo__swatch')).backgroundColor,
        tabIndex: d.tabIndex,
        dotWidth: d.querySelector('.sb-repo__swatch').getBoundingClientRect().width,
      })),
      expandedNodes: el.querySelectorAll('[data-testid="active-workers"], [data-testid="worker-stats"], .am-nav').length,
    }
  }, STRIP)
}

function checkStrip(tag, facts, repoCount) {
  if (!facts) return // the collapse itself was already failed
  if (Math.abs(facts.width - STRIP_WIDTH) > 1) fail(`${tag}: strip is ${facts.width.toFixed(1)}px, expected ${STRIP_WIDTH}px`)
  else log(`${tag}: strip is ${STRIP_WIDTH}px`)
  if (facts.scroll > facts.client + 1) fail(`${tag}: strip clips horizontally ${facts.scroll} > ${facts.client}`)
  if (facts.expandedNodes !== 0) fail(`${tag}: expanded-only content rendered in the strip (${facts.expandedNodes} sections)`)
  if (facts.dots.length < 1) fail(`${tag}: the strip carries no repo dots`)
  else if (repoCount && facts.dots.length !== repoCount) fail(`${tag}: ${facts.dots.length} dots for ${repoCount} repos`)
  else log(`${tag}: ${facts.dots.length} repo dots for ${repoCount} repos`)
  const unnamed = facts.dots.filter((d) => !d.name).length
  if (unnamed) fail(`${tag}: ${unnamed} dots have no accessible name`)
  const unfocusable = facts.dots.filter((d) => d.tabIndex < 0).length
  if (unfocusable) fail(`${tag}: ${unfocusable} dots are not keyboard focusable`)
  const unfilled = facts.dots.filter((d) => !d.fill || d.fill === 'transparent' || d.fill === 'rgba(0, 0, 0, 0)').length
  if (unfilled) fail(`${tag}: ${unfilled} dots are not filled`)
  const small = facts.dots.filter((d) => d.dotWidth < 12).length
  if (small) fail(`${tag}: ${small} dots are smaller than 12px`)
  const hues = new Set(facts.dots.map((d) => d.hue))
  if (hues.size !== facts.dots.length) fail(`${tag}: repo dots share a hue ${JSON.stringify([...hues])}`)
}

/** The text of the one open tooltip whose text starts with `prefix`, or null when none is open. */
async function openTooltipText(page, prefix) {
  await page.locator('[role="tooltip"][data-state="instant-open"], [role="tooltip"][data-state="delayed-open"]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => null)
  const texts = await page.locator('[role="tooltip"][data-state="instant-open"], [role="tooltip"][data-state="delayed-open"]').allInnerTexts()
  return texts.find((t) => t.trim().startsWith(prefix)) ?? null
}

/**
 * Focus the first repo dot with the keyboard alone (Tab from the expand control). Resolves to the
 * dot's accessible name, or null when Tab never reaches a dot. The collapsed strip lists the
 * expand control, the search button and five nav items (Home, Sessions, Fleet, Issues, Strategy)
 * before the repo dots, so the first dot is the 7th tab stop; allow a bounded 12 presses.
 */
async function focusFirstDotByKeyboard(page) {
  await page.getByRole('button', { name: 'Expand sidebar' }).focus()
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab')
    const name = await page.evaluate(() => {
      const el = document.activeElement
      return el?.classList.contains('sb-repo__rail') ? el.getAttribute('aria-label') : null
    })
    if (name) return name
  }
  return null
}

// ---- 1-3. Collapse, expand, remembered state (1440x900) -----------------------------
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openRoute(page, '/needs')
  const expanded = await sidebarWidth(page)
  if (Math.round(expanded) !== EXPANDED_WIDTH) fail(`collapse-1440: sidebar is ${expanded}px expanded, expected ${EXPANDED_WIDTH}px`)
  // Every repo's dot: with the summary unfolded the fixture's four repos all have a worker row.
  await page.locator('[data-testid="worker-summary"]').click()
  await page.locator('[data-testid="worker-summary"][aria-expanded="true"]').waitFor({ timeout: 3000 })
  const repoCount = await page.locator('[data-testid="active-workers"] [data-worker-dot]').evaluateAll((els) => new Set(els.map((e) => getComputedStyle(e).getPropertyValue('--repo-h').trim())).size)
  if ((await page.locator(STRIP).count()) !== 0) fail('collapse-1440: a fresh device starts collapsed')
  // The control's shortcut hint carries exactly one backslash (JSX does not process escapes).
  const collapseTitle = (await page.getByRole('button', { name: 'Collapse sidebar' }).getAttribute('title')) ?? ''
  if ((collapseTitle.match(/\\/g) || []).length !== 1 || !collapseTitle.includes('⌘\\')) fail(`collapse-1440: the collapse control's title is "${collapseTitle}", expected exactly one backslash`)
  else log(`collapse-1440: the collapse control's title is "${collapseTitle}"`)

  // Ctrl+Backslash (the shortcut outside macOS) collapses.
  await page.keyboard.press('Control+\\')
  await page.locator(STRIP).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('collapse-1440: Ctrl+Backslash did not collapse the sidebar'))
  if (await isCollapsed(page)) {
    log('collapse-1440: Ctrl+Backslash collapses the sidebar')
    // The strip's expand tooltip and the help hover card's "Search / Sidebar" hint each carry one backslash.
    await page.getByRole('button', { name: 'Expand sidebar' }).hover()
    await page.keyboard.press('Tab') // leave the trigger so its tooltip closes again
    const expandTip = (await openTooltipText(page, 'Expand sidebar')) ?? ''
    if ((expandTip.match(/\\/g) || []).length !== 1) fail(`collapse-1440: the expand tooltip renders "${expandTip}", expected exactly one backslash`)
    else log(`collapse-1440: the expand tooltip reads "${expandTip}"`)
    await page.mouse.move(0, 0)
    await settle(page)
    checkStrip('collapse-1440', await stripFacts(page), repoCount)
    if ((await storedCollapsed(page)) !== '1') fail(`collapse-1440: the collapsed state is not remembered (${await storedCollapsed(page)})`)
    else log('collapse-1440: the collapsed state is stored')
    if (!(await noHorizontalOverflow(page))) fail('collapse-1440: horizontal overflow while collapsed')
    else log('collapse-1440: no horizontal overflow while collapsed')

    // The dots are keyboard focusable and show their label on focus.
    const firstDot = await focusFirstDotByKeyboard(page)
    if (firstDot) {
      // Radix keeps closed tooltips in the DOM; only the open one is the label.
      const tip = page.locator('[role="tooltip"][data-state="instant-open"], [role="tooltip"][data-state="delayed-open"]')
      await tip.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('collapse-1440: focusing a repo dot showed no label'))
      const label = await tip.count() ? (await tip.innerText()).trim() : ''
      if (label !== firstDot) fail(`collapse-1440: the focused dot's label is "${label}", expected "${firstDot}"`)
      else log(`collapse-1440: a focused repo dot shows its label ("${label}")`)
    } else {
      fail('collapse-1440: Tab from the expand control never reaches a repo dot')
    }

    // The visible control expands; Ctrl+Backslash collapses again.
    await page.getByRole('button', { name: 'Expand sidebar' }).click()
    await page.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('collapse-1440: the expand control did not restore the sidebar'))
    if (!(await isCollapsed(page))) log('collapse-1440: the expand control restores the full sidebar')
    if ((await storedCollapsed(page)) !== '0') fail(`collapse-1440: the expanded state is not remembered (${await storedCollapsed(page)})`)
    await page.keyboard.press('Control+\\')
    await page.locator(STRIP).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('collapse-1440: Ctrl+Backslash did not re-collapse the sidebar'))
    if (await isCollapsed(page)) log('collapse-1440: Ctrl+Backslash collapses again')
    // Cmd+Backslash expands; Cmd+B is no longer the sidebar shortcut.
    await page.keyboard.press('Meta+\\')
    await page.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('collapse-1440: Cmd+Backslash did not expand the sidebar'))
    if (!(await isCollapsed(page))) log('collapse-1440: Cmd+Backslash expands the sidebar')
    await page.keyboard.press('Meta+b')
    await page.waitForTimeout(300)
    if (await isCollapsed(page)) fail('collapse-1440: Cmd+B still toggles the sidebar')
    else log('collapse-1440: Cmd+B no longer toggles the sidebar')
    // The help hover card's "Search / Sidebar" hint renders one backslash in its kbd.
    await page.getByRole('button', { name: 'Shortcuts and help' }).hover()
    await page.locator('[role="tooltip"][data-state="instant-open"], [role="tooltip"][data-state="delayed-open"]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('collapse-1440: the help hover card did not open'))
    const kbd = await page.locator('[role="tooltip"] kbd').filter({ hasText: '⌘K' }).first().textContent().catch(() => null)
    if (kbd !== '⌘K ⌘\\') fail(`collapse-1440: the help card's sidebar hint kbd is "${kbd}", expected "⌘K ⌘\\"`)
    else log(`collapse-1440: the help card's sidebar hint reads "${kbd}"`)
    await page.mouse.move(0, 0)
  }
  // The collapse control collapses; a reload starts collapsed.
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await page.locator(STRIP).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('collapse-1440: the collapse control did not collapse the sidebar'))
  await page.reload()
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(300)
  if (await isCollapsed(page)) log('collapse-1440: the collapse control collapses; a reload starts collapsed')
  else fail('collapse-1440: the collapsed state was not remembered across a reload')
  await ctx.close()
}

// ---- 4. Overflow smoke and phone (2560x1440, 390x844) --------------------------------
for (const [width, height] of [[2560, 1440]]) {
  const { ctx, page } = await newPage({ width, height })
  await openRoute(page, '/needs')
  if (!(await noHorizontalOverflow(page))) fail(`overflow-${width}: horizontal overflow expanded`)
  await page.keyboard.press('Control+\\')
  await page.locator(STRIP).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`overflow-${width}: Ctrl+Backslash did not collapse the sidebar`))
  await settle(page)
  const collapsed = await isCollapsed(page)
  if (collapsed) log(`overflow-${width}: strip ${Math.round((await sidebarWidth(page)))}px`)
  if (!(await noHorizontalOverflow(page))) fail(`overflow-${width}: horizontal overflow ${collapsed ? 'collapsed' : 'expanded'}`)
  else log(`overflow-${width}: no horizontal overflow ${collapsed ? 'collapsed' : 'expanded'}`)
  await ctx.close()
}
{
  const { ctx, page } = await newPage({ width: 390, height: 844 })
  await openRoute(page, '/needs')
  if ((await page.locator(SIDE).count()) !== 0) fail('phone-390: the desktop sidebar is rendered on the phone')
  if ((await page.locator(STRIP).count()) !== 0) fail('phone-390: the strip is rendered on the phone')
  if (!(await noHorizontalOverflow(page))) fail('phone-390: horizontal overflow')
  // Even a device that collapsed the sidebar elsewhere never shows the strip on the phone.
  await page.evaluate((k) => localStorage.setItem(k, '1'), SIDEBAR_KEY)
  await page.reload()
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.waitForTimeout(300)
  if ((await page.locator(STRIP).count()) !== 0) fail('phone-390: the strip is rendered on the phone with a stored collapsed state')
  else log('phone-390: no desktop sidebar or strip, with or without a stored collapsed state')
  await ctx.close()
}

// ---- 5. The under-1600px Inbox overlay leaves the stored Feed preferences alone ----
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  const feedPrefs = () => page.evaluate((keys) => Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k)])), FEED_KEYS)
  await openRoute(page, '/needs')
  const before = await feedPrefs()
  for (const key of FEED_KEYS) {
    if (before[key] !== null) fail(`feed-prefs-1440: opening the route wrote ${key} = ${before[key]} under 1600px`)
  }
  await page.keyboard.press('Control+i')
  await page.locator('[data-testid="inbox-rail"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('feed-prefs-1440: Ctrl+I did not open the overlay'))
  const opened = await feedPrefs()
  for (const key of FEED_KEYS) {
    if (opened[key] !== null) fail(`feed-prefs-1440: opening the overlay wrote ${key} = ${opened[key]}`)
  }
  await page.keyboard.press('Escape')
  await page.locator('[data-testid="inbox-rail"]').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => fail('feed-prefs-1440: Escape did not close the overlay'))
  const closed = await feedPrefs()
  if (JSON.stringify(closed) !== JSON.stringify(before)) fail(`feed-prefs-1440: opening/closing the overlay changed the stored Feed prefs ${JSON.stringify(before)} -> ${JSON.stringify(closed)}`)
  else log(`feed-prefs-1440: opening and closing the overlay left the stored Feed prefs unchanged (${JSON.stringify(closed)})`)
  // After a reload the Feed is still closed (no stale preference decides).
  await page.reload()
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.waitForTimeout(400)
  if ((await page.locator('[data-testid="inbox-rail"]').count()) !== 0) fail('feed-prefs-1440: the overlay is open after a reload')
  await ctx.close()
}

// ---- Screenshots for lead review -------------------------------------------------------
if (SHOTS) {
  for (const [width, height] of [[3440, 1440], [1440, 900]]) {
    const { ctx, page } = await newPage({ width, height })
    await openRoute(page, '/needs')
    await page.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    await settle(page)
    await page.screenshot({ path: path.join(SHOTS, `sidebar-collapse-expanded-${width}x${height}.png`) })
    await page.keyboard.press('Control+\\')
    await page.locator(STRIP).waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`shots-${width}: Ctrl+Backslash did not collapse the sidebar`))
    await settle(page)
    await page.screenshot({ path: path.join(SHOTS, `sidebar-collapse-collapsed-${width}x${height}.png`) })
    await ctx.close()
  }
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 })
    await openRoute(page, '/needs')
    await settle(page)
    await page.screenshot({ path: path.join(SHOTS, 'sidebar-collapse-phone-390x844.png') })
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
const summary = 'sidebar collapse e2e: all gates passed'
console.log(`\n${summary}`)
