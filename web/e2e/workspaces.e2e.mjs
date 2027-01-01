/**
 * Behavioural gate for multi-window workspaces and live workspace config.
 *
 *   node e2e/workspaces.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * workspaces, panels and repositories only. Gates:
 *   1. two windows (#/w/execution and #/w/strategy) in one browser context share
 *      device storage while rendering their own views, edit and reload independent
 *      workspace layouts without clobbering each other, and receive one shared SSE
 *      stream: a visible turn makes exactly one chime and no browser notification
 *      across both windows (each keeps its own in-app toast), a hidden turn makes
 *      exactly one browser Notification and one chime, and no SSE arrival calls
 *      window.focus or window.open;
 *   2. the command palette's Open Execution window / Open Strategy window actions
 *      open directly addressable popup windows on the right workspace route;
 *   3. a live valid config save adds five custom workspaces (seven total) with
 *      their shortcuts in the sidebar and palette and works from the keyboard,
 *      with measured valid-save -> UI latency <= 5000ms; reorder and move update
 *      the rendered groups/panels live; an invalid save shows the placeholder
 *      banner with Reload and Undo while keeping the last-good layout, recovery
 *      takes at most two UI interactions, and fixing the config recovers;
 *   4. an execution workspace's kind-guard refusal shows the 403 detail in a toast
 *      and leaves the failed delivery and Send again action unchanged; disabling
 *      the guard lets the same retry succeed normally;
 *   5. PNGs at 3440x1440, 1440x900 and 390x844 of execution, strategy, a
 *      configured/reordered custom workspace and the placeholder banner, plus
 *      two-window desktop screenshots (`workspaces-*.png`).
 *
 * Measured timings are printed to stdout.
 */
import { chromium } from 'playwright'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const WS_KEY = 'amaryl.cockpit.workspaces.v1'
const VIEWPORTS = [
  [3440, 1440],
  [1440, 900],
  [390, 844],
]
const EXPECTED_CUSTOM = [
  { id: 'review-desk', title: 'Review Desk', shortcut: '⌥7' },
  { id: 'ops-desk', title: 'Ops Desk', shortcut: 'G 8' },
  { id: 'research-lab', title: 'Research Lab', shortcut: 'G 9' },
  { id: 'review-queue', title: 'Review Queue', shortcut: '⌥9' },
  { id: 'ops-notes', title: 'Ops Notes', shortcut: '⌥8' },
]
// Strategy-kind workspaces never appear in the outer Execution sidebar or palette;
// only execution-kind custom workspaces get nav entries.
const EXECUTION_CUSTOM = EXPECTED_CUSTOM.filter((w) => w.id === 'review-desk' || w.id === 'review-queue')
const STRATEGY_CUSTOM_IDS = ['ops-desk', 'research-lab', 'ops-notes']
const SECTIONS_INITIAL = [
  { group: null, panels: ['sessions'] },
  { group: 'alpha', panels: ['overview', 'decisions'] },
  { group: 'beta', panels: ['research'] },
]
const SECTIONS_REORDERED = [
  { group: null, panels: ['sessions'] },
  { group: 'beta', panels: ['research'] },
  { group: 'alpha', panels: ['decisions', 'overview'] },
]
const SECTIONS_MOVED = [
  { group: null, panels: ['sessions'] },
  { group: 'beta', panels: ['research', 'overview'] },
  { group: 'alpha', panels: ['decisions'] },
]

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error('FAIL ' + msg)
}
const log = (msg) => console.log('  ok ' + msg)
const timing = (label, ms) => console.log(`  measured ${label}: ${ms}ms`)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const reset = () => fixture('/__fixture/reset')
const setStrategyDest = (mode = 'populated') => fixture(`/__fixture/strategy-destination?mode=${mode}`)
const workspacesAction = (action) => fixture(`/__fixture/workspaces?action=${action}`)
const kindGuard = (on) => fixture(on ? '/__fixture/kind-guard?on=1' : '/__fixture/kind-guard?off=1')
const emitSessionEvent = (event) => fixture('/__fixture/session-event', event)

async function fixture(pathname, body) {
  const res = await fetch(BASE + pathname, {
    method: 'POST',
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) fail(`fixture ${pathname} answered ${res.status}`)
  return res.json().catch(() => ({}))
}

const settle = async (page) => {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    const animations = document.getAnimations().filter((a) => {
      const timing = a.effect?.getComputedTiming?.()
      return timing && Number.isFinite(timing.endTime)
    })
    await Promise.all(animations.map((a) => a.finished.catch(() => {})))
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await page.waitForTimeout(120)
}

const waitUntil = (page, fn, arg = null, timeout = 6000) =>
  page
    .waitForFunction(fn, arg, { timeout })
    .then(() => true)
    .catch(() => false)

const readNavs = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-workspace-nav]')].map((el) => ({
      id: el.getAttribute('data-workspace-nav'),
      text: (el.innerText || '').replace(/\s+/g, ' ').trim(),
      title: el.getAttribute('title') || '',
    })),
  )

const readSections = (page) =>
  page.evaluate(() => {
    const root = document.querySelector('[data-testid="workspace-panels"]')
    if (!root) return null
    const out = []
    for (const el of root.querySelectorAll('[data-testid="workspace-group"], [data-testid="workspace-ungrouped"]')) {
      const panels = [...el.querySelectorAll('[data-testid="workspace-panel"]')].map((p) => p.getAttribute('data-panel-id'))
      if (el.getAttribute('data-testid') === 'workspace-group') out.push({ group: el.getAttribute('data-group-id'), panels })
      else out.push({ group: null, panels })
    }
    return out
  })

async function waitSections(page, expected, timeout = 6000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    last = await readSections(page)
    if (JSON.stringify(last) === JSON.stringify(expected)) return { ok: true, last }
    await sleep(100)
  }
  return { ok: false, last }
}

const readWorkspaceProfiles = (page) =>
  page.evaluate((key) => {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null')
    } catch {
      return null
    }
  }, WS_KEY)

