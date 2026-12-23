/**
 * Binding gate for the Antigravity account switcher's home in Fleet -> Usage & Quotas
 * (#/fleet?tab=usage), against the synthetic fixture backend (e2e/fixture-server.mjs).
 *
 *   node e2e/agyAccountSwitcher.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Switching Antigravity accounts is a quota/pool operation, not a device preference, so the
 * switcher renders beside the LLM quotas and logins and never in Settings.
 *
 * Gates (3440x1440, 1440x900, 390x844):
 *   1. with a single account configured nothing renders: no switcher anywhere, and the
 *      quotas card keeps exactly its two sections;
 *   2. with two accounts configured the switcher renders inside the LLM Quotas & Logins
 *      card, in the Logins column under Logins & Session Health - beside Provider
 *      Quotas wherever the grid has columns, never wrapped under it - and nowhere in
 *      Settings; the card keeps its two sections either way;
 *   3. each row shows the account label, a live 7d/5h quota badge and an active indicator;
 *      the Switch button stays a touch target on the phone;
 *   4. the layout holds: zero horizontal overflow and no element clips its text;
 *   5. the switch flow works: one signed POST /api/agy/account, the Switch buttons disable
 *      while it is in flight (aria-busy on the switching row), the active row moves, the
 *      usage quota follows (the rows marked active become the switched account's), the agy
 *      sessions refresh, and the active account survives a reload;
 *   6. a refused switch surfaces the server error as an alert and re-enables the buttons;
 *   7. a signed-out account shows a "Sign in" badge instead of percentages.
 *
 * Writes PNGs (`agy-accounts-<state>-<WxH>.png`) to SHOTS_DIR for lead review; they are
 * CI artifacts, never committed.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { ACCOUNT_BADGES } from './agyAccountFixture.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => process.stdout.write(`  ok ${msg}\n`)

const SWITCHER = '[data-testid="agy-account-switcher"]'
const CONTROL = `${BASE}/__fixture/agy-accounts`

const control = async (query) => {
  const res = await fetch(`${CONTROL}${query}`)
  if (!res.ok) fail(`fixture control ${query} answered ${res.status}`)
}

/** Layout facts the gate asserts on: page overflow and any element clipping its own text. */
const layoutOf = (scope) =>
  scope.evaluate((root) => ({
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    clipped: [...root.querySelectorAll('*')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow !== 'ellipsis')
      .map((el) => (el.getAttribute('data-account-id') || el.tagName).toString().slice(0, 40)),
  }))

const browser = await chromium.launch()
const errors = []
// Chromium logs every failed request as a console error, and the refused-switch gate below
// deliberately makes POST /api/agy/account answer 500. Page errors stay fatal as they are;
// failed requests are judged by URL on the `response` event, so only that one injected
// refusal is pardoned and any other failing request still fails the gate.
const INJECTED_FAILURE = (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/agy/account'

async function openPage(viewport) {
  const ctx = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`${viewport.tag} pageerror: ${e.message}`))
  page.on('console', (m) => {
    // Real JS errors surface here; network failures are judged on the `response` event instead.
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`${viewport.tag} console: ${m.text()}`)
  })
  page.on('response', (res) => {
    if (res.status() >= 400 && !INJECTED_FAILURE(res)) errors.push(`${viewport.tag} HTTP ${res.status()}: ${res.request().method()} ${new URL(res.url()).pathname}`)
  })
  // A demo-bypass challenge, so the WebAuthn-signed write needs no authenticator (as the
  // Settings gate does); every other request reaches the fixture server.
  await ctx.route('**/api/auth/challenge', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }) }),
  )
  const gotoUsage = async () => {
    await page.goto(`${BASE}/#/fleet?tab=usage`)
    await page.locator('[data-card="llm-logins"]').waitFor({ state: 'visible', timeout: 15000 })
    await page.waitForLoadState('networkidle')
  }
  return { ctx, page, gotoUsage }
}

