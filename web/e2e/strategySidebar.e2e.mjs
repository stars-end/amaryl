/**
 * Behavioural gate for the paired Strategy outer-sidebar rule.
 *
 *   node web/e2e/strategySidebar.e2e.mjs   (env: FIXTURE_URL)
 *
 * Runs against synthetic fixtures only (web/e2e/fixture-server.mjs for the
 * static bundle and shell endpoints, with /api/workspaces and
 * /api/strategy/workspaces route-stubbed with made-up ids and labels). Gates:
 *   1. 1440x900 #/w/strategy hides the desktop outer Execution sidebar
 *      (no Navigation aside and no sidebar-workers block);
 *   2. 1440x900 #/w/execution keeps the sidebar and lists no strategy-kind
 *      workspace as a custom nav entry, while an execution-kind custom
 *      workspace stays listed (and the command palette skips strategy-kind
 *      workspaces);
 *   3. 1440x900 legacy #/strategy keeps the outer sidebar;
 *   4. 390x844 phone layout is unchanged: phone top bar and tab bar stay, the
 *      sidebar is still a sheet opened from the tab bar.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureBundle } from '../ensure-bundle.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const WEB_DIST = path.join(ROOT, 'amaryl/web_dist')
const FIXTURE_SERVER = path.join(HERE, 'fixture-server.mjs')
const OBSERVED_AT = '2030-06-01T00:00:00.000Z'

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error('FAIL ' + msg)
}
const log = (msg) => console.log('  ok ' + msg)
const check = (name, ok, detail) => {
  if (ok) log(name)
  else fail(name + (detail ? ' — ' + detail : ''))
  return Boolean(ok)
}

// On worker VMs the installed Playwright revision can differ from the cached
// browser directory. Map the expected revision onto the cached one before the
// Playwright registry reads PLAYWRIGHT_BROWSERS_PATH.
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

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolve(port))
    })
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(new URL('/api/health', baseUrl))
      if (res.ok) return await res.json().catch(() => ({}))
    } catch (err) {
      lastError = err
    }
    await sleep(100)
  }
  throw new Error('fixture server did not become healthy: ' + (lastError?.message || 'timeout'))
}

ensureBundle()

// Synthetic workspace config: built-ins plus one execution-kind custom workspace
// and two strategy-kind project workspaces (made-up ids and labels only).
const WORKSPACES_PAYLOAD = {
  ok: true,
  source: 'config',
  revision: 'ws-sidebar-1',
  observed_at: OBSERVED_AT,
  config_path: 'config.toml',
  reload_target_seconds: 5,
  stale: false,
  errors: [],
  placeholders: [],
  workspaces: {
    execution: {
      id: 'execution',
      title: 'Execution',
      kind: 'execution',
      shortcut: '',
      order: 0,
      groups: [],
      panels: [{ id: 'sessions', kind: 'sessions', title: 'Sessions', target: '', group: '', order: 0 }],
    },
    strategy: {
      id: 'strategy',
      title: 'Strategy',
      kind: 'strategy',
      shortcut: '',
      order: 1,
      groups: [],
      panels: [
        { id: 'strategy-overview', kind: 'strategy-overview', title: 'Overview', target: '', group: '', order: 0 },
        { id: 'strategy-discussions', kind: 'strategy-discussions', title: 'Discussions', target: '', group: '', order: 1 },
        { id: 'strategy-decisions', kind: 'strategy-decisions', title: 'Decisions', target: '', group: '', order: 2 },
        { id: 'strategy-research', kind: 'strategy-research', title: 'Research', target: '', group: '', order: 3 },
      ],
    },
    'delivery-desk': {
      id: 'delivery-desk',
      title: 'Delivery Desk',
      kind: 'execution',
      shortcut: 'Alt+7',
      order: 2,
      groups: [],
      panels: [{ id: 'desk-sessions', kind: 'sessions', title: 'Sessions', target: '', group: '', order: 0 }],
    },
    'project-atlas': {
      id: 'project-atlas',
      title: 'Project Atlas',
      kind: 'strategy',
      shortcut: '',
      order: 3,
      groups: [],
      panels: [{ id: 'atlas-overview', kind: 'strategy-overview', title: 'Overview', target: '', group: '', order: 0 }],
    },
    'project-beacon': {
      id: 'project-beacon',
      title: 'Project Beacon',
      kind: 'strategy',
      shortcut: '',
      order: 4,
      groups: [],
      panels: [{ id: 'beacon-overview', kind: 'strategy-overview', title: 'Overview', target: '', group: '', order: 0 }],
    },
  },
  workspace_order: ['execution', 'strategy', 'delivery-desk', 'project-atlas', 'project-beacon'],
  groups: {},
  participants: {},
  targets: {},
  history_depth: 0,
  last_reload_ms: 0,
  last_reload_at: '',
}
const STRATEGY_KIND_IDS = ['strategy', 'project-atlas', 'project-beacon']

const STRATEGY_SNAPSHOT = {
  ok: true,
  revision: 'sidebar-strategy-rev-1',
  selected_project: 'sidebar-project-one',
  available: true,
  reason: '',
  no_sync_notice: '',
  omissions: [],
  projects: [
    {
      id: 'sidebar-project-one',
      label: 'Sidebar Project',
      selected: true,
      setups: {},
      preferred: {},
      shortcuts: [],
      authorship: [],
    },
  ],
  clients: [
    {
      id: 'opencode',
      label: 'Sidebar Coder',
      participant: 'sidebar-coder',
      display: 'Sidebar Coder',
      app: 'sidebar-app',
      capability: 'paired',
      reason: '',
    },
    {
      id: 'agy',
      label: 'Sidebar Buddy',
      participant: 'sidebar-buddy',
      display: 'Sidebar Buddy',
      app: 'sidebar-app',
      capability: 'paired',
      reason: '',
    },
  ],
}
// The paired Strategy workspace rides on /api/workspaces so the paired view renders.
WORKSPACES_PAYLOAD.strategy_sessions = STRATEGY_SNAPSHOT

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

preparePlaywrightEnv()
const { chromium } = await import('playwright')
const browser = await chromium.launch()

let fixtureChild = null
let baseUrl = (process.env.FIXTURE_URL || '').replace(/\/$/, '')
if (!baseUrl) {
  const port = await freePort()
  fixtureChild = spawn(process.execPath, [FIXTURE_SERVER], {
    env: { ...process.env, FIXTURE_PORT: String(port), WEB_DIST },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  fixtureChild.stdout.on('data', () => {})
  fixtureChild.stderr.on('data', () => {})
  baseUrl = 'http://127.0.0.1:' + port
  try {
    await waitForHealth(baseUrl)
  } catch (err) {
    fail(err.message)
    try {
      fixtureChild.kill('SIGTERM')
    } catch {
      /* ignore */
    }
    await browser.close().catch(() => {})
    process.exit(1)
  }
}
// Turn on the populated read-only Strategy destination fixture for the legacy shell.
await fetch(baseUrl + '/__fixture/strategy-destination?mode=populated', { method: 'POST' }).catch(() => {})

