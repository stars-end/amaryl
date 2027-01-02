/**
 * Stage 5 acceptance gate for the strategy forum, two-window coexistence,
 * promotion continuity, strategy/execution isolation and declarative panel moves.
 *
 *   node web/e2e/strategyForum.e2e.mjs   (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Runs against synthetic fixtures only (web/e2e/strategyForumFixtures.mjs wraps
 * web/e2e/fixture-server.mjs): made-up domains, participants, sessions and hosts.
 * No real chats or live pins are mutated.
 *
 * Matrix:
 *   1. Two-window coexistence (#/w/strategy + #/w/execution): independent layout
 *      persistence across reload with no overwrite, deduped external notifications,
 *      no cross-window focus stealing and zero passive prompt/model turns.
 *   2. Strategy/execution isolation and privacy: moving strategy panels never
 *      changes execution panes/pins, kind-guard refusals fail closed, and no raw
 *      native strategy address/locator renders in the DOM or travels in browser
 *      requests while execution API readback keeps working.
 *   3. End-to-end promotion and continuity journey: ad-hoc chat -> keep finding ->
 *      retain conversation -> optional preferred collaborator -> move between
 *      workspaces -> restart -> recover history and role -> replace conversation
 *      preserving previous contributions.
 *   4. Historical forum journey: six joined roles, five contributions, one owed
 *      reply, cross-linked from two homes through one shared reader, offline state
 *      honest, reconnect adds the sixth reply once and clears the obligation while
 *      the prior synthesis remains inspectable alongside later deltas.
 *   5. Config-driven panel move and undo (<=5s, no restart) plus desktop and
 *      narrow-phone PNG evidence and a machine-readable report in SHOTS_DIR.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FORUM_BASELINE_REVISION,
  FORUM_MOVED_REVISION,
  FORUM_PROMOTED_ID,
  FORUM_SENTINEL_TOKENS,
  FORUM_TOPIC_ID,
  startStrategyForumFixtures,
} from './strategyForumFixtures.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const WEB_DIST = path.join(ROOT, 'amaryl/web_dist')
const INDEX_FILE = path.join(WEB_DIST, 'index.html')
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

if (!existsSync(INDEX_FILE)) {
  console.error('FAIL: built bundle missing at ' + INDEX_FILE + '; run `npm --prefix web run build` first.')
  process.exit(1)
}

const failures = []
const matrix = []
const pngs = []
const browserNonGet = []
const fixtureControlCalls = []
const fixtureStats = { responseSentinels: {} }
let configMove = {}

const fail = (msg) => {
  failures.push(msg)
  console.error('FAIL ' + msg)
}
const log = (msg) => console.log('  ok ' + msg)
const check = (section, name, ok, detail) => {
  matrix.push({ section, name, ok: Boolean(ok), ...(detail ? { detail: String(detail) } : {}) })
  if (ok) log(section + ': ' + name)
  else fail(section + ': ' + name + (detail ? ' — ' + detail : ''))
  return Boolean(ok)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

async function shot(page, name, tag) {
  if (!SHOTS) return
  await settle(page)
  const file = path.join(SHOTS, name)
  await page.screenshot({ path: file })
  if (!existsSync(file) || statSync(file).size === 0) {
    fail(tag + ': screenshot ' + name + ' was not written')
  } else {
    const entry = { name, bytes: statSync(file).size }
    const existing = pngs.findIndex((item) => item.name === name)
    if (existing >= 0) pngs[existing] = entry
    else pngs.push(entry)
    log(tag + ': review PNG written (' + name + ')')
  }
}

function attachPage(page, errors, requests) {
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
  page.on('request', (req) => {
    const method = req.method().toUpperCase()
    const url = new URL(req.url())
    let body = ''
    try {
      body = req.postData() || ''
    } catch {
      body = ''
    }
    const entry = { method, path: url.pathname + url.search, url: req.url(), body }
    if (requests) requests.push(entry)
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      browserNonGet.push(method + ' ' + url.pathname + url.search)
    }
  })
}

function reportErrors(errors, tag) {
  if (errors.length) fail(tag + ': browser errors:\n  ' + errors.slice(0, 8).join('\n  '))
  else log(tag + ': zero browser console or page errors')
}

// On worker VMs the installed Playwright revision can differ from the cached
// browser directory. Map the expected revision onto the cached one before the
// Playwright registry reads PLAYWRIGHT_BROWSERS_PATH, so the declared verify
// command works without extra environment setup.
function preparePlaywrightEnv() {
  const pkgPath = path.join(ROOT, 'web/node_modules/playwright-core/browsers.json')
  if (!existsSync(pkgPath)) return
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const wanted = (pkg.browsers || []).filter((b) => ['chromium', 'chromium-headless-shell', 'ffmpeg'].includes(b.name))
  const cacheRoot = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/worker-tools/ms-playwright'
  if (!existsSync(cacheRoot)) return
  const entries = readdirSync(cacheRoot)
  const dirFor = (b) => (b.name === 'chromium-headless-shell' ? 'chromium_headless_shell-' + b.revision : b.name + '-' + b.revision)
  if (wanted.every((b) => existsSync(path.join(cacheRoot, dirFor(b))))) return
  const scratch = path.join(ROOT, '.agent-scratch', 'ms-playwright')
  mkdirSync(scratch, { recursive: true })
  for (const b of wanted) {
    const prefix = b.name === 'chromium-headless-shell' ? 'chromium_headless_shell' : b.name
    const target = entries.find((name) => name.startsWith(prefix + '-'))
    if (!target) continue
    const link = path.join(scratch, dirFor(b))
    if (!existsSync(link)) {
      try {
        symlinkSync(path.join(cacheRoot, target), link)
      } catch {
        /* ignore */
      }
    }
  }
  process.env.PLAYWRIGHT_BROWSERS_PATH = scratch
}
preparePlaywrightEnv()
const { chromium } = await import('playwright')

async function fetchJson(url, init) {
  const res = await fetch(url, init)
  const text = await res.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    data = null
  }
  return { status: res.status, data, text }
}


async function control(pathname) {
  fixtureControlCalls.push('POST ' + pathname)
  const res = await fixtures.control(pathname)
  if (res.status >= 400 || res.data?.ok === false) {
    fail('fixture control ' + pathname + ' answered ' + res.status + ': ' + JSON.stringify(res.data))
  }
  return res.data
}

async function emitSessionEvent(event) {
  fixtureControlCalls.push('POST /__fixture/session-event')
  const res = await fetchJson(baseUrl + '/__fixture/session-event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(event),
  })
  if (res.status >= 400) fail('fixture session-event answered ' + res.status)
  return res.data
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

