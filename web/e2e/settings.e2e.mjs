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
 *   5. no horizontal overflow while the modal is open.
 *
 * Writes PNGs (settings-appearance-3440x1440, 1440x900, 390x844) to SHOTS_DIR
 * for lead review; they are CI artifacts, never committed.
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

await browser.close()

for (const e of errors) fail(e)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nsettings gate: all checks passed')
