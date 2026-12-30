/**
 * Binding behavioural gate for the scoped Cmd+K Quick Search and the desktop Session Hover
 * Preview cards.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up repos, leads,
 * Beads and artifacts only, no real session, path or host.
 *
 *   node e2e/paletteHoverPreview.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. Cmd+K opens the palette on the All scope with five scope tabs (All | Sessions | Artifacts |
 *      Issues | Commands), All selected; the list is grouped (Needs you / Sessions / Go to / Actions
 *      / Issues / Artifacts) and names fixture sessions, fixture Bead titles and fixture artifacts;
 *   2. each named scope draws only its own groups: Sessions lists sessions only, Artifacts the three
 *      gallery fixtures only, Issues the board's Beads only (id and status on the sub line), Commands
 *      the views and actions only; the tab strip stays inside the palette with no horizontal scroll;
 *   3. Tab / Shift+Tab cycle the scopes (wrapping) without leaving the input, and clicking a tab
 *      selects it;
 *   4. ranking is title-first and survives a query edit: within Issues, the Bead whose title starts
 *      with the query outranks one that merely contains it, which outranks one matched only by its id
 *      on the sub line, and narrowing to a Bead id then broadening back (fx-201 -> fixture) keeps the
 *      title prefixes first with the selection following; in All, the artifact titled with the query
 *      outranks a view whose keyword merely mentions it, and a titled row outranks one matched only on
 *      its sub line; a query that matches nothing in a scope shows the scope's empty state, in words;
 *   5. keyboard selection works per scope: ArrowDown moves the selected row, Enter runs it (an issue
 *      opens its detail, an artifact opens the gallery with that artifact), Escape closes the palette;
 *   6. the desktop sidebar shows one hover preview card beside a worker row (where, status, the open
 *      gate, the last line), switching at once when the pointer moves to another row, dismissed on
 *      mouse leave and on Escape; nothing is fetched on hover;
 *   7. on the phone (390x844, touch) the palette still works with its scope tabs, but no hover card
 *      ever renders;
 *   8. no horizontal overflow and no clipped tab at 3440x1440 (4x1), 1440x900 (2x1) and 390x844; every
 *      ranked row sits inside the palette, and the search text and its placeholder end clear of the
 *      esc badge; PNGs of the scoped results (All and Issues) and of the hover card (desktop) / its
 *      absence (phone).
 *
 * Writes PNGs to SHOTS_DIR for lead review; they are CI artifacts, never committed.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, slotsDoc } from './seedLayout.mjs'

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
const openContexts = new Set()

async function newPage(viewport, { touch = false } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, hasTouch: touch, isMobile: touch })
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

// ---- selectors ---------------------------------------------------------------------------------
/** The Cmd+K palette: the surface holding the cmdk root. */
const PALETTE = '[cmdk-root]'
const TABLIST = '[role="tablist"][aria-label="Filter scope"]'
const TAB = (scope) => `[role="tab"][data-scope="${scope}"]`
const INPUT = '[cmdk-input]'
const ITEMS = '[cmdk-item]'
const GROUP_HEADINGS = '[cmdk-group-heading]'
const SIDE = '.am-sidebar[data-variant="side"]'
const CARD = '[data-testid="session-hover-card"]'
const WORKER_ROW = '[data-worker-row]'
const SUMMARY = '[data-testid="worker-summary"]'

const ocUrl = (repo) => `/session/ses_${repo.replace(/-/g, '_')}`
const OC = (repo) => ({ targetName: `${repo}:oc`, url: ocUrl(repo), kind: 'opencode' })

// ---- fixture facts (e2e/fixture-server.mjs) ------------------------------------------------------
const SCOPES = ['all', 'sessions', 'artifacts', 'issues', 'commands']
const ARTIFACT_TITLES = ['Pricing spec', 'Order confirmation screen', 'Checkout flow prototype']
// Board titles of the made-up Beads; the newest first, as the board lists them.
const ISSUE_TITLE_PREFIX = 'Tighten fixture search ranking'
const ISSUE_TITLE_CONTAINS = 'Retry the fixture sync once'
const ISSUE_ID_ONLY = 'fx-231'

/** Open a route on the phone: no layout to seed (the phone shows one pane, no column header). */
async function openPhoneAt(page, hash) {
  await fetch(BASE + '/__fixture/workers?mix=default')
  await fetch(BASE + '/__fixture/needs-you')
  await page.goto(BASE + '/' + hash)
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(300)
}

/** Open a route with the default worker mix; the seeded layout puts one lead on screen. */
async function openAt(page, hash, slot) {
  await fetch(`${BASE}/__fixture/workers?mix=default`)
  await fetch(`${BASE}/__fixture/needs-you`)
  await openSeededSessions(page, `${BASE}/${hash}`, slotsDoc({ visible: 1, preset: 'row', slots: slot ? [OC(slot)] : [] }))
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(250)
}

/** Focus the document (not an iframe, not a button) so the shortcut reaches the shell. */
async function focusShell(page) {
  await page.locator(`${SIDE} > div`).first().click({ position: { x: 4, y: 4 } })
}

async function openPalette(page) {
  await focusShell(page)
  await page.keyboard.press('Control+k')
  await page.locator(PALETTE).first().waitFor({ timeout: 5000 })
  await page.locator(INPUT).waitFor({ timeout: 5000 })
  await page.waitForTimeout(300)
}