/**
 * Page init script for the two-window gate: records notification prefs, counts
 * chimes (AudioContext), browser Notifications, window.focus and window.open,
 * and lets the test flip document.hidden deterministically.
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
  while (Date.now() < deadline) {
    const now = await snapshotCounters(pages)
    if (sumDelta(before, now, key) >= min) return true
    await sleep(100)
  }
  return false
}

const PASSIVE_FORBIDDEN = [/\/prompt(\/|$)/, /\/deliver(\/|$)/, /\/focus-session(\/|$)/, /\/api\/question(\/|$)/, /\/api\/refresh(\/|$)/]

const passiveViolations = (requests, startIndex = 0) =>
  requests.slice(startIndex).filter((req) => {
    const method = req.method.toUpperCase()
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') return true
    return PASSIVE_FORBIDDEN.some((re) => re.test(req.path))
  })

const readWorkspaceProfiles = (page) =>
  page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem('amaryl.cockpit.workspaces.v1') || 'null')
    } catch {
      return null
    }
  })

async function waitWorkspaceProfile(page, workspace, predicate, timeout = 5000) {
  return waitUntil(
    page,
    ({ ws, want }) => {
      try {
        const doc = JSON.parse(localStorage.getItem('amaryl.cockpit.workspaces.v1') || 'null')
        const profile = doc?.workspaces?.[ws]?.profiles?.laptop
        if (!profile) return false
        if (want.visible != null && profile.visible !== want.visible) return false
        if (want.preset !== undefined && (profile.preset ?? undefined) !== want.preset) return false
        return true
      } catch {
        return false
      }
    },
    { ws: workspace, want: predicate },
    timeout,
  )
}

async function sectionTwoWindow(browser) {
  const tag = 'two-window'
  await control('/__forum/reset')
  const controlBefore = fixtures.stats.controlCalls.length
  const errors = []
  const requests = []
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(instrumentPage)
  const pageA = await ctx.newPage()
  const pageB = await ctx.newPage()
  attachPage(pageA, errors, requests)
  attachPage(pageB, errors, requests)
  try {
    await Promise.all([
      pageA.goto(baseUrl + '/?e2e=tw-exec#/w/execution'),
      pageB.goto(baseUrl + '/?e2e=tw-strategy#/w/strategy'),
    ])
    const shellA = await pageA.locator('.oc-shell').first().waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)
    const shellB = await pageB.locator('.oc-shell').first().waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)
    const liveA = await waitUntil(pageA, () => Boolean(document.querySelector('[data-live="true"]')), null, 10000)
    // The paired strategy route hides the outer sidebar (and its Live dot), so the
    // strategy window is ready when its workspace shell and strategy view render.
    const liveB = await waitUntil(pageB, () => document.querySelector('.oc-shell')?.getAttribute('data-workspace') === 'strategy', null, 10000)
    const strategyReady = await pageB
      .locator('[data-testid="strategy-view"]')
      .waitFor({ state: 'visible', timeout: 10000 })
      .then(() => true)
      .catch(() => false)
    await settle(pageA)
    await settle(pageB)
    check(tag, 'both windows render and connect SSE', shellA && shellB && liveA && liveB && strategyReady)

    const passiveAfterOpen = passiveViolations(requests)
    check(tag, 'passive open issues zero non-GET or prompt/model requests', passiveAfterOpen.length === 0, JSON.stringify(passiveAfterOpen.slice(0, 5)))
    check(
      tag,
      'passive open performs zero fixture control writes',
      fixtures.stats.controlCalls.length === controlBefore,
      JSON.stringify(fixtures.stats.controlCalls.slice(controlBefore)),
    )

    // Independent layout persistence across reload: execution 1 slot, strategy 2x2.
    const execLayout = pageA.locator('.oc-session [data-testid="layout-1"]').first()
    const execLayoutVisible = await execLayout.isVisible().catch(() => false)
    if (execLayoutVisible) await execLayout.click()
    const execEdited = await waitUntil(pageA, () => document.querySelector('.oc-session')?.getAttribute('data-slots') === '1', null, 5000)
    check(tag, 'execution window switches to a single slot', execLayoutVisible && execEdited)
    const stratClicked = await pageB.evaluate(() => {
      const btn = document.querySelector('.oc-session [data-testid="layout-2x2"]')
      if (!btn) return false
      btn.click()
      return true
    })
    const stratEdited = await waitUntil(pageB, () => document.querySelector('.oc-session')?.getAttribute('data-slots') === '4', null, 5000)
    check(tag, 'strategy window switches to 2x2 (4 slots)', stratClicked && stratEdited)
    const execStored = await waitWorkspaceProfile(pageA, 'execution', { visible: 1 })
    const stratStored = await waitWorkspaceProfile(pageB, 'strategy', { visible: 4, preset: 'grid' })
    check(tag, 'each workspace layout persists under its own profile', execStored && stratStored)
    const bothStored = await readWorkspaceProfiles(pageB)
    const storedExec = bothStored?.workspaces?.execution?.profiles?.laptop
    const storedStrat = bothStored?.workspaces?.strategy?.profiles?.laptop
    check(
      tag,
      'both layouts coexist in shared storage without clobbering',
      storedExec?.visible === 1 && storedStrat?.visible === 4,
      'exec=' + JSON.stringify(storedExec) + ' strat=' + JSON.stringify(storedStrat),
    )

    const reloadStart = requests.length
    await Promise.all([pageA.reload(), pageB.reload()])
    const reloadA = await waitUntil(
      pageA,
      () => document.querySelector('.oc-session')?.getAttribute('data-slots') === '1' && Boolean(document.querySelector('[data-live="true"]')),
      null,
      10000,
    )
    const reloadB = await waitUntil(
      pageB,
      () => Boolean(document.querySelector('[data-testid="strategy-view"]')) && document.querySelector('.oc-session')?.getAttribute('data-slots') === '4',
      null,
      10000,
    )
    const afterReload = await readWorkspaceProfiles(pageA)
    check(
      tag,
      'reload restores each layout without overwriting the other',
      reloadA &&
        reloadB &&
        afterReload?.workspaces?.execution?.profiles?.laptop?.visible === 1 &&
        afterReload?.workspaces?.strategy?.profiles?.laptop?.visible === 4,
    )
    const passiveAfterReload = passiveViolations(requests, reloadStart)
    check(tag, 'reload issues zero non-GET or prompt/model requests', passiveAfterReload.length === 0, JSON.stringify(passiveAfterReload.slice(0, 5)))

    // Notification dedupe across two visible windows.
    const visibleHiddenA = await pageA.evaluate(() => document.hidden)
    const visibleHiddenB = await pageB.evaluate(() => document.hidden)
    check(tag, 'visible windows report visible', !visibleHiddenA && !visibleHiddenB)
    const pages = [pageA, pageB]
    const beforeVisible = await snapshotCounters(pages)
    await emitSessionEvent({
      source: 'agy',
      target_name: 'quill-ferry:agy',
      label: 'Quill Ferry',
      session_id: 'ses_quill_ferry_agy',
      kind: 'turn_complete',
      summary: 'Fixture turn finished.',
      turn_id: 'fx-forum-turn-visible-' + Date.now(),
    })
    await waitDelta(beforeVisible, pages, 'chimes', 1, 4000)
    await sleep(400)
    const afterVisible = await snapshotCounters(pages)
    const visibleChimes = sumDelta(beforeVisible, afterVisible, 'chimes')
    const visibleNotifications = sumDelta(beforeVisible, afterVisible, 'notifications')
    const visibleFocus = sumDelta(beforeVisible, afterVisible, 'focus')
    const visibleOpens = sumDelta(beforeVisible, afterVisible, 'opens')
    check(tag, 'visible turn chimes once across two windows', visibleChimes === 1, 'chimes=' + visibleChimes)
    check(tag, 'visible turn posts zero browser notifications', visibleNotifications === 0, 'notifications=' + visibleNotifications)
    check(tag, 'visible turn steals zero focus/opens', visibleFocus === 0 && visibleOpens === 0, 'focus=' + visibleFocus + ' opens=' + visibleOpens)
    const [toastA, toastB] = await Promise.all([waitToast(pageA, 'Quill Ferry finished', 2500), waitToast(pageB, 'Quill Ferry finished', 2500)])
    check(tag, 'both windows keep their own in-app toast without duplicates', toastA && toastB)

    // Hidden windows -> exactly one browser Notification and one chime total.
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
    check(tag, 'both windows can report hidden', hiddenNow.every(Boolean))
    const beforeHidden = await snapshotCounters(pages)
    await emitSessionEvent({
      source: 'oc',
      target_name: 'sable-ridge:oc',
      label: 'Sable Ridge',
      session_id: 'ses_sable_ridge',
      kind: 'turn_complete',
      summary: 'Fixture hidden turn finished.',
      turn_id: 'fx-forum-turn-hidden-' + Date.now(),
    })
    await waitDelta(beforeHidden, pages, 'notifications', 1, 4000)
    await sleep(400)
    const afterHidden = await snapshotCounters(pages)
    const hiddenNotifications = sumDelta(beforeHidden, afterHidden, 'notifications')
    const hiddenChimes = sumDelta(beforeHidden, afterHidden, 'chimes')
    const hiddenFocus = sumDelta(beforeHidden, afterHidden, 'focus')
    const hiddenOpens = sumDelta(beforeHidden, afterHidden, 'opens')
    check(tag, 'hidden turn posts exactly one browser notification across two windows', hiddenNotifications === 1, 'notifications=' + hiddenNotifications)
    check(tag, 'hidden turn chimes once across two windows', hiddenChimes === 1, 'chimes=' + hiddenChimes)
    check(tag, 'hidden turn steals zero focus/opens', hiddenFocus === 0 && hiddenOpens === 0, 'focus=' + hiddenFocus + ' opens=' + hiddenOpens)

    // Passive navigation/switch between workspaces: no model/prompt turns or writes.
    const switchStart = requests.length
    await pageA.goto(baseUrl + '/?e2e=tw-switch-a#/w/strategy')
    await pageB.goto(baseUrl + '/?e2e=tw-switch-b#/w/execution')
    await Promise.all([
      pageA.locator('[data-testid="strategy-view"]').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {}),
      pageB.locator('.oc-session').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {}),
    ])
    await settle(pageA)
    await settle(pageB)
    const passiveAfterSwitch = passiveViolations(requests, switchStart)
    check(tag, 'passive navigation/switch issues zero non-GET or prompt/model requests', passiveAfterSwitch.length === 0, JSON.stringify(passiveAfterSwitch.slice(0, 5)))
    check(
      tag,
      'passive navigation/switch performs zero fixture control writes',
      fixtures.stats.controlCalls.length === controlBefore,
      JSON.stringify(fixtures.stats.controlCalls.slice(controlBefore)),
    )
    reportErrors(errors, tag)
  } finally {
    await ctx.close()
  }
}


const PRIVACY_TOKENS = [...FORUM_SENTINEL_TOKENS, 'fixture-forum-binding-alias-must-not-render']

async function fixturePost(pathname, body) {
  fixtureControlCalls.push('POST ' + pathname)
  return fetchJson(baseUrl + pathname, {
    method: 'POST',
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
}

const stripVolatile = (value) => {
  if (Array.isArray(value)) return value.map(stripVolatile)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'updated_at' || key === 'observed_at' || key === 'last_progress_at') continue
      out[key] = stripVolatile(entry)
    }
    return out
  }
  return value
}

const sameJson = (a, b) => JSON.stringify(stripVolatile(a)) === JSON.stringify(stripVolatile(b))

async function scanPrivacy(page, label) {
  const found = await page.evaluate((tokens) => {
    const haystacks = [document.documentElement.outerHTML || '', document.body.innerText || '']
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i)
        haystacks.push(key + '=' + (localStorage.getItem(key) || ''))
      }
      for (let i = 0; i < sessionStorage.length; i += 1) {
        const key = sessionStorage.key(i)
        haystacks.push(key + '=' + (sessionStorage.getItem(key) || ''))
      }
    } catch {
      /* storage unavailable */
    }
    const joined = haystacks.join('\n')
    return tokens.filter((token) => joined.includes(token))
  }, PRIVACY_TOKENS)
  check('isolation', label + ' renders zero raw strategy addresses/locators', found.length === 0, found.join(', '))
  return found
}

function requestPrivacyTokens(requests) {
  const found = []
  for (const req of requests) {
    const haystack = (req.url || '') + '\n' + (req.body || '')
    for (const token of PRIVACY_TOKENS) {
      if (haystack.includes(token)) found.push(req.method + ' ' + req.path + ' :: ' + token)
    }
  }
  return found
}

