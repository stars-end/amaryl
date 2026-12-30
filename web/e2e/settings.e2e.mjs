/**
 * Binding gate for the unified Settings modal.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repo, worker and queue data only.
 *
 *   node e2e/settings.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates, at 3440x1440, 1440x900 and 390x844:
 *   1. all four openers reach one opaque Settings dialog: sidebar footer gear
 *      (replacing the fingerprint enroll button), the top-right header gear
 *      (desktop) / phone header gear, Cmd/Ctrl+, and the Cmd+K "Settings" command;
 *   2. Escape closes the dialog and focus returns to the opener; focus stays
 *      trapped inside while open;
 *   3. on phone, opening Settings from the Sessions sheet closes the sheet
 *      before the dialog appears, and the dialog is topmost above it;
 *   4. the Appearance controls (theme, distinct theme per column, pane tint,
 *      transcript text size) persist in their existing device preferences across
 *      a reload;
 *   5. no horizontal overflow while the modal is open;
 *   6. the two-pane tab shell groups six functional tabs under Preferences,
 *      Security and System with icons and a filter input; arrow keys move the
 *      selection; on phone the sidebar becomes a list that opens one section
 *      with a Back button; every tab is reachable and keeps a fixed modal height;
 *   7. the Notifications tab hosts push status/Enable/Send test/Disable and the
 *      in-tab/chime toggles; the Passkey tab hosts passkey status + Enroll a
 *      passkey (the same EnrollDialog, stacked above Settings) - surviving a
 *      reload where device prefs apply - and Settings never renders the
 *      Antigravity account switcher, which is a quota/pool operation living in
 *      Fleet -> Usage & Quotas;
 *   8. the Feed rail no longer renders the persistent Push alerts card;
 *   9. the System tab hosts the board timezone, version / refresh cadence
 *      internals and the usage-telemetry export/wipe controls, while the
 *      Shortcuts dialog lists keyboard shortcuts only;
 *  10. every Appearance colour-scheme swatch and the System version / refresh
 *      internals stay inside their Settings card at 3440x1440, 1440x900 and
 *      390x844.
 *
 * Writes PNGs (settings-tabs-<tab>-<width>x<height>.png for every tab at
 * 3440x1440, 1440x900 and 390x844, settings-phone-list-390x844.png, plus the
 * legacy settings-* shots) to SHOTS_DIR for lead review; they are CI
 * artifacts, never committed.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { accountFixture } from './agyAccountFixture.mjs'
import { assertRailTabs } from './railTabs.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const VIEWPORTS = [
  { name: 'ultrawide', width: 3440, height: 1440 },
  { name: 'laptop', width: 1440, height: 900 },
  { name: 'phone', width: 390, height: 844 },
]

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => process.stdout.write(`  ok ${msg}\n`)

const browser = await chromium.launch()
const errors = []

async function openPage(viewport, hash = '/') {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  await page.goto(`${BASE}/?fresh=${Date.now()}-${Math.random()}#${hash}`)
  await page.locator('.am-app').waitFor({ timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(300)
  return { ctx, page }
}

const noHorizontalOverflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

const settingsDialog = (page) => page.locator('[data-testid="settings-dialog"]')

const TABS = ['general', 'layout', 'appearance', 'notifications', 'security', 'system']
const TAB_LABELS = {
  general: 'General',
  layout: 'Workspace & Layout',
  appearance: 'Appearance',
  notifications: 'Notifications',
  security: 'Passkey',
  system: 'Diagnostics & Telemetry',
}
const isPhonePage = (page) => page.evaluate(() => window.matchMedia('(max-width: 640px)').matches)

/** Open one tab from the desktop sidebar or the phone list (Back first when in detail). */
async function selectSettingsTab(page, tabId, label = tabId) {
  const dialog = settingsDialog(page)
  if (await isPhonePage(page)) {
    const back = dialog.locator('[data-testid="settings-phone-back"]')
    if ((await back.count()) > 0) {
      await back.click()
      await dialog.locator('[data-testid="settings-phone-list"]').waitFor({ state: 'visible', timeout: 5000 })
    }
  }
  const tab = dialog.locator(`[data-testid="settings-tab-${tabId}"]`)
  await tab.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: Settings tab ${tabId} missing`))
  if ((await tab.count()) === 0) return false
  await tab.click()
  const panel = dialog.locator(`[id="settings-panel-${tabId}"]`)
  await panel.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: Settings panel ${tabId} missing`))
  await waitAnimations(page)
  return (await panel.count()) === 1
}

async function waitSettingsOpen(page, label) {
  await page
    .waitForFunction(
      () =>
        document.querySelectorAll('[data-slot="dialog-content"]').length === 1 &&
        !!document.querySelector('[data-testid="settings-dialog"]'),
      null,
      { timeout: 5000 },
    )
    .catch(() => {})
  const count = await settingsDialog(page).count()
  if (count !== 1) {
    fail(`${label}: expected exactly one Settings dialog, found ${count}`)
    return false
  }
  const sidebar = page.locator('[data-testid="settings-dialog"] [data-testid="settings-sidebar"]')
  if ((await sidebar.count()) !== 1) {
    fail(`${label}: Settings sidebar missing`)
    return false
  }
  if ((await page.locator('[data-testid="settings-dialog"] [data-testid="settings-search"]').count()) !== 1) {
    fail(`${label}: Settings filter input missing`)
    return false
  }
  for (const tabId of TABS) {
    if ((await page.locator(`[data-testid="settings-dialog"] [data-testid="settings-tab-${tabId}"]`).count()) !== 1) {
      fail(`${label}: Settings tab ${tabId} missing`)
      return false
    }
  }
  if (await isPhonePage(page)) {
    if ((await page.locator('[data-testid="settings-dialog"] [data-testid="settings-phone-list"]').count()) !== 1) {
      fail(`${label}: phone Settings should open on the section list`)
      return false
    }
  } else {
    if ((await page.locator('[data-testid="settings-dialog"] [data-testid="general-section"]').count()) !== 1) {
      fail(`${label}: General section missing from Settings`)
      return false
    }
    const general = page.locator('[data-testid="settings-dialog"] [data-testid="settings-tab-general"]')
    if ((await general.getAttribute('aria-selected')) !== 'true') {
      fail(`${label}: General tab is not selected when Settings opens`)
      return false
    }
  }
  const facts = await page.evaluate(() => {
    const content = document.querySelector('[data-testid="settings-dialog"]')?.closest('[data-slot="dialog-content"]')
    const overlay = document.querySelector('[data-slot="dialog-overlay"]')
    if (!content || !overlay) return null
    const cs = getComputedStyle(content)
    const r = content.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    const m = /rgba?\(([^)]+)\)/.exec(cs.backgroundColor)
    const parts = m ? m[1].split(',').map((x) => x.trim()) : []
    const alpha = parts.length === 4 ? Number(parts[3]) : 1
    return {
      z: Number(cs.zIndex),
      overlayZ: Number(getComputedStyle(overlay).zIndex),
      alpha,
      bg: cs.backgroundColor,
      hitSelf: !!hit && content.contains(hit),
    }
  })
  if (!facts) {
    fail(`${label}: dialog content/overlay missing`)
    return false
  }
  if (facts.alpha !== undefined && facts.alpha < 1) fail(`${label}: dialog is translucent (${facts.bg})`)
  if (!facts.hitSelf) fail(`${label}: dialog content is not topmost at its centre`)
  if (facts.z !== 80 || facts.overlayZ !== 80) fail(`${label}: dialog z-index is ${facts.z}/${facts.overlayZ} (expected 80/80)`)
  if (!(await noHorizontalOverflow(page))) fail(`${label}: horizontal overflow with Settings open`)
  return true
}

async function waitSettingsClosed(page, label) {
  await page
    .waitForFunction(() => document.querySelectorAll('[data-testid="settings-dialog"]').length === 0, null, { timeout: 5000 })
    .catch(() => fail(`${label}: Settings did not close`))
}

async function escapeClose(page, label) {
  await page.keyboard.press('Escape')
  await waitSettingsClosed(page, label)
}

async function waitAnimations(page) {
  await page
    .locator('[data-slot="dialog-content"]')
    .evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
    .catch(() => {})
  await page.waitForTimeout(150)
}