// Settings opens from the sidebar footer gear on desktop and the phone header gear on a phone
// (the sidebar has no footer there), as settings.e2e.mjs does.
const openSettings = async (page, phone) => {
  const gear = page.locator(
    phone ? '[data-testid="settings-open-header-phone"]:visible' : '.am-sidebar[data-variant="side"] [data-testid="settings-open-footer"]',
  ).first()
  await gear.click()
  await page.locator('[data-testid="settings-dialog"]').waitFor({ state: 'visible', timeout: 5000 })
  await page.keyboard.press('Escape')
  await page.locator('[data-testid="settings-dialog"]').waitFor({ state: 'hidden', timeout: 5000 })
}

const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `agy-accounts-${name}.png`) }) : Promise.resolve())

try {
  // ---- 1. Single-account setup: nothing renders, in any view -------------------------------
  await control('?active=primary')
  // Serve exactly one account so the ">1 account" rule hides the switcher.
  for (const vp of VIEWPORTS) {
    const { ctx, page, gotoUsage } = await openPage(vp)
    await page.route('**/api/agy/accounts**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, active_account: 'primary', accounts: [] }) }),
    )
    await page.route('**/api/usage**', async (route) => {
      const res = await route.fetch()
      const base = await res.json()
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...base, agy: { ...base.agy, accounts: base.agy.accounts?.slice(0, 1) } }) })
    })
    await gotoUsage()
    if ((await page.locator(SWITCHER).count()) !== 0) fail(`${vp.tag}: switcher renders for a single account`)
    if ((await page.locator('[data-testid="agy-accounts-section"]').count()) !== 0) fail(`${vp.tag}: accounts section renders for a single account`)
    const sections = await page.locator('[data-testid="fleet-quotas-grid"] > div').count()
    if (sections !== 2) fail(`${vp.tag}: quotas grid has ${sections} sections for a single account, expected 2`)
    if ((await page.locator('[data-card="llm-logins"]').innerText()).includes('Antigravity Accounts')) {
      fail(`${vp.tag}: single-account setup shows an Antigravity Accounts heading`)
    }
    await ctx.close()
  }
  log('single-account setup renders no switcher and keeps the two-section quotas card')

  // ---- 2-4. Two accounts: the switcher renders in Fleet usage, beside the logins -----------
  for (const vp of VIEWPORTS) {
    await control('?active=primary')
    const { ctx, page, gotoUsage } = await openPage(vp)
    await gotoUsage()
    const card = page.locator('[data-card="llm-logins"]')
    const switcher = card.locator(SWITCHER)
    await switcher.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${vp.tag}: switcher missing from the LLM quotas & logins card`))

    // Exactly one switcher on the page, inside the card, never in the header or another card.
    if ((await page.locator(SWITCHER).count()) !== 1) fail(`${vp.tag}: expected exactly one switcher on the page`)
    if ((await page.locator(`[data-card]:not([data-card="llm-logins"]) ${SWITCHER}`).count()) !== 0) {
      fail(`${vp.tag}: switcher renders outside the LLM quotas & logins card`)
    }
    if ((await page.locator(`[data-testid="fleet-quotas-grid"] ${SWITCHER}`).count()) !== 1) {
      fail(`${vp.tag}: switcher is not inside the quotas grid`)
    }
    // The quotas card keeps its two columns: the switcher shares the Logins column, under the
    // logins, so a reader meets quotas, then logins, then accounts.
    const sections = await page.locator('[data-testid="fleet-quotas-grid"] > div').evaluateAll((els, sel) =>
      els.map((el) => {
        const logins = el.textContent.includes('Logins & Session Health')
        const accounts = Boolean(el.querySelector(sel))
        return accounts ? (logins ? 'logins+accounts' : 'accounts') : logins ? 'logins' : 'quotas'
      }),
    SWITCHER)
    if (sections.join(',') !== 'quotas,logins+accounts') fail(`${vp.tag}: quotas grid sections are ${sections.join(',')}`)
    const loginsCol = page.locator('[data-testid="fleet-quotas-grid"] > div').nth(1)
    if ((await loginsCol.locator(SWITCHER).count()) !== 1) fail(`${vp.tag}: switcher is not in the Logins column`)
    // ... and sits beside Provider Quotas where the grid has columns, never wrapped under it.
    if (vp.width >= 1024) {
      const geo = await page.evaluate((sel) => {
        const grid = document.querySelector('[data-testid="fleet-quotas-grid"]')
        const [quotasCol, loginsCol] = grid.children
        const section = loginsCol.querySelector('[data-testid="agy-accounts-section"]')
        const q = quotasCol.getBoundingClientRect()
        const l = loginsCol.getBoundingClientRect()
        const s = section.getBoundingClientRect()
        return { beside: l.left >= q.right - 1 && Math.abs(l.top - q.top) < 2, switcherRight: Math.round(s.right), colRight: Math.round(l.right), colLeft: Math.round(l.left), cols: getComputedStyle(grid).gridTemplateColumns.split(' ').length }
      }, SWITCHER)
      if (!geo.beside) fail(`${vp.tag}: the switcher column is not beside Provider Quotas (logins col x=${geo.colLeft}, quotas right=${geo.colRight})`)
      if (geo.switcherRight > geo.colRight + 1) fail(`${vp.tag}: the switcher overflows its column`)
      if (geo.cols !== (vp.width >= 1920 ? 3 : 2)) fail(`${vp.tag}: quotas grid has ${geo.cols} columns`)
    }

    // Settings never shows it, even with two accounts configured.
    await openSettings(page, vp.width < 640)
    if ((await page.locator(`[data-testid="settings-dialog"] ${SWITCHER}`).count()) !== 0) {
      fail(`${vp.tag}: switcher renders in Settings`)
    }

    // Each row: label, live 7d/5h badge, and the active indicator on exactly one row.
    const rows = switcher.locator('[data-account-id]')
    if ((await rows.count()) !== 2) fail(`${vp.tag}: expected 2 account rows, got ${await rows.count()}`)
    for (const id of ['primary', 'secondary']) {
      const row = switcher.locator(`[data-account-id="${id}"]`)
      if (!(await row.innerText()).includes(id === 'primary' ? 'Primary' : 'Secondary')) fail(`${vp.tag}: ${id} row has no label`)
      if (!(await row.innerText()).includes(ACCOUNT_BADGES[id])) fail(`${vp.tag}: ${id} row does not show "${ACCOUNT_BADGES[id]}"`)
    }
    const activeRows = switcher.locator('[data-account-id][data-active="true"]')
    if ((await activeRows.count()) !== 1) fail(`${vp.tag}: expected exactly one active row, got ${await activeRows.count()}`)
    if ((await activeRows.getAttribute('data-account-id')) !== 'primary') fail(`${vp.tag}: primary is not the active row`)
    if ((await switcher.locator('[data-testid="agy-account-active"]').innerText()).trim() !== 'Primary') {
      fail(`${vp.tag}: the Active badge does not name Primary`)
    }
    // Only the inactive account offers a switch.
    if ((await switcher.locator('[data-account-id="primary"] button').count()) !== 0) fail(`${vp.tag}: the active row offers a Switch button`)
    const switchBtn = switcher.locator('[data-account-id="secondary"] button')
    if ((await switchBtn.getAttribute('aria-label')) !== 'Switch Antigravity account to Secondary') {
      fail(`${vp.tag}: Switch button has no accessible name`)
    }
    if (vp.width < 640) {
      const box = await switchBtn.boundingBox()
      // The phone root font is 13px, so the repo's `max-sm:h-11` touch-target convention resolves
      // to ~36px there. 32px proves the phone override applied without pinning the root size.
      if (!box || box.height < 32) fail(`${vp.tag}: Switch button is ${box ? Math.round(box.height) : 'missing'}px tall on a phone (expected a touch-sized target, >= 32)`)
      const right = await switcher.locator('[data-account-id="secondary"]').evaluate((el) => el.getBoundingClientRect().right)
      if (right > vp.width) fail(`${vp.tag}: account row overflows the phone viewport (${Math.round(right)}px)`)
    } else {
      const rowBox = await switcher.locator('[data-account-id="secondary"]').boundingBox()
      const labelBox = await switcher.locator('[data-account-id="secondary"] .truncate').boundingBox()
      const btnBox = await switchBtn.boundingBox()
      if (rowBox && labelBox && btnBox) {
        const sameLine = Math.abs((labelBox.y + labelBox.height / 2) - (btnBox.y + btnBox.height / 2)) < 6
        if (!sameLine) fail(`${vp.tag}: account row wraps on a ${vp.width}px viewport (label and Switch should share a line)`)
      }
    }

    const layout = await layoutOf(card)
    if (layout.overflow) fail(`${vp.tag}: horizontal overflow with the switcher shown`)
    if (layout.clipped.length) fail(`${vp.tag}: ${layout.clipped.length} element(s) clip their text: ${layout.clipped.slice(0, 3).join(' / ')}`)

    await card.scrollIntoViewIfNeeded()
    await switcher.locator('[data-account-id="secondary"]').hover().catch(() => {})
    await page.mouse.move(0, 0)
    await shot(page, `two-accounts-${vp.tag}`)
    await ctx.close()
  }
  log('two accounts: switcher renders beside the logins in Fleet usage, never in Settings, with live badges')

  // ---- 5-6. The switch flow: busy state, success, and a refused switch ----------------------
  for (const vp of VIEWPORTS) {
    await control('?active=primary')
    const { ctx, page, gotoUsage } = await openPage(vp)
    const switchCalls = []
    let agySessionsGets = 0
    page.on('request', (req) => {
      const p = new URL(req.url()).pathname
      if (p === '/api/agy/account' && req.method() === 'POST') switchCalls.push(req.postDataJSON())
      if (p === '/api/agy/sessions' && req.method() === 'GET') agySessionsGets += 1
    })
    // Hold the write open until the test has inspected the busy state.
    let releaseSwitch = null
    const held = new Promise((resolve) => {
      releaseSwitch = resolve
    })
    await page.route('**/api/agy/account', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      await held
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Fixture: account switch refused' }) })
    })

    await gotoUsage()
    const switcher = page.locator(SWITCHER)
    const secondaryBtn = switcher.locator('[data-account-id="secondary"] button')
    await secondaryBtn.click()
    await switcher.locator('[data-account-id="secondary"] button[aria-busy="true"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() =>
      fail(`${vp.tag}: the switching row never reports aria-busy`),
    )
    const busyText = await switcher.locator('[data-account-id="secondary"]').innerText()
    if (!/Switching/.test(busyText)) fail(`${vp.tag}: the switching row does not say Switching (got "${busyText}")`)
    if ((await switcher.locator('[data-account-id="secondary"] button').isDisabled()) !== true) fail(`${vp.tag}: Switch stays enabled while in flight`)
    if ((await switcher.getAttribute('data-busy')) !== 'true') fail(`${vp.tag}: the switcher does not report data-busy`)
    await shot(page, `switching-${vp.tag}`)
    // A second switch is refused client-side while one is in flight (handleSwitchAgyAccount guards it).
    const midFlight = switchCalls.length
    if (midFlight !== 1) fail(`${vp.tag}: expected 1 POST /api/agy/account while in flight, got ${midFlight}`)

    // Release into a refusal: the error surfaces as an alert and the buttons come back.
    releaseSwitch()
    await switcher.locator('[role="alert"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${vp.tag}: a refused switch shows no alert`))
    const alertText = await switcher.locator('[role="alert"]').innerText().catch(() => '')
    if (!alertText.includes('account switch refused')) fail(`${vp.tag}: alert does not carry the server error (got "${alertText}")`)
    if ((await secondaryBtn.isEnabled()) !== true) fail(`${vp.tag}: Switch stays disabled after a refused switch`)
    if ((await switcher.locator('[data-account-id="primary"][data-active="true"]').count()) !== 1) fail(`${vp.tag}: a refused switch moved the active row`)
    await shot(page, `error-${vp.tag}`)

    // Now a succeeding switch: let the fixture server answer for real.
    await page.unroute('**/api/agy/account')
    const sessionsBefore = agySessionsGets
    await secondaryBtn.click()
    await switcher.locator('[data-account-id="secondary"][data-active="true"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() =>
      fail(`${vp.tag}: switching to secondary did not update the active row`),
    )
    if (switchCalls.length !== 2) fail(`${vp.tag}: expected 2 POST /api/agy/account calls, got ${switchCalls.length}`)
    const body = switchCalls[1] || {}
    if (!body.challenge_id || body.account_id !== 'secondary' || body.carry_over !== true) {
      fail(`${vp.tag}: unexpected POST /api/agy/account payload: ${JSON.stringify(body)}`)
    }
    if (agySessionsGets <= sessionsBefore) fail(`${vp.tag}: the account switch did not refresh agy sessions`)
    if ((await switcher.locator('[role="alert"]').count()) !== 0) fail(`${vp.tag}: the stale error alert survives a successful switch`)
    if ((await switcher.locator('[data-testid="agy-account-active"]').innerText()).trim() !== 'Secondary') {
      fail(`${vp.tag}: the Active badge does not follow the switch`)
    }
    // The Provider Quotas follow the active account: every configured account's bars are now
    // listed, so the proof is which rows are marked active, not whether a number is on the page.
    const quotaKeysOf = (sel) =>
      page
        .locator(`[data-card="llm-logins"] [data-testid="fleet-quotas-grid"] > div ${sel}`)
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-agy-quota-key')))
    const activeQuota = await quotaKeysOf('[data-agy-quota-key][data-agy-active="true"]')
    if (activeQuota.join(',') !== 'agy:secondary:gemini,agy:secondary:3p') {
      fail(`${vp.tag}: the provider quota did not follow the switched account (active rows: ${activeQuota.join(',') || 'none'})`)
    }
    const activeGemini = page.locator('[data-agy-quota-key="agy:secondary:gemini"]')
    if (!(await activeGemini.innerText()).includes('86%')) fail(`${vp.tag}: the active account's Gemini row does not show its 7d 86%`)
    const idleGemini = page.locator('[data-agy-quota-key="agy:primary:gemini"]')
    if ((await idleGemini.getAttribute('data-agy-active')) !== null) fail(`${vp.tag}: the former account's row is still marked active`)
    if (!(await idleGemini.innerText()).includes('8%')) fail(`${vp.tag}: the former account's row does not show its own 7d 8%`)
    if ((await switcher.locator('[data-account-id="primary"] button').count()) !== 1) fail(`${vp.tag}: the formerly active row offers no Switch button`)
    await shot(page, `switched-${vp.tag}`)

    // The active account survives a reload: the server owns it, the switcher re-reads it.
    await page.reload()
    await page.locator('[data-card="llm-logins"]').waitFor({ state: 'visible', timeout: 15000 })
    const afterReload = page.locator(SWITCHER).locator('[data-account-id="secondary"][data-active="true"]')
    await afterReload.waitFor({ state: 'visible', timeout: 5000 }).catch(() =>
      fail(`${vp.tag}: the active Antigravity account did not persist after reload`),
    )
    if ((await page.locator(SWITCHER).locator('[data-account-id][data-active="true"]').count()) !== 1) {
      fail(`${vp.tag}: more than one active row after reload`)
    }
    await ctx.close()
  }
  log('switch flow: busy state, refused-switch alert, successful switch, refresh and reload persistence all work from Fleet usage')

  // ---- 7. A signed-out account reads "Sign in" ----------------------------------------------
  {
    await control('?active=secondary&spare=1')
    const { ctx, page, gotoUsage } = await openPage(VIEWPORTS[1])
    await gotoUsage()
    const switcher = page.locator(SWITCHER)
    await switcher.locator('[data-account-id="spare"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('signed-out: the spare account row is missing'))
    const spare = await switcher.locator('[data-account-id="spare"]').innerText()
    if (!spare.includes('Sign in')) fail(`signed-out: the spare row shows "${spare}", expected a Sign in badge`)
    if ((await switcher.locator('[data-account-id]').count()) !== 3) fail('signed-out: expected 3 account rows')
    await shot(page, 'signed-out-1440x900')
    await ctx.close()
  }
  log('a signed-out account shows a Sign in badge')
} finally {
  await browser.close()
  // Always hand the fixture server back with the accounts off, even after a thrown assertion:
  // the CI shards run several specs against one server.
  await control('?off=1')
}

for (const e of errors) fail(e)

if (failures.length) {
  console.error(`\nagy-account-switcher: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log(`\nagy-account-switcher: ok${SHOTS ? ` (PNGs in ${SHOTS})` : ''}`)