async function sectionIsolation(browser) {
  const tag = 'isolation'
  await control('/__forum/reset')
  const errors = []
  const requests = []
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const execPage = await ctx.newPage()
  const stratPage = await ctx.newPage()
  attachPage(execPage, errors, requests)
  attachPage(stratPage, errors, requests)
  try {
    await execPage.goto(baseUrl + '/?e2e=iso-exec#/w/execution')
    const execReady = await waitUntil(
      execPage,
      () => Boolean(document.querySelector('.oc-session')) && Boolean(document.querySelector('[data-live="true"]')),
      null,
      10000,
    )
    await stratPage.goto(baseUrl + '/?e2e=iso-strategy#/strategy')
    // #/strategy now renders the paired Strategy workspace: ready when its
    // companion rail lists the fixture discussions (no legacy overview DOM).
    const strategyReady = await waitUntil(
      stratPage,
      () =>
        Boolean(document.querySelector('[data-testid="strategy-view"]')) &&
        Boolean(document.querySelector('[data-testid="strategy-companion-rail"]')) &&
        document.querySelectorAll('[data-testid="strategy-companion-discussion"]').length > 0,
      null,
      10000,
    )
    await settle(execPage)
    await settle(stratPage)
    check(tag, 'execution and strategy windows render together', execReady && strategyReady)

    const snapshotExecution = async () => {
      const [targets, board, queue, agy, sessions, workspaces] = await Promise.all([
        fetchJson(baseUrl + '/api/review-targets'),
        fetchJson(baseUrl + '/api/board'),
        fetchJson(baseUrl + '/api/queue'),
        fetchJson(baseUrl + '/api/agy/sessions'),
        fetchJson(baseUrl + '/api/sessions'),
        fetchJson(baseUrl + '/api/workspaces'),
      ])
      const dom = await execPage.evaluate(() => {
        const session = document.querySelector('.oc-session')
        return {
          slots: session?.getAttribute('data-slots') || '',
          layoutButtons: [...document.querySelectorAll('.oc-session [data-testid^="layout-"]')].map((el) => el.getAttribute('data-testid')),
          executionProfile: (() => {
            try {
              const doc = JSON.parse(localStorage.getItem('amaryl.cockpit.workspaces.v1') || 'null')
              return doc?.workspaces?.execution?.profiles?.laptop || null
            } catch {
              return null
            }
          })(),
          live: Boolean(document.querySelector('[data-live="true"]')),
        }
      })
      return {
        targets: targets.data,
        targetsStatus: targets.status,
        board: board.data,
        queue: queue.data,
        agy: agy.data,
        sessions: { status: sessions.status, data: sessions.data },
        workspaces: workspaces.data,
        dom,
      }
    }
    const executionEqual = (a, b) => ({
      targets: sameJson(a.targets, b.targets) && a.targetsStatus === b.targetsStatus,
      board: sameJson(a.board, b.board),
      queue: sameJson(a.queue, b.queue),
      agy: sameJson(a.agy, b.agy),
      sessions: sameJson(a.sessions, b.sessions),
      executionWorkspace: sameJson(a.workspaces?.workspaces?.execution, b.workspaces?.workspaces?.execution),
      workspaceOrder: sameJson(a.workspaces?.workspace_order, b.workspaces?.workspace_order),
      groups: sameJson(a.workspaces?.groups, b.workspaces?.groups),
      dom: sameJson(a.dom, b.dom),
    })

    const before = await snapshotExecution()
    check(
      tag,
      'execution API readback works before the strategy move',
      before.targetsStatus === 200 && before.targets?.available !== false && Array.isArray(before.targets?.targets) && before.targets.targets.length > 0 && before.queue?.items?.length > 0,
      'targets=' + (before.targets?.targets?.length ?? 'n/a') + ' queue=' + (before.queue?.items?.length ?? 'n/a'),
    )

    // Move strategy panels via declarative config and verify execution is untouched.
    const move = await control('/__forum/strategy-move?action=move')
    check(
      tag,
      'strategy panel move changes only the strategy config revision',
      move?.revision === FORUM_MOVED_REVISION && sameJson(move?.researchLabPanels, ['lab-research', 'lab-overview']),
      JSON.stringify(move),
    )
    await sleep(300)
    const movedWs = await fetchJson(baseUrl + '/api/workspaces')
    const movedStrategyPanels = (movedWs.data?.workspaces?.strategy?.panels || [])
      .slice()
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((p) => p.id)
    check(
      tag,
      'moved strategy panels are readable from /api/workspaces',
      movedWs.data?.revision === FORUM_MOVED_REVISION &&
        sameJson(movedStrategyPanels, ['strategy-decisions', 'strategy-overview', 'strategy-discussions', 'strategy-research']),
      JSON.stringify({ revision: movedWs.data?.revision, panels: movedStrategyPanels }),
    )
    const afterMove = await snapshotExecution()
    const movedDiff = executionEqual(before, afterMove)
    check(tag, 'moving strategy panels leaves execution panes, pins and API readback unchanged', Object.values(movedDiff).every(Boolean), JSON.stringify(movedDiff))

    const undo = await control('/__forum/strategy-move?action=undo')
    check(
      tag,
      'strategy panel undo restores the baseline revision',
      undo?.revision === FORUM_BASELINE_REVISION && sameJson(undo?.researchLabPanels, ['lab-overview', 'lab-research']),
      JSON.stringify(undo),
    )
    const afterUndo = await snapshotExecution()
    const undoDiff = executionEqual(before, afterUndo)
    check(tag, 'undoing the strategy move leaves execution panes, pins and API readback unchanged', Object.values(undoDiff).every(Boolean), JSON.stringify(undoDiff))

    // Kind-guard: strategy targets fail closed on execution actions (403, no mutation).
    await fixturePost('/__fixture/kind-guard?on=1')
    const queueBefore = await fetchJson(baseUrl + '/api/queue')
    const boardBefore = await fetchJson(baseUrl + '/api/board')
    const deliver = await fixturePost('/api/deliver', { target: 'role-alpha', message: 'synthetic refusal probe' })
    const focus = await fixturePost('/api/focus-session', { target: 'role-alpha' })
    const queueAfter = await fetchJson(baseUrl + '/api/queue')
    const boardAfter = await fetchJson(baseUrl + '/api/board')
    check(
      tag,
      'kind-guard refuses strategy-target delivery with 403',
      deliver.status === 403 && /Refused: strategy/i.test(String(deliver.data?.detail || '')),
      'status=' + deliver.status + ' detail=' + String(deliver.data?.detail || ''),
    )
    check(
      tag,
      'kind-guard refuses strategy-target focus with 403',
      focus.status === 403 && /Refused: strategy/i.test(String(focus.data?.detail || '')),
      'status=' + focus.status + ' detail=' + String(focus.data?.detail || ''),
    )
    check(
      tag,
      'refused execution actions record zero mutation',
      sameJson(queueBefore.data, queueAfter.data) && sameJson(boardBefore.data, boardAfter.data),
    )
    await fixturePost('/__fixture/kind-guard?off=1')

    // Privacy: zero raw native strategy addresses/locators in DOM, storage or requests.
    const scanRoutes = [
      ['#/strategy', 'strategy overview'],
      ['#/strategy/discussions/fx-dest-topic-shared', 'topic reader summary'],
      ['#/strategy/decisions', 'decisions readback'],
      ['#/w/research-lab', 'custom strategy workspace'],
    ]
    for (const [hash, label] of scanRoutes) {
      await stratPage.goto(baseUrl + '/?e2e=iso-scan-' + encodeURIComponent(hash) + hash)
      await waitUntil(stratPage, () => Boolean(document.querySelector('.oc-shell')), null, 10000)
      await settle(stratPage)
      if (hash === '#/strategy/discussions/fx-dest-topic-shared') {
        const discussionTab = stratPage.locator('[data-testid="strategy-reader-tab-discussion"]')
        if (await discussionTab.isVisible().catch(() => false)) {
          await discussionTab.click()
          await settle(stratPage)
        }
      }
      await scanPrivacy(stratPage, label)
    }
    await scanPrivacy(execPage, 'execution window')

    const requestHits = requestPrivacyTokens(requests)
    check(tag, 'browser requests carry zero raw strategy addresses/locators', requestHits.length === 0, requestHits.slice(0, 5).join(' | '))

    const state = await fixtures.getState()
    const sentinels = state?.stats?.responseSentinels || {}
    fixtureStats.responseSentinels = sentinels
    const overviewSentinels = Object.keys(sentinels['/api/strategy/overview'] || {}).length
    const topicSentinels = Object.keys(sentinels['/api/strategy/topics/' + FORUM_TOPIC_ID] || {}).length
    check(
      tag,
      'fixture API responses include raw addresses while the client strips them',
      overviewSentinels > 0 && topicSentinels > 0,
      'overview=' + overviewSentinels + ' topic=' + topicSentinels,
    )

    const readback = await fetchJson(baseUrl + '/api/review-targets')
    check(
      tag,
      'execution API readback still works after isolation checks',
      readback.status === 200 && readback.data?.available !== false && Array.isArray(readback.data?.targets) && readback.data.targets.length > 0,
    )
    reportErrors(errors, tag)
  } finally {
    await ctx.close()
  }
}


const readDecisionEntries = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="strategy-decision-entry"]')].map((el) => ({
      id: el.getAttribute('data-entry-id') || '',
      status: el.getAttribute('data-entry-status') || '',
      text: (el.innerText || '').replace(/\s+/g, ' ').trim(),
    })),
  )