/** Walk every tab, capturing the settings-tabs-* shots plus the legacy per-area names. */
async function captureSettingsTabShots(page, vp, label) {
  if (SHOTS && (await isPhonePage(page))) {
    await page.screenshot({ path: path.join(SHOTS, `settings-phone-list-${vp.width}x${vp.height}.png`) })
  }
  const legacy = {
    general: 'settings-general',
    layout: 'settings-sidebar-layout',
    appearance: 'settings-appearance',
    notifications: 'settings-alerts-auth',
    security: 'settings-security',
    system: 'settings-system',
  }
  for (const tabId of TABS) {
    if (!(await selectSettingsTab(page, tabId, `${label} shots`))) continue
    if (SHOTS) {
      await page.screenshot({ path: path.join(SHOTS, `settings-tabs-${tabId}-${vp.width}x${vp.height}.png`) })
      await page.screenshot({ path: path.join(SHOTS, `${legacy[tabId]}-${vp.width}x${vp.height}.png`) })
    }
  }
  await selectSettingsTab(page, 'general', `${label} shots reset`)
}

const footerGear = (root = '') => `${root} [data-testid="settings-open-footer"]`
const headerGear = '[data-testid="settings-open-header"]'
const phoneGear = '[data-testid="settings-open-header-phone"]'

for (const vp of VIEWPORTS) {
  console.log(`\n== ${vp.name} ${vp.width}x${vp.height} ==`)
  const { ctx, page } = await openPage({ width: vp.width, height: vp.height })
  try {
    const phone = vp.width <= 390
    if (!phone) {
      // 1a. sidebar footer gear replaces the fingerprint enroll button.
      const enroll = page.locator('.am-sidebar [aria-label="Enroll a passkey"]')
      if ((await enroll.count()) !== 0) fail(`${vp.name}: fingerprint enroll button still in sidebar footer`)
      const gear = page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first()
      await gear.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${vp.name}: sidebar footer Settings gear missing`))
      const gearLabel = await gear.getAttribute('aria-label').catch(() => null)
      if (gearLabel !== 'Settings') fail(`${vp.name}: footer gear aria-label is ${gearLabel}`)
      await gear.click()
      if (await waitSettingsOpen(page, `${vp.name} footer gear`)) {
        await waitAnimations(page)
        await captureSettingsTabShots(page, vp, `${vp.name} footer gear`)
        // focus is trapped inside the dialog
        for (let i = 0; i < 8; i += 1) await page.keyboard.press('Tab')
        const trapped = await page.evaluate(() => {
          const content = document.querySelector('[data-slot="dialog-content"]')
          return !!content && !!document.activeElement && content.contains(document.activeElement)
        })
        if (!trapped) fail(`${vp.name}: focus escaped the Settings dialog on Tab`)
        await escapeClose(page, `${vp.name} footer gear Esc`)
        // focus returns to the opener
        await page.waitForTimeout(200)
        const restored = await gear.evaluate((el) => document.activeElement === el).catch(() => false)
        if (!restored) fail(`${vp.name}: focus did not return to the footer gear after close`)
        else log(`${vp.name}: footer gear opens Settings; focus trapped and restored; Esc closes`)
      }

      // 1b. top-right header gear.
      const hgear = page.locator(`${headerGear}:visible`).first()
      await hgear.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${vp.name}: desktop header gear missing`))
      if ((await hgear.count()) > 0) {
        await hgear.click()
        if (await waitSettingsOpen(page, `${vp.name} header gear`)) {
          await escapeClose(page, `${vp.name} header gear Esc`)
          log(`${vp.name}: desktop header gear opens Settings`)
        }
      }

      // 1c. Cmd/Ctrl+,.
      await page.keyboard.press('Control+Comma')
      if (await waitSettingsOpen(page, `${vp.name} Ctrl+comma`)) {
        await escapeClose(page, `${vp.name} Ctrl+comma Esc`)
        log(`${vp.name}: Ctrl+, opens Settings`)
      }

      // 1d. Cmd+K "Settings" command.
      await page.keyboard.press('Control+k')
      await page.locator('[cmdk-item]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      await page.keyboard.type('Settings')
      const item = page.locator('[cmdk-item]').filter({ hasText: /Settings/ }).first()
      await item.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      if ((await item.count()) === 0) fail(`${vp.name}: palette has no Settings command`)
      else {
        await item.click()
        if (await waitSettingsOpen(page, `${vp.name} palette Settings`)) {
          await escapeClose(page, `${vp.name} palette Settings Esc`)
          log(`${vp.name}: Cmd+K Settings opens Settings`)
        }
      }
    } else {
      // Phone header gear on Home.
      const hgear = page.locator(`${phoneGear}:visible`).first()
      await hgear.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('phone: header Settings gear missing'))
      if ((await hgear.count()) > 0) {
        await hgear.click()
        if (await waitSettingsOpen(page, 'phone header gear')) {
          await waitAnimations(page)
          await captureSettingsTabShots(page, vp, 'phone header gear')
          await escapeClose(page, 'phone header gear Esc')
          log('phone: header gear opens Settings')
        }
      }

      // Session route: the phone sheet closes before Settings opens, and its footer gear is the opener.
      await page.goto(`${BASE}/#/s`)
      await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
      await page.waitForLoadState('networkidle')
      await page.locator('[data-testid="phone-sessions"]').click()
      const sheet = page.locator('.am-sheet')
      await sheet.waitFor({ state: 'visible', timeout: 5000 })
      const enroll = page.locator('.am-sheet [aria-label="Enroll a passkey"]')
      if ((await enroll.count()) !== 0) fail('phone: fingerprint enroll button still in sheet footer')
      const sgear = page.locator(`.am-sheet ${footerGear()}`).first()
      await sgear.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('phone: sheet footer Settings gear missing'))
      await sgear.click()
      if (await waitSettingsOpen(page, 'phone sheet footer gear')) {
        const sheetGone = await page.evaluate(() => {
          const el = document.querySelector('.am-sheet')
          return !el || getComputedStyle(el).display === 'none'
        })
        if (!sheetGone) fail('phone: Sessions sheet stayed open behind Settings')
        else log('phone: sheet footer gear closes the sheet before Settings opens above it')
        await waitAnimations(page)
        await escapeClose(page, 'phone sheet footer gear Esc')
      }

      // Session phone bar gear.
      const barGear = page.locator(`.oc-phone-bar ${phoneGear}`).first()
      await barGear.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('phone: session bar Settings gear missing'))
      if ((await barGear.count()) > 0) {
        await barGear.click()
        if (await waitSettingsOpen(page, 'phone session bar gear')) {
          await escapeClose(page, 'phone session bar gear Esc')
          log('phone: session bar gear opens Settings')
        }
      }

      // Keyboard openers on phone Home too.
      await page.goto(`${BASE}/#/`)
      await page.locator('.am-phonebar').waitFor({ timeout: 15000 })
      await page.waitForLoadState('networkidle')
      await page.keyboard.press('Control+Comma')
      if (await waitSettingsOpen(page, 'phone Ctrl+comma')) {
        await escapeClose(page, 'phone Ctrl+comma Esc')
        log('phone: Ctrl+, opens Settings')
      }
      await page.keyboard.press('Control+k')
      await page.locator('[cmdk-item]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      await page.keyboard.type('Settings')
      const item = page.locator('[cmdk-item]').filter({ hasText: /Settings/ }).first()
      await item.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      if ((await item.count()) === 0) fail('phone: palette has no Settings command')
      else {
        await item.click()
        if (await waitSettingsOpen(page, 'phone palette Settings')) {
          await escapeClose(page, 'phone palette Settings Esc')
          log('phone: Cmd+K Settings opens Settings')
        }
      }
    }
  } finally {
    await ctx.close()
  }
}