const waitWorkspaceProfile = (page, workspace, predicate, timeout = 5000) =>
  page
    .waitForFunction(
      ({ key, ws, want }) => {
        try {
          const doc = JSON.parse(localStorage.getItem(key) || 'null')
          const profile = doc?.workspaces?.[ws]?.profiles?.laptop
          if (!profile) return false
          if (want.visible != null && profile.visible !== want.visible) return false
          if (want.preset !== undefined && (profile.preset ?? undefined) !== want.preset) return false
          return true
        } catch {
          return false
        }
      },
      { key: WS_KEY, ws: workspace, want: predicate },
      { timeout },
    )
    .then(() => true)
    .catch(() => false)

const waitLive = async (page, tag) => {
  const ok = await waitUntil(page, () => Boolean(document.querySelector('[data-live="true"]')), null, 8000)
  if (!ok) fail(`${tag}: SSE did not connect (no Live indicator)`)
  else log(`${tag}: SSE connected`)
}

const waitToast = (page, needle, timeout = 4000) =>
  waitUntil(
    page,
    (text) => {
      const el = document.querySelector('[data-testid="app-toast"]')
      return Boolean(el && (el.innerText || '').includes(text))
    },
    needle,
    timeout,
  )

const toastText = (page) =>
  page
    .locator('[data-testid="app-toast"]')
    .first()
    .innerText()
    .then((text) => (text || '').replace(/\s+/g, ' ').trim())
    .catch(() => '')

function attachPage(page, errors) {
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
}

function reportErrors(errors, tag, allowed = []) {
  const unexpected = errors.filter((e) => !allowed.some((re) => re.test(e)))
  if (unexpected.length) fail(`${tag}: browser errors:\n  ${unexpected.slice(0, 8).join('\n  ')}`)
  else log(`${tag}: no unexpected browser console or page errors`)
}

async function newContext(viewport, init) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  if (init) await ctx.addInitScript(init)
  return ctx
}

let loads = 0
async function openRoute(page, hash) {
  const ws = page
    .waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/workspaces' && r.request().method() === 'GET',
      { timeout: 10000 },
    )
    .catch(() => null)
  await page.goto(`${BASE}/?e2e=${++loads}${hash}`)
  await ws
  const shell = await page.locator('.oc-shell').first().waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)
  if (!shell) fail(`route ${hash}: app shell did not render`)
  await settle(page)
}

async function waitStrategyReady(page, tag) {
  const ok = await waitUntil(
    page,
    () => {
      if (!document.querySelector('[data-testid="strategy-view"]')) return false
      if (document.querySelector('[data-testid="strategy-overview-loading"]')) return false
      return Boolean(
        document.querySelector(
          '[data-testid="strategy-overview"], [data-testid="strategy-overview-unavailable"], [data-testid="strategy-overview-empty"], [data-testid="strategy-overview-error"]',
        ),
      )
    },
    null,
    10000,
  )
  if (!ok) fail(`${tag}: strategy overview did not settle into a ready/unavailable/empty/error state`)
  return ok
}

async function shot(page, name, tag) {
  if (!SHOTS) return
  await settle(page)
  const file = path.join(SHOTS, name)
  await page.screenshot({ path: file })
  if (!existsSync(file) || statSync(file).size === 0) fail(`${tag}: screenshot ${name} was not written`)
  else log(`${tag}: review PNG written (${name})`)
}

/**
 * Page init script for the two-window gate: records the notification prefs,
 * counts chimes (AudioContext), browser Notifications, window.focus and
 * window.open calls, and lets the test flip document.hidden deterministically.
 * Runs on every navigation, so counters reset on reload.
 */
function instrumentPage() {
  try {
    localStorage.setItem('amaryl.notify.chime.v1', '1')
    localStorage.setItem('amaryl.notify.browser.v1', '1')
  } catch {
    /* storage unavailable */
  }
  window.__forceHidden = false
  try {
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => window.__forceHidden === true,
    })
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (window.__forceHidden ? 'hidden' : 'visible'),
    })
  } catch {
    /* document overrides unavailable */
  }
  window.__amarylChimes = 0
  window.__amarylFocusCalls = 0
  window.__amarylOpenCalls = 0
  try {
    const nativeOpen = window.open
    window.open = function (...args) {
      window.__amarylOpenCalls += 1
      return nativeOpen.apply(window, args)
    }
  } catch {
    /* ignore */
  }
  try {
    const nativeFocus = window.focus
    window.focus = function (...args) {
      window.__amarylFocusCalls += 1
      return nativeFocus.apply(window, args)
    }
  } catch {
    /* ignore */
  }
  try {
    const countedAudio = function () {
      window.__amarylChimes += 1
      throw new Error('fixture audio disabled')
    }
    window.AudioContext = countedAudio
    window.webkitAudioContext = countedAudio
  } catch {
    /* ignore */
  }
  const posted = []
  window.__amarylNotifications = posted
  class RecordedNotification {
    constructor(title, options) {
      const body = String(options?.body || '')
      const tag = String(options?.tag || '')
      posted.push({ title: String(title || ''), body, tag })
      this.title = String(title || '')
      this.body = body
      this.tag = tag
      this.onclick = null
    }
    close() {}
  }
  RecordedNotification.permission = 'granted'
  RecordedNotification.requestPermission = () => Promise.resolve('granted')
  try {
    window.Notification = RecordedNotification
  } catch {
    /* ignore */
  }
}

const counters = (page) =>
  page.evaluate(() => ({
    chimes: window.__amarylChimes || 0,
    notifications: (window.__amarylNotifications || []).length,
    focus: window.__amarylFocusCalls || 0,
    opens: window.__amarylOpenCalls || 0,
  }))

async function snapshotCounters(pages) {
  const out = []
  for (const page of pages) out.push(await counters(page))
  return out
}

const sumDelta = (before, after, key) =>
  after.reduce((total, row, index) => total + (row[key] - before[index][key]), 0)

async function waitDelta(before, pages, key, min, timeout = 4000) {
  const deadline = Date.now() + timeout
  let after = await snapshotCounters(pages)
  while (Date.now() < deadline) {
    after = await snapshotCounters(pages)
    if (sumDelta(before, after, key) >= min) return after
    await sleep(100)
  }
  return after
}

const browser = await chromium.launch()