/** The palette's rows as the user sees them, with the heading each is drawn under. */
const rows = (page) =>
  page.locator(PALETTE).evaluate((root) => {
    const out = []
    for (const group of root.querySelectorAll('[cmdk-group]')) {
      const heading = group.querySelector('[cmdk-group-heading]')?.textContent?.trim() ?? ''
      for (const item of group.querySelectorAll('[cmdk-item]')) {
        // The label is the row's title span; the full text also carries the sub line, the shortcut and the id.
        const label = item.querySelector('span.text-\\[11px\\], span.text-xs')?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
        out.push({ heading, text: item.textContent.replace(/\s+/g, ' ').trim(), label })
      }
    }
    return out
  })

const rowLabels = async (page) => (await rows(page)).map((r) => r.text)
const headings = async (page) => [...new Set((await rows(page)).map((r) => r.heading))]

/** The title of the row cmdk has selected (its arrow-key target), or null when none is. */
const selectedTitle = (page) =>
  page.locator(`${ITEMS}[aria-selected="true"]`).first().evaluate((el) => el.querySelector('span.text-xs')?.textContent?.replace(/\s+/g, ' ').trim() ?? null).catch(() => null)

/** Type into the search box one edit at a time (each fill is one query edit, as a user's backspace would be). */
async function typeQueries(page, queries) {
  for (const q of queries) {
    await page.locator(INPUT).fill(q)
    await page.waitForTimeout(250)
  }
}

/**
 * Assert the prefix order holds after the query was narrowed to a Bead id and broadened back,
 * which is where cmdk's own sorting fell back to DOM order (it only sorts while the query is
 * non-empty): both label prefixes first and shortest-first, the first of them selected.
 */
async function expectPrefixOrderAfterEdit(page, tier, issueId) {
  await typeQueries(page, [issueId, 'fixture'])
  const titles = (await rows(page)).map((r) => r.label)
  const prefixes = ['Fixture permission gate', 'Fixture question for the founder']
  const selected = await selectedTitle(page)
  if (titles.slice(0, 2).join('|') !== prefixes.join('|'))
    fail(`rank-edit-${tier}: after ${issueId} -> fixture the label prefixes are not first and shortest-first: ${titles.slice(0, 4).join(' ; ')}`)
  else log(`rank-edit-${tier}: after ${issueId} -> fixture the two label prefixes are still first, shorter title first`)
  if (selected !== prefixes[0]) fail(`rank-edit-${tier}: after ${issueId} -> fixture the selected row is "${selected}", expected "${prefixes[0]}"`)
  else log(`rank-edit-${tier}: the selection follows the ranking ("${prefixes[0]}" is selected)`)
}

async function pickScope(page, scope) {
  await page.locator(TAB(scope)).click({ timeout: 5000 })
  await page.waitForTimeout(200)
}

const selectedTab = (page) => page.locator(`${TABLIST} [aria-selected="true"]`).getAttribute('data-scope')

const emptyText = (page) => page.locator('[cmdk-empty]').textContent().then((t) => t.trim())

/** No horizontal overflow of the page, and the tab strip's five tabs all fit inside the palette. */
async function chromeFacts(page) {
  return page.evaluate(
    ({ palette, tablist }) => {
      const root = document.querySelector(palette)
      const strip = document.querySelector(tablist)
      const box = root?.getBoundingClientRect()
      const stripBox = strip?.getBoundingClientRect()
      const tabs = strip ? [...strip.querySelectorAll('[role="tab"]')] : []
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        paletteInside: box ? box.left >= -1 && box.right <= window.innerWidth + 1 : false,
        stripScrolls: strip ? strip.scrollWidth > strip.clientWidth + 1 : true,
        tabsInside: Boolean(stripBox) && tabs.every((t) => {
          const b = t.getBoundingClientRect()
          return b.left >= stripBox.left - 1 && b.right <= stripBox.right + 1 && b.width > 0
        }),
        tabLabels: tabs.map((t) => t.textContent.trim()),
        tabScroll: strip ? getComputedStyle(strip).scrollbarWidth : '',
      }
    },
    { palette: PALETTE, tablist: TABLIST },
  )
}

/**
 * The search box and the esc badge beside it. `textRight` is where the input's text (and its
 * placeholder) ends, padding excluded; `badgeLeft` where the badge begins. `clearance` >= 0 means
 * nothing typed or hinted runs under the badge. On the phone the placeholder is wider than the
 * box, so it is clipped at `textRight`: that is where its tail is painted.
 */
async function inputFacts(page) {
  return page.evaluate((input) => {
    const el = document.querySelector(input)
    const badge = el?.closest('[data-slot="command-input-wrapper"]')?.parentElement?.querySelector('kbd')
    if (!el || !badge) return null
    const cs = getComputedStyle(el)
    const box = el.getBoundingClientRect()
    const badgeBox = badge.getBoundingClientRect()
    const textLeft = box.left + parseFloat(cs.paddingLeft)
    const textRight = box.right - parseFloat(cs.paddingRight)
    return { textLeft, textRight, badgeLeft: badgeBox.left, badgeRight: badgeBox.right, clearance: badgeBox.left - textRight, textWidth: textRight - textLeft }
  }, INPUT)
}

/** No drawn row runs past the palette's edge, and the list itself does not scroll sideways. */
async function listFacts(page) {
  return page.evaluate(
    ({ palette, list }) => {
      const root = document.querySelector(palette)?.getBoundingClientRect()
      const el = document.querySelector(list)
      if (!root || !el) return null
      const rows = [...el.querySelectorAll('[cmdk-item]')]
      const clipped = rows.filter((r) => {
        const b = r.getBoundingClientRect()
        return b.left < root.left - 1 || b.right > root.right + 1
      }).length
      return { rows: rows.length, clipped, listScrollsX: el.scrollWidth > el.clientWidth + 1 }
    },
    { palette: PALETTE, list: '[cmdk-list]' },
  )
}

