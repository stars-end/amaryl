/**
 * Binding behavioural gate for per-viewport-tier layout profiles.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos and leads only, no real session, path or host.
 *
 *   node e2e/layoutProfiles.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. a 4x1 chosen at 3440 and a 2x1 chosen at 1440 each come back when the
 *      window returns to that tier, together with each tier's own column widths;
 *   2. the old flat slots key migrates losslessly into the tier it was saved
 *      for, the other tiers get their defaults, and the old key is untouched;
 *   3. a resize that stays within 40px past a tier threshold does not switch;
 *   4. a resize that overshoots does switch, but only after a 250ms settle;
 *   5. a saved session that no longer exists becomes an empty slot and leaves
 *      every other slot of that profile alone.
 *
 * Storage contract under test (device-local only):
 *   amaryl.cockpit.profiles.v1 = { version: 1, profiles: { ultrawide, laptop, phone } }
 * each profile is the slots document (visible, preset, slots, sizes).
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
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

const PROFILES_KEY = 'amaryl.cockpit.profiles.v1'
const FLAT_KEY = 'amaryl.cockpit.slots.v3'
const TIERS = ['ultrawide', 'laptop', 'phone']

const SLOT = (name, url) => ({ kind: url.startsWith('agy-acp://') ? 'agy' : 'opencode', targetName: name, url })
/** Synthetic fixture targets: made-up leads, each with an agy and an OpenCode surface. */
const A = { agy: SLOT('lumen-park:agy', 'agy-acp://lumen-park%3Aagy'), oc: SLOT('lumen-park:oc', '/session/ses_lumen_park') }
const B = { agy: SLOT('quill-ferry:agy', 'agy-acp://quill-ferry%3Aagy'), oc: SLOT('quill-ferry:oc', '/session/ses_quill_ferry') }
const EMPTY = { kind: 'opencode', targetName: '', url: null }