try {
  // ---- 1. Two windows: independent views/layouts, shared storage, one SSE stream ----
  await reset()
  await setStrategyDest('populated')
  {
    const tag = 'two-window'
    const ctx = await newContext({ width: 1440, height: 900 }, instrumentPage)
    const errorsA = []
    const errorsB = []
    const pageA = await ctx.newPage()
    const pageB = await ctx.newPage()
    attachPage(pageA, errorsA)
    attachPage(pageB, errorsB)
    try {
      await openRoute(pageA, '#/w/execution')
      await openRoute(pageB, '#/w/strategy')
      await waitLive(pageA, `${tag}-execution`)
      const strategyReady = await waitUntil(
        pageB,
        () =>
          Boolean(document.querySelector('[data-testid="strategy-view"]')) &&
          document.querySelector('.oc-shell')?.getAttribute('data-workspace') === 'strategy',
        null,
        8000,
      )
      if (!strategyReady) fail(`${tag}-strategy: paired strategy window did not render`)
      else log(`${tag}-strategy: paired strategy window rendered (outer sidebar hidden)`)

      const shellA = await pageA.evaluate(() => {
        const el = document.querySelector('.oc-shell')
        return el ? { route: el.getAttribute('data-route'), workspace: el.getAttribute('data-workspace'), hash: location.hash } : null
      })
      const shellB = await pageB.evaluate(() => {
        const el = document.querySelector('.oc-shell')
        return el ? { route: el.getAttribute('data-route'), workspace: el.getAttribute('data-workspace'), hash: location.hash } : null
      })
      if (shellA?.route !== 'workspace' || shellA?.workspace !== 'execution' || shellA?.hash !== '#/w/execution')
        fail(`${tag}: execution window shell is ${JSON.stringify(shellA)}`)
      else log(`${tag}: execution window renders #/w/execution`)
      if (shellB?.route !== 'workspace' || shellB?.workspace !== 'strategy' || shellB?.hash !== '#/w/strategy')
        fail(`${tag}: strategy window shell is ${JSON.stringify(shellB)}`)
      else log(`${tag}: strategy window renders #/w/strategy`)

      const execVisible = await pageA.locator('.oc-session').first().isVisible().catch(() => false)
      const stratVisible = await pageB.locator('[data-testid="strategy-view"]').first().isVisible().catch(() => false)
      if (!execVisible) fail(`${tag}: execution window did not show the session canvas`)
      else log(`${tag}: execution window shows its session canvas`)
      if (!stratVisible) fail(`${tag}: strategy window did not show the strategy view`)
      else log(`${tag}: strategy window shows the strategy view`)
      const stratCanvas = await pageB.evaluate(() => {
        const canvas = document.querySelector('.oc-session')
        return canvas
          ? { workspace: canvas.getAttribute('data-workspace'), hidden: !canvas.offsetParent }
          : null
      })
      if (!stratCanvas || stratCanvas.workspace !== 'strategy' || !stratCanvas.hidden)
        fail(`${tag}: strategy window's layout canvas is not the hidden strategy workspace: ${JSON.stringify(stratCanvas)}`)
      else log(`${tag}: strategy window mounts its own hidden layout canvas`)

      // Execution window picks 1 slot; strategy window picks 2x2 (hidden layout switcher).
      // Keep the live SSE pane count low enough that a reload is never queued behind
      // Chromium's per-origin connection limit.
      const execLayout = pageA.locator('.oc-session [data-testid="layout-1"]').first()
      const execLayoutVisible = await execLayout.isVisible().catch(() => false)
      if (!execLayoutVisible) fail(`${tag}: execution layout switcher is not visible`)
      else await execLayout.click()
      const execEdited = await waitUntil(
        pageA,
        () => document.querySelector('.oc-session')?.getAttribute('data-slots') === '1',
        null,
        5000,
      )
      if (!execEdited) fail(`${tag}: execution window did not apply the single-slot layout`)
      else log(`${tag}: execution window switched to a single slot`)
      const execStored = await waitWorkspaceProfile(pageA, 'execution', { visible: 1, preset: undefined })
      if (!execStored) fail(`${tag}: execution layout was not persisted under ${WS_KEY}`)
      else log(`${tag}: execution layout persisted under its own workspace profile`)

      const stratClicked = await pageB.evaluate(() => {
        const btn = document.querySelector('.oc-session [data-testid="layout-2x2"]')
        if (!btn) return false
        btn.click()
        return true
      })
      if (!stratClicked) fail(`${tag}: strategy hidden layout switcher has no layout-2x2 button`)
      const stratEdited = await waitUntil(
        pageB,
        () => document.querySelector('.oc-session')?.getAttribute('data-slots') === '4',
        null,
        5000,
      )
      if (!stratEdited) fail(`${tag}: strategy window did not apply the 2x2 layout`)
      else log(`${tag}: strategy window switched to 2x2 (4 slots)`)
      const stratStored = await waitWorkspaceProfile(pageB, 'strategy', { visible: 4, preset: 'grid' })
      if (!stratStored) fail(`${tag}: strategy layout was not persisted under its own workspace profile`)
      else log(`${tag}: strategy layout persisted under its own workspace profile`)

      const bothStored = await readWorkspaceProfiles(pageB)
      const storedExec = bothStored?.workspaces?.execution?.profiles?.laptop
      const storedStrat = bothStored?.workspaces?.strategy?.profiles?.laptop
      if (storedExec?.visible !== 1 || storedStrat?.visible !== 4)
        fail(`${tag}: workspace layouts clobbered each other: exec=${JSON.stringify(storedExec)} strat=${JSON.stringify(storedStrat)}`)
      else log(`${tag}: both workspace layouts coexist in shared storage (execution 1 slot, strategy 4 slots)`)

      // Reload both windows: each restores its own layout and the other's is intact.
      await pageA.reload()
      await pageB.reload()
      const reloadA = await waitUntil(
        pageA,
        () =>
          document.querySelector('.oc-session')?.getAttribute('data-slots') === '1' &&
          Boolean(document.querySelector('[data-live="true"]')),
        null,
        10000,
      )
      const reloadB = await waitUntil(
        pageB,
        () =>
          Boolean(document.querySelector('[data-testid="strategy-view"]')) &&
          document.querySelector('.oc-session')?.getAttribute('data-slots') === '4',
        null,
        10000,
      )
      if (!reloadA) fail(`${tag}: execution window did not restore 1 slot after reload`)
      else log(`${tag}: execution window restored its single-slot layout after reload`)
      if (!reloadB) fail(`${tag}: strategy window did not restore 4 slots after reload`)
      else log(`${tag}: strategy window restored its 2x2 layout after reload`)
      const afterReload = await readWorkspaceProfiles(pageA)
      if (
        afterReload?.workspaces?.execution?.profiles?.laptop?.visible !== 1 ||
        afterReload?.workspaces?.strategy?.profiles?.laptop?.visible !== 4
      )
        fail(`${tag}: reload rewrote the shared workspace profile doc: ${JSON.stringify(afterReload)}`)
      else log(`${tag}: reload kept both workspace profiles without clobbering`)

      if (SHOTS) {
        await settle(pageA)
        await settle(pageB)
        await shot(pageA, 'workspaces-two-window-execution-1440x900.png', tag)
        await shot(pageB, 'workspaces-two-window-strategy-1440x900.png', tag)
      }

      // Notification dedupe: visible windows -> one chime total, no browser Notification,
      // each window still gets its own in-app toast, and nothing steals focus.
      const visibleHiddenA = await pageA.evaluate(() => document.hidden)
      const visibleHiddenB = await pageB.evaluate(() => document.hidden)
      if (visibleHiddenA || visibleHiddenB) fail(`${tag}: visible pages report hidden (A=${visibleHiddenA}, B=${visibleHiddenB})`)

      const pages = [pageA, pageB]
      const beforeVisible = await snapshotCounters(pages)
      await emitSessionEvent({
        source: 'agy',
        target_name: 'quill-ferry:agy',
        label: 'Quill Ferry',
        session_id: 'ses_quill_ferry_agy',
        kind: 'turn_complete',
        summary: 'Fixture turn finished.',
        turn_id: `fx-turn-visible-${Date.now()}`,
      })
      await waitDelta(beforeVisible, pages, 'chimes', 1, 4000)
      await sleep(400)
      const afterVisible = await snapshotCounters(pages)
      const visibleChimes = sumDelta(beforeVisible, afterVisible, 'chimes')
      const visibleNotifications = sumDelta(beforeVisible, afterVisible, 'notifications')
      const visibleFocus = sumDelta(beforeVisible, afterVisible, 'focus')
      const visibleOpens = sumDelta(beforeVisible, afterVisible, 'opens')
      if (visibleChimes !== 1) fail(`${tag}: visible turn made ${visibleChimes} chime(s) across two windows, expected 1`)
      else log(`${tag}: visible turn chimes once across two windows (deduped)`)
      if (visibleNotifications !== 0) fail(`${tag}: visible turn posted ${visibleNotifications} browser Notification(s), expected 0`)
      else log(`${tag}: visible turn posts no browser Notification`)
      if (visibleFocus !== 0 || visibleOpens !== 0)
        fail(`${tag}: visible SSE arrival stole focus (focus=${visibleFocus}, open=${visibleOpens})`)
      else log(`${tag}: visible SSE arrival never calls window.focus or window.open`)

      const [toastA, toastB] = await Promise.all([
        waitToast(pageA, 'Quill Ferry finished', 2500),
        waitToast(pageB, 'Quill Ferry finished', 2500),
      ])
      if (!toastA || !toastB) fail(`${tag}: in-app toast missing on a window (execution=${toastA}, strategy=${toastB})`)
      else log(`${tag}: both windows keep their local in-app toast`)

      // Hidden windows -> exactly one browser Notification and one chime across both.
      await Promise.all(
        pages.map((page) =>
          page.evaluate(() => {
            window.__forceHidden = true
            document.dispatchEvent(new Event('visibilitychange'))
          }),
        ),
      )
      await sleep(200)
      const hiddenNow = await Promise.all(pages.map((page) => page.evaluate(() => document.hidden)))
      if (!hiddenNow.every(Boolean)) fail(`${tag}: could not switch both windows to hidden: ${JSON.stringify(hiddenNow)}`)

      const beforeHidden = await snapshotCounters(pages)
      await emitSessionEvent({
        source: 'oc',
        target_name: 'sable-ridge:oc',
        label: 'Sable Ridge',
        session_id: 'ses_sable_ridge',
        kind: 'turn_complete',
        summary: 'Fixture hidden turn finished.',
        turn_id: `fx-turn-hidden-${Date.now()}`,
      })
      await waitDelta(beforeHidden, pages, 'notifications', 1, 4000)
      await sleep(400)
      const afterHidden = await snapshotCounters(pages)
      const hiddenNotifications = sumDelta(beforeHidden, afterHidden, 'notifications')
      const hiddenChimes = sumDelta(beforeHidden, afterHidden, 'chimes')
      const hiddenFocus = sumDelta(beforeHidden, afterHidden, 'focus')
      const hiddenOpens = sumDelta(beforeHidden, afterHidden, 'opens')
      if (hiddenNotifications !== 1)
        fail(`${tag}: hidden turn posted ${hiddenNotifications} browser Notification(s) across two windows, expected 1`)
      else log(`${tag}: hidden turn posts one browser Notification across two windows (deduped)`)
      if (hiddenChimes !== 1)
        fail(`${tag}: hidden turn made ${hiddenChimes} chime(s) across two windows, expected 1`)
      else log(`${tag}: hidden turn chimes once across two windows (deduped)`)
      if (hiddenFocus !== 0 || hiddenOpens !== 0)
        fail(`${tag}: hidden SSE arrival stole focus (focus=${hiddenFocus}, open=${hiddenOpens})`)
      else log(`${tag}: hidden SSE arrival never calls window.focus or window.open`)
      const postedA = await pageA.evaluate(() => window.__amarylNotifications || [])
      const postedB = await pageB.evaluate(() => window.__amarylNotifications || [])
      const posted = [...postedA, ...postedB]
      if (posted.length !== 1)
        fail(`${tag}: expected exactly one recorded Notification, got ${JSON.stringify(posted)}`)
      else if (posted[0].title !== 'Sable Ridge finished' || posted[0].body !== 'Fixture hidden turn finished.')
        fail(`${tag}: Notification copy is ${JSON.stringify(posted[0])}`)
      else log(`${tag}: Notification copy names the finished turn`)

      reportErrors(errorsA, `${tag}-execution`)
      reportErrors(errorsB, `${tag}-strategy`)
    } finally {
      await ctx.close()
    }
  }

  // ---- 2. Palette Open Execution / Open Strategy window actions ----
  await reset()
  {
    const tag = 'palette-window'
    const ctx = await newContext({ width: 1440, height: 900 })
    const errors = []
    const page = await ctx.newPage()
    attachPage(page, errors)
    try {
      await openRoute(page, '#/')
      await waitLive(page, tag)
      const originalHash = await page.evaluate(() => location.hash)
      const input = page.locator('[cmdk-input]').first()

      await page.keyboard.press('Control+k')
      const opened = await input.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)
      if (!opened) fail(`${tag}: command palette did not open`)
      else {
        await input.fill('Execution window')
        const item = page.locator('[cmdk-item]', { hasText: 'Open Execution window' }).first()
        const present = await item.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)
        if (!present) fail(`${tag}: no Open Execution window palette row`)
        else {
          const popupPromise = ctx.waitForEvent('page', { timeout: 6000 })
          await item.click()
          const popup = await popupPromise.catch(() => null)
          if (!popup) fail(`${tag}: Open Execution window did not open a popup`)
          else {
            await popup.waitForLoadState('domcontentloaded').catch(() => {})
            const ok = await waitUntil(
              popup,
              () =>
                location.hash === '#/w/execution' &&
                document.querySelector('.oc-shell')?.getAttribute('data-workspace') === 'execution' &&
                Boolean(document.querySelector('.oc-session')),
              null,
              8000,
            )
            if (!ok) fail(`${tag}: execution popup landed on ${popup.url()}`)
            else log(`${tag}: Open Execution window opens #/w/execution`)
            await popup.close().catch(() => {})
          }
        }
      }
      if ((await page.evaluate(() => location.hash)) !== originalHash)
        fail(`${tag}: Open Execution window navigated the current page`)
      else log(`${tag}: opening a window leaves the current page's route unchanged`)

      await page.keyboard.press('Control+k')
      await input.waitFor({ state: 'visible', timeout: 4000 })
      await input.fill('Strategy window')
      const stratItem = page.locator('[cmdk-item]', { hasText: 'Open Strategy window' }).first()
      const stratPresent = await stratItem.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)
      if (!stratPresent) fail(`${tag}: no Open Strategy window palette row`)
      else {
        const popupPromise = ctx.waitForEvent('page', { timeout: 6000 })
        await stratItem.click()
        const popup = await popupPromise.catch(() => null)
        if (!popup) fail(`${tag}: Open Strategy window did not open a popup`)
        else {
          await popup.waitForLoadState('domcontentloaded').catch(() => {})
          const ok = await waitUntil(
            popup,
            () =>
              location.hash === '#/w/strategy' &&
              document.querySelector('.oc-shell')?.getAttribute('data-workspace') === 'strategy' &&
              Boolean(document.querySelector('[data-testid="strategy-view"]')),
            null,
            8000,
          )
          if (!ok) fail(`${tag}: strategy popup landed on ${popup.url()}`)
          else log(`${tag}: Open Strategy window opens #/w/strategy`)
          await popup.close().catch(() => {})
        }
      }
      reportErrors(errors, tag)
    } finally {
      await ctx.close()
    }
  }

  // ---- 3. Live config: 7 workspaces/shortcuts, reorder/move, placeholder, recovery ----
  await reset()
  {
    const tag = 'config'
    const ctx = await newContext({ width: 1440, height: 900 })
    const errors = []
    const page = await ctx.newPage()
    attachPage(page, errors)
    try {
      await openRoute(page, '#/w/execution')
      await page.bringToFront()
      await waitLive(page, tag)

      const initialNavs = await readNavs(page)
      if (initialNavs.length !== 0)
        fail(`${tag}: expected no custom workspaces before configure, got ${JSON.stringify(initialNavs)}`)
      else log(`${tag}: two built-in workspaces before the config save`)

      const configureStart = Date.now()
      await workspacesAction('configure')
      const configureSaved = Date.now()
      const navsAppeared = await waitUntil(
        page,
        (expected) => document.querySelectorAll('[data-workspace-nav]').length === expected,
        EXECUTION_CUSTOM.length,
        6000,
      )
      const configureMs = Date.now() - configureSaved
      timing('configure valid-save->UI', configureMs)
      if (!navsAppeared) fail(`${tag}: sidebar did not show ${EXECUTION_CUSTOM.length} execution-kind custom workspaces within 6s`)
      else if (configureMs > 5000) fail(`${tag}: configure save->UI took ${configureMs}ms (>5000ms)`)
      else log(`${tag}: 7 workspaces (2 built-in + 5 custom, ${EXECUTION_CUSTOM.length} execution-kind in the outer sidebar) live in ${configureMs}ms (<=5000ms)`)

      const snapshot = await fetch(`${BASE}/api/workspaces`).then((r) => r.json())
      const wsCount = Object.keys(snapshot?.workspaces || {}).length
      const orderCount = Array.isArray(snapshot?.workspace_order) ? snapshot.workspace_order.length : 0
      if (wsCount !== 7 || orderCount !== 7)
        fail(`${tag}: live config has ${wsCount} workspaces / ${orderCount} ordered, expected 7`)
      else log(`${tag}: live config carries 7 workspaces and a 7-entry order`)

      const navs = await readNavs(page)
      if (navs.map((n) => n.id).join(',') !== EXECUTION_CUSTOM.map((w) => w.id).join(','))
        fail(`${tag}: execution-kind custom workspace sidebar order is ${JSON.stringify(navs.map((n) => n.id))}`)
      else log(`${tag}: execution-kind custom workspaces render in configured order`)
      for (const expected of EXECUTION_CUSTOM) {
        const nav = navs.find((n) => n.id === expected.id)
        const combined = nav ? `${nav.text} ${nav.title}` : ''
        if (!nav || !combined.includes(expected.title) || !combined.includes(expected.shortcut))
          fail(`${tag}: sidebar entry for ${expected.id} is ${JSON.stringify(nav)} (wanted title + ${expected.shortcut})`)
      }
      if (EXECUTION_CUSTOM.every((e) => navs.some((n) => n.id === e.id))) log(`${tag}: sidebar entries show both execution-kind titles and shortcuts`)
      const leakedStrategyNav = navs.filter((n) => STRATEGY_CUSTOM_IDS.includes(n.id))
      if (leakedStrategyNav.length) fail(`${tag}: strategy-kind workspaces leaked into the outer sidebar: ${JSON.stringify(leakedStrategyNav)}`)
      else log(`${tag}: no strategy-kind workspace appears in the outer sidebar`)

      // Palette lists every custom workspace with its formatted shortcut.
      await page.keyboard.press('Control+k')
      const paletteInput = page.locator('[cmdk-input]').first()
      const paletteOpen = await paletteInput.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)
      if (!paletteOpen) fail(`${tag}: palette did not open for workspace rows`)
      else {
        await paletteInput.fill('workspace')
        await sleep(250)
        const rows = await page.locator('[cmdk-item]').evaluateAll((els) =>
          els.map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim()),
        )
        const wsRows = rows.filter((row) => row.includes('Workspace · '))
        if (wsRows.length !== EXECUTION_CUSTOM.length)
          fail(`${tag}: palette shows ${wsRows.length} workspace rows, expected ${EXECUTION_CUSTOM.length}: ${JSON.stringify(wsRows)}`)
        for (const expected of EXECUTION_CUSTOM) {
          const row = wsRows.find((text) => text.includes(`Workspace · ${expected.title}`))
          if (!row) fail(`${tag}: palette has no row for Workspace · ${expected.title}`)
          else if (!row.includes(expected.shortcut))
            fail(`${tag}: palette row for ${expected.title} reads "${row}", missing ${expected.shortcut}`)
        }
        const leakedStrategyRows = wsRows.filter((row) => /Ops Desk|Research Lab|Ops Notes/.test(row))
        if (leakedStrategyRows.length) fail(`${tag}: strategy-kind workspaces leaked into the palette: ${JSON.stringify(leakedStrategyRows)}`)
        else if (wsRows.length === EXECUTION_CUSTOM.length) log(`${tag}: palette lists both execution-kind custom workspaces and skips strategy-kind workspaces`)
        await page.keyboard.press('Escape')
        await paletteInput.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {})
      }

      const expectShortcut = async (press, hash, workspace) => {
        await press()
        const ok = await waitUntil(
          page,
          ({ expectedHash, expectedWorkspace }) =>
            location.hash === expectedHash &&
            document.querySelector('[data-testid="workspace-panels"]')?.getAttribute('data-workspace-id') === expectedWorkspace,
          { expectedHash: hash, expectedWorkspace: workspace },
          4000,
        )
        if (!ok) fail(`${tag}: shortcut did not navigate to ${hash} (at ${await page.evaluate(() => location.hash)})`)
        else log(`${tag}: shortcut navigates to ${workspace}`)
      }
      await expectShortcut(() => page.keyboard.press('Alt+Digit7'), '#/w/review-desk', 'review-desk')
      await expectShortcut(
        async () => {
          await page.keyboard.press('g')
          await sleep(80)
          await page.keyboard.press('8')
        },
        '#/w/ops-desk',
        'ops-desk',
      )
      await expectShortcut(
        async () => {
          await page.keyboard.press('g')
          await sleep(80)
          await page.keyboard.press('9')
        },
        '#/w/research-lab',
        'research-lab',
      )
      await expectShortcut(() => page.keyboard.press('Alt+Digit9'), '#/w/review-queue', 'review-queue')
      await expectShortcut(() => page.keyboard.press('Alt+Digit8'), '#/w/ops-notes', 'ops-notes')
      await expectShortcut(() => page.keyboard.press('Alt+Digit7'), '#/w/review-desk', 'review-desk')

      const initialSections = await waitSections(page, SECTIONS_INITIAL, 6000)
      if (!initialSections.ok)
        fail(`${tag}: initial review-desk sections are ${JSON.stringify(initialSections.last)}`)
      else log(`${tag}: review-desk renders ungrouped[sessions], alpha[overview,decisions], beta[research]`)

      // Reorder groups/panels live.
      const reorderStart = Date.now()
      await workspacesAction('reorder')
      const reorderSaved = Date.now()
      const reordered = await waitSections(page, SECTIONS_REORDERED, 6000)
      const reorderMs = Date.now() - reorderSaved
      timing('reorder valid-save->UI', reorderMs)
      if (!reordered.ok)
        fail(`${tag}: reordered sections did not appear live (got ${JSON.stringify(reordered.last)})`)
      else if (reorderMs > 5000) fail(`${tag}: reorder save->UI took ${reorderMs}ms (>5000ms)`)
      else log(`${tag}: reorder live in ${reorderMs}ms (<=5000ms): beta[research], alpha[decisions,overview]`)

      // Move a panel between groups live.
      const moveStart = Date.now()
      await workspacesAction('move')
      const moveSaved = Date.now()
      const moved = await waitSections(page, SECTIONS_MOVED, 6000)
      const moveMs = Date.now() - moveSaved
      timing('move valid-save->UI', moveMs)
      if (!moved.ok) fail(`${tag}: moved sections did not appear live (got ${JSON.stringify(moved.last)})`)
      else if (moveMs > 5000) fail(`${tag}: move save->UI took ${moveMs}ms (>5000ms)`)
      else log(`${tag}: move live in ${moveMs}ms (<=5000ms): beta[research,overview], alpha[decisions]`)

      // Invalid save: placeholder banner with Reload+Undo, last-good layout preserved.
      const invalidStart = Date.now()
      await workspacesAction('invalid')
      const invalidSaved = Date.now()
      const banner = page.locator('[data-testid="workspace-config-banner"]')
      const bannerShown = await banner.waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false)
      const invalidMs = Date.now() - invalidSaved
      timing('invalid save->banner', invalidMs)
      if (!bannerShown) fail(`${tag}: invalid save did not show the placeholder banner live`)
      else {
        const copy = (await banner.innerText()).replace(/\s+/g, ' ').trim()
        if (!copy.includes('Workspace config needs attention'))
          fail(`${tag}: banner title missing: "${copy}"`)
        if (!copy.includes('Invalid workspace config: unknown panel kind'))
          fail(`${tag}: banner error missing: "${copy}"`)
        if (!copy.includes('config.toml') || !copy.includes('Fix config.toml and reload.'))
          fail(`${tag}: banner path/action missing: "${copy}"`)
        const reloadBtn = page.locator('[data-testid="workspace-reload"]')
        const undoBtn = page.locator('[data-testid="workspace-undo"]')
        const reloadVisible = await reloadBtn.isVisible().catch(() => false)
        const undoVisible = await undoBtn.isVisible().catch(() => false)
        if (!reloadVisible || !undoVisible) fail(`${tag}: banner is missing Reload or Undo (reload=${reloadVisible}, undo=${undoVisible})`)
        else if ((await reloadBtn.innerText()).trim() !== 'Reload' || (await undoBtn.innerText()).trim() !== 'Undo')
          fail(`${tag}: banner actions are not labelled Reload and Undo`)
        else log(`${tag}: invalid banner shows title, error, path/action, Reload and Undo in ${invalidMs}ms`)
      }
      const duringInvalid = await readSections(page)
      if (JSON.stringify(duringInvalid) !== JSON.stringify(SECTIONS_MOVED))
        fail(`${tag}: last-good layout changed under the banner: ${JSON.stringify(duringInvalid)}`)
      else log(`${tag}: last-good layout preserved while the placeholder banner is up`)

      // Recover with Undo (1 UI interaction).
      let interactions = 0
      await page.locator('[data-testid="workspace-undo"]').click()
      interactions += 1
      const bannerGone = await banner.waitFor({ state: 'hidden', timeout: 5000 }).then(() => true).catch(() => false)
      if (!bannerGone) fail(`${tag}: Undo did not clear the placeholder banner`)
      else if (interactions > 2) fail(`${tag}: Undo recovery took ${interactions} interactions (>2)`)
      else log(`${tag}: Undo recovered the invalid save in ${interactions} UI interaction(s) (<=2)`)
      const undoToast = await waitToast(page, 'Workspace config undone', 3000)
      if (!undoToast) fail(`${tag}: Undo toast missing (got "${await toastText(page)}")`)
      else log(`${tag}: Undo toast confirms the recovery`)
      const afterUndo = await readSections(page)
      if (JSON.stringify(afterUndo) !== JSON.stringify(SECTIONS_MOVED))
        fail(`${tag}: Undo changed the last-good layout: ${JSON.stringify(afterUndo)}`)
      else log(`${tag}: Undo preserved the last-good layout`)

      // Invalid again, then fix and recover with Reload (1 UI interaction).
      await workspacesAction('invalid')
      const bannerAgain = await banner.waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false)
      if (!bannerAgain) fail(`${tag}: second invalid save did not show the banner`)
      else log(`${tag}: second invalid save shows the banner again`)
      await workspacesAction('fix')
      const fixStart = Date.now()
      await page.locator('[data-testid="workspace-reload"]').click()
      interactions = 1
      const bannerGone2 = await banner.waitFor({ state: 'hidden', timeout: 5000 }).then(() => true).catch(() => false)
      const fixMs = Date.now() - fixStart
      if (!bannerGone2) fail(`${tag}: Reload after fix did not clear the placeholder banner`)
      else log(`${tag}: fix recovered in ${interactions} UI interaction (Reload) in ${fixMs}ms`)
      const fixToast = await toastText(page)
      if (!/Workspace config changed since this view loaded|Workspace config reloaded/.test(fixToast))
        fail(`${tag}: fix recovery toast reads "${fixToast}"`)
      else log(`${tag}: fix recovery toast reads "${fixToast}"`)
      const afterFix = await readSections(page)
      if (JSON.stringify(afterFix) !== JSON.stringify(SECTIONS_MOVED))
        fail(`${tag}: fix recovery changed the last-good layout: ${JSON.stringify(afterFix)}`)
      else log(`${tag}: fix recovery preserved the last-good layout`)
      const status = await fetch(`${BASE}/__fixture/workspaces`).then((r) => r.json())
      if (status?.ok !== true) fail(`${tag}: fixture config is not fixed: ${JSON.stringify(status)}`)
      else log(`${tag}: fixture config is fixed (revision ${status.revision})`)

      reportErrors(errors, tag, [/Failed to load resource: the server responded with a status of 409/])
    } finally {
      await ctx.close()
    }
  }

  // ---- 4. Execution workspace kind-guard: 403 refusal UX, no mutation, normal retry ----
  await reset()
  await kindGuard(true)
  {
    const tag = 'kind-guard'
    const ctx = await newContext({ width: 1440, height: 900 })
    const errors = []
    const nonGet = []
    const page = await ctx.newPage()
    attachPage(page, errors)
    page.on('request', (req) => {
      const method = req.method().toUpperCase()
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
      nonGet.push(`${method} ${new URL(req.url()).pathname}`)
    })
    try {
      await openRoute(page, '#/needs/fx-gate-answered')
      await waitLive(page, tag)
      const reading = page.locator('main.am-main [data-testid="inbox-reading-pane"]').first()
      const readingVisible = await reading.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)
      if (!readingVisible) fail(`${tag}: Needs reading pane did not render`)
      const gateRendered = await waitUntil(
        page,
        () => (document.querySelector('main.am-main [data-testid="inbox-reading-pane"]')?.innerText || '').includes('Close out the fixture audit?'),
        null,
        8000,
      )
      if (!gateRendered) fail(`${tag}: answered fixture gate did not render`)
      else log(`${tag}: answered gate renders with its failed delivery`)
      const sendBtn = reading.locator('button', { hasText: 'Send again' }).first()
      const sendVisible = await sendBtn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)
      if (!sendVisible) fail(`${tag}: Send again button did not render for the failed delivery`)
      else {
        const beforeText = (await reading.innerText()).replace(/\s+/g, ' ').trim()
        if (!beforeText.includes('Not delivered')) fail(`${tag}: failed delivery line missing before retry: "${beforeText.slice(0, 200)}"`)
        else log(`${tag}: failed delivery shows Not delivered with Send again`)

        const refusedResponse = page
          .waitForResponse(
            (r) => new URL(r.url()).pathname === '/api/deliver' && r.request().method() === 'POST',
            { timeout: 5000 },
          )
          .catch(() => null)
        await sendBtn.click()
        const refused = await refusedResponse
        if (!refused) fail(`${tag}: clicking Send again did not POST /api/deliver`)
        else if (refused.status() !== 403) fail(`${tag}: expected 403 refusal, got ${refused.status()}`)
        else log(`${tag}: refused delivery answered 403`)

        const refusedToast = await waitToast(
          page,
          'Refused: strategy workspace target cannot be messaged from an execution workspace.',
          4000,
        )
        if (!refusedToast)
          fail(`${tag}: refusal toast missing or wrong (got "${await toastText(page)}")`)
        else log(`${tag}: refusal toast names the strategy-workspace refusal`)

        await sleep(300)
        const stillVisible = await sendBtn.isVisible().catch(() => false)
        const afterRefusal = (await reading.innerText()).replace(/\s+/g, ' ').trim()
        if (!stillVisible || !afterRefusal.includes('Not delivered'))
          fail(`${tag}: refusal mutated the delivery UX (button=${stillVisible}, text="${afterRefusal.slice(0, 160)}")`)
        else log(`${tag}: refusal leaves the failed delivery and Send again in place`)
        const queue = await fetch(`${BASE}/api/queue`).then((r) => r.json())
        const item = (queue.items || []).find((row) => row.id === 'fx-gate-answered')
        if (!item || item.delivery?.state !== 'failed')
          fail(`${tag}: fixture delivery mutated after 403: ${JSON.stringify(item?.delivery)}`)
        else log(`${tag}: no delivery mutation after the 403 refusal`)

        await kindGuard(false)
        const normalResponse = page
          .waitForResponse(
            (r) => new URL(r.url()).pathname === '/api/deliver' && r.request().method() === 'POST',
            { timeout: 5000 },
          )
          .catch(() => null)
        await sendBtn.click()
        const normal = await normalResponse
        if (!normal || normal.status() !== 200)
          fail(`${tag}: normal retry expected 200, got ${normal?.status()}`)
        else log(`${tag}: with the guard off the same retry answers 200`)
        const normalToast = await waitToast(page, 'Sending your answer again.', 4000)
        if (!normalToast) fail(`${tag}: normal retry toast missing (got "${await toastText(page)}")`)
        else log(`${tag}: normal retry shows the sending toast`)
        const delivered = await waitUntil(
          page,
          () => {
            const pane = document.querySelector('main.am-main [data-testid="inbox-reading-pane"]')
            if (!pane) return false
            const text = pane.innerText || ''
            const hasRetry = [...pane.querySelectorAll('button')].some((b) => (b.innerText || '').includes('Send again'))
            return text.includes('Delivered') && !text.includes('Not delivered') && !hasRetry
          },
          null,
          5000,
        )
        if (!delivered) fail(`${tag}: successful retry did not update the delivery line to Delivered`)
        else log(`${tag}: successful retry updates the delivery line and removes Send again`)
      }
      const unexpected = nonGet.filter((entry) => entry !== 'POST /api/deliver')
      if (unexpected.length) fail(`${tag}: unexpected non-GET requests: ${JSON.stringify(unexpected)}`)
      else log(`${tag}: only the two Send again POSTs were issued`)
      reportErrors(errors, tag, [/Failed to load resource.*403/])
    } finally {
      await ctx.close()
    }
  }

  // ---- 5. Screenshots: execution, strategy, custom/reordered, placeholder, two-window ----
  for (const [width, height] of VIEWPORTS) {
    const tag = `shots-${width}x${height}`
    await reset()
    await setStrategyDest('populated')
    const ctx = await newContext({ width, height })
    const errors = []
    const page = await ctx.newPage()
    attachPage(page, errors)
    try {
      await openRoute(page, '#/w/execution')
      const execVisible = await page
        .locator('.oc-session')
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (!execVisible) fail(`${tag}: execution workspace did not render`)
      else log(`${tag}: execution workspace renders`)
      await shot(page, `workspaces-execution-${width}x${height}.png`, tag)

      await openRoute(page, '#/w/strategy')
      const stratVisible = await page
        .locator('[data-testid="strategy-view"]')
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (!stratVisible) fail(`${tag}: strategy workspace did not render`)
      else {
        await waitStrategyReady(page, tag)
        log(`${tag}: strategy workspace renders`)
      }
      await shot(page, `workspaces-strategy-${width}x${height}.png`, tag)

      await workspacesAction('configure')
      await workspacesAction('reorder')
      await openRoute(page, '#/w/review-desk')
      const customVisible = await page
        .locator('[data-testid="workspace-panels"][data-workspace-id="review-desk"]')
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (!customVisible) fail(`${tag}: configured workspace review-desk did not render`)
      else {
        const sections = await waitSections(page, SECTIONS_REORDERED, 6000)
        if (!sections.ok)
          fail(`${tag}: configured/reordered sections missing (got ${JSON.stringify(sections.last)})`)
        else log(`${tag}: configured/reordered custom workspace renders`)
      }
      await shot(page, `workspaces-custom-${width}x${height}.png`, tag)

      await workspacesAction('invalid')
      await page.reload()
      const bannerVisible = await page
        .locator('[data-testid="workspace-config-banner"]')
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (!bannerVisible) fail(`${tag}: placeholder banner did not render on reload`)
      else {
        const copy = (await page.locator('[data-testid="workspace-config-banner"]').innerText()).replace(/\s+/g, ' ')
        if (!copy.includes('Workspace config needs attention'))
          fail(`${tag}: placeholder banner copy missing title`)
        else log(`${tag}: placeholder banner renders on reload`)
      }
      const underBanner = await readSections(page)
      if (JSON.stringify(underBanner) !== JSON.stringify(SECTIONS_REORDERED))
        fail(`${tag}: placeholder reload lost the last-good layout: ${JSON.stringify(underBanner)}`)
      else log(`${tag}: placeholder reload keeps the last-good layout`)
      await shot(page, `workspaces-placeholder-${width}x${height}.png`, tag)
      reportErrors(errors, tag)
    } finally {
      await ctx.close()
    }
  }

} finally {
  await browser.close()
  await reset()
}

if (failures.length) {
  console.error(`workspaces: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('workspaces: two-window coexistence, palette windows, live config/undo/fix, kind-guard and screenshots passed')