async function sectionPromotion(browser) {
  const tag = 'promotion'
  await control('/__forum/reset')
  const errors = []
  const requests = []
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  attachPage(page, errors, requests)
  try {
    // 1. Ad-hoc chat in the execution window (synthetic fixture conversation only).
    await page.goto(baseUrl + '/?e2e=promo-exec#/w/execution')
    const execReady = await waitUntil(
      page,
      () => {
        const session = document.querySelector('.oc-session')
        return Boolean(session) && Boolean(document.querySelector('[data-live="true"]')) && (session.innerText || '').includes('Fixture lead conversation.')
      },
      null,
      10000,
    )
    await settle(page)
    check(tag, 'ad-hoc chat renders in the execution window', execReady)

    // 2. Keep finding: promote adds XD-FX-PROMOTED to the decisions index with excerpt.
    const indexBefore = await fetchJson(baseUrl + '/api/strategy/index')
    const entriesBefore = Array.isArray(indexBefore.data?.entries) ? indexBefore.data.entries.length : -1
    const promote = await control('/__forum/promote')
    const indexAfter = await fetchJson(baseUrl + '/api/strategy/index')
    const promotedEntry = (indexAfter.data?.entries || []).find((entry) => entry?.id === FORUM_PROMOTED_ID)
    check(
      tag,
      'keep finding adds the promoted finding to the strategy index with its excerpt',
      promote?.promoted === true &&
        entriesBefore === 3 &&
        indexAfter.data?.entries?.length === 4 &&
        Boolean(promotedEntry) &&
        String(promotedEntry?.what_it_decides || '').includes('Promoted finding excerpt: keep the rollback test before rollout.') &&
        promotedEntry?.status === 'accepted',
      JSON.stringify({ before: entriesBefore, after: indexAfter.data?.entries?.length, id: promotedEntry?.id, status: promotedEntry?.status }),
    )
    const overviewAfterPromote = await fetchJson(baseUrl + '/api/strategy/overview')
    const participantsAfterPromote = Array.isArray(overviewAfterPromote.data?.participants) ? overviewAfterPromote.data.participants : []
    const participantRoles = participantsAfterPromote.map((p) => p.role)
    const uniqueParticipantRoles = new Set(participantRoles)
    check(
      tag,
      'promotion keeps six permanent participants with no seventh strategist',
      participantsAfterPromote.length === 6 && uniqueParticipantRoles.size === 6 && !participantRoles.some((role) => /promoted|strategist/i.test(String(role))),
      JSON.stringify(participantRoles),
    )

    await page.goto(baseUrl + '/?e2e=promo-decisions#/strategy/decisions')
    await waitUntil(page, () => Boolean(document.querySelector('[data-testid="strategy-decision-entry"][data-entry-id="XD-FX-PROMOTED"]')), null, 10000)
    await settle(page)
    const decisions = await readDecisionEntries(page)
    const promotedDom = decisions.find((entry) => entry.id === FORUM_PROMOTED_ID)
    check(
      tag,
      'decisions UI shows the promoted finding with excerpt',
      Boolean(promotedDom) &&
        promotedDom.status === 'accepted' &&
        promotedDom.text.includes('Promoted finding excerpt: keep the rollback test before rollout.'),
      'entries=' + decisions.length,
    )

    // 3. Retain conversation: paired workspace renders, preferred route unchanged.
    const alphaBefore = (overviewAfterPromote.data?.collaborators || []).find((c) => c.role === 'role-alpha')
    await page.goto(baseUrl + '/?e2e=promo-strategy#/w/strategy')
    const pairedReady = await waitUntil(
      page,
      () =>
        Boolean(document.querySelector('[data-testid="strategy-view"]')) &&
        Boolean(document.querySelector('[data-testid="strategy-companion-rail"]')) &&
        document.querySelectorAll('[data-testid="strategy-companion-discussion"]').length > 0,
      null,
      10000,
    )
    await settle(page)
    const routeFacts = await page.evaluate(() => ({
      workspace: document.querySelector('.oc-shell')?.getAttribute('data-workspace'),
      strategyView: Boolean(document.querySelector('[data-testid="strategy-view"]')),
      companionRail: Boolean(document.querySelector('[data-testid="strategy-companion-rail"]')),
      navigationAsides: document.querySelectorAll('aside[aria-label="Navigation"]').length,
      sidebarWorkers: document.querySelectorAll('[data-testid="sidebar-workers"]').length,
      legacyCompat: document.querySelectorAll(
        '[data-testid="strategy-overview"], [data-testid="strategy-tabs"], [data-testid="strategy-tab-overview"], [data-testid="strategy-collaborators"]',
      ).length,
    }))
    check(
      tag,
      'paired strategy workspace hides the outer Execution sidebar and keeps its companion rail',
      pairedReady &&
        routeFacts.workspace === 'strategy' &&
        routeFacts.strategyView &&
        routeFacts.companionRail &&
        routeFacts.navigationAsides === 0 &&
        routeFacts.sidebarWorkers === 0 &&
        routeFacts.legacyCompat === 0,
      JSON.stringify(routeFacts),
    )
    const overviewRetained = await fetchJson(baseUrl + '/api/strategy/overview')
    const alphaRetained = (overviewRetained.data?.collaborators || []).find((c) => c.role === 'role-alpha')
    check(
      tag,
      'retaining the finding leaves the preferred collaborator conversation route unchanged',
      alphaBefore?.current_conversation?.conversation_key === alphaRetained?.current_conversation?.conversation_key &&
        alphaRetained?.current_conversation?.conversation_key === 'fx-dest-conv-alpha-current' &&
        alphaRetained?.current_conversation?.state === 'active',
      JSON.stringify(alphaRetained?.current_conversation || null),
    )

    // 4. Optional preferred collaborator: honest capability readback, current conversation, no live chat.
    // The paired Strategy view has no read-only overview DOM; assert the API readback the view consumes.
    const collabOverview = (overviewRetained.data?.collaborators || []).map((c) => ({
      role: c.role,
      capability: c.capability || '',
      reason: c.capability_reason || '',
      available: c.available,
      current: c.current_conversation || null,
      handoffLabel: c.handoff?.label || '',
      handoffText: c.handoff?.instructions || '',
      history: c.conversation_history || [],
      positions: c.positions || [],
    }))
    const alphaCard = collabOverview.find((card) => card.role === 'role-alpha')
    const betaCard = collabOverview.find((card) => card.role === 'role-beta')
    const gammaCard = collabOverview.find((card) => card.role === 'role-gamma')
    const collabRoles = collabOverview.map((card) => card.role)
    check(
      tag,
      'collaborator readback lists three unique roles with honest capability badges',
      collabOverview.length === 3 &&
        new Set(collabRoles).size === 3 &&
        /board-only/i.test(alphaCard?.capability || '') &&
        /board readback only/i.test(alphaCard?.reason || '') &&
        /board-only/i.test(betaCard?.capability || '') &&
        /unavailable/i.test(gammaCard?.capability || '') &&
        gammaCard?.available === false &&
        /helper_failed/i.test(gammaCard?.reason || ''),
      JSON.stringify(collabOverview.map((c) => ({ role: c.role, capability: c.capability, reason: c.reason }))),
    )
    check(
      tag,
      'preferred collaborator readback shows its current conversation and honest unavailable states',
      (alphaCard?.current?.alias || '') === 'alias-alpha' &&
        alphaCard?.current?.state === 'active' &&
        alphaCard?.current?.is_current === true &&
        (betaCard?.current?.alias || '') === 'alias-beta' &&
        gammaCard?.current === null &&
        gammaCard?.positions.length === 0,
      JSON.stringify({ alpha: alphaCard?.current, beta: betaCard?.current, gamma: gammaCard?.current }),
    )
    const availableCards = collabOverview.filter((card) => card.available)
    check(
      tag,
      'no managed live strategy chat is offered',
      availableCards.length === 2 &&
        availableCards.every((card) => /Continue in native Desktop app/i.test(card.handoffLabel)) &&
        availableCards.every((card) => /Amaryl does not host a live strategy chat/i.test(card.handoffText)) &&
        /Capability unavailable/i.test(gammaCard?.handoffLabel || '') &&
        /strategy helper did not return a collaborator projection/i.test(gammaCard?.handoffText || '') &&
        !collabOverview.some((card) => /ses_fixture|transcript-|\/var\/fixture/.test(card.handoffText)),
      JSON.stringify(
        collabOverview.map((c) => ({ role: c.role, available: c.available, handoffLabel: c.handoffLabel })),
      ),
    )

    // 5. Move between workspaces: same topic/collaborator referenced from two workspaces without duplicated state.
    await page.goto(baseUrl + '/?e2e=promo-research-lab#/w/research-lab')
    await waitUntil(page, () => document.querySelectorAll('[data-testid="strategy-collaborator"]').length === 3, null, 10000)
    await settle(page)
    const labFacts = await page.evaluate(() => ({
      panels: [...document.querySelectorAll('[data-testid="workspace-panel"]')].map((el) => el.getAttribute('data-panel-id')),
      collabRoles: [...document.querySelectorAll('[data-testid="strategy-collaborator-role"]')].map((el) => (el.textContent || '').trim().split(' ')[0]),
      participantRoles: [...document.querySelectorAll('[data-testid="strategy-participant-role"]')].map((el) => (el.textContent || '').trim().split(' ')[0]),
      homeTopicLinks: [...document.querySelectorAll('[data-testid="strategy-home-topic"]')].map((el) => el.getAttribute('data-topic-id')),
    }))
    await page.goto(baseUrl + '/?e2e=promo-ops-desk#/w/ops-desk')
    await waitUntil(page, () => document.querySelectorAll('[data-testid="strategy-discussion-entry"]').length > 0, null, 10000)
    await settle(page)
    const opsFacts = await page.evaluate((topicId) => ({
      panels: [...document.querySelectorAll('[data-testid="workspace-panel"]')].map((el) => el.getAttribute('data-panel-id')),
      collabRoles: [...document.querySelectorAll('[data-testid="strategy-collaborator-role"]')].map((el) => (el.textContent || '').trim().split(' ')[0]),
      participantRoles: [...document.querySelectorAll('[data-testid="strategy-participant-role"]')].map((el) => (el.textContent || '').trim().split(' ')[0]),
      sharedEntries: [...document.querySelectorAll('[data-testid="strategy-discussion-entry"]')]
        .filter((el) => el.getAttribute('data-topic-id') === topicId)
        .map((el) => el.getAttribute('data-homes')),
    }), FORUM_TOPIC_ID)
    check(
      tag,
      'the same topic and collaborator are referenced from two workspaces without duplicated state',
      labFacts.panels.length === 2 &&
        opsFacts.panels.length === 2 &&
        new Set(labFacts.collabRoles).size === 3 &&
        labFacts.collabRoles.length === 3 &&
        new Set(opsFacts.collabRoles).size === 3 &&
        opsFacts.collabRoles.length === 3 &&
        new Set(labFacts.participantRoles).size === 6 &&
        labFacts.participantRoles.length === 6 &&
        new Set(opsFacts.participantRoles).size === 6 &&
        opsFacts.participantRoles.length === 6 &&
        opsFacts.sharedEntries.length === 1 &&
        opsFacts.sharedEntries[0] === 'fx-dest-home-alpha,fx-dest-home-beta' &&
        labFacts.homeTopicLinks.filter((id) => id === FORUM_TOPIC_ID).length === 2,
      JSON.stringify({ lab: labFacts, ops: opsFacts }),
    )

    // 6. Restart/reload: the paired workspace recovers; promoted finding retained.
    await page.goto(baseUrl + '/?e2e=promo-reload#/w/strategy')
    const reloadWait = () =>
      waitUntil(
        page,
        () =>
          Boolean(document.querySelector('[data-testid="strategy-view"]')) &&
          Boolean(document.querySelector('[data-testid="strategy-companion-rail"]')) &&
          document.querySelectorAll('[data-testid^="strategy-project-"]').length === 3,
        null,
        10000,
      )
    const beforeReload = await reloadWait()
    await page.reload()
    const afterReload = await reloadWait()
    await settle(page)
    const reloadedFacts = await page.evaluate(() => ({
      projects: [...document.querySelectorAll('[data-testid^="strategy-project-"]')].map((el) => el.getAttribute('data-testid')),
      legacyCompat: document.querySelectorAll(
        '[data-testid="strategy-overview"], [data-testid="strategy-tabs"], [data-testid="strategy-tab-overview"], [data-testid="strategy-collaborators"]',
      ).length,
      navigationAsides: document.querySelectorAll('aside[aria-label="Navigation"]').length,
    }))
    check(
      tag,
      'restart/reload recovers the paired strategy workspace and its projects',
      beforeReload &&
        afterReload &&
        reloadedFacts.projects.length === 3 &&
        reloadedFacts.legacyCompat === 0 &&
        reloadedFacts.navigationAsides === 0,
      JSON.stringify(reloadedFacts),
    )
    await page.goto(baseUrl + '/?e2e=promo-reload-decisions#/strategy/decisions')
    await waitUntil(page, () => Boolean(document.querySelector('[data-testid="strategy-decision-entry"][data-entry-id="XD-FX-PROMOTED"]')), null, 10000)
    await settle(page)
    const reloadedDecisions = await readDecisionEntries(page)
    check(
      tag,
      'restart/reload retains the promoted finding in the decisions index',
      reloadedDecisions.some((entry) => entry.id === FORUM_PROMOTED_ID && entry.text.includes('Promoted finding excerpt')),
      'entries=' + reloadedDecisions.length,
    )

    // 7. Replace conversation preserving previous contributions (API readback).
    const replacedHistory = (alphaCard?.history || []).find((row) => row?.state === 'replaced')
    check(
      tag,
      'replaced conversation shows the successor link while prior positions stay inspectable',
      Boolean(replacedHistory) &&
        replacedHistory.replaced_by?.app === 'Desktop' &&
        replacedHistory.replaced_by?.profile === 'profile-alpha' &&
        replacedHistory.replaced_by?.alias === 'alias-alpha' &&
        (alphaCard?.positions || []).length >= 1 &&
        String(alphaCard.positions[0]?.summary || '').includes(
          'Alpha collaborator position: test the rollback path before rollout.',
        ),
      JSON.stringify({ history: replacedHistory, positions: alphaCard?.positions }),
    )

    await page.goto(baseUrl + '/?e2e=promo-topic#/strategy/discussions/fx-dest-topic-shared')
    const readerReady = await waitUntil(
      page,
      (topicId) => document.querySelector('[data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id') === topicId,
      FORUM_TOPIC_ID,
      10000,
    )
    const discussionTab = page.locator('[data-testid="strategy-reader-tab-discussion"]')
    if (await discussionTab.isVisible().catch(() => false)) {
      await discussionTab.click()
      await settle(page)
    }
    const topicContribs = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="strategy-topic-contribution"]')].map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim()),
    )
    check(
      tag,
      'prior contributions remain inspectable after the conversation was replaced',
      readerReady &&
        topicContribs.length === 5 &&
        topicContribs.some((text) => text.includes('Alpha contribution: keep the shared rollback check before rollout.')),
      'contributions=' + topicContribs.length,
    )

    const journeyViolations = passiveViolations(requests)
    check(tag, 'promotion journey creates zero prompt/model turns or live chat sends', journeyViolations.length === 0, JSON.stringify(journeyViolations.slice(0, 5)))
    reportErrors(errors, tag)
  } finally {
    await ctx.close()
  }
}