async function newPage(viewport, { storage } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  // Storage is written before any app script runs, so the page boots on it.
  if (storage) {
    await ctx.addInitScript((entries) => {
      if (window.__seeded) return
      window.__seeded = true
      for (const [k, v] of Object.entries(entries)) window.localStorage.setItem(k, JSON.stringify(v))
    }, storage)
  }
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

async function openSessions(page) {
  await page.goto(`${BASE}/#/s`)
  await page.locator('.am-nav').waitFor({ timeout: 15000 })
  await page.locator('[data-pane-slot="0"]').first().waitFor({ timeout: 15000 })
  await page.waitForTimeout(400)
}

/** Wait until the persisted profile for `tier` satisfies `pred`. */
const waitProfile = (page, tier, pred) =>
  page
    .waitForFunction(
      ([k, t, src]) => {
        const p = JSON.parse(window.localStorage.getItem(k) || 'null')?.profiles?.[t]
        return p ? new Function('p', `return (${src})(p)`)(p) : false
      },
      [PROFILES_KEY, tier, pred.toString()],
      { timeout: 5000 },
    )
    .catch(() => fail(`profile "${tier}" never reached: ${pred}`))

/** The persisted profile, normalised. */
const readProfile = (page, tier) =>
  page.evaluate(
    ([k, t]) => {
      const p = JSON.parse(window.localStorage.getItem(k) || 'null')?.profiles?.[t]
      if (!p) return null
      return { visible: p.visible, preset: p.preset ?? 'row', slots: (p.slots ?? []).map((s) => s?.targetName ?? ''), sizes: p.sizes ?? null }
    },
    [PROFILES_KEY, tier],
  )

/** Which tier the app is showing right now: read off the rendered shell. */
const shownTier = (page) => page.locator('.oc-session').getAttribute('data-tier')

/** Measured widths of the two resizable columns, as percent of the group. */
const columnPercents = (page) =>
  page.evaluate(() => {
    const els = [...document.querySelectorAll('.oc-panel--left, .oc-panel--right')]
    const group = document.querySelector('.oc-panel-group')
    if (!group || els.length !== 2) return null
    const total = group.getBoundingClientRect().width
    return els.map((el) => +((el.getBoundingClientRect().width / total) * 100).toFixed(1))
  })

/** Drag the split handle so the left column lands near `percent`. Returns the measured widths. */
async function dragSplitTo(page, percent) {
  const group = await page.locator('.oc-panel-group').boundingBox()
  const handle = await page.locator('.oc-divider').boundingBox()
  if (!group || !handle) {
    fail('drag: the two-column split handle is not on screen')
    return null
  }
  const before = await columnPercents(page)
  const y = handle.y + 40
  await page.mouse.move(handle.x + handle.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(group.x + (group.width * percent) / 100, y, { steps: 8 })
  await page.mouse.up()
  await page.waitForTimeout(350)
  const after = await columnPercents(page)
  if (!after) fail('drag: columns not measurable after the drag')
  else if (before && Math.abs(after[0] - before[0]) < 3) fail(`drag: the column widths did not move (${before.join('/')} -> ${after.join('/')})`)
  return after
}

/** Wait until the laptop profile no longer lists `dusk-hollow`, then read it back. */
const waitVanished = async (page) => {
  await waitProfile(page, 'laptop', (p) => p.slots[1]?.targetName === '')
  return readProfile(page, 'laptop')
}

const quadOn = (page) => page.locator('[data-testid="quad-grid"][data-arrangement="row"]')
const twoOn = (page) => page.locator('.oc-session[data-slots="2"] .oc-panel-group')

/** Wait until the shell shows tier `tier` (or fail loudly). */
const expectTier = (page, tier, ms = 5000) =>
  page.locator(`.oc-session[data-tier="${tier}"]`).waitFor({ timeout: ms }).catch(() => fail(`shell never showed tier "${tier}"`))

// ---- 1. Each tier restores its own layout and widths --------------------------
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openSessions(page)
  const bootTier = await shownTier(page)
  if (bootTier !== 'ultrawide') fail(`tiers: at 3440 the shell reports "${bootTier}", expected ultrawide`)
  else log('tiers: 3440 is ultrawide')

  // Ultrawide: explicit 4x1.
  await page.locator('[data-testid="layout-4x1"]').click()
  await quadOn(page).waitFor({ timeout: 5000 }).catch(() => fail('ultrawide: 4x1 did not render at 3440'))
  await waitProfile(page, 'ultrawide', (p) => p.visible === 4)
  const ultraBefore = await readProfile(page, 'ultrawide')

  // Laptop: explicit 2x1, then a deliberate column width that is not the default.
  await page.setViewportSize({ width: 1440, height: 900 })
  await expectTier(page, 'laptop')
  await page.locator('[data-testid="layout-2x1"]').click()
  await twoOn(page).waitFor({ timeout: 5000 }).catch(() => fail('laptop: the two-column split did not render at 1440'))
  await waitProfile(page, 'laptop', (p) => p.visible === 2)
  // Drag *right*, away from the OpenCode pane's minimum width (780px, about 64% of a
  // 1440-wide canvas): the existing minimum-pixel rule forbids a left column narrower
  // than that, so 42% could never be reached and the gate would test nothing.
  const laptopWidths = await dragSplitTo(page, 78)
  await waitProfile(page, 'laptop', (p) => Array.isArray(p.sizes) && p.sizes.length === 2)

  // Back to the monitor: 4x1 with the same sessions as before.
  await page.setViewportSize({ width: 3440, height: 1440 })
  await expectTier(page, 'ultrawide')
  const ultraBack = await readProfile(page, 'ultrawide')
  if (ultraBack?.visible !== 4 || JSON.stringify(ultraBack.slots) !== JSON.stringify(ultraBefore.slots)) {
    fail(`ultrawide: after the laptop tier the layout was ${JSON.stringify(ultraBack)}, expected ${JSON.stringify(ultraBefore)}`)
  } else log('ultrawide: 4x1 restored at 3440 with the same sessions')
  await quadOn(page).waitFor({ timeout: 5000 }).catch(() => fail('ultrawide: the 4x1 grid did not re-render at 3440'))
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'layout-profiles-4x1-3440x1440.png') })

  // Back to the laptop: 2x1 with its own widths.
  await page.setViewportSize({ width: 1440, height: 900 })
  await expectTier(page, 'laptop')
  await twoOn(page).waitFor({ timeout: 5000 }).catch(() => fail('laptop: the two-column split did not come back at 1440'))
  await page.waitForTimeout(300)
  const laptopBack = await readProfile(page, 'laptop')
  const widthsBack = await columnPercents(page)
  if (laptopBack?.visible !== 2) fail(`laptop: after returning the layout was ${JSON.stringify(laptopBack?.visible)}, expected 2`)
  // Both columns must be genuinely on screen: a collapsed right column would make a width
  // comparison vacuous, so a 0% column is itself a failure.
  const live = (w) => Boolean(w) && w.every((x) => x > 5)
  if (!live(laptopWidths) || !live(widthsBack)) {
    fail(`laptop: the two columns are not both on screen (${laptopWidths?.join('/')} -> ${widthsBack?.join('/')})`)
  } else if (Math.abs(widthsBack[0] - laptopWidths[0]) > 2.5) {
    fail(`laptop: column widths were not restored (${laptopWidths.join('/')} -> ${widthsBack.join('/')})`)
  } else log(`laptop: 2x1 restored at 1440 with its own column widths (${widthsBack.join(' / ')}%)`)
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'layout-profiles-2x1-1440x900.png') })
  await ctx.close()
}