// ---- Tabbed shell: grouped sidebar, filter, arrow keys, phone list+Back, all tabs reachable ----
{
  console.log('\n== tabbed shell (1440x900) ==')
  const { ctx, page } = await openPage({ width: 1440, height: 900 })
  try {
    await page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first().click()
    if (await waitSettingsOpen(page, 'tabs open')) {
      await waitAnimations(page)
      const dialog = settingsDialog(page)
      const tablist = dialog.locator('[role="tablist"][aria-label="Settings sections"]')
      if ((await tablist.count()) !== 1) fail('tabs: vertical tablist missing')
      else if ((await tablist.getAttribute('aria-orientation')) !== 'vertical') fail('tabs: tablist is not vertical')

      // Grouped left sidebar: three uppercase group headers with the six tabs under them.
      const expectedGroups = [
        ['preferences', 'Preferences'],
        ['security', 'Security'],
        ['system', 'System'],
      ]
      for (const [groupId, label] of expectedGroups) {
        const group = dialog.locator(`[data-testid="settings-group-${groupId}"]`)
        if ((await group.count()) !== 1) {
          fail(`tabs: group ${groupId} missing`)
          continue
        }
        if ((await group.innerText()).trim() !== label.toUpperCase()) fail(`tabs: group ${groupId} reads ${JSON.stringify(await group.innerText())}`)
        const upper = await group.evaluate((el) => getComputedStyle(el).textTransform)
        if (upper !== 'uppercase') fail(`tabs: group ${groupId} is not uppercase (${upper})`)
      }
      for (const tabId of TABS) {
        const tab = dialog.locator(`[data-testid="settings-tab-${tabId}"]`)
        if ((await tab.getAttribute('role')) !== 'tab') fail(`tabs: ${tabId} lacks role=tab`)
        if ((await tab.locator('svg').count()) !== 1) fail(`tabs: ${tabId} lacks an icon`)
        if ((await tab.getAttribute('aria-controls')) !== `settings-panel-${tabId}`) fail(`tabs: ${tabId} aria-controls is ${await tab.getAttribute('aria-controls')}`)
      }

      // Active pane header and fixed modal height across tabs.
      const dialogHeight = () =>
        dialog.evaluate((el) => el.closest('[data-slot="dialog-content"]').offsetHeight)
      const heightBefore = await dialogHeight()
      for (const tabId of TABS) {
        if (!(await selectSettingsTab(page, tabId, 'tabs walk'))) continue
        const title = (await dialog.locator('[data-testid="settings-pane-title"]').innerText()).trim()
        if (title !== TAB_LABELS[tabId]) fail(`tabs: ${tabId} pane title reads ${JSON.stringify(title)}`)
        const subtitle = (await dialog.locator('[data-testid="settings-pane-subtitle"]').innerText()).trim()
        if (!subtitle) fail(`tabs: ${tabId} pane subtitle is empty`)
        if ((await dialog.locator('[data-testid="settings-panel"]').count()) !== 1) fail(`tabs: ${tabId} should mount exactly one panel`)
        const selected = dialog.locator('[role="tab"][aria-selected="true"]')
        if ((await selected.count()) !== 1 || (await selected.getAttribute('data-testid')) !== `settings-tab-${tabId}`) {
          fail(`tabs: ${tabId} is not the single selected tab`)
        }
        const roving = await dialog.locator('[role="tab"][tabindex="0"]').count()
        if (roving !== 1) fail(`tabs: expected one roving tabindex=0 tab, got ${roving}`)
        const height = await dialogHeight()
        if (height !== heightBefore) fail(`tabs: modal height jumped on ${tabId} (${heightBefore} -> ${height})`)
        if (!(await noHorizontalOverflow(page))) fail(`tabs: horizontal overflow on ${tabId}`)
      }
      log('tabs: grouped sidebar, icons, active title/subtitle and fixed modal height hold across all six tabs')

      // Filter: matches title and setting keywords, narrows the groups, auto-selects the match.
      const search = dialog.locator('[data-testid="settings-search"]')
      await search.fill('passkey')
      await page.waitForTimeout(120)
      if ((await dialog.locator('[role="tab"]').count()) !== 1) fail('tabs: filtering passkey did not narrow to one tab')
      if ((await dialog.locator('[data-testid="settings-tab-security"]').count()) !== 1) fail('tabs: passkey filter did not keep the Passkey tab')
      if ((await dialog.locator('[data-testid="security-section"]').count()) !== 1) fail('tabs: passkey filter did not select the Passkey panel')
      if ((await dialog.locator('[data-testid="settings-group-preferences"]').count()) !== 0) fail('tabs: empty groups still render under filter')
      await search.fill('chime')
      await page.waitForTimeout(120)
      if ((await dialog.locator('[role="tab"]').count()) !== 1 || (await dialog.locator('[data-testid="settings-tab-notifications"]').count()) !== 1) {
        fail('tabs: chime filter did not find Notifications')
      }
      await search.fill('zzzz-no-such')
      await page.waitForTimeout(120)
      if ((await dialog.locator('[role="tab"]').count()) !== 0) fail('tabs: unmatched filter still shows tabs')
      if ((await dialog.locator('[data-testid="settings-no-matches"]').count()) !== 1) fail('tabs: unmatched filter has no no-matches note')
      if ((await dialog.locator('[data-testid="settings-empty"]').count()) !== 1) fail('tabs: unmatched filter has no empty state')
      await search.fill('')
      await page.waitForTimeout(120)
      if ((await dialog.locator('[role="tab"]').count()) !== 6) fail('tabs: clearing the filter did not restore all six tabs')
      await selectSettingsTab(page, 'general', 'tabs filter reset')
      log('tabs: filter matches titles/keywords, narrows groups and handles no matches')

      // Arrow keys move selection and focus (roving tabindex), wrapping at both ends.
      const generalTab = dialog.locator('[data-testid="settings-tab-general"]')
      await generalTab.focus()
      const key = async (k) => {
        await page.keyboard.press(k)
        await page.waitForTimeout(80)
        return page.evaluate(() => ({
          focus: document.activeElement?.getAttribute('data-testid') ?? null,
          selected:
            document
              .querySelector('[data-testid="settings-dialog"] [role="tab"][aria-selected="true"]')
              ?.getAttribute('data-testid') ?? null,
        }))
      }
      let nav = await key('ArrowDown')
      if (nav.focus !== 'settings-tab-layout' || nav.selected !== 'settings-tab-layout') fail(`tabs: ArrowDown from General gave ${JSON.stringify(nav)}`)
      nav = await key('ArrowDown')
      if (nav.focus !== 'settings-tab-appearance' || nav.selected !== 'settings-tab-appearance') fail(`tabs: second ArrowDown gave ${JSON.stringify(nav)}`)
      nav = await key('ArrowUp')
      if (nav.focus !== 'settings-tab-layout' || nav.selected !== 'settings-tab-layout') fail(`tabs: ArrowUp gave ${JSON.stringify(nav)}`)
      nav = await key('ArrowLeft')
      if (nav.focus !== 'settings-tab-general' || nav.selected !== 'settings-tab-general') fail(`tabs: ArrowLeft gave ${JSON.stringify(nav)}`)
      nav = await key('ArrowUp')
      if (nav.focus !== 'settings-tab-system' || nav.selected !== 'settings-tab-system') fail(`tabs: ArrowUp wrap gave ${JSON.stringify(nav)}`)
      nav = await key('Home')
      if (nav.focus !== 'settings-tab-general' || nav.selected !== 'settings-tab-general') fail(`tabs: Home gave ${JSON.stringify(nav)}`)
      nav = await key('End')
      if (nav.focus !== 'settings-tab-system' || nav.selected !== 'settings-tab-system') fail(`tabs: End gave ${JSON.stringify(nav)}`)
      nav = await key('ArrowDown')
      if (nav.focus !== 'settings-tab-general' || nav.selected !== 'settings-tab-general') fail(`tabs: ArrowDown wrap gave ${JSON.stringify(nav)}`)
      log('tabs: arrow keys, Home and End move selection and focus with wrap-around')

      // No Antigravity account switcher anywhere in Settings.
      for (const tabId of TABS) {
        await selectSettingsTab(page, tabId, 'tabs no-agy')
        if ((await dialog.locator('[data-testid="agy-account-switcher"]').count()) !== 0) fail(`tabs: Antigravity switcher renders in ${tabId}`)
        if ((await dialog.innerText()).includes('Antigravity Accounts')) fail(`tabs: Antigravity Accounts heading renders in ${tabId}`)
      }
      await escapeClose(page, 'tabs close')
    }
  } finally {
    await ctx.close()
  }

  // Phone: list -> detail with Back, tap targets >= 36px, no overflow.
  console.log('\n== phone settings list and Back (390x844) ==')
  const { ctx: pctx, page: ppage } = await openPage({ width: 390, height: 844 })
  try {
    await ppage.locator('[data-testid="settings-open-header-phone"]:visible').first().click()
    if (await waitSettingsOpen(ppage, 'phone list open')) {
      const dialog = settingsDialog(ppage)
      const list = dialog.locator('[data-testid="settings-phone-list"]')
      if ((await list.count()) !== 1) fail('phone list: list view missing')
      if ((await dialog.locator('[data-testid="settings-detail"]').count()) !== 0) fail('phone list: detail view should be closed initially')
      const tabHeights = await dialog.locator('[role="tab"]').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))
      if (tabHeights.length !== 6) fail(`phone list: expected 6 rows, got ${tabHeights.length}`)
      if (tabHeights.some((h) => h < 36)) fail(`phone list: tap targets below 36px: ${tabHeights.map((h) => Math.round(h)).join(',')}`)
      if (!(await noHorizontalOverflow(ppage))) fail('phone list: horizontal overflow')

      if (await selectSettingsTab(ppage, 'appearance', 'phone list appearance')) {
        if ((await list.count()) !== 0) fail('phone detail: list still visible after opening a section')
        const detail = dialog.locator('[data-testid="settings-detail"]')
        if ((await detail.count()) !== 1) fail('phone detail: detail view missing')
        if ((await dialog.locator('[data-testid="appearance-section"]').count()) !== 1) fail('phone detail: Appearance section missing')
        if ((await dialog.locator('[data-testid="settings-pane-title"]').innerText()).trim() !== 'Appearance') fail('phone detail: pane title does not name Appearance')
        const back = dialog.locator('[data-testid="settings-phone-back"]')
        if ((await back.count()) !== 1) fail('phone detail: Back button missing')
        else {
          const backBox = await back.boundingBox()
          if (!backBox || backBox.height < 36) fail(`phone detail: Back tap target is ${backBox ? Math.round(backBox.height) : 'missing'}px`)
          if ((await back.getAttribute('aria-label')) !== 'Back to settings sections') fail('phone detail: Back aria-label is wrong')
          if ((await back.innerText()).trim() !== 'Back') fail(`phone detail: Back reads ${JSON.stringify(await back.innerText())}`)
        }
        if (!(await noHorizontalOverflow(ppage))) fail('phone detail: horizontal overflow')

        // Every tab reachable from the phone detail view via Back.
        for (const tabId of TABS) {
          if (!(await selectSettingsTab(ppage, tabId, 'phone walk'))) continue
          if ((await dialog.locator(`[id="settings-panel-${tabId}"]`).count()) !== 1) fail(`phone detail: ${tabId} panel missing`)
          if (!(await noHorizontalOverflow(ppage))) fail(`phone detail: horizontal overflow on ${tabId}`)
        }
        await selectSettingsTab(ppage, 'appearance', 'phone back setup')
        await dialog.locator('[data-testid="settings-phone-back"]').click()
        await ppage.waitForTimeout(120)
        if ((await list.count()) !== 1) fail('phone back: Back did not return to the list')
        if ((await dialog.locator('[data-testid="settings-detail"]').count()) !== 0) fail('phone back: detail stayed mounted after Back')
        const focused = await ppage.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null)
        if (focused !== 'settings-tab-appearance') fail(`phone back: focus returned to ${focused} instead of the Appearance row`)
        log('phone: list opens one section at a time with a large Back and focus returns to the row')
      }
      await escapeClose(ppage, 'phone list close')
    }
  } finally {
    await pctx.close()
  }
}