/** The hover card's lines, or null while none is open. */
const cardFacts = (page) =>
  page.locator(CARD).evaluate((el) => ({
    title: el.querySelector('[data-hover-title]')?.textContent?.trim() ?? '',
    where: el.querySelector('[data-hover-where]')?.textContent?.trim() ?? '',
    status: el.querySelector('[data-hover-status]')?.textContent?.trim() ?? '',
    tone: el.querySelector('[data-hover-status]')?.getAttribute('data-tone') ?? '',
    gate: el.querySelector('[data-hover-gate]')?.textContent?.trim() ?? '',
    last: el.querySelector('[data-hover-last]')?.textContent?.trim() ?? '',
    role: el.getAttribute('role'),
    inside: (() => {
      const b = el.getBoundingClientRect()
      return b.left >= -1 && b.right <= window.innerWidth + 1 && b.top >= -1 && b.bottom <= window.innerHeight + 1
    })(),
    overflows: el.scrollWidth > el.clientWidth + 1,
  })).catch(() => null)

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
const settle = (page) => page.waitForTimeout(500)
const shot = async (page, name) => {
  if (!SHOTS) return
  await settle(page)
  await page.screenshot({ path: path.join(SHOTS, name) })
}

// ---- 1-5. The scoped palette on desktop ------------------------------------------------------------
for (const [width, height, tier] of [[3440, 1440, '4x1'], [1440, 900, '2x1']]) {
  await gate(`1-5. scoped palette at ${width}x${height} (${tier})`, async () => {
    const { ctx, page } = await newPage({ width, height })
    await openAt(page, '#/s', 'lumen-park')

    await openPalette(page)
    // 1. Five tabs, All selected, grouped rows naming fixture data of every kind.
    const tabs = await page.locator(`${TABLIST} [role="tab"]`).evaluateAll((els) => els.map((e) => e.textContent.trim()))
    if (tabs.join('|') !== SCOPES.map((s) => (s === 'all' ? 'All' : s === 'sessions' ? 'Sessions' : s === 'artifacts' ? 'Artifacts' : s === 'issues' ? 'Issues' : 'Commands')).join('|'))
      fail(`tabs-${tier}: the scope tabs read "${tabs.join(' | ')}"`)
    else log(`tabs-${tier}: the five scope tabs are All | Sessions | Artifacts | Issues | Commands`)
    const active = await selectedTab(page)
    if (active !== 'all') fail(`tabs-${tier}: the selected scope on open is "${active}", expected all`)
    else log(`tabs-${tier}: All is selected when the palette opens`)
    const all = await rows(page)
    const allLabels = all.map((r) => r.text)
    const groups = [...new Set(all.map((r) => r.heading))]
    for (const want of ['Sessions', 'Go to', 'Actions', 'Issues', 'Artifacts']) {
      if (!groups.includes(want)) fail(`all-${tier}: the All scope draws no "${want}" group (${groups.join(' / ')})`)
    }
    const sessionRow = allLabels.find((l) => /lumen-park/.test(l))
    if (!sessionRow) fail(`all-${tier}: no fixture session row in All (${allLabels.slice(0, 6).join(' ; ')}`)
    else log(`all-${tier}: All names the fixture session "${sessionRow.slice(0, 48)}"`)
    if (!allLabels.some((l) => l.includes(ISSUE_TITLE_PREFIX))) fail(`all-${tier}: All does not list the fixture Bead "${ISSUE_TITLE_PREFIX}"`)
    else log(`all-${tier}: All lists the fixture Bead "${ISSUE_TITLE_PREFIX}"`)
    if (!ARTIFACT_TITLES.every((t) => allLabels.some((l) => l.startsWith(t)))) fail(`all-${tier}: All does not list the fixture artifacts (${ARTIFACT_TITLES.join(' / ')})`)
    else log(`all-${tier}: All lists the three fixture artifacts`)
    const input = await inputFacts(page)
    if (!input) fail(`input-${tier}: the search box or its esc badge is missing`)
    else if (input.clearance < 4) fail(`input-${tier}: the search text ends ${Math.round(input.clearance)}px from the esc badge`)
    else log(`input-${tier}: the search text ends ${Math.round(input.clearance)}px clear of the esc badge`)
    await shot(page, `palette-hover-preview-palette-all-${tier}-${width}x${height}.png`)

    // 2. Each named scope draws only its own groups.
    // `has` is tested on a row's full text; `lacks` on its title alone (a session's sub line
    // may name its lead, an artifact's sub line its repo). A worker's title is its Bead's board
    // title, so a Bead title is no proof of a leaked Issues row inside Sessions: only an
    // artifact or a view title is.
    const expect = {
      sessions: { groups: ['Sessions'], has: /lumen-park/, lacks: ['Pricing spec', 'Keyboard shortcuts', 'Home'] },
      artifacts: { groups: ['Artifacts'], has: /^Pricing spec/, lacks: [ISSUE_TITLE_PREFIX, 'lead', 'Keyboard shortcuts', 'Home'] },
      issues: { groups: ['Issues'], has: new RegExp(ISSUE_TITLE_PREFIX), lacks: ['Pricing spec', 'Keyboard shortcuts', 'Home', 'lead'] },
      commands: { groups: ['Go to', 'Actions'], has: /^Home/, lacks: [ISSUE_TITLE_PREFIX, 'Pricing spec', 'lead'] },
    }
    for (const scope of ['sessions', 'artifacts', 'issues', 'commands']) {
      await pickScope(page, scope)
      const sel = await selectedTab(page)
      if (sel !== scope) fail(`scope-${scope}-${tier}: the selected tab is "${sel}" after clicking ${scope}`)
      const list = await rows(page)
      const labels = list.map((r) => r.text)
      const own = [...new Set(list.map((r) => r.heading))]
      const want = expect[scope]
      if (own.length === 0) fail(`scope-${scope}-${tier}: the scope lists nothing`)
      if (own.join('|') !== want.groups.join('|')) fail(`scope-${scope}-${tier}: groups read "${own.join(' / ')}", expected "${want.groups.join(' / ')}"`)
      else log(`scope-${scope}-${tier}: only "${want.groups.join(' / ')}" (${list.length} rows)`)
      if (!labels.some((l) => want.has.test(l))) fail(`scope-${scope}-${tier}: no row matches ${want.has} (${labels.slice(0, 4).join(' ; ')})`)
      const titles = list.map((r) => r.label)
      if (titles.some((t) => !t)) fail(`scope-${scope}-${tier}: a row has no readable title (${labels.find((_, i) => !titles[i])})`)
      for (const no of want.lacks) {
        if (titles.some((t) => t.includes(no))) fail(`scope-${scope}-${tier}: a row of another scope leaked in: "${no}"`)
      }
      if (scope === 'issues') {
        // The Bead's id and status ride the sub line, after the title.
        const row = list.find((r) => r.text.includes(ISSUE_TITLE_PREFIX))
        if (!row || !/fx-201/.test(row.text)) fail(`scope-issues-${tier}: the "${ISSUE_TITLE_PREFIX}" row does not carry its id (${row?.text})`)
        else log(`scope-issues-${tier}: the Bead row carries its id and status: "${row.text}"`)
      }
      if (scope === 'artifacts' && labels.length !== ARTIFACT_TITLES.length) fail(`scope-artifacts-${tier}: ${labels.length} artifact rows, expected ${ARTIFACT_TITLES.length}`)
      if (scope === 'sessions' && labels.some((l) => /^worker:|worker fx-/.test(l)) && !labels.some((l) => /lead/.test(l))) fail(`scope-sessions-${tier}: workers listed without their lead`)
    }
    // The tab strip never scrolls or clips a tab, whatever the scope.
    const chrome = await chromeFacts(page)
    if (chrome.overflow) fail(`chrome-${tier}: the page overflows horizontally`)
    if (!chrome.paletteInside) fail(`chrome-${tier}: the palette leaves the viewport`)
    if (chrome.stripScrolls || !chrome.tabsInside) fail(`chrome-${tier}: a scope tab is clipped (strip scrolls: ${chrome.stripScrolls})`)
    else log(`chrome-${tier}: all five scope tabs fit the strip; no horizontal overflow`)

    // 3. Tab / Shift+Tab cycle the scopes and wrap, without leaving the input.
    await pickScope(page, 'all')
    await page.locator(INPUT).focus()
    const seen = []
    for (let i = 0; i < 5; i += 1) {
      await page.keyboard.press('Tab')
      await page.waitForTimeout(80)
      seen.push(await selectedTab(page))
    }
    if (seen.join(',') !== 'sessions,artifacts,issues,commands,all') fail(`cycle-${tier}: Tab walks ${seen.join(' > ')}`)
    else log(`cycle-${tier}: Tab walks the scopes in order and wraps back to All`)
    await page.keyboard.press('Shift+Tab')
    await page.waitForTimeout(80)
    const back = await selectedTab(page)
    if (back !== 'commands') fail(`cycle-${tier}: Shift+Tab from All lands on "${back}", expected commands`)
    else log(`cycle-${tier}: Shift+Tab walks back (All -> Commands)`)
    const focusNow = await page.evaluate(() => {
      const a = document.activeElement
      return { tag: a?.tagName, cmdk: a?.hasAttribute('cmdk-input'), scope: a?.getAttribute('data-scope'), id: a?.id ?? '' }
    })
    if (!focusNow.cmdk) fail(`cycle-${tier}: Tab moved focus out of the search input (now <${focusNow.tag} scope=${focusNow.scope} id=${focusNow.id}>)`)
    else log(`cycle-${tier}: focus stays in the search input across the scope cycle`)

    // 4. Title-first ranking inside Issues. Every fixture Bead title has the word "fixture", but
    // two start with it: those are label prefixes and must come before the word-start matches,
    // the shorter title first among them.
    await pickScope(page, 'issues')
    await page.locator(INPUT).fill('fixture')
    await page.waitForTimeout(250)
    const titles = (await rows(page)).map((r) => r.label)
    const pos = (t) => titles.indexOf(t)
    const prefixes = ['Fixture permission gate', 'Fixture question for the founder']
    const wordStarts = [ISSUE_TITLE_PREFIX, ISSUE_TITLE_CONTAINS]
    const missing = [...prefixes, ...wordStarts].filter((t) => pos(t) < 0)
    if (missing.length) fail(`rank-issues-${tier}: rows missing for "fixture": ${missing.join(' ; ')} (${titles.join(' ; ')})`)
    else if (titles.slice(0, 2).join('|') !== prefixes.join('|')) fail(`rank-issues-${tier}: the label prefixes are not first and shortest-first: ${titles.slice(0, 4).join(' ; ')}`)
    else log(`rank-issues-${tier}: "fixture" ranks the two label prefixes first, shorter title first (${titles.slice(0, 2).join(' / ')}), then the ${titles.length - 2} word-start matches`)
    // A word that is only inside a label word (not at its start) still finds that row, first.
    await page.locator(INPUT).fill('rank')
    await page.waitForTimeout(250)
    const inside = (await rows(page)).map((r) => r.label)
    if (inside[0] !== ISSUE_TITLE_PREFIX) fail(`rank-inside-${tier}: "rank" puts "${inside[0] ?? '(none)'}" first, expected "${ISSUE_TITLE_PREFIX}"`)
    else log(`rank-inside-${tier}: "rank" finds "${ISSUE_TITLE_PREFIX}" through a word-internal match, ranked first of ${inside.length}`)
    // A Bead id is a keyword: it finds its row though no title has it, and only that row.
    await page.locator(INPUT).fill(ISSUE_ID_ONLY)
    await page.waitForTimeout(250)
    const byId = (await rows(page)).map((r) => r.text)
    if (byId.length !== 1 || !byId[0].includes(ISSUE_ID_ONLY)) fail(`rank-id-${tier}: "${ISSUE_ID_ONLY}" lists ${byId.length} rows (${byId.join(' ; ')}), expected the one Bead`)
    else log(`rank-id-${tier}: "${ISSUE_ID_ONLY}" finds its Bead through the id alone: "${byId[0]}"`)
    // 4a. The ranking must hold after a query edit, not only on the first keystroke. Narrowing to
    // a Bead id and broadening back to "fixture" is where a palette that lets cmdk sort fell back
    // to DOM order, leaving the narrowed Bead first and still selected while the two label
    // prefixes dropped down the list. The screenshot below is taken of exactly this state.
    await expectPrefixOrderAfterEdit(page, tier, ISSUE_ID_ONLY)
    await expectPrefixOrderAfterEdit(page, tier, 'fx-201')
    const list = await listFacts(page)
    if (!list) fail(`layout-issues-${tier}: the palette list is missing`)
    else if (list.clipped > 0 || list.listScrollsX) fail(`layout-issues-${tier}: ${list.clipped} of ${list.rows} rows run past the palette edge (list scrolls sideways: ${list.listScrollsX})`)
    else log(`layout-issues-${tier}: all ${list.rows} ranked rows sit inside the palette; the list does not scroll sideways`)
    await shot(page, `palette-hover-preview-palette-issues-${tier}-${width}x${height}.png`)

    // 4b. Title-first ranking in All: an artifact titled with the query outranks a view that only mentions it as a keyword.
    await pickScope(page, 'all')
    await page.locator(INPUT).fill('pricing')
    await page.waitForTimeout(250)
    const allRanked = (await rows(page)).map((r) => r.label)
    if (allRanked[0] !== 'Pricing spec') fail(`rank-all-${tier}: the first row for "pricing" is "${allRanked[0] ?? '(none)'}", expected the artifact titled Pricing spec`)
    else log(`rank-all-${tier}: "pricing" puts the titled artifact first of ${allRanked.length}`)
    await page.locator(INPUT).fill('home')
    await page.waitForTimeout(250)
    const home = (await rows(page)).map((r) => r.label)
    if (home[0] !== 'Home') fail(`rank-all-${tier}: the first row for "home" is "${home[0] ?? '(none)'}", expected the Home view`)
    else log(`rank-all-${tier}: "home" puts the Home view first of ${home.length}`)
    // A title match outranks a sub-line match for the same query. For "ark": the lumen-park lead
    // has it inside a title word ("lumen-park"), the running worker "Tighten fixture search
    // ranking" has it only on its sub line ("lumen-park worker · running"), and the attention
    // order lists that worker above the lead. A palette that scores the whole "label group sub id"
    // string as one label takes the sub line for a title and keeps the worker first; ranked on
    // the real row, the lead comes first.
    await page.locator(INPUT).fill('ark')
    await page.waitForTimeout(250)
    const arkRows = (await rows(page)).map((r) => r.label)
    const leadPos = arkRows.indexOf('lumen-park')
    const workerPos = arkRows.indexOf(ISSUE_TITLE_PREFIX)
    if (leadPos < 0 || workerPos < 0) fail(`rank-title-vs-sub-${tier}: "ark" does not list both the lumen-park lead and its worker (${arkRows.slice(0, 6).join(' ; ')})`)
    else if (leadPos > workerPos) fail(`rank-title-vs-sub-${tier}: for "ark" the sub-line-only worker "${ISSUE_TITLE_PREFIX}" (#${workerPos + 1}) outranks the titled lead "lumen-park" (#${leadPos + 1})`)
    else log(`rank-title-vs-sub-${tier}: for "ark" the titled lead "lumen-park" (#${leadPos + 1}) outranks its sub-line-only worker (#${workerPos + 1})`)

    // 4c. Nothing in a scope: the empty state names the scope and the query.
    await pickScope(page, 'artifacts')
    await page.locator(INPUT).fill('zzz-no-such-artifact')
    await page.waitForTimeout(250)
    const empty = await emptyText(page)
    if (!/Nothing in Artifacts matches/.test(empty)) fail(`empty-artifacts-${tier}: the empty state reads "${empty}"`)
    else log(`empty-artifacts-${tier}: "${empty}"`)
    if ((await page.locator(ITEMS).count()) !== 0) fail(`empty-artifacts-${tier}: rows are still drawn under the empty state`)
    await shot(page, `palette-hover-preview-palette-empty-${tier}-${width}x${height}.png`)
    // The empty state is the palette's own now (cmdk no longer counts rows out), so it must also
    // leave when rows come back, and never sit above them.
    await page.locator(INPUT).fill('')
    await page.waitForTimeout(250)
    const restored = await page.locator(ITEMS).count()
    const emptyAfter = await page.locator('[cmdk-empty]').count()
    if (restored === 0 || emptyAfter !== 0) fail(`empty-clear-${tier}: clearing the query leaves ${restored} rows and ${emptyAfter} empty state(s)`)
    else log(`empty-clear-${tier}: clearing the query brings back ${restored} rows and removes the empty state`)

    // 5. Keyboard selection per scope: ArrowDown, Enter runs the row, Escape closes.
    await pickScope(page, 'issues')
    await page.locator(INPUT).focus()
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(120)
    const selected = await page.locator(`${ITEMS}[data-selected="true"]`).first().textContent().catch(() => '')
    if (!selected) fail(`keys-issues-${tier}: ArrowDown selects no row`)
    else log(`keys-issues-${tier}: ArrowDown selects "${selected.replace(/\s+/g, ' ').trim().slice(0, 48)}"`)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(500)
    if ((await page.locator(PALETTE).count()) > 0) fail(`keys-issues-${tier}: Enter did not close the palette`)
    else log(`keys-issues-${tier}: Enter ran the row and closed the palette`)
    const detail = page.locator('[role="dialog"]')
    await detail.first().waitFor({ timeout: 5000 }).catch(() => {})
    const detailText = (await detail.first().innerText().catch(() => '')).replace(/\s+/g, ' ')
    if (!detailText.includes('fx-201') || (await page.getByRole('button', { name: 'Copy issue id' }).count()) !== 1) fail(`keys-issues-${tier}: the Bead's detail did not open for fx-201 (dialog text: ${detailText.slice(0, 80)})`)
    else log(`keys-issues-${tier}: the Bead's detail opened from the palette for fx-201 (its Copy issue id control is there)`)
    await page.getByRole('button', { name: 'Close issue detail' }).click({ timeout: 5000 })
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'), null, { timeout: 5000 }).catch(() => fail(`keys-issues-${tier}: the detail dialog did not close`))
    await page.waitForTimeout(250)

    await openPalette(page)
    await pickScope(page, 'artifacts')
    await page.locator(INPUT).focus()
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(120)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(600)
    if ((await page.locator(PALETTE).count()) > 0) fail(`keys-artifacts-${tier}: Enter did not close the palette`)
    const artHash = await page.evaluate(() => location.hash)
    if (!/^#\/artifacts\?a=[0-9a-f]{64}/.test(artHash)) fail(`keys-artifacts-${tier}: the artifact did not open in the gallery (hash ${artHash})`)
    else log(`keys-artifacts-${tier}: the artifact opened in the gallery with its id in the hash`)

    await openPalette(page)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
    if ((await page.locator(PALETTE).count()) > 0) fail(`escape-${tier}: Escape did not close the palette`)
    else log(`escape-${tier}: Escape closed the palette`)
    if (!(await noHorizontalOverflow(page))) fail(`overflow-${tier}: the page overflows horizontally after the palette closed`)
    await ctx.close()
  })
}

// ---- 6. The desktop hover preview card -----------------------------------------------------------
for (const [width, height, tier] of [[3440, 1440, '4x1'], [1440, 900, '2x1']]) {
  await gate(`6. hover preview card at ${width}x${height} (${tier})`, async () => {
    const { ctx, page } = await newPage({ width, height })
    await openAt(page, '#/s', 'lumen-park')
    // Expand Active Workers: the collapsed rail lists only the exception rows.
    await page.locator(`${SIDE} ${SUMMARY}`).click({ timeout: 5000 })
    await page.waitForTimeout(250)
    const rowSel = (id) => `${SIDE} [data-worker-row="${id}"]`
    // Nothing is fetched on hover. Every /api request is recorded from here on, stamped with the
    // phase it fell in: an idle baseline of the same length (pointer parked in the pane) is
    // compared with the hover window below, so the gate does not depend on the page's poll cadence.
    const apiCalls = []
    let phase = 'idle'
    page.on('request', (req) => {
      apiCalls.push({ phase, pathname: new URL(req.url()).pathname, at: Date.now() })
    })
    /** Enter a row and stamp the moment the pointer landed: a hover-fetch would fire right after it. */
    const hoverRow = async (loc) => {
      await loc.hover()
      apiCalls.push({ phase, pathname: '(pointer entered a row)', at: Date.now(), mark: true })
    }
    const parkedX = Math.round(width / 2)
    const parkedY = Math.round(height / 2)
    await page.mouse.move(parkedX, parkedY)
    const IDLE_MS = 2500
    await page.waitForTimeout(IDLE_MS)
    phase = 'hover'
    if ((await page.locator(CARD).count()) !== 0) fail(`hover-${tier}: a card is open before any hover`)

    // The permission-gated worker: status waiting on you, the gate in words.
    const gated = page.locator(rowSel('worker:w_qf_3'))
    await gated.waitFor({ timeout: 5000 })
    await hoverRow(gated)
    await page.locator(CARD).waitFor({ timeout: 3000 })
    await settle(page)
    let card = await cardFacts(page)
    if (!card) fail(`hover-${tier}: no card after hovering the permission-gated row`)
    else {
      if (!/waiting on you/.test(card.status)) fail(`hover-${tier}: the gated row's status reads "${card.status}", expected "waiting on you"`)
      else log(`hover-${tier}: the gated row's card reads "${card.status}"`)
      if (card.gate !== 'Needs your permission') fail(`hover-${tier}: the gate reads "${card.gate}", expected "Needs your permission"`)
      else log(`hover-${tier}: the gate reads "${card.gate}"`)
      if (!/quill-ferry/.test(card.where)) fail(`hover-${tier}: the where line "${card.where}" does not name the row's repo quill-ferry`)
      else log(`hover-${tier}: the where line reads "${card.where}"`)
      if (!card.last) fail(`hover-${tier}: the card has no last line`)
      else log(`hover-${tier}: the last line reads "${card.last.slice(0, 60)}"`)
      if (card.role !== 'tooltip') fail(`hover-${tier}: the card's role is "${card.role}"`)
      if (!card.inside || card.overflows) fail(`hover-${tier}: the card is clipped or leaves the viewport (inside ${card.inside}, overflows ${card.overflows})`)
      else log(`hover-${tier}: the card sits inside the viewport, unclipped`)
      if (await gated.getAttribute('data-hover-open') !== 'true') fail(`hover-${tier}: the hovered row is not marked as the card's owner`)
      if ((await gated.getAttribute('title')) != null) fail(`hover-${tier}: the row keeps its native title while its card is open`)
      else log(`hover-${tier}: the native title tooltip steps aside while the card is open`)
      if (!(await noHorizontalOverflow(page))) fail(`hover-${tier}: the page overflows horizontally while the card is open`)
      await shot(page, `palette-hover-preview-card-${tier}-${width}x${height}.png`)
    }

    // Moving to another row switches the card at once: the new row's card replaces the old
    // one without a close in between, and without paying the open delay again.
    const running = page.locator(rowSel('worker:w_qf_1'))
    await hoverRow(running)
    await page.waitForFunction(
      ([sel, attr]) => document.querySelector(sel)?.getAttribute(attr) === 'true',
      [rowSel('worker:w_qf_1'), 'data-hover-open'],
      { timeout: 1500 },
    ).catch(() => fail(`switch-${tier}: the card did not move to the next row within 1.5s (the intent delay is only paid once)`))
    await settle(page)
    card = await cardFacts(page)
    if (card && !/^running/.test(card.status)) fail(`switch-${tier}: the running row's status reads "${card.status}"`)
    else if (card) log(`switch-${tier}: the card switched at once to the running row ("${card.status}")`)
    // The running worker's Bead (fx-211) is named in the fixture's open question gate, so the card says so in words.
    if (card && card.gate !== 'Blocked by Cut over the read replica?') fail(`switch-${tier}: the running row's gate reads "${card.gate}", expected the open gate that blocks its Bead`)
    else if (card) log(`switch-${tier}: the running row's gate names the open gate blocking its Bead ("${card.gate}")`)
    if ((await gated.getAttribute('data-hover-open')) === 'true') fail(`switch-${tier}: the previous row is still marked as the card's owner`)
    if ((await page.locator(CARD).count()) !== 1) fail(`switch-${tier}: ${await page.locator(CARD).count()} cards are open; one at a time`)
    else log(`switch-${tier}: exactly one card is open`)

    // Mouse leave closes it.
    await page.mouse.move(parkedX, parkedY)
    await page.waitForFunction((sel) => !document.querySelector(sel), CARD, { timeout: 2000 }).catch(() => fail(`leave-${tier}: the card did not close on mouse leave`))
    if ((await page.locator(CARD).count()) === 0) log(`leave-${tier}: the card closed on mouse leave`)
    if ((await gated.getAttribute('title')) == null) fail(`leave-${tier}: the row's native title did not come back`)
    else log(`leave-${tier}: the native title tooltip is back`)

    // Escape dismisses, and closes nothing else (the shell stays as it was).
    await hoverRow(gated)
    await page.locator(CARD).waitFor({ timeout: 3000 })
    await page.keyboard.press('Escape')
    await page.waitForFunction((sel) => !document.querySelector(sel), CARD, { timeout: 1500 }).catch(() => fail(`escape-card-${tier}: Escape did not dismiss the card`))
    if ((await page.locator(CARD).count()) === 0) log(`escape-card-${tier}: Escape dismissed the card`)
    if ((await page.locator(PALETTE).count()) > 0) fail(`escape-card-${tier}: Escape opened something else`)
    if ((await page.locator('[data-pane-slot]').count()) === 0) fail(`escape-card-${tier}: Escape closed the session pane`)
    else log(`escape-card-${tier}: the shell is untouched`)

    // Click-to-focus: the row still opens its session, and the click closes the card. The pointer
    // still rests on the row after the Escape, so it leaves first: only a fresh entry opens a card.
    await page.mouse.move(parkedX, parkedY)
    await page.waitForTimeout(300)
    await hoverRow(gated)
    await page.locator(CARD).waitFor({ timeout: 3000 })
    await gated.click()
    await page.waitForTimeout(500)
    if ((await page.locator(CARD).count()) !== 0) fail(`click-${tier}: the card stayed open after clicking its row`)
    else log(`click-${tier}: clicking the row closed its card`)
    const opened = await page.evaluate(() => [...document.querySelectorAll('[data-pane-slot][data-open="true"], [data-pane-slot]')].length)
    if (opened === 0) fail(`click-${tier}: the row click did not open the session`)
    else log(`click-${tier}: the row still opens its session (${opened} pane slot(s) on screen)`)

    // A hover never fetches. The proof is timed, so it holds whatever the page's poll cadence: no
    // request of any kind may fire in the 400ms after the pointer enters a row (before any click),
    // and the hover window may not name an endpoint the idle page never asked for. The click-to-focus
    // step is excluded: its session read is the pane loading, not the card.
    const marks = apiCalls.filter((c) => c.mark)
    const entries = marks.slice(0, 3).map((m) => m.at) // the three hovers before the click
    // /api/workspaces is the periodic live workspace-config poll, not hover-triggered.
    const hoverCalls = apiCalls.filter((c) => c.phase === 'hover' && !c.mark && c.pathname !== '/api/workspaces')
    const afterEnter = hoverCalls.filter((c) => entries.some((t) => c.at >= t && c.at - t < 400))
    const idlePaths = new Set(apiCalls.filter((c) => c.phase === 'idle').map((c) => c.pathname))
    const novel = [...new Set(hoverCalls.map((c) => c.pathname))].filter((p) => !idlePaths.has(p) && !/session|transcript|message|snapshot|agy|opencode|events/.test(p))
    const idleCount = apiCalls.filter((c) => c.phase === 'idle').length
    if (afterEnter.length > 0) fail(`fetch-${tier}: a request fired right after the pointer entered a row: ${afterEnter.map((c) => c.pathname).join(', ')}`)
    else if (novel.length > 0) fail(`fetch-${tier}: the hover window requested ${novel.join(', ')}, which the idle page never asked for`)
    else log(`fetch-${tier}: no request within 400ms of any of the ${marks.length} row entries; nothing new over the idle page (${idleCount} idle request(s), ${hoverCalls.length} during the hover window)`)
    await ctx.close()
  })
}

// ---- 7. Phone: the palette works, the hover card never shows --------------------------------------
await gate('7. phone 390x844: palette yes, hover card no', async () => {
  const { ctx, page } = await newPage({ width: 390, height: 844 }, { touch: true })
  await openPhoneAt(page, '#/s')
  // The phone has no side rail; its sheet is tapped. Hover the sheet's worker row anyway
  // (a mouse move a touch device would never make): still no card.
  await page.locator('[data-testid="phone-sessions"]').click({ timeout: 5000 })
  const sheet = page.locator('.am-sheet')
  await sheet.waitFor({ state: 'visible', timeout: 5000 })
  await page.waitForTimeout(400)
  const hoverCapable = await page.evaluate(() => window.matchMedia('(hover: hover) and (pointer: fine)').matches)
  if (hoverCapable) fail('phone: the fixture context reports a hover-capable pointer; the gate would prove nothing')
  else log('phone: no hover-capable pointer (touch)')
  const phoneRow = sheet.locator('[data-worker-row]').first()
  if ((await phoneRow.count()) > 0) {
    await phoneRow.hover({ force: true }).catch(() => {})
    await page.waitForTimeout(700)
    if ((await page.locator(CARD).count()) !== 0) fail('phone: a hover card rendered on the phone sheet')
    else log('phone: hovering a sheet row renders no card')
  } else {
    log('phone: the sheet lists no worker row at this size; nothing to hover')
  }

  // The palette: five scopes, usable with the keyboard, the strip unclipped. The phone has no
  // column-header search button, so the shortcut opens it, as on desktop.
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  await page.keyboard.press('Control+k')
  await page.locator(PALETTE).first().waitFor({ timeout: 5000 })
  await page.waitForTimeout(300)
  const tabs = await page.locator(`${TABLIST} [role="tab"]`).evaluateAll((els) => els.map((e) => e.textContent.trim()))
  if (tabs.length !== 5) fail(`phone-palette: ${tabs.length} scope tabs (${tabs.join(' | ')})`)
  else log(`phone-palette: the five scope tabs are ${tabs.join(' | ')}`)
  await pickScope(page, 'issues')
  await page.locator(INPUT).fill('fixture')
  await page.waitForTimeout(250)
  const labels = await rowLabels(page)
  const own = await headings(page)
  if (own.join('|') !== 'Issues') fail(`phone-palette: the Issues scope's groups read "${own.join(' / ')}"`)
  else log(`phone-palette: the Issues scope lists only Issues (${labels.length} rows)`)
  const chrome = await chromeFacts(page)
  if (chrome.overflow) fail('phone-chrome: the page overflows horizontally')
  if (!chrome.paletteInside) fail('phone-chrome: the palette leaves the viewport')
  if (chrome.stripScrolls || !chrome.tabsInside) fail(`phone-chrome: a scope tab is clipped (strip scrolls: ${chrome.stripScrolls})`)
  else log('phone-chrome: all five scope tabs fit the strip; no horizontal overflow')
  await shot(page, 'palette-hover-preview-palette-issues-phone-390x844.png')
  await page.locator(INPUT).fill('')
  await pickScope(page, 'all')
  // The esc badge sits over the right end of the search box; the placeholder (wider than the box
  // at this width) and anything typed must end clear of it, not run underneath.
  const input = await inputFacts(page)
  if (!input) fail('phone-input: the search box or its esc badge is missing')
  else if (input.clearance < 4) fail(`phone-input: the search text ends ${Math.round(input.clearance)}px from the esc badge (text ends at ${Math.round(input.textRight)}, badge starts at ${Math.round(input.badgeLeft)})`)
  else log(`phone-input: the search text ends ${Math.round(input.clearance)}px clear of the esc badge (${Math.round(input.textWidth)}px of the box usable)`)
  await shot(page, 'palette-hover-preview-palette-all-phone-390x844.png')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  if ((await page.locator(PALETTE).count()) > 0) fail('phone-palette: Escape did not close the palette')
  else log('phone-palette: Escape closed the palette')
  if ((await page.locator(CARD).count()) !== 0) fail('phone: a hover card rendered at some point')
  else log('phone: no hover card ever rendered')
  await ctx.close()
})

for (const ctx of openContexts) await ctx.close().catch(() => {})
await browser.close()

if (errors.length) {
  for (const e of errors.slice(0, 10)) fail(`browser: ${e}`)
}
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nall palette + hover preview gates passed')