// ---- 2. The old flat key migrates losslessly ------------------------------------
{
  // 66/34 is a legal split on a 1440-wide window: the left pane keeps its 780px minimum and
  // the right its 380px, which on a ~1220px canvas is roughly 64% / 31%.
  const flat = { version: 3, visible: 2, preset: 'row', slots: [A.agy, B.oc, EMPTY, EMPTY], sizes: [66, 34] }
  // Saved on a laptop-width window, so it seeds the laptop profile.
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, { storage: { [FLAT_KEY]: flat } })
  await openSessions(page)
  await waitProfile(page, 'laptop', (p) => p.visible === 2)
  const raw = await page.evaluate((k) => window.localStorage.getItem(k), FLAT_KEY)
  if (raw !== JSON.stringify(flat)) fail(`migration: the old flat key changed (${raw})`)
  else log('migration: the old flat key is untouched after migration')

  const laptop = await readProfile(page, 'laptop')
  const other = { ultrawide: await readProfile(page, 'ultrawide'), phone: await readProfile(page, 'phone') }
  if (laptop?.visible !== 2 || laptop.slots[0] !== A.agy.targetName || laptop.slots[1] !== B.oc.targetName) {
    fail(`migration: the saved layout did not reach the laptop profile (${JSON.stringify(laptop)})`)
  } else log('migration: the saved layout seeded the laptop profile')
  if (!laptop?.sizes || Math.abs(laptop.sizes[0] - 66) > 1) fail(`migration: saved widths lost (${JSON.stringify(laptop?.sizes)})`)
  else log('migration: saved column widths came across')
  if (other.ultrawide?.visible !== 4) fail(`migration: the ultrawide default is not 4x1 (${JSON.stringify(other.ultrawide)})`)
  else log('migration: the ultrawide tier defaulted to 4x1')
  if (other.phone?.visible !== 1) fail(`migration: the phone default is not 1 (${JSON.stringify(other.phone)})`)
  else log('migration: the phone tier defaulted to 1')
  const clean = (p) => TIERS.every((t) => p && (p.slots ?? []).every((s) => s === ''))
  if (!clean(other.ultrawide) || !clean(other.phone)) fail(`migration: a defaulted tier carries a session (${JSON.stringify(other)})`)
  else log('migration: the other tiers started empty')
  await ctx.close()
}

// ---- 3 + 4. Hysteresis: 40px past a threshold does not switch; further does, after a settle ----
{
  // Laptop -> ultrawide boundary is 2200.
  const { ctx, page } = await newPage({ width: 2100, height: 1200 })
  await openSessions(page)
  await expectTier(page, 'laptop')

  // 2239 is 39px past the boundary: still laptop.
  await page.setViewportSize({ width: 2239, height: 1200 })
  await page.waitForTimeout(700)
  const stayed = await shownTier(page)
  if (stayed !== 'laptop') fail(`hysteresis: 2239px (39px past 2200) switched to "${stayed}", expected laptop`)
  else log('hysteresis: 39px past the threshold stayed on laptop')

  // 2241 crosses the 40px band. The switch must wait for the 250ms settle.
  await page.setViewportSize({ width: 2241, height: 1200 })
  await page.waitForTimeout(80)
  const early = await shownTier(page)
  if (early !== 'laptop') fail(`settle: the tier switched within 80ms (to "${early}"), before the 250ms resize settle`)
  await expectTier(page, 'ultrawide')
  log('settle: 41px past the threshold switched to ultrawide only after the settle')

  // Coming back down: 2201 is 1px past the boundary, well inside the band, so it stays ultrawide.
  await page.setViewportSize({ width: 2201, height: 1200 })
  await page.waitForTimeout(700)
  const back = await shownTier(page)
  if (back !== 'ultrawide') fail(`hysteresis: 2201px on the way down switched to "${back}", expected ultrawide to hold`)
  else log('hysteresis: on the way down, 19px short of the band edge held ultrawide')
  await ctx.close()
}