async function sectionForum(browser) {
  const tag = 'forum'
  await control('/__forum/reset')
  const errors = []
  const requests = []
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  attachPage(page, errors, requests)
  try {
    const topicApi = await fetchJson(baseUrl + '/api/strategy/topics/' + FORUM_TOPIC_ID)
    const topicData = topicApi.data || {}
    const zetaBefore = (topicData.forum?.role_states || []).find((row) => row.role === 'role-zeta')
    check(
      tag,
      'historical topic readback exposes six role states, five captures and one owed reply',
      topicApi.status === 200 &&
        topicData.revision === 5 &&
        (topicData.captures || []).length === 5 &&
        (topicData.forum?.role_states || []).length === 6 &&
        (topicData.forum?.unanswered_obligations || []).length === 1 &&
        topicData.forum?.unanswered_obligations?.[0]?.role === 'role-zeta' &&
        (topicData.homes || []).length === 2 &&
        topicData.forum?.through_revision === 4 &&
        zetaBefore?.state === 'offline' &&
        zetaBefore?.owed_reply === true,
      JSON.stringify({
        revision: topicData.revision,
        captures: topicData.captures?.length,
        roles: topicData.forum?.role_states?.length,
        obligations: topicData.forum?.unanswered_obligations?.length,
        homes: topicData.homes?.length,
        through: topicData.forum?.through_revision,
        zeta: zetaBefore?.state,
      }),
    )

    await page.goto(baseUrl + '/?e2e=forum-topic#/strategy/discussions/' + FORUM_TOPIC_ID)
    const topicReady = await waitUntil(
      page,
      (topicId) => document.querySelector('[data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id') === topicId,
      FORUM_TOPIC_ID,
      10000,
    )
    await settle(page)
    check(tag, 'historical topic renders in the shared reader', topicReady)

    const topicDom = await page.evaluate(() => {
      const clean = (value) => (value || '').replace(/\s+/g, ' ').trim()
      return {
        readerCount: document.querySelectorAll('[data-testid="strategy-topic-reader"]').length,
        homes: [...document.querySelectorAll('[data-testid="strategy-topic-home"]')].map((el) => el.getAttribute('data-home-id') || ''),
        roles: [...document.querySelectorAll('[data-testid="strategy-topic-forum-role"]')].map((el) => ({
          role: el.getAttribute('data-role') || '',
          text: clean(el.textContent),
        })),
        obligations: [...document.querySelectorAll('[data-testid="strategy-topic-forum-obligation"]')].map((el) => clean(el.textContent)),
        readonly: clean(document.querySelector('[data-testid="strategy-topic-forum-readonly"]')?.textContent),
        through: clean(document.querySelector('[data-testid="strategy-topic-forum-through"]')?.textContent),
        synthesis: clean(document.querySelector('[data-testid="strategy-topic-forum-synthesis"]')?.innerText),
      }
    })
    const roleNames = topicDom.roles.map((row) => row.role)
    const zetaRow = topicDom.roles.find((row) => row.role === 'role-zeta')
    check(
      tag,
      'six role rows render with zeta honestly offline and owing a reply',
      topicDom.readerCount === 1 &&
        topicDom.roles.length === 6 &&
        new Set(roleNames).size === 6 &&
        roleNames.every((role) => /^role-(alpha|beta|gamma|delta|epsilon|zeta)$/.test(role)) &&
        Boolean(zetaRow) &&
        zetaRow.text.includes('offline') &&
        zetaRow.text.includes('reply owed') &&
        topicDom.obligations.length === 1 &&
        topicDom.obligations[0].includes('role-zeta'),
      JSON.stringify({ roles: roleNames, zeta: zetaRow?.text, obligations: topicDom.obligations }),
    )
    check(
      tag,
      'historical topic shows two linked homes, read-only projection and the prior synthesis through revision 4',
      topicDom.homes.length === 2 &&
        topicDom.homes.includes('fx-dest-home-alpha') &&
        topicDom.homes.includes('fx-dest-home-beta') &&
        topicDom.readonly.includes('Read-only projection · no live chat · no dispatch') &&
        topicDom.through === 'Through revision 4' &&
        topicDom.synthesis.includes('Prior forum synthesis: alpha through epsilon agree on the shared rollback check (through comment #4).'),
      JSON.stringify({ homes: topicDom.homes, readonly: topicDom.readonly, through: topicDom.through }),
    )

    const discussionTab = page.locator('[data-testid="strategy-reader-tab-discussion"]')
    if (await discussionTab.isVisible().catch(() => false)) {
      await discussionTab.click()
      await settle(page)
    }
    const contributionsBefore = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="strategy-topic-contribution"]')].map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim()),
    )
    check(
      tag,
      'historical topic lists five contributions before reconnect and no zeta contribution',
      contributionsBefore.length === 5 &&
        contributionsBefore.some((text) => text.includes('Alpha contribution: keep the shared rollback check before rollout.')) &&
        contributionsBefore.some((text) => text.includes('Beta contribution: cost the rollback check before committing.')) &&
        contributionsBefore.some((text) => text.includes('Gamma contribution: add an evidence line for the rollback check.')) &&
        contributionsBefore.some((text) => text.includes('Delta contribution: verify rollback ownership before rollout.')) &&
        contributionsBefore.some((text) => text.includes('Epsilon contribution: check rollback timing with the shared forum.')) &&
        !contributionsBefore.some((text) => text.includes('Zeta contribution')),
      'contributions=' + contributionsBefore.length,
    )

    await page.goto(baseUrl + '/?e2e=forum-list#/strategy/discussions')
    const listReady = await waitUntil(
      page,
      () =>
        Boolean(document.querySelector('[data-testid="strategy-companion-discussion-list"]')) &&
        document.querySelectorAll('[data-testid="strategy-companion-discussion"]').length > 0,
      null,
      10000,
    )
    await settle(page)
    const listEntries = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="strategy-companion-discussion"]')].map((el) => ({
        topicId: el.getAttribute('data-topic-id') || '',
      })),
    )
    const sharedEntries = listEntries.filter((entry) => entry.topicId === FORUM_TOPIC_ID)
    const overviewApi = await fetchJson(baseUrl + '/api/strategy/overview')
    const linkedHomes = (overviewApi.data?.homes || []).filter((home) =>
      (home.linked_topics || []).some((topic) => topic?.id === FORUM_TOPIC_ID),
    )
    check(
      tag,
      'companion rail exposes the shared topic once while both homes reference it',
      listReady &&
        sharedEntries.length === 1 &&
        linkedHomes.length === 2 &&
        linkedHomes.map((home) => home.id).sort().join(',') === 'fx-dest-home-alpha,fx-dest-home-beta',
      JSON.stringify({ sharedEntries, homes: linkedHomes.map((home) => home.id) }),
    )

    await page.goto(baseUrl + '/?e2e=forum-overview#/strategy')
    const railReady = await waitUntil(
      page,
      (topicId) =>
        Boolean(document.querySelector('[data-testid="strategy-companion-rail"]')) &&
        Boolean(document.querySelector(`[data-testid="strategy-companion-discussion"][data-topic-id="${topicId}"]`)),
      FORUM_TOPIC_ID,
      10000,
    )
    await settle(page)
    const railShared = await page.evaluate(
      (topicId) =>
        [...document.querySelectorAll('[data-testid="strategy-companion-discussion"]')].filter(
          (el) => el.getAttribute('data-topic-id') === topicId,
        ).length,
      FORUM_TOPIC_ID,
    )
    await page
      .locator(`[data-testid="strategy-companion-discussion"][data-topic-id="${FORUM_TOPIC_ID}"] [data-testid="strategy-companion-open-topic"]`)
      .click()
    const sharedReaderReady = await waitUntil(
      page,
      (topicId) =>
        document.querySelector('[data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id') === topicId,
      FORUM_TOPIC_ID,
      10000,
    )
    await settle(page)
    const sharedReaderFacts = await page.evaluate(() => ({
      hash: window.location.hash,
      homes: [...document.querySelectorAll('[data-testid="strategy-topic-home"]')].map(
        (el) => el.getAttribute('data-home-id') || '',
      ),
    }))
    check(
      tag,
      'both linked homes point at the same shared topic reader',
      railReady &&
        railShared === 1 &&
        linkedHomes.length === 2 &&
        sharedReaderReady &&
        sharedReaderFacts.hash === '#/strategy' &&
        sharedReaderFacts.homes.length === 2 &&
        sharedReaderFacts.homes.includes('fx-dest-home-alpha') &&
        sharedReaderFacts.homes.includes('fx-dest-home-beta'),
      JSON.stringify({ railShared, homes: linkedHomes.map((home) => home.id), reader: sharedReaderFacts }),
    )

    const reconnect = await control('/__forum/reconnect')
    check(tag, 'reconnect fixture control reports the reconnect', reconnect?.reconnected === true, JSON.stringify(reconnect))
    await page.goto(baseUrl + '/?e2e=forum-topic-reconnected#/strategy/discussions/' + FORUM_TOPIC_ID)
    const reconnectedReady = await waitUntil(
      page,
      (topicId) => {
        const reader = document.querySelector('[data-testid="strategy-topic-reader"]')
        return Boolean(reader) && reader.getAttribute('data-topic-id') === topicId && (reader.innerText || '').includes('revision 6')
      },
      FORUM_TOPIC_ID,
      10000,
    )
    await settle(page)
    const topicAfterApi = await fetchJson(baseUrl + '/api/strategy/topics/' + FORUM_TOPIC_ID)
    const topicAfter = topicAfterApi.data || {}
    check(
      tag,
      'reconnect adds the sixth contribution and clears the owed reply in the API',
      topicAfterApi.status === 200 &&
        topicAfter.revision === 6 &&
        (topicAfter.captures || []).length === 6 &&
        (topicAfter.forum?.unanswered_obligations || []).length === 0 &&
        (topicAfter.forum?.role_states || []).length === 6,
      JSON.stringify({
        revision: topicAfter.revision,
        captures: topicAfter.captures?.length,
        obligations: topicAfter.forum?.unanswered_obligations?.length,
        roles: topicAfter.forum?.role_states?.length,
      }),
    )

    const reconnectedDom = await page.evaluate(() => {
      const clean = (value) => (value || '').replace(/\s+/g, ' ').trim()
      return {
        roles: [...document.querySelectorAll('[data-testid="strategy-topic-forum-role"]')].map((el) => ({
          role: el.getAttribute('data-role') || '',
          text: clean(el.textContent),
        })),
        obligations: document.querySelectorAll('[data-testid="strategy-topic-forum-obligation"]').length,
        obligationsText: clean(document.querySelector('[data-testid="strategy-topic-forum-obligations"]')?.textContent),
        through: clean(document.querySelector('[data-testid="strategy-topic-forum-through"]')?.textContent),
      }
    })
    const reconnectedRoles = reconnectedDom.roles.map((row) => row.role)
    const reconnectedZeta = reconnectedDom.roles.find((row) => row.role === 'role-zeta')
    check(
      tag,
      'reconnect keeps six unique role rows, shows zeta live and clears the obligation',
      reconnectedReady &&
        reconnectedDom.roles.length === 6 &&
        new Set(reconnectedRoles).size === 6 &&
        Boolean(reconnectedZeta) &&
        reconnectedZeta.text.includes('live') &&
        reconnectedZeta.text.includes('joined') &&
        !reconnectedZeta.text.includes('offline') &&
        !reconnectedZeta.text.includes('reply owed') &&
        reconnectedDom.obligations === 0 &&
        reconnectedDom.obligationsText.includes('No outstanding replies recorded.') &&
        reconnectedDom.through === 'Through revision 4',
      JSON.stringify({ roles: reconnectedRoles, zeta: reconnectedZeta?.text, obligations: reconnectedDom.obligations, through: reconnectedDom.through }),
    )

    const reconnectedTab = page.locator('[data-testid="strategy-reader-tab-discussion"]')
    if (await reconnectedTab.isVisible().catch(() => false)) {
      await reconnectedTab.click()
      await settle(page)
    }
    const contributionsAfter = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="strategy-topic-contribution"]')].map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim()),
    )
    const zetaContributionCount = contributionsAfter.filter((text) =>
      text.includes('Zeta contribution: confirmed the shared rollback check after reconnect.'),
    ).length
    check(
      tag,
      'reconnect adds the sixth contribution once and keeps prior contributions',
      contributionsAfter.length === 6 &&
        zetaContributionCount === 1 &&
        contributionsAfter.some((text) => text.includes('Alpha contribution: keep the shared rollback check before rollout.')),
      JSON.stringify({ total: contributionsAfter.length, zeta: zetaContributionCount }),
    )

    const reqStart = requests.length
    await page.goto(baseUrl + '/?e2e=forum-checkpoint#/strategy/discussions/' + FORUM_TOPIC_ID + '?since=4')
    const checkpointReady = await waitUntil(
      page,
      () => {
        const box = document.querySelector('[data-testid="strategy-topic-checkpoint"]')
        return Boolean(box) && (box.innerText || '').includes('Checkpoint revision 4')
      },
      null,
      10000,
    )
    await settle(page)
    const topicRequests = requests
      .slice(reqStart)
      .filter((req) => req.path.startsWith('/api/strategy/topics/' + FORUM_TOPIC_ID))
    const sinceRequest = topicRequests.find((req) => req.path.includes('since_revision=4'))
    const checkpointDom = await page.evaluate(() => {
      const clean = (value) => (value || '').replace(/\s+/g, ' ').trim()
      return {
        checkpoint: clean(document.querySelector('[data-testid="strategy-topic-checkpoint"]')?.innerText),
        through: clean(document.querySelector('[data-testid="strategy-topic-forum-through"]')?.textContent),
        synthesis: clean(document.querySelector('[data-testid="strategy-topic-forum-synthesis"]')?.innerText),
        changes: clean(document.querySelector('[data-testid="strategy-topic-forum-changes"]')?.innerText),
        cursor: clean(document.querySelector('[data-testid="strategy-topic-forum-cursor"]')?.innerText),
      }
    })
    check(
      tag,
      'checkpoint read requests since_revision=4 and pins the checkpoint',
      checkpointReady &&
        Boolean(sinceRequest) &&
        checkpointDom.checkpoint.includes('Checkpoint revision 4') &&
        checkpointDom.through === 'Through revision 4' &&
        checkpointDom.synthesis.includes('Prior forum synthesis: alpha through epsilon agree on the shared rollback check (through comment #4).') &&
        checkpointDom.cursor.includes('caught-up'),
      JSON.stringify({ requests: topicRequests.map((req) => req.path), checkpoint: checkpointDom.checkpoint, cursor: checkpointDom.cursor }),
    )
    check(
      tag,
      'checkpoint changes show the revision 6 delta and zeta contribution while the prior synthesis stays put',
      /changes since checkpoint 4/i.test(checkpointDom.changes) &&
        checkpointDom.changes.includes('Revision 6 recorded after checkpoint 4.') &&
        checkpointDom.changes.includes('Zeta contribution: confirmed the shared rollback check after reconnect.'),
      checkpointDom.changes.slice(0, 400),
    )

    const sinceApi = await fetchJson(baseUrl + '/api/strategy/topics/' + FORUM_TOPIC_ID + '?since_revision=4')
    const sinceData = sinceApi.data || {}
    const newCaptureSummaries = (sinceData.new_captures || []).map((capture) => String(capture.summary || ''))
    check(
      tag,
      'checkpoint API readback returns new captures after revision 4 while the synthesis stays through revision 4',
      sinceApi.status === 200 &&
        sinceData.since_revision === 4 &&
        sinceData.revision === 6 &&
        newCaptureSummaries.length === 2 &&
        newCaptureSummaries.some((text) => text.includes('Epsilon contribution: check rollback timing with the shared forum.')) &&
        newCaptureSummaries.some((text) => text.includes('Zeta contribution: confirmed the shared rollback check after reconnect.')) &&
        sinceData.forum?.through_revision === 4 &&
        sinceData.forum?.current_synthesis?.through === 4 &&
        String(sinceData.forum?.current_synthesis?.summary || '').includes('Prior forum synthesis: alpha through epsilon agree on the shared rollback check (through comment #4).') &&
        sinceData.forum?.cursor?.status === 'caught-up',
      JSON.stringify({
        since: sinceData.since_revision,
        revision: sinceData.revision,
        captures: newCaptureSummaries,
        through: sinceData.forum?.through_revision,
        cursor: sinceData.forum?.cursor?.status,
      }),
    )

    const forumViolations = passiveViolations(requests)
    check(tag, 'historical forum readback issues zero non-GET browser requests', forumViolations.length === 0, JSON.stringify(forumViolations.slice(0, 5)))
    reportErrors(errors, tag)
  } finally {
    await ctx.close()
  }
}
const workspacePanelIds = (snapshot, workspaceId) => {
  const panels = snapshot?.workspaces?.[workspaceId]?.panels || []
  return [...panels]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.id).localeCompare(String(b.id)))
    .map((panel) => panel.id)
}