// ---- Appearance controls persist in their existing device preferences ----
{
  console.log('\n== appearance persistence (1440x900) ==')
  const { ctx, page } = await openPage({ width: 1440, height: 900 })
  try {
    await page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first().click()
    if (await waitSettingsOpen(page, 'persistence open')) {
      await selectSettingsTab(page, 'appearance', 'persistence appearance')
      const section = page.locator('[data-testid="settings-dialog"] [data-testid="appearance-section"]')
      const dataset = () => page.evaluate(() => ({ ...document.documentElement.dataset }))
      let ds = await dataset()
      if (ds.scheme !== 'catppuccin' || ds.paneTint !== 'subtle') fail(`persistence: fresh defaults ${ds.scheme}/${ds.paneTint}`)

      // Distinct theme per column is on by default on desktop with >1 column.
      const distinct = section.locator('[data-testid="settings-distinct-themes"]')
      if ((await distinct.count()) !== 1) fail('persistence: distinct theme per column toggle missing')
      else {
        if ((await distinct.getAttribute('aria-checked')) !== 'true') fail('persistence: distinct theme per column is not on by default')
        if ((await distinct.getAttribute('data-state')) === 'checked') {
          await distinct.click()
          await page.waitForTimeout(150)
          if ((await distinct.getAttribute('aria-checked')) !== 'false') fail('persistence: distinct theme per column did not toggle off')
          const profiles = await page.evaluate(() => {
            try {
              return JSON.parse(localStorage.getItem('amaryl.cockpit.profiles.v1') || 'null')
            } catch {
              return null
            }
          })
          const uniform = profiles?.profiles && Object.values(profiles.profiles).some((p) => p?.themeChoice === 'uniform')
          if (!uniform) fail('persistence: distinct theme toggle did not persist to the layout profiles document')
          else log('appearance: distinct theme per column defaults on and persists off')
        } else {
          fail('persistence: distinct theme switch is disabled on desktop with >1 column')
        }
      }

      // Transcript text size S/M/L.
      const sizeGroup = section.locator('[role="radiogroup"][aria-label="Transcript text size"]')
      const sizeL = sizeGroup.locator('[role="radio"]:has-text("L")')
      if ((await sizeGroup.count()) !== 1 || (await sizeL.count()) !== 1) fail('persistence: transcript text size radios missing')
      else {
        await sizeL.click()
        await page.waitForTimeout(100)
        const stored = await page.evaluate(() => localStorage.getItem('amaryl:transcript-size'))
        if (stored !== 'l') fail(`persistence: transcript size stored as ${stored}`)
        if ((await dataset()).transcriptSize !== 'l') fail('persistence: transcript size not applied to the root')
        else log('appearance: transcript text size persists S/M/L')
      }

      // Pane tint Off / Subtle / Strong.
      const tint = section.locator('[role="radiogroup"][aria-label="Pane tint"]')
      await tint.locator('[role="radio"]:has-text("Strong")').click()
      if ((await dataset()).paneTint !== 'strong') fail('persistence: pane tint Strong not applied')

      // Colour scheme (existing appearance store).
      await section.locator('[role="radio"][data-swatch="midnight"]').click()
      await page.waitForTimeout(100)
      ds = await dataset()
      if (ds.scheme !== 'midnight') fail(`persistence: scheme not applied (${ds.scheme})`)
      const appearance = await page.evaluate(() => localStorage.getItem('amaryl:appearance'))
      if (!appearance || !appearance.includes('midnight')) fail(`persistence: appearance key is ${appearance}`)

      await escapeClose(page, 'persistence close')
      await page.reload()
      await page.locator('.am-app').waitFor({ timeout: 15000 })
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(300)
      ds = await dataset()
      if (ds.scheme !== 'midnight' || ds.paneTint !== 'strong') fail(`persistence: after reload scheme/tint is ${ds.scheme}/${ds.paneTint}`)
      if (ds.transcriptSize !== 'l') fail(`persistence: after reload transcript size is ${ds.transcriptSize}`)
      if (ds.scheme === 'midnight' && ds.paneTint === 'strong' && ds.transcriptSize === 'l')
        log('appearance: scheme, pane tint and transcript size survive a reload')

      // Reopen and verify the controls reflect the stored choices.
      await page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first().click()
      if (await waitSettingsOpen(page, 'persistence reopen')) {
        await selectSettingsTab(page, 'appearance', 'persistence reopen appearance')
        const s2 = page.locator('[data-testid="settings-dialog"] [data-testid="appearance-section"]')
        if ((await s2.locator('[role="radio"][data-swatch="midnight"]').getAttribute('aria-checked')) !== 'true')
          fail('persistence: scheme radio not restored after reload')
        if ((await s2.locator('[role="radiogroup"][aria-label="Pane tint"] [role="radio"]:has-text("Strong")').getAttribute('aria-checked')) !== 'true')
          fail('persistence: tint radio not restored after reload')
        if ((await s2.locator('[role="radiogroup"][aria-label="Transcript text size"] [role="radio"]:has-text("L")').getAttribute('aria-checked')) !== 'true')
          fail('persistence: transcript size radio not restored after reload')
        await escapeClose(page, 'persistence reopen Esc')
      }
    }
  } finally {
    await ctx.close()
  }
}


// ---- Alerts & Auth: push status/toggles, passkey enrollment, no account switcher ----
{
  console.log('\n== Alerts & Auth (1440x900) ==')
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`alerts-auth pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`alerts-auth console: ${m.text()}`)
  })

  await page.addInitScript(() => {
    let currentSub = null
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      value: {
        get permission() {
          return 'granted'
        },
        requestPermission: async () => 'granted',
      },
    })
    const fakeReg = {
      pushManager: {
        getSubscription: async () => currentSub,
        subscribe: async () => {
          currentSub = {
            endpoint: 'https://web.push.apple.com/QSettingsPushSubscription1',
            getKey: (name) => new Uint8Array(name === 'p256dh' ? 65 : 16).fill(7).buffer,
            unsubscribe: async () => {
              currentSub = null
              return true
            },
          }
          return currentSub
        },
      },
    }
    if (!('PushManager' in window)) {
      Object.defineProperty(window, 'PushManager', { configurable: true, value: function PushManager() {} })
    }
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: async () => fakeReg,
        register: async () => fakeReg,
        ready: Promise.resolve(fakeReg),
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    })
  })

  const demoVapidKey =
    'B' + 'EREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREQ'
  let subscribeCalls = 0
  let testCalls = 0
  let unsubscribeCalls = 0
  await ctx.route('**/api/push/vapid-key', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ enabled: true, configured: true, public_key: demoVapidKey, mode: 'edge' }),
    }),
  )
  await ctx.route('**/api/push/subscribe', (route) => {
    const method = route.request().method()
    if (method === 'POST') {
      subscribeCalls += 1
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, mode: 'edge' }) })
    }
    if (method === 'DELETE') {
      unsubscribeCalls += 1
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, deleted: true }),
      })
    }
    return route.continue()
  })
  await ctx.route('**/api/push/test', (route) => {
    testCalls += 1
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, enabled: true, configured: true, attempted: 1, delivered: 1, expired_count: 0 }),
    })
  })

  // Two Antigravity accounts are configured for this whole block. The switcher is a quota/
  // pool operation and lives in Fleet -> Usage & Quotas (agyAccountSwitcher.e2e.mjs), so this
  // only proves Settings never renders it even when it could; no switch is driven from here.
  const accountsPayload = accountFixture('primary')
  await ctx.route('**/api/agy/accounts**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(accountsPayload),
    }),
  )
  // Send test alert is a challenge-signed write: give it a demo-bypass challenge, so it needs
  // no authenticator (the fixture server routes no challenge itself).
  await ctx.route('**/api/auth/challenge', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
    }),
  )

  try {
    await page.goto(`${BASE}/?fresh=${Date.now()}-${Math.random()}#/`)
    await page.locator('.am-app').waitFor({ timeout: 15000 })
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(300)

    // The rail's header is the Inbox | Stage | Feed strip with its Artifacts link, and the rail still
    // never carries the persistent Push alerts card.
    await page.keyboard.press('Control+i')
    const rail = page.locator('[data-testid="inbox-rail"]')
    await rail.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('alerts-auth: rail did not open'))
    const tabsOk = await assertRailTabs(rail, 'alerts-auth', fail)
    if ((await rail.locator('[data-testid="push-alert-card"]').count()) !== 0) {
      fail('alerts-auth: persistent Push alerts card still renders inside the rail')
    } else if ((await rail.innerText()).includes('Push alerts')) {
      fail('alerts-auth: persistent Push alerts card copy still renders inside the rail')
    } else if (tabsOk) {
      log('alerts-auth: right rail renders the unified inbox without Push alerts')
    }
    const closeRail = page.locator('[data-testid="inbox-rail"] button[aria-label="Close feedbar"]')
    if ((await closeRail.count()) > 0) await closeRail.click()
    await page.waitForTimeout(150)

    // Open Settings via the sidebar footer gear.
    await page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first().click()
    if (await waitSettingsOpen(page, 'alerts auth open')) {
      await selectSettingsTab(page, 'notifications', 'alerts auth notifications')
      const alerts = page.locator('[data-testid="settings-dialog"] [data-testid="notifications-section"]')

      // Push status and toggles.
      const pushCard = alerts.locator('[data-testid="push-alert-card"]')
      await pushCard.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('alerts-auth: push card missing from Settings'))
      if ((await pushCard.count()) === 1) {
        const quiet = await pushCard.locator('[data-testid="push-status-quiet"]').innerText().catch(() => '')
        if (quiet !== 'Off on this device') fail(`alerts-auth: push status is ${JSON.stringify(quiet)}`)
        await pushCard.getByRole('button', { name: 'Enable' }).click()
        await pushCard
          .getByRole('button', { name: 'Send test alert' })
          .waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => fail('alerts-auth: enabling push did not expose Send test alert'))
        if (subscribeCalls !== 1) fail(`alerts-auth: expected 1 subscribe call, got ${subscribeCalls}`)
        await pushCard.getByRole('button', { name: 'Send test alert' }).click()
        await page
          .waitForFunction(
            () =>
              document
                .querySelector('[data-testid="settings-dialog"] [data-testid="push-alert-card"]')
                ?.textContent?.includes('Test alert sent'),
            null,
            { timeout: 5000 },
          )
          .catch(() => fail('alerts-auth: Test alert sent feedback missing'))
        if (testCalls !== 1) fail(`alerts-auth: expected 1 push test call, got ${testCalls}`)
        await pushCard.getByRole('button', { name: 'Disable' }).click()
        await pushCard
          .getByRole('button', { name: 'Enable' })
          .waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => fail('alerts-auth: disabling push did not restore Enable'))
        if (unsubscribeCalls !== 1) fail(`alerts-auth: expected 1 unsubscribe call, got ${unsubscribeCalls}`)

        const inTab = pushCard.getByRole('switch', { name: /in-tab alerts/i })
        await inTab.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('alerts-auth: in-tab alerts toggle missing'))
        if ((await inTab.getAttribute('aria-checked')) !== 'false') fail('alerts-auth: in-tab alerts should default off')
        await inTab.click()
        await page.waitForTimeout(120)
        if ((await inTab.getAttribute('aria-checked')) !== 'true') fail('alerts-auth: in-tab alerts did not toggle on')
        const browserPref = await page.evaluate(() => localStorage.getItem('amaryl.notify.browser.v1'))
        if (browserPref !== '1') fail(`alerts-auth: in-tab alerts pref is ${browserPref}`)
        const chime = pushCard.getByRole('switch', { name: /chime/i })
        await chime.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('alerts-auth: chime toggle missing'))
        if ((await chime.getAttribute('aria-checked')) !== 'false') fail('alerts-auth: chime should default muted')
        await chime.click()
        await page.waitForTimeout(120)
        if ((await chime.getAttribute('aria-checked')) !== 'true') fail('alerts-auth: chime did not toggle on')
        const chimePref = await page.evaluate(() => localStorage.getItem('amaryl.notify.chime.v1'))
        if (chimePref !== '1') fail(`alerts-auth: chime pref is ${chimePref}`)
        log('alerts-auth: push status, Enable/Disable/Send test and in-tab/chime toggles work in Settings')
      }

      // Passkey status and enrollment reuse the existing EnrollDialog.
      await selectSettingsTab(page, 'security', 'alerts auth security')
      const security = page.locator('[data-testid="settings-dialog"] [data-testid="security-section"]')
      const passkeyStatus = security.locator('[data-testid="settings-passkey-status"]')
      const passkeyText = await passkeyStatus.innerText().catch(() => '')
      if (!passkeyText.includes('Passkey enrolled')) fail(`alerts-auth: passkey status is ${JSON.stringify(passkeyText)}`)
      const enrollBtn = security.locator('[data-testid="settings-enroll-passkey"]')
      if ((await enrollBtn.count()) !== 1) fail('alerts-auth: Settings has no Enroll a passkey button')
      else {
        await enrollBtn.click()
        let enrollmentReady = true
        await page
          .waitForFunction(
            () => [...document.querySelectorAll('[role="dialog"]')].some((d) => d.textContent?.includes('Enrollment token')),
            null,
            { timeout: 5000 },
          )
          .catch(() => {
            enrollmentReady = false
            fail('alerts-auth: Enroll a passkey did not open the enrollment dialog')
          })
        if (enrollmentReady) {
          await page
            .waitForFunction(
              () =>
                [...document.querySelectorAll('[role="dialog"]')].some(
                  (d) => d.textContent?.includes('Enrollment token') && !!document.activeElement && d.contains(document.activeElement),
                ),
              null,
              { timeout: 5000 },
            )
            .catch(() => {
              enrollmentReady = false
              fail('alerts-auth: enrollment dialog did not take focus')
            })
        }
        if (enrollmentReady) {
          await page.keyboard.press('Escape')
          await page
            .waitForFunction(
              () => [...document.querySelectorAll('[role="dialog"]')].every((d) => !d.textContent?.includes('Enrollment token')),
              null,
              { timeout: 5000 },
            )
            .catch(() => fail('alerts-auth: Escape did not close the enrollment dialog'))
          if ((await settingsDialog(page).count()) !== 1) {
            fail('alerts-auth: closing enrollment also closed Settings')
          } else {
            const focusBack = await enrollBtn.evaluate((el) => document.activeElement === el).catch(() => false)
            if (!focusBack) fail('alerts-auth: focus did not return to the Enroll a passkey button')
            else log('alerts-auth: passkey status shows and Enroll a passkey opens the existing dialog from Settings')
          }
        }
      }

      // The Antigravity account switcher is gone from Settings, even with two accounts configured.
      let switcherFound = false
      let agyHeading = false
      for (const tabId of TABS) {
        await selectSettingsTab(page, tabId, 'alerts auth no-agy')
        if ((await settingsDialog(page).locator('[data-testid="agy-account-switcher"]').count()) !== 0) switcherFound = true
        if ((await settingsDialog(page).innerText()).includes('Antigravity Accounts')) agyHeading = true
      }
      if (switcherFound) {
        fail('alerts-auth: Antigravity account switcher still renders in Settings')
      } else if (agyHeading) {
        fail('alerts-auth: an Antigravity Accounts heading still renders in Settings')
      } else {
        log('alerts-auth: no Antigravity account switcher in any Settings tab')
      }
      await escapeClose(page, 'alerts auth close')

      // Device toggles survive a reload (active-account persistence is gated in Fleet usage).
      await page.reload()
      await page.locator('.am-app').waitFor({ timeout: 15000 })
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(300)
      await page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first().click()
      if (await waitSettingsOpen(page, 'alerts auth reload')) {
        await selectSettingsTab(page, 'notifications', 'alerts auth reload notifications')
        const alerts2 = page.locator('[data-testid="settings-dialog"] [data-testid="notifications-section"]')
        const card2 = alerts2.locator('[data-testid="push-alert-card"]')
        const inTab2 = card2.getByRole('switch', { name: /in-tab alerts/i })
        if ((await inTab2.getAttribute('aria-checked')) !== 'true')
          fail('alerts-auth: in-tab alerts toggle did not persist after reload')
        const chime2 = card2.getByRole('switch', { name: /chime/i })
        if ((await chime2.getAttribute('aria-checked')) !== 'true')
          fail('alerts-auth: chime toggle did not persist after reload')
        let switcherAfter = false
        for (const tabId of TABS) {
          await selectSettingsTab(page, tabId, 'alerts auth reload no-agy')
          if ((await settingsDialog(page).locator('[data-testid="agy-account-switcher"]').count()) !== 0) switcherAfter = true
        }
        if (switcherAfter) {
          fail('alerts-auth: Antigravity account switcher renders in Settings after reload')
        }
        log('alerts-auth: push toggles survive a reload, and no account switcher returns')
        await escapeClose(page, 'alerts auth reload Esc')
      }
    }
  } finally {
    await ctx.close()
  }
}

// ---- Sidebar & Layout: active workers display, feed rail auto-hide, per-viewport reset ----
{
  console.log('\n== Sidebar & Layout (1440x900) ==')
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`sidebar-layout pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`sidebar-layout console: ${m.text()}`)
  })

  const settle = async () => {
    await page.locator('.am-app').waitFor({ timeout: 15000 })
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(300)
  }
  const reload = async () => {
    await page.reload()
    await settle()
  }
  const openFresh = async (tag) => {
    await fetch(`${BASE}/__fixture/workers?mix=default`)
    await page.goto(`${BASE}/?fresh=sidebar-${tag}-${Date.now()}#/`)
    await settle()
  }
  const openGear = async (label) => {
    await page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first().click()
    return waitSettingsOpen(page, label)
  }
  const generalSection = () => page.locator('[data-testid="settings-dialog"] [data-testid="general-section"]')
  const layoutSection = () => page.locator('[data-testid="settings-dialog"] [data-testid="sidebar-layout-section"]')
  const sideWorkers = () => page.locator('.am-sidebar[data-variant="side"] [data-testid="active-workers"]')
  const workerFacts = () =>
    sideWorkers().evaluate((el) => {
      const shown = (n) => n.getClientRects().length > 0
      return {
        expanded: el.querySelector('[data-testid="worker-summary"]')?.getAttribute('aria-expanded') ?? null,
        summary: el.querySelector('[data-testid="active-workers-summary"]')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        rows: [...el.querySelectorAll('[data-worker-row]:not([data-worker-row$=":recent"])')]
          .filter(shown)
          .map((r) => r.getAttribute('data-worker-row')),
      }
    })

  try {
    // 1. Active workers display defaults to Needs attention only and switches to All.
    await openFresh('workers')
    let wf = await workerFacts()
    if (wf.expanded !== 'false' || wf.rows.length !== 2) {
      fail(`sidebar-layout: fresh workers should be summary + 2 exception rows (${JSON.stringify(wf)})`)
    } else {
      log(`sidebar-layout: fresh sidebar defaults to Needs attention only (${wf.summary}; ${wf.rows.length} exception rows)`)
    }
    if (await openGear('sidebar-layout workers open')) {
      const section = generalSection()
      const group = section.locator('[role="radiogroup"][aria-label="Active workers display"]')
      if ((await group.count()) !== 1) {
        fail('sidebar-layout: Active workers display radiogroup missing')
      } else {
        const attention = group.locator('[role="radio"][data-workers-display="attention"]')
        const all = group.locator('[role="radio"][data-workers-display="all"]')
        if ((await attention.count()) !== 1 || (await all.count()) !== 1) {
          fail('sidebar-layout: active workers display radios missing')
        } else {
          if ((await attention.getAttribute('aria-checked')) !== 'true') {
            fail('sidebar-layout: Needs attention only is not the default choice')
          }
          if (!/Needs attention only/.test(await attention.innerText())) {
            fail(`sidebar-layout: attention radio reads ${JSON.stringify(await attention.innerText())}`)
          }
          if ((await all.innerText()).trim() !== 'All') {
            fail(`sidebar-layout: All radio reads ${JSON.stringify(await all.innerText())}`)
          }
          await all.click()
          await page.waitForTimeout(200)
          if ((await all.getAttribute('aria-checked')) !== 'true') fail('sidebar-layout: All did not become selected')
          const stored = JSON.parse((await page.evaluate(() => localStorage.getItem('amaryl.sidebar.sections.v1'))) ?? '{}')
          if (stored.workers !== true) {
            fail(`sidebar-layout: All did not persist under the sidebar sections key (${JSON.stringify(stored)})`)
          }
          wf = await workerFacts()
          if (wf.expanded !== 'true' || wf.rows.length !== 6) {
            fail(`sidebar-layout: All did not expand the mounted sidebar to 6 workers (${JSON.stringify(wf)})`)
          } else {
            log('sidebar-layout: choosing All expands the sidebar workers and persists in the existing rail prefs')
          }
          await escapeClose(page, 'sidebar-layout workers Esc')
          await reload()
          wf = await workerFacts()
          if (wf.expanded !== 'true' || wf.rows.length !== 6) {
            fail(`sidebar-layout: All did not survive a reload (${JSON.stringify(wf)})`)
          } else {
            log('sidebar-layout: All survives a reload')
          }
          if (await openGear('sidebar-layout workers reopen')) {
            const all2 = generalSection().locator('[role="radiogroup"][aria-label="Active workers display"] [role="radio"][data-workers-display="all"]')
            if ((await all2.getAttribute('aria-checked')) !== 'true') {
              fail('sidebar-layout: Settings did not reflect stored All after reload')
            }
            await generalSection().locator('[role="radio"][data-workers-display="attention"]').click()
            await page.waitForTimeout(200)
            wf = await workerFacts()
            if (wf.expanded !== 'false' || wf.rows.length !== 2) {
              fail(`sidebar-layout: Needs attention only did not return to summary + 2 exception rows (${JSON.stringify(wf)})`)
            } else {
              log('sidebar-layout: choosing Needs attention only restores the summary + exception rows')
            }
            const stored2 = JSON.parse((await page.evaluate(() => localStorage.getItem('amaryl.sidebar.sections.v1'))) ?? '{}')
            if (stored2.workers !== false) {
              fail(`sidebar-layout: Needs attention only did not persist (${JSON.stringify(stored2)})`)
            }
            await escapeClose(page, 'sidebar-layout workers close')
          }
        }
      }
    }

    // 2. Feed rail auto-hide: default on, off keeps the overlay open on click away, persists.
    await openFresh('feed')
    if (await openGear('sidebar-layout feed open')) {
      const autoHide = generalSection().locator('[data-testid="settings-feed-auto-hide"]')
      if ((await autoHide.count()) !== 1) {
        fail('sidebar-layout: feed rail auto-hide switch missing')
      } else {
        if ((await autoHide.getAttribute('aria-checked')) !== 'true') {
          fail('sidebar-layout: feed rail auto-hide is not on by default')
        }
        await autoHide.click()
        await page.waitForTimeout(150)
        if ((await autoHide.getAttribute('aria-checked')) !== 'false') fail('sidebar-layout: feed rail auto-hide did not toggle off')
        const pref = await page.evaluate(() => localStorage.getItem('amaryl.feed.autoHide.v1'))
        if (pref !== '0') fail(`sidebar-layout: auto-hide off stored as ${pref}`)
        await escapeClose(page, 'sidebar-layout feed Esc')

        await page.keyboard.press('Control+i')
        await page
          .locator('[data-testid="inbox-rail"]')
          .waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => fail('sidebar-layout: Ctrl+I did not open the feed rail overlay'))
        await page.mouse.click(40, 300)
        await page.waitForTimeout(300)
        if ((await page.locator('[data-testid="inbox-rail"]').count()) !== 1) {
          fail('sidebar-layout: click outside closed the rail even with auto-hide off')
        } else {
          log('sidebar-layout: auto-hide off keeps the overlay open on click away')
        }
        await page.keyboard.press('Escape')
        await page.waitForTimeout(250)
        if ((await page.locator('[data-testid="inbox-rail"]').count()) !== 0) {
          fail('sidebar-layout: Escape did not close the overlay with auto-hide off')
        }

        await reload()
        if (await openGear('sidebar-layout feed reload')) {
          const autoHide2 = generalSection().locator('[data-testid="settings-feed-auto-hide"]')
          if ((await autoHide2.getAttribute('aria-checked')) !== 'false') {
            fail('sidebar-layout: auto-hide off did not survive a reload')
          }
          await autoHide2.click()
          await page.waitForTimeout(150)
          const pref2 = await page.evaluate(() => localStorage.getItem('amaryl.feed.autoHide.v1'))
          if (pref2 !== '1') fail(`sidebar-layout: auto-hide on stored as ${pref2}`)
          await escapeClose(page, 'sidebar-layout feed reload Esc')

          await page.keyboard.press('Control+i')
          await page
            .locator('[data-testid="inbox-rail"]')
            .waitFor({ state: 'visible', timeout: 5000 })
            .catch(() => fail('sidebar-layout: Ctrl+I did not reopen the overlay after reload'))
          await page.mouse.click(40, 300)
          await page.waitForTimeout(300)
          if ((await page.locator('[data-testid="inbox-rail"]').count()) !== 0) {
            fail('sidebar-layout: click outside did not close the overlay with auto-hide on')
          } else {
            log('sidebar-layout: auto-hide on closes the overlay on click away and the choice persists')
          }
        }
      }
    }

    // 3. Per-viewport layout defaults and reset (only the chosen tier changes).
    await page.evaluate(() => {
      const s = (targetName, url, kind = 'opencode') => ({ kind, targetName, url })
      const e = { kind: 'opencode', targetName: '', url: null }
      // The app has already booted in this context and written the workspace-scoped key;
      // clear it so the next boot migrates the seeded legacy profiles into execution.
      localStorage.removeItem('amaryl.cockpit.workspaces.v1')
      localStorage.setItem(
        'amaryl.cockpit.profiles.v1',
        JSON.stringify({
          version: 1,
          profiles: {
            ultrawide: {
              version: 3,
              visible: 4,
              preset: 'row',
              slots: [
                s('lumen-park:oc', '/session/ses_lumen_park'),
                s('lumen-park:agy', 'agy-acp://lumen-park%3Aagy', 'agy'),
                s('quill-ferry:oc', '/session/ses_quill_ferry'),
                s('quill-ferry:agy', 'agy-acp://quill-ferry%3Aagy', 'agy'),
              ],
              sizes: [20, 30, 25, 25],
            },
            laptop: {
              version: 3,
              visible: 2,
              preset: 'row',
              slots: [
                s('lumen-park:oc', '/session/ses_lumen_park'),
                s('lumen-park:agy', 'agy-acp://lumen-park%3Aagy', 'agy'),
                e,
                e,
              ],
              sizes: [40, 60],
            },
            phone: {
              version: 3,
              visible: 1,
              slots: [s('lumen-park:oc', '/session/ses_lumen_park'), e, e, e],
              sizes: [100],
            },
          },
        }),
      )
    })
    await reload()
    if (await openGear('sidebar-layout reset open')) {
      await selectSettingsTab(page, 'layout', 'sidebar-layout reset layout')
      const readProfiles = () => page.evaluate(() => JSON.parse(localStorage.getItem('amaryl.cockpit.profiles.v1') || 'null'))
      const resetBtn = (tier) => layoutSection().locator(`[data-testid="settings-reset-layout-${tier}"]`)
      for (const tier of ['ultrawide', 'laptop', 'phone']) {
        if ((await resetBtn(tier).count()) !== 1) {
          fail(`sidebar-layout: reset button missing for ${tier}`)
        } else {
          log(`sidebar-layout: ${tier} exposes a reset control`)
        }
      }

      await resetBtn('ultrawide').click()
      await page.waitForTimeout(250)
      let profiles = await readProfiles()
      if (profiles.profiles.ultrawide.visible !== 4 || profiles.profiles.ultrawide.slots.some((s) => s.targetName)) {
        fail(`sidebar-layout: ultrawide reset is ${JSON.stringify(profiles.profiles.ultrawide)}`)
      } else if (
        profiles.profiles.laptop.slots[0]?.targetName !== 'lumen-park:oc' ||
        profiles.profiles.phone.slots[0]?.targetName !== 'lumen-park:oc'
      ) {
        fail('sidebar-layout: resetting ultrawide disturbed another viewport profile')
      } else {
        log('sidebar-layout: resetting Ultrawide restores its default and leaves Laptop and Phone intact')
      }

      await resetBtn('laptop').click()
      await page.waitForTimeout(400)
      profiles = await readProfiles()
      if (profiles.profiles.laptop.visible !== 2 || profiles.profiles.laptop.slots.some((s) => s.targetName)) {
        fail(`sidebar-layout: laptop reset is ${JSON.stringify(profiles.profiles.laptop)}`)
      } else {
        log('sidebar-layout: resetting the current Laptop layout restores the 2-column default')
      }

      await resetBtn('phone').click()
      await page.waitForTimeout(250)
      profiles = await readProfiles()
      if (profiles.profiles.phone.visible !== 1 || profiles.profiles.phone.slots.some((s) => s.targetName)) {
        fail(`sidebar-layout: phone reset is ${JSON.stringify(profiles.profiles.phone)}`)
      } else {
        log('sidebar-layout: resetting Phone restores the 1-column default')
      }
      await escapeClose(page, 'sidebar-layout reset close')
    }
  } finally {
    await ctx.close()
  }
}

// ---- System: board timezone, internals, telemetry export/wipe, Shortcuts stays shortcuts-only ----
{
  console.log('\n== System (1440x900) ==')
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`system pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`system console: ${m.text()}`)
  })
  const requests = { export: 0, wipe: 0 }
  page.on('request', (req) => {
    const url = req.url()
    if (req.method() === 'DELETE' && url.endsWith('/api/ui-telemetry')) requests.wipe += 1
    else if (req.method() === 'GET' && url.endsWith('/api/ui-telemetry/export')) requests.export += 1
  })
  try {
    await page.goto(`${BASE}/?fresh=system-${Date.now()}#/`)
    await page.locator('.am-app').waitFor({ timeout: 15000 })
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(300)
    await page.locator('.am-sidebar[data-variant="side"] [data-testid="settings-open-footer"]').first().click()
    if (await waitSettingsOpen(page, 'system open')) {
      await selectSettingsTab(page, 'system', 'system tab')
      const system = page.locator('[data-testid="settings-dialog"] [data-testid="system-section"]')
      await system.scrollIntoViewIfNeeded().catch(() => {})
      await waitAnimations(page)
      await page
        .waitForFunction(
          () => (document.querySelector('[data-testid="settings-timezone"]')?.textContent || '').includes('America/Los_Angeles'),
          null,
          { timeout: 10000 },
        )
        .catch(() => {})
      const zone = (await system.locator('[data-testid="settings-timezone"]').innerText()).trim()
      if (zone !== 'America/Los_Angeles') fail(`system: board timezone reads ${JSON.stringify(zone)}`)
      else log('system: board timezone names the configured board zone')
      const internals = (await system.locator('[data-testid="settings-internals"]').innerText()).replace(/\s+/g, ' ').trim()
      if (!internals.includes('fixture')) fail(`system: internals missing board version: ${JSON.stringify(internals)}`)
      else if (!/asks every 15s, board every 60s/.test(internals)) fail(`system: internals missing refresh cadence: ${JSON.stringify(internals)}`)
      else log(`system: version / refresh cadence internals read ${JSON.stringify(internals)}`)

      const telemetry = system.locator('[data-testid="settings-telemetry"]')
      if ((await telemetry.count()) !== 1) {
        fail('system: usage telemetry section missing')
      } else {
        const telemetryText = (await telemetry.innerText()).replace(/\s+/g, ' ').trim()
        if (!telemetryText.includes('on') || !telemetryText.includes('90 days')) {
          fail(`system: telemetry status/retention reads ${JSON.stringify(telemetryText.slice(0, 180))}`)
        }
        await telemetry.locator('button:has-text("Export my data")').click()
        const download = telemetry.locator('a[download="amaryl-ui-telemetry.json"]')
        await download.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
        if ((await download.count()) !== 1 || requests.export !== 1) {
          fail(`system: Export my data did not fetch and expose Download (requests ${requests.export})`)
        } else {
          log('system: Export my data fetches telemetry and exposes Download')
        }
        await telemetry.locator('button:has-text("Wipe stored events")').click()
        await page.waitForTimeout(250)
        if (requests.wipe !== 1 || (await telemetry.locator('a[download="amaryl-ui-telemetry.json"]').count()) !== 0) {
          fail(`system: Wipe stored events did not DELETE telemetry and clear the download (requests ${requests.wipe})`)
        } else {
          log('system: Wipe stored events DELETEs telemetry and clears the download')
        }
      }
      await escapeClose(page, 'system close')

      // The Shortcuts dialog lists keyboard shortcuts only.
      await page.locator('.am-sidebar[data-variant="side"] [aria-label="Shortcuts and help"]').first().click()
      const help = page.locator('[role="dialog"]').filter({ has: page.locator('text=Shortcuts').first() }).last()
      await help.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      const helpText = await help.innerText().catch(() => '')
      if (
        helpText.includes('Usage telemetry') ||
        helpText.includes('asks every') ||
        helpText.includes('America/Los_Angeles') ||
        helpText.includes('Export my data')
      ) {
        fail('system: Shortcuts dialog still carries internals or telemetry')
      } else if (helpText.includes('Quick Search')) {
        log('system: Shortcuts dialog lists keyboard shortcuts only')
      } else {
        fail('system: Shortcuts dialog missing keyboard shortcut list')
      }
      await page.keyboard.press('Escape')
      await help.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
    }
  } finally {
    await ctx.close()
  }
}

// ---- Appearance swatches and System internals stay inside their cards at every viewport ----
async function settingsControlsContainment(page) {
  return page.evaluate(() => {
    const cardFor = (el) => {
      let node = el.parentElement
      while (node) {
        if (
          node.classList.contains('overflow-hidden') &&
          node.classList.contains('rounded-lg') &&
          node.classList.contains('border')
        ) {
          return node
        }
        node = node.parentElement
      }
      return null
    }
    const check = (el) => {
      const card = cardFor(el)
      const rect = el.getBoundingClientRect()
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48)
      if (!card) return { text, missingCard: true }
      const box = card.getBoundingClientRect()
      const eps = 0.5
      return {
        text,
        card: (card.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48),
        rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
        contained:
          rect.left >= box.left - eps &&
          rect.right <= box.right + eps &&
          rect.top >= box.top - eps &&
          rect.bottom <= box.bottom + eps,
      }
    }
    const dialog = document.querySelector('[data-testid="settings-dialog"]')
    if (!dialog) return { swatches: [], internals: null, missingDialog: true }
    return {
      swatches: [...dialog.querySelectorAll('[data-swatch]')].map(check),
      internals: dialog.querySelector('[data-testid="settings-internals"]')
        ? check(dialog.querySelector('[data-testid="settings-internals"]'))
        : null,
    }
  })
}

function reportContainment(label, kind, results) {
  if (!results.length) {
    fail(`${label}: no ${kind} controls found`)
    return
  }
  for (const item of results) {
    if (item.missingCard) {
      fail(`${label}: ${kind} ${JSON.stringify(item.text)} has no Settings card ancestor`)
    } else if (!item.contained) {
      fail(
        `${label}: ${kind} ${JSON.stringify(item.text)} overflows its Settings card ` +
          `(element ${JSON.stringify(item.rect)} vs card ${JSON.stringify(item.box)})`,
      )
    }
  }
}

for (const vp of VIEWPORTS) {
  console.log(`\n== Settings control containment (${vp.name} ${vp.width}x${vp.height}) ==`)
  const { ctx, page } = await openPage({ width: vp.width, height: vp.height })
  try {
    const phone = vp.width <= 390
    if (phone) {
      await page.locator(`${phoneGear}:visible`).first().click()
    } else {
      await page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first().click()
    }
    if (await waitSettingsOpen(page, `${vp.name} containment`)) {
      await selectSettingsTab(page, 'appearance', `${vp.name} containment appearance`)
      const appearanceFacts = await settingsControlsContainment(page)
      reportContainment(vp.name, 'colour-scheme swatch', appearanceFacts.swatches)

      await selectSettingsTab(page, 'system', `${vp.name} containment system`)
      const systemFacts = await settingsControlsContainment(page)
      reportContainment(
        vp.name,
        'settings-internals',
        systemFacts.internals ? [systemFacts.internals] : [],
      )

      const badSwatches = appearanceFacts.swatches.filter((item) => !item.contained || item.missingCard)
      const badInternals = !systemFacts.internals || !systemFacts.internals.contained || systemFacts.internals.missingCard
      if (badSwatches.length === 0 && !badInternals) {
        log(`${vp.name}: all ${appearanceFacts.swatches.length} colour-scheme swatches and settings-internals sit inside their cards`)
      }
      await escapeClose(page, `${vp.name} containment close`)
    }
  } finally {
    await ctx.close()
  }
}

await browser.close()

for (const e of errors) fail(e)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nsettings gate: all checks passed')