// ---- 5. A vanished session becomes an empty slot; the others are untouched -------
{
  const laptop = { version: 3, visible: 2, preset: 'row', slots: [A.agy, SLOT('dusk-hollow:oc', '/session/ses_dusk_hollow'), EMPTY, EMPTY] }
  const { ctx, page } = await newPage(
    { width: 1440, height: 900 },
    { storage: { [PROFILES_KEY]: { version: 1, profiles: { laptop } } } },
  )
  await openSessions(page)
  // `dusk-hollow` is not a fixture target. It must clear, and only it. The seeded document
  // is the proof the seed took: the app boots on it (slot 1 shows lumen-park), and the heal
  // then clears slot 2 faster than any outside observation could catch it mid-way.
  const after = await waitVanished(page)
  if (after?.slots[0] !== A.agy.targetName) fail(`vanished: slot 1 changed (${after?.slots.join(',')})`)
  else log('vanished: the missing session became an empty slot and slot 1 was left alone')
  if (after?.visible !== 2) fail(`vanished: the layout count changed (${after?.visible})`)
  else log('vanished: the layout count was kept')
  await ctx.close()
}

// ---- 6. The phone tier: one slot, its own session, reached through the 40px band ---------
{
  // A document saved on a laptop (2x1) and on a phone (1, a different session).
  const doc = {
    version: 1,
    profiles: {
      laptop: { version: 3, visible: 2, preset: 'row', slots: [A.agy, B.oc, EMPTY, EMPTY] },
      phone: { version: 3, visible: 1, preset: 'row', slots: [B.agy, EMPTY, EMPTY, EMPTY] },
    },
  }
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, { storage: { [PROFILES_KEY]: doc } })
  await openSessions(page)
  await expectTier(page, 'laptop')
  // 1000px is inside the phone threshold's 40px band (1024 - 40 = 984): still the laptop layout.
  await page.setViewportSize({ width: 1000, height: 800 })
  await page.waitForTimeout(500)
  if ((await shownTier(page)) !== 'laptop') fail(`phone: 24px past the 1024 threshold switched tier (${await shownTier(page)})`)
  else log('phone: 24px past the 1024 threshold stayed on laptop')
  // A phone-width window: one slot, and it is the phone profile's own session.
  await page.setViewportSize({ width: 390, height: 844 })
  await expectTier(page, 'phone')
  await page.waitForTimeout(500)
  const shell = await page.evaluate(() => ({
    tier: document.querySelector('.oc-session')?.getAttribute('data-tier'),
    slots: document.querySelector('.oc-session')?.getAttribute('data-slots'),
    panesOnScreen: [...document.querySelectorAll('[data-pane-slot]')].filter((el) => el.getBoundingClientRect().width > 0).length,
    quad: document.querySelectorAll('[data-testid="quad-grid"]').length,
    first: JSON.parse(window.localStorage.getItem('amaryl.cockpit.profiles.v1') || 'null')?.profiles?.phone?.slots?.[0]?.targetName,
  }))
  if (shell.slots !== '1') fail(`phone: expected one slot at 390, got data-slots=${shell.slots}`)
  else if (shell.panesOnScreen !== 1) fail(`phone: ${shell.panesOnScreen} panes are on screen, expected 1`)
  else if (shell.quad !== 0) fail(`phone: a four-slot grid rendered at 390`)
  else if (shell.first !== B.agy.targetName) fail(`phone: the phone profile shows ${shell.first}, expected its own session`)
  else log('phone: one slot at 390x844, showing the phone profile\'s own session')
  // The laptop layout was not disturbed by the visit.
  const laptop = await readProfile(page, 'laptop')
  if (laptop?.visible !== 2 || laptop.slots[1] !== B.oc.targetName) fail(`phone: the laptop profile changed (${JSON.stringify(laptop)})`)
  else log('phone: the laptop profile was left alone')
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'layout-profiles-phone-390x844.png') })
  await ctx.close()
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
const summary = 'layout profiles e2e: all gates passed'
console.log(`\n${summary}`)