let loads = 0
const contexts = []

async function newPage(width, height, tag) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  contexts.push(ctx)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
  await page.route(/\/api\/workspaces(\?.*)?$/, (route) => route.fulfill({ json: WORKSPACES_PAYLOAD }))
  await page.route(/\/api\/strategy\/workspaces(\?.*)?$/, (route) => route.fulfill({ json: STRATEGY_SNAPSHOT }))
  return { ctx, page, errors, tag }
}

async function openRoute(page, hash, tag) {
  await page.goto(baseUrl + '/?e2e=sidebar-' + ++loads + hash)
  const visible = await page
    .locator('[data-testid="strategy-view"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  if (!visible) fail(tag + ': strategy view did not render at ' + hash)
  await settle(page)
  return visible
}

const shellFacts = (page) =>
  page.evaluate(() => ({
    navigationAsides: document.querySelectorAll('aside[aria-label="Navigation"]').length,
    sidebarWorkers: document.querySelectorAll('[data-testid="sidebar-workers"]').length,
    workspaceNavs: [...document.querySelectorAll('[data-workspace-nav]')].map((el) => ({
      id: el.getAttribute('data-workspace-nav'),
      text: (el.innerText || '').replace(/\s+/g, ' ').trim(),
    })),
    strategyView: Boolean(document.querySelector('[data-testid="strategy-view"]')),
  }))

try {
  // 1. Desktop paired strategy route: no outer Execution sidebar.
  const paired = await newPage(1440, 900, 'paired-desktop')
  await openRoute(paired.page, '#/w/strategy', 'paired-desktop')
  const pairedFacts = await shellFacts(paired.page)
  check(
    'paired desktop #/w/strategy hides the outer sidebar',
    pairedFacts.strategyView && pairedFacts.navigationAsides === 0 && pairedFacts.sidebarWorkers === 0,
    JSON.stringify(pairedFacts),
  )
  if (paired.errors.length) fail('paired-desktop: browser errors:\n  ' + paired.errors.slice(0, 8).join('\n  '))
  else log('paired-desktop: zero browser console or page errors')

  // 2. Desktop execution route: sidebar stays, strategy-kind workspaces never appear.
  const execution = await newPage(1440, 900, 'execution-desktop')
  await execution.page.goto(baseUrl + '/?e2e=sidebar-' + ++loads + '#/w/execution')
  const executionSidebar = await execution.page
    .locator('aside[aria-label="Navigation"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  if (!executionSidebar) fail('execution-desktop: outer sidebar did not render at #/w/execution')
  await settle(execution.page)
  const executionFacts = await shellFacts(execution.page)
  const executionNavIds = executionFacts.workspaceNavs.map((n) => n.id)
  const leakedStrategyNav = executionFacts.workspaceNavs.filter(
    (n) => STRATEGY_KIND_IDS.includes(n.id) || /Project Atlas|Project Beacon|^Strategy$/.test(n.text),
  )
  check(
    'execution desktop #/w/execution keeps the sidebar and lists the execution-kind custom workspace',
    executionSidebar && executionFacts.navigationAsides === 1 && executionFacts.sidebarWorkers === 1 && executionNavIds.includes('delivery-desk'),
    JSON.stringify(executionFacts),
  )
  check(
    'execution desktop #/w/execution shows no strategy-kind workspace nav entries',
    leakedStrategyNav.length === 0,
    JSON.stringify(executionFacts.workspaceNavs),
  )
  // Command palette skips strategy-kind workspaces too.
  await execution.page.keyboard.press('Control+k')
  const paletteInput = execution.page.locator('[cmdk-input]').first()
  const paletteOpen = await paletteInput.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)
  if (!paletteOpen) fail('execution-desktop: palette did not open')
  else {
    await paletteInput.fill('workspace')
    await sleep(250)
    const rows = await execution.page
      .locator('[cmdk-item]')
      .evaluateAll((els) => els.map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim()))
    const wsRows = rows.filter((row) => row.includes('Workspace · '))
    const paletteLeak = wsRows.filter((row) => /Project Atlas|Project Beacon|Workspace · Strategy/.test(row))
    check(
      'command palette lists the execution-kind workspace and skips strategy-kind workspaces',
      wsRows.some((row) => row.includes('Workspace · Delivery Desk')) && paletteLeak.length === 0,
      JSON.stringify(wsRows),
    )
    await execution.page.keyboard.press('Escape')
  }
  if (execution.errors.length) fail('execution-desktop: browser errors:\n  ' + execution.errors.slice(0, 8).join('\n  '))
  else log('execution-desktop: zero browser console or page errors')

  // 3. #/strategy renders the same paired Strategy view and hides the outer sidebar.
  const legacy = await newPage(1440, 900, 'legacy-desktop')
  await openRoute(legacy.page, '#/strategy', 'legacy-desktop')
  const legacyFacts = await shellFacts(legacy.page)
  const legacyLeak = legacyFacts.workspaceNavs.filter(
    (n) => STRATEGY_KIND_IDS.includes(n.id) || /Project Atlas|Project Beacon/.test(n.text),
  )
  check(
    '#/strategy renders the paired Strategy view with no outer sidebar',
    legacyFacts.strategyView &&
      legacyFacts.navigationAsides === 0 &&
      legacyFacts.sidebarWorkers === 0 &&
      legacyLeak.length === 0 &&
      (await legacy.page.locator('[data-testid="strategy-companion-rail"]').count()) === 1,
    JSON.stringify(legacyFacts),
  )
  if (legacy.errors.length) fail('legacy-desktop: browser errors:\n  ' + legacy.errors.slice(0, 8).join('\n  '))
  else log('legacy-desktop: zero browser console or page errors')

  // 4. Phone 390x844: top bar, tab bar and sidebar sheet unchanged.
  const phone = await newPage(390, 844, 'phone')
  await openRoute(phone.page, '#/w/strategy', 'phone')
  const phoneFacts = await phone.page.evaluate(() => {
    const rect = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { visible: r.width > 0 && r.height > 0, width: Math.round(r.width), height: Math.round(r.height) }
    }
    return {
      tabbar: rect('.am-tabbar'),
      phonebar: rect('.am-phonebar'),
      navigationAsides: document.querySelectorAll('aside[aria-label="Navigation"]').length,
    }
  })
  check(
    'phone #/w/strategy keeps the phone top bar and tab bar without a desktop sidebar',
    Boolean(phoneFacts.tabbar?.visible) && Boolean(phoneFacts.phonebar?.visible) && phoneFacts.navigationAsides === 0,
    JSON.stringify(phoneFacts),
  )
  const sessionsTab = phone.page.locator('.am-tabbar button', { hasText: 'Sessions' }).first()
  const sheet = phone.page.locator('.am-sheet[role="dialog"][aria-label="Sessions"]')
  await sessionsTab.click()
  await phone.page
    .waitForFunction(() => location.hash === '#/session' || Boolean(document.querySelector('.am-sheet')), null, { timeout: 5000 })
    .catch(() => {})
  if (!(await sheet.isVisible().catch(() => false))) await sessionsTab.click()
  const sheetOpen = await sheet.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)
  const sheetFacts = await phone.page.evaluate(() => ({
    sheetAsides: document.querySelectorAll('.am-sheet aside[aria-label="Navigation"]').length,
    sheetWorkers: document.querySelectorAll('.am-sheet [data-testid="sidebar-workers"]').length,
  }))
  check(
    'phone sidebar sheet still opens with the Navigation sidebar',
    sheetOpen && sheetFacts.sheetAsides === 1 && sheetFacts.sheetWorkers === 1,
    JSON.stringify({ sheetOpen, ...sheetFacts }),
  )
  if (phone.errors.length) fail('phone: browser errors:\n  ' + phone.errors.slice(0, 8).join('\n  '))
  else log('phone: zero browser console or page errors')
} catch (err) {
  fail('unexpected error: ' + (err && err.stack ? err.stack : String(err)))
} finally {
  await Promise.all(contexts.map((ctx) => ctx.close().catch(() => {})))
  await browser.close().catch(() => {})
  if (fixtureChild) {
    try {
      fixtureChild.kill('SIGTERM')
    } catch {
      /* ignore */
    }
    await sleep(150)
    if (!fixtureChild.killed) {
      try {
        fixtureChild.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }
  }
}

if (failures.length) {
  console.error('\nFAILED (' + failures.length + '):')
  for (const failure of failures) console.error(' - ' + failure)
  process.exit(1)
}
console.log('\nstrategy sidebar gate passed')
process.exit(0)