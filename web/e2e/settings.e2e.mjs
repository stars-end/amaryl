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
 *   6. the Alerts & Auth section hosts push status/Enable/Send test/Disable and
 *      the in-tab/chime toggles, passkey status + Enroll a passkey (the same
 *      EnrollDialog, stacked above Settings), and the Antigravity account
 *      switcher (gone from Fleet usage and the host popover) - all surviving a
 *      reload where device-prefs/account-state apply;
 *   7. the Feed rail no longer renders the persistent Push alerts card;
 *   8. the System section hosts the board timezone, version / refresh cadence
 *      internals and the usage-telemetry export/wipe controls, while the
 *      Shortcuts dialog lists keyboard shortcuts only.
 *
 * Writes PNGs (settings-appearance-*, settings-alerts-auth-*,
 * settings-sidebar-layout-* and settings-system-* at 3440x1440, 1440x900,
 * 390x844) to SHOTS_DIR for lead review; they are CI artifacts, never
 * committed.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'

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
  const section = page.locator('[data-testid="settings-dialog"] [data-testid="appearance-section"]')
  if ((await section.count()) !== 1) {
    fail(`${label}: Appearance section missing from Settings`)
    return false
  }
  const alerts = page.locator('[data-testid="settings-dialog"] [data-testid="alerts-auth-section"]')
  if ((await alerts.count()) !== 1) {
    fail(`${label}: Alerts & Auth section missing from Settings`)
    return false
  }
  const sidebarLayout = page.locator('[data-testid="settings-dialog"] [data-testid="sidebar-layout-section"]')
  if ((await sidebarLayout.count()) !== 1) {
    fail(`${label}: Sidebar & Layout section missing from Settings`)
    return false
  }
  const system = page.locator('[data-testid="settings-dialog"] [data-testid="system-section"]')
  if ((await system.count()) !== 1) {
    fail(`${label}: System section missing from Settings`)
    return false
  }
  if ((await alerts.locator('[data-testid="settings-enroll-passkey"]').count()) !== 1) {
    fail(`${label}: Enroll a passkey control missing from Settings Alerts & Auth`)
    return false
  }
  if ((await alerts.locator('[data-testid="push-alert-card"]').count()) !== 1) {
    fail(`${label}: push alerts card missing from Settings Alerts & Auth`)
    return false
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
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `settings-appearance-${vp.width}x${vp.height}.png`) })
        const alertsSection = page.locator('[data-testid="settings-dialog"] [data-testid="alerts-auth-section"]')
        await alertsSection.scrollIntoViewIfNeeded().catch(() => {})
        await waitAnimations(page)
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `settings-alerts-auth-${vp.width}x${vp.height}.png`) })
        const layoutSection = page.locator('[data-testid="settings-dialog"] [data-testid="sidebar-layout-section"]')
        await layoutSection.scrollIntoViewIfNeeded().catch(() => {})
        await waitAnimations(page)
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `settings-sidebar-layout-${vp.width}x${vp.height}.png`) })
        const systemSection = page.locator('[data-testid="settings-dialog"] [data-testid="system-section"]')
        await systemSection.scrollIntoViewIfNeeded().catch(() => {})
        await waitAnimations(page)
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `settings-system-${vp.width}x${vp.height}.png`) })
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
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `settings-appearance-${vp.width}x${vp.height}.png`) })
          const alertsSection = page.locator('[data-testid="settings-dialog"] [data-testid="alerts-auth-section"]')
          await alertsSection.scrollIntoViewIfNeeded().catch(() => {})
          await waitAnimations(page)
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `settings-alerts-auth-${vp.width}x${vp.height}.png`) })
          const layoutSection = page.locator('[data-testid="settings-dialog"] [data-testid="sidebar-layout-section"]')
          await layoutSection.scrollIntoViewIfNeeded().catch(() => {})
          await waitAnimations(page)
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `settings-sidebar-layout-${vp.width}x${vp.height}.png`) })
          const systemSection = page.locator('[data-testid="settings-dialog"] [data-testid="system-section"]')
          await systemSection.scrollIntoViewIfNeeded().catch(() => {})
          await waitAnimations(page)
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `settings-system-${vp.width}x${vp.height}.png`) })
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