const readPanelOrder = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="workspace-panel"]')].map((el) => el.getAttribute('data-panel-id') || ''),
  )

const waitPanelOrder = (page, expected, timeout = 5000) =>
  waitUntil(
    page,
    (want) => {
      const got = [...document.querySelectorAll('[data-testid="workspace-panel"]')].map(
        (el) => el.getAttribute('data-panel-id') || '',
      )
      return got.length === want.length && want.every((id, index) => got[index] === id)
    },
    expected,
    timeout,
  )

const horizontalOverflow = (page) =>
  page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    body: document.body ? document.body.scrollWidth : 0,
    inner: window.innerWidth,
  }))

function pngDimensions(file) {
  const buf = readFileSync(file)
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

async function sectionConfigMoveAndShots(browser) {
  const tag = 'config-move'
  await control('/__forum/reset')
  const viewports = [
    { width: 3440, height: 1440 },
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]
  const contexts = []
  try {
    for (const viewport of viewports) {
      const label = viewport.width + 'x' + viewport.height
      const errors = []
      const requests = []
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
      const page = await ctx.newPage()
      attachPage(page, errors, requests)
      await page.goto(baseUrl + '/?e2e=move-' + label + '#/w/research-lab')
      const ready = await waitUntil(
        page,
        () =>
          Boolean(document.querySelector('[data-testid="workspace-panels"]')) &&
          document.querySelectorAll('[data-testid="workspace-panel"]').length === 2,
        null,
        10000,
      )
      await settle(page)
      const order = await readPanelOrder(page)
      const token = 'alive-' + label + '-' + Date.now()
      await page.evaluate((value) => {
        window.__e2eNoReload = value
      }, token)
      contexts.push({ viewport, label, ctx, page, errors, requests, ready, order, token, extraPages: [] })
    }

    check(
      tag,
      'three viewport contexts render the baseline research-lab panel order',
      contexts.every((c) => c.ready && sameJson(c.order, ['lab-overview', 'lab-research'])),
      JSON.stringify(contexts.map((c) => ({ label: c.label, ready: c.ready, order: c.order }))),
    )

    const wsBefore = await fetchJson(baseUrl + '/api/workspaces')
    check(
      tag,
      'baseline workspace config revision is ws-forum-1',
      wsBefore.status === 200 &&
        wsBefore.data?.revision === FORUM_BASELINE_REVISION &&
        sameJson(workspacePanelIds(wsBefore.data, 'research-lab'), ['lab-overview', 'lab-research']),
      JSON.stringify({ revision: wsBefore.data?.revision, researchLab: workspacePanelIds(wsBefore.data, 'research-lab') }),
    )

    const requestStart = contexts.map((c) => c.requests.length)
    const moveStart = Date.now()
    const move = await control('/__forum/strategy-move?action=move')
    const moveResults = await Promise.all(
      contexts.map(async (c) => {
        const ok = await waitPanelOrder(c.page, ['lab-research', 'lab-overview'], 5000)
        return { label: c.label, ok, ms: Date.now() - moveStart }
      }),
    )
    check(
      tag,
      'declarative panel move control swaps research-lab and strategy panel order',
      move?.ok === true &&
        move?.moved === true &&
        move?.revision === FORUM_MOVED_REVISION &&
        sameJson(move?.researchLabPanels, ['lab-research', 'lab-overview']),
      JSON.stringify(move),
    )
    check(
      tag,
      'panel move reflects in every viewport within 5 seconds without reload',
      moveResults.every((row) => row.ok && row.ms <= 5000),
      JSON.stringify(moveResults),
    )

    const wsAfter = await fetchJson(baseUrl + '/api/workspaces')
    check(
      tag,
      'moved workspace config revision is ws-forum-2 with swapped research-lab and strategy panels',
      wsAfter.status === 200 &&
        wsAfter.data?.revision === FORUM_MOVED_REVISION &&
        sameJson(workspacePanelIds(wsAfter.data, 'research-lab'), ['lab-research', 'lab-overview']) &&
        sameJson(workspacePanelIds(wsAfter.data, 'strategy'), [
          'strategy-decisions',
          'strategy-overview',
          'strategy-discussions',
          'strategy-research',
        ]),
      JSON.stringify({
        revision: wsAfter.data?.revision,
        researchLab: workspacePanelIds(wsAfter.data, 'research-lab'),
        strategy: workspacePanelIds(wsAfter.data, 'strategy'),
      }),
    )

    const staleReload = await fixturePost('/api/workspaces/reload', { expected_revision: FORUM_BASELINE_REVISION })
    check(
      tag,
      'workspace reload with the stale baseline revision returns 409 with the moved snapshot',
      staleReload.status === 409 &&
        staleReload.data?.error === 'stale_revision' &&
        staleReload.data?.expected_revision === FORUM_BASELINE_REVISION &&
        staleReload.data?.current_revision === FORUM_MOVED_REVISION &&
        staleReload.data?.workspaces?.revision === FORUM_MOVED_REVISION,
      JSON.stringify({ status: staleReload.status, error: staleReload.data?.error, current: staleReload.data?.current_revision }),
    )
    const currentReload = await fixturePost('/api/workspaces/reload', { expected_revision: FORUM_MOVED_REVISION })
    check(
      tag,
      'workspace reload with the current moved revision returns 200 at ws-forum-2',
      currentReload.status === 200 &&
        currentReload.data?.revision === FORUM_MOVED_REVISION &&
        sameJson(workspacePanelIds(currentReload.data, 'research-lab'), ['lab-research', 'lab-overview']),
      JSON.stringify({ status: currentReload.status, revision: currentReload.data?.revision }),
    )

    for (const c of contexts) {
      await settle(c.page)
      const overflow = await horizontalOverflow(c.page)
      check(
        tag,
        c.label + ' research-lab after move has zero horizontal overflow',
        overflow.doc <= overflow.inner && overflow.body <= overflow.inner,
        JSON.stringify(overflow),
      )
      await shot(c.page, 'strategy-move-undo-' + c.label + '.png', tag)
    }

    const undoStart = Date.now()
    const undo = await control('/__forum/strategy-move?action=undo')
    const undoResults = await Promise.all(
      contexts.map(async (c) => {
        const ok = await waitPanelOrder(c.page, ['lab-overview', 'lab-research'], 5000)
        return { label: c.label, ok, ms: Date.now() - undoStart }
      }),
    )
    check(
      tag,
      'declarative panel undo restores the baseline revision and research-lab order',
      undo?.ok === true &&
        undo?.revision === FORUM_BASELINE_REVISION &&
        sameJson(undo?.researchLabPanels, ['lab-overview', 'lab-research']),
      JSON.stringify(undo),
    )
    check(
      tag,
      'panel undo reflects in every viewport within 5 seconds without reload',
      undoResults.every((row) => row.ok && row.ms <= 5000),
      JSON.stringify(undoResults),
    )

    const wsUndone = await fetchJson(baseUrl + '/api/workspaces')
    check(
      tag,
      'undo restores baseline revision ws-forum-1 and research-lab panel order',
      wsUndone.status === 200 &&
        wsUndone.data?.revision === FORUM_BASELINE_REVISION &&
        sameJson(workspacePanelIds(wsUndone.data, 'research-lab'), ['lab-overview', 'lab-research']),
      JSON.stringify({ revision: wsUndone.data?.revision, researchLab: workspacePanelIds(wsUndone.data, 'research-lab') }),
    )

    const tokensAlive = await Promise.all(
      contexts.map((c) => c.page.evaluate((token) => window.__e2eNoReload === token, c.token)),
    )
    const navRequests = contexts.flatMap((c, index) =>
      c.requests
        .slice(requestStart[index])
        .filter((req) => req.path === '/' || req.path.startsWith('/assets/'))
        .map((req) => req.method + ' ' + req.path),
    )
    const moveUndoNonGet = contexts.flatMap((c, index) => passiveViolations(c.requests, requestStart[index]))
    check(
      tag,
      'move and undo update through live config polling without page reload or non-GET browser traffic',
      tokensAlive.every(Boolean) && navRequests.length === 0 && moveUndoNonGet.length === 0,
      JSON.stringify({ tokensAlive, navRequests, nonGet: moveUndoNonGet.slice(0, 5) }),
    )

    const primaryMove = moveResults.find((row) => row.label === '1440x900')
    const primaryUndo = undoResults.find((row) => row.label === '1440x900')
    configMove = {
      moveMs: primaryMove?.ms ?? null,
      undoMs: primaryUndo?.ms ?? null,
      moveRevision: FORUM_MOVED_REVISION,
      undoRevision: FORUM_BASELINE_REVISION,
      staleReloadStatus: staleReload.status,
      currentReloadStatus: currentReload.status,
      viewportMoveMs: Object.fromEntries(moveResults.map((row) => [row.label, row.ms])),
      viewportUndoMs: Object.fromEntries(undoResults.map((row) => [row.label, row.ms])),
      reloadObserved: !tokensAlive.every(Boolean) || navRequests.length > 0,
    }

    for (const c of contexts) {
      await c.page.goto(baseUrl + '/?e2e=shot-forum-' + c.label + '#/strategy')
      const forumReady = await waitUntil(
        c.page,
        () =>
          Boolean(document.querySelector('[data-testid="strategy-view"]')) &&
          !document.querySelector('[data-testid="strategy-overview"]') &&
          !document.querySelector('[data-testid="strategy-tabs"]'),
        null,
        10000,
      )
      await settle(c.page)
      const forumOverflow = await horizontalOverflow(c.page)
      check(
        tag,
        c.label + ' strategy forum page renders with zero horizontal overflow',
        forumReady && forumOverflow.doc <= forumOverflow.inner && forumOverflow.body <= forumOverflow.inner,
        JSON.stringify({ ready: forumReady, overflow: forumOverflow }),
      )
      await shot(c.page, 'strategy-forum-' + c.label + '.png', tag)

      await c.page.goto(baseUrl + '/?e2e=shot-topic-' + c.label + '#/strategy/discussions/' + FORUM_TOPIC_ID)
      const topicReady = await waitUntil(
        c.page,
        (topicId) => document.querySelector('[data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id') === topicId,
        FORUM_TOPIC_ID,
        10000,
      )
      await settle(c.page)
      const topicOverflow = await horizontalOverflow(c.page)
      check(
        tag,
        c.label + ' strategy topic page renders with zero horizontal overflow',
        topicReady && topicOverflow.doc <= topicOverflow.inner && topicOverflow.body <= topicOverflow.inner,
        JSON.stringify({ ready: topicReady, overflow: topicOverflow }),
      )
      await shot(c.page, 'strategy-forum-topic-' + c.label + '.png', tag)

      await c.page.goto(baseUrl + '/?e2e=shot-decisions-' + c.label + '#/strategy/decisions')
      const decisionsReady = await waitUntil(
        c.page,
        () => Boolean(document.querySelector('[data-testid="strategy-decisions"]')),
        null,
        10000,
      )
      await settle(c.page)
      const decisionsOverflow = await horizontalOverflow(c.page)
      check(
        tag,
        c.label + ' decisions page renders with zero horizontal overflow',
        decisionsReady && decisionsOverflow.doc <= decisionsOverflow.inner && decisionsOverflow.body <= decisionsOverflow.inner,
        JSON.stringify({ ready: decisionsReady, overflow: decisionsOverflow }),
      )
      await shot(c.page, 'strategy-decisions-' + c.label + '.png', tag)

      const execPage = await c.ctx.newPage()
      attachPage(execPage, c.errors, c.requests)
      c.extraPages.push(execPage)
      await execPage.goto(baseUrl + '/?e2e=shot-exec-' + c.label + '#/w/execution')
      const execReady = await waitUntil(
        execPage,
        () => {
          const session = document.querySelector('.oc-session')
          if (!session) return false
          return Boolean(document.querySelector('[data-live="true"]')) || (session.innerText || '').includes('Fixture lead conversation.')
        },
        null,
        10000,
      )
      await c.page.goto(baseUrl + '/?e2e=shot-two-' + c.label + '#/strategy')
      const strategyReady = await waitUntil(
        c.page,
        () => Boolean(document.querySelector('[data-testid="strategy-view"]')),
        null,
        10000,
      )
      await c.page.bringToFront()
      await settle(c.page)
      await settle(execPage)
      const twoOverflow = await horizontalOverflow(c.page)
      check(
        tag,
        c.label + ' two-window capture has execution open in the same context with zero horizontal overflow',
        execReady && strategyReady && twoOverflow.doc <= twoOverflow.inner && twoOverflow.body <= twoOverflow.inner,
        JSON.stringify({ execReady, strategyReady, overflow: twoOverflow }),
      )
      await shot(c.page, 'strategy-two-window-' + c.label + '.png', tag)

      check(
        tag,
        c.label + ' context has zero browser console or page errors',
        c.errors.length === 0,
        c.errors.slice(0, 5).join(' | '),
      )
      const passiveHits = passiveViolations(c.requests)
      check(
        tag,
        c.label + ' capture readback issues zero non-GET browser requests',
        passiveHits.length === 0,
        JSON.stringify(passiveHits.slice(0, 5)),
      )
    }

    if (SHOTS) {
      const expected = []
      for (const viewport of viewports) {
        const label = viewport.width + 'x' + viewport.height
        for (const prefix of [
          'strategy-two-window',
          'strategy-forum',
          'strategy-forum-topic',
          'strategy-decisions',
          'strategy-move-undo',
        ]) {
          expected.push({ name: prefix + '-' + label + '.png', width: viewport.width, height: viewport.height })
        }
      }
      const missing = expected.filter((item) => !existsSync(path.join(SHOTS, item.name))).map((item) => item.name)
      const wrongSize = []
      for (const item of expected) {
        const file = path.join(SHOTS, item.name)
        if (!existsSync(file)) continue
        const dim = pngDimensions(file)
        if (dim.width !== item.width || dim.height !== item.height) {
          wrongSize.push(item.name + '=' + dim.width + 'x' + dim.height)
        }
      }
      const recorded = new Set(pngs.map((entry) => entry.name))
      check(
        tag,
        'all 15 viewport PNGs are written at exact dimensions and listed once',
        missing.length === 0 &&
          wrongSize.length === 0 &&
          expected.every((item) => recorded.has(item.name)) &&
          pngs.length === expected.length,
        JSON.stringify({ missing, wrongSize, recorded: pngs.length }),
      )
    }
  } finally {
    for (const c of contexts) {
      await c.ctx.close().catch(() => {})
    }
  }
}
const fixtures = await startStrategyForumFixtures({ webDist: WEB_DIST })
const baseUrl = fixtures.baseUrl

const run = async () => {
  // ---- Baseline: health, built bundle and zero browser errors ----
  const health = await fetchJson(baseUrl + '/api/health')
  check('baseline', '/api/health ok', health.status === 200 && health.data?.ok === true, 'status=' + health.status)
  const indexRes = await fetch(baseUrl + '/')
  const indexHtml = await indexRes.text()
  const bundleMatch = indexHtml.match(/src="(\/assets\/[^"]+\.js)"/)
  const bundlePath = bundleMatch ? bundleMatch[1] : ''
  check('baseline', 'index references a built bundle', indexRes.status === 200 && Boolean(bundlePath), bundlePath || 'no /assets/*.js script tag')
  let bundle = { filename: '', sha256: '', localSha256: '', build: '' }
  if (bundlePath) {
    const localPath = path.join(WEB_DIST, bundlePath.replace(/^\//, ''))
    const served = await fetch(baseUrl + bundlePath)
    const servedBytes = Buffer.from(await served.arrayBuffer())
    bundle = {
      filename: path.basename(bundlePath),
      sha256: sha256(servedBytes),
      localSha256: existsSync(localPath) ? sha256(readFileSync(localPath)) : '',
      build: (indexHtml.match(/name="amaryl-build" content="([^"]*)"/) || [])[1] || '',
    }
    check(
      'baseline',
      'served bundle matches the built file',
      served.status === 200 && bundle.sha256 === bundle.localSha256 && bundle.sha256.length === 64,
      bundle.filename + ' ' + bundle.sha256,
    )
  }

  const errors = []
  const requests = []
  const browser = await chromium.launch()
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    attachPage(page, errors, requests)
    await page.goto(baseUrl + '/#/strategy')
    const rendered = await page
      .locator('[data-testid="strategy-view"]')
      .waitFor({ state: 'visible', timeout: 10000 })
      .then(() => true)
      .catch(() => false)
    await settle(page)
    check('baseline', 'strategy view renders from the served bundle', rendered)
    reportErrors(errors, 'baseline')
    await shot(page, 'strategy-forum-1440x900.png', 'baseline')
    await ctx.close()

    await sectionTwoWindow(browser)
    await sectionIsolation(browser)
    await sectionPromotion(browser)
    await sectionForum(browser)
    await sectionConfigMoveAndShots(browser)
  } finally {
    await browser.close()
  }

  const state = await fixtures.getState().catch(() => null)
  if (state?.stats) fixtureStats.responseSentinels = state.stats.responseSentinels || {}
  const report = {
    generatedAt: new Date().toISOString(),
    repoHead: gitHead(),
    branch: (() => {
      try {
        return execFileSync('git', ['branch', '--show-current'], { cwd: ROOT, encoding: 'utf8' }).trim()
      } catch {
        return ''
      }
    })(),
    servedBundle: bundle,
    health: { ok: health.data?.ok === true, version: health.data?.version || '', status: health.status },
    pngs,
    matrix,
    configMove,
    nonGetRequests: { browser: browserNonGet, fixtureControl: fixtureControlCalls },
    fixtureSentinels: fixtureStats.responseSentinels,
    failures,
  }
  if (SHOTS) writeFileSync(path.join(SHOTS, 'strategyForum-report.json'), JSON.stringify(report, null, 2))
}

let exitCode = 0
try {
  await run()
} catch (err) {
  fail('uncaught: ' + (err?.stack || err?.message || String(err)))
  exitCode = 1
} finally {
  await fixtures.close().catch(() => {})
}
if (failures.length) {
  console.error('strategyForum: ' + failures.length + ' failure(s)')
  process.exit(exitCode || 1)
}
console.log('strategyForum: baseline health, bundle, render and screenshot passed')