// ---- Appearance controls persist in their existing device preferences ----
{
  console.log('\n== appearance persistence (1440x900) ==')
  const { ctx, page } = await openPage({ width: 1440, height: 900 })
  try {
    await page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first().click()
    if (await waitSettingsOpen(page, 'persistence open')) {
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


// ---- Alerts & Auth: push status/toggles, passkey enrollment, account switcher ----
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

  let activeId = 'primary'
  let switchCalls = 0
  let agySessionsCalls = 0
  const buildAccountsPayload = () => ({
    ok: true,
    active_account: activeId,
    accounts: [
      {
        id: 'primary',
        label: 'Primary',
        app_data_dir: 'antigravity-cli',
        active: activeId === 'primary',
        available: true,
        signed_in: true,
        gemini_5h_pct: 69,
        gemini_weekly_pct: 8,
        claude_5h_pct: 100,
        claude_weekly_pct: 100,
        groups: [
          {
            id: 'gemini',
            label: 'Gemini',
            primary: true,
            windows: [
              { id: '5h', label: '5h', left_pct: 69, used_pct: 31, resets_at: '' },
              { id: '7d', label: '7d', left_pct: 8, used_pct: 92, resets_at: '' },
            ],
          },
        ],
      },
      {
        id: 'secondary',
        label: 'Secondary',
        app_data_dir: 'antigravity-secondary',
        active: activeId === 'secondary',
        available: true,
        signed_in: true,
        gemini_5h_pct: 94,
        gemini_weekly_pct: 86,
        claude_5h_pct: 100,
        claude_weekly_pct: 92,
        groups: [
          {
            id: 'gemini',
            label: 'Gemini',
            primary: true,
            windows: [
              { id: '5h', label: '5h', left_pct: 94, used_pct: 6, resets_at: '' },
              { id: '7d', label: '7d', left_pct: 86, used_pct: 14, resets_at: '' },
            ],
          },
        ],
      },
    ],
  })
  await ctx.route('**/api/auth/challenge', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
    }),
  )
  await ctx.route('**/api/usage**', async (route) => {
    const res = await route.fetch()
    const base = await res.json()
    const acctData = buildAccountsPayload()
    const activeRow = acctData.accounts.find((a) => a.active) || acctData.accounts[0]
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...base,
        agy: {
          ...base.agy,
          available: true,
          active_account: activeId,
          groups: activeRow.groups,
          accounts: acctData.accounts,
        },
      }),
    })
  })
  await ctx.route('**/api/agy/accounts**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(buildAccountsPayload()),
    }),
  )
  await ctx.route('**/api/agy/sessions', (route) => {
    if (route.request().method() === 'GET') agySessionsCalls += 1
    return route.continue()
  })
  await ctx.route('**/api/agy/account', (route) => {
    switchCalls += 1
    const body = route.request().postDataJSON() || {}
    if (!body.challenge_id || body.account_id !== 'secondary') {
      fail(`alerts-auth: unexpected POST /api/agy/account payload: ${JSON.stringify(body)}`)
    }
    activeId = body.account_id || 'secondary'
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...buildAccountsPayload(), switched: true }),
    })
  })

  try {
    await page.goto(`${BASE}/?fresh=${Date.now()}-${Math.random()}#/`)
    await page.locator('.am-app').waitFor({ timeout: 15000 })
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(300)

    // The rail is the unified inbox now (no Inbox/Feed tabs) and still never carries the persistent Push alerts card.
    await page.keyboard.press('Control+i')
    const rail = page.locator('[data-testid="inbox-rail"]')
    await rail.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('alerts-auth: rail did not open'))
    if ((await rail.locator('[data-testid="inbox-rail-tab-inbox"], [data-testid="inbox-rail-tab-feed"], [role="tab"]').count()) !== 0) {
      fail('alerts-auth: Inbox/Feed tabs still render in the rail')
    } else if ((await rail.locator('[data-testid="push-alert-card"]').count()) !== 0) {
      fail('alerts-auth: persistent Push alerts card still renders inside the rail')
    } else if ((await rail.innerText()).includes('Push alerts')) {
      fail('alerts-auth: persistent Push alerts card copy still renders inside the rail')
    } else {
      log('alerts-auth: right rail renders the unified inbox without Push alerts or tabs')
    }
    const closeRail = page.locator('[data-testid="inbox-rail"] button[aria-label="Close feedbar"]')
    if ((await closeRail.count()) > 0) await closeRail.click()
    await page.waitForTimeout(150)

    // Open Settings via the sidebar footer gear.
    await page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first().click()
    if (await waitSettingsOpen(page, 'alerts auth open')) {
      const alerts = page.locator('[data-testid="settings-dialog"] [data-testid="alerts-auth-section"]')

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
      const passkeyStatus = alerts.locator('[data-testid="settings-passkey-status"]')
      const passkeyText = await passkeyStatus.innerText().catch(() => '')
      if (!passkeyText.includes('Passkey enrolled')) fail(`alerts-auth: passkey status is ${JSON.stringify(passkeyText)}`)
      const enrollBtn = alerts.locator('[data-testid="settings-enroll-passkey"]')
      if ((await enrollBtn.count()) !== 1) fail('alerts-auth: Settings has no Enroll a passkey button')
      else {
        await enrollBtn.click()
        await page
          .waitForFunction(
            () => [...document.querySelectorAll('[role="dialog"]')].some((d) => d.textContent?.includes('Enrollment token')),
            null,
            { timeout: 5000 },
          )
          .catch(() => fail('alerts-auth: Enroll a passkey did not open the enrollment dialog'))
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

      // Antigravity account switcher.
      const agy = alerts.locator('[data-testid="agy-account-switcher"]')
      await agy
        .waitFor({ state: 'visible', timeout: 5000 })
        .catch(() => fail('alerts-auth: Antigravity account switcher missing from Settings'))
      if ((await agy.count()) === 1) {
        await agy
          .locator('[data-account-id="primary"][data-active="true"]')
          .waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => fail('alerts-auth: primary account not marked active'))
        await agy.locator('[data-account-id="secondary"] button').click()
        await agy
          .locator('[data-account-id="secondary"][data-active="true"]')
          .waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => fail('alerts-auth: switching to secondary did not update the active row'))
        if (switchCalls !== 1) fail(`alerts-auth: expected 1 account switch call, got ${switchCalls}`)
        if (agySessionsCalls < 1) fail('alerts-auth: account switch did not refresh agy sessions')
        log('alerts-auth: Antigravity account switcher switches accounts from Settings')
      }

      await escapeClose(page, 'alerts auth close')

      // Device toggles and the active account survive a reload.
      await page.reload()
      await page.locator('.am-app').waitFor({ timeout: 15000 })
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(300)
      await page.locator(`.am-sidebar[data-variant="side"] ${footerGear()}`).first().click()
      if (await waitSettingsOpen(page, 'alerts auth reload')) {
        const alerts2 = page.locator('[data-testid="settings-dialog"] [data-testid="alerts-auth-section"]')
        const card2 = alerts2.locator('[data-testid="push-alert-card"]')
        const inTab2 = card2.getByRole('switch', { name: /in-tab alerts/i })
        if ((await inTab2.getAttribute('aria-checked')) !== 'true')
          fail('alerts-auth: in-tab alerts toggle did not persist after reload')
        const chime2 = card2.getByRole('switch', { name: /chime/i })
        if ((await chime2.getAttribute('aria-checked')) !== 'true')
          fail('alerts-auth: chime toggle did not persist after reload')
        const agy2 = alerts2.locator('[data-testid="agy-account-switcher"]')
        await agy2
          .locator('[data-account-id="secondary"][data-active="true"]')
          .waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => fail('alerts-auth: active Antigravity account did not persist after reload'))
        log('alerts-auth: push toggles and the active Antigravity account survive a reload')
        await escapeClose(page, 'alerts auth reload Esc')
      }

      // The old switcher locations no longer render it.
      await page.evaluate(() => {
        window.location.hash = '#/fleet?tab=usage'
      })
      await page
        .locator('[data-card="llm-logins"]')
        .waitFor({ state: 'visible', timeout: 10000 })
        .catch(() => fail('alerts-auth: fleet usage card missing'))
      if ((await page.locator('[data-card="llm-logins"] [data-testid="agy-account-switcher"]').count()) !== 0) {
        fail('alerts-auth: account switcher still renders in the Fleet usage card')
      }
      await page.locator('.sb-live--btn').click()
      await page
        .locator('.sb-host-pop')
        .waitFor({ state: 'visible', timeout: 5000 })
        .catch(() => fail('alerts-auth: host popover missing'))
      if ((await page.locator('.sb-host-pop [data-testid="agy-account-switcher"]').count()) !== 0) {
        fail('alerts-auth: account switcher still renders in the host popover')
      } else {
        log('alerts-auth: account switcher is gone from Fleet usage and the host popover')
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
      const section = layoutSection()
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
            const all2 = layoutSection().locator('[role="radiogroup"][aria-label="Active workers display"] [role="radio"][data-workers-display="all"]')
            if ((await all2.getAttribute('aria-checked')) !== 'true') {
              fail('sidebar-layout: Settings did not reflect stored All after reload')
            }
            await layoutSection().locator('[role="radio"][data-workers-display="attention"]').click()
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
      const autoHide = layoutSection().locator('[data-testid="settings-feed-auto-hide"]')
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
          const autoHide2 = layoutSection().locator('[data-testid="settings-feed-auto-hide"]')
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

await browser.close()

for (const e of errors) fail(e)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nsettings gate: all checks passed')
