/**
 * Behavioural gate for the paired Strategy companion rail on narrow screens (#/w/strategy).
 *
 *   node web/e2e/strategyRailNarrow.e2e.mjs   (env: FIXTURE_URL)
 *
 * Runs against synthetic fixtures only (web/e2e/fixture-server.mjs for the
 * static bundle and shell endpoints, with /api/workspaces, /api/strategy/workspaces
 * and /api/strategy/overview route-stubbed with made-up domains and labels).
 * Gates:
 *   1. 390x844 with the OpenCode pane active: no companion rail renders beside
 *      the conversation (no collapsed strip duplicating the Shared pane switcher);
 *   2. clicking Shared shows the rail expanded (data-collapsed="false") and keeps
 *      focus on the shared pane;
 *   3. switching back to OpenCode hides the rail again;
 *   4. 1440x900 keeps the desktop rail visible and expanded.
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

// Synthetic paired-strategy snapshot: made-up project, clients, domain and labels only.
const PROJECT_ID = 'rail-project-one'
const STRATEGY_REVISION = 'rail-strategy-rev-1'
const CLIENTS = [
  {
    id: 'opencode',
    label: 'Rail Coder',
    participant: 'rail-coder',
    display: 'Rail Coder',
    app: 'rail-app',
    capability: 'paired',
    reason: '',
  },
  {
    id: 'agy',
    label: 'Rail Buddy',
    participant: 'rail-buddy',
    display: 'Rail Buddy',
    app: 'rail-app',
    capability: 'paired',
    reason: '',
  },
]
const STRATEGY_SNAPSHOT = {
  ok: true,
  revision: STRATEGY_REVISION,
  selected_project: PROJECT_ID,
  available: true,
  reason: '',
  no_sync_notice: '',
  omissions: [],
  projects: [
    {
      id: PROJECT_ID,
      label: 'Rail Project',
      selected: true,
      setups: {},
      preferred: {},
      shortcuts: [],
      authorship: [],
    },
  ],
  clients: CLIENTS,
}
const STRATEGY_OVERVIEW = {
  available: true,
  observed_at: OBSERVED_AT,
  homes: [
    {
      id: 'rail-home-one',
      slot: 'rail',
      title: 'Rail Domain home',
      domain: 'domain-rail',
      status: 'open',
      updated_at: OBSERVED_AT,
      description: 'Synthetic read-only rail domain home.',
      current_focus: 'Rail focus for domain-rail',
      direction: 'Rail direction for domain-rail',
      evidence_backed_direction: 'Rail direction for domain-rail',
      founder_directions: ['Rail founder direction'],
      open_questions: [],
      evidence: [],
      linked_topics: [],
      related_decisions: [],
      available: true,
      reason: null,
      stale: false,
      state: 'live',
    },
  ],
  participants: [
    {
      role: 'role-rail',
      display: 'Rail Lead',
      agent: 'agent-rail',
      slot: 'rail-slot',
      harness: 'harness-rail',
      host: 'host-rail',
      apps: ['app-rail'],
      counterpart_role: null,
      bound: true,
      ambiguous: false,
      membership: 'joined',
      state: 'live',
      stale: false,
    },
  ],
  collaborators: [],
}
const WORKSPACES_PAYLOAD = {
  ok: true,
  source: 'config',
  revision: 'ws-rail-1',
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
  },
  workspace_order: ['execution', 'strategy'],
  groups: {},
  participants: {},
  targets: {},
  history_depth: 0,
  last_reload_ms: 0,
  last_reload_at: '',
  strategy_sessions: STRATEGY_SNAPSHOT,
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
  await page.route(/\/api\/strategy\/overview(\?.*)?$/, (route) => route.fulfill({ json: STRATEGY_OVERVIEW }))
  return { ctx, page, errors, tag }
}

async function openStrategy(page, tag) {
  await page.goto(baseUrl + '/?e2e=rail-' + ++loads + '#/w/strategy')
  const visible = await page
    .locator('[data-testid="strategy-view"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  if (!visible) fail(tag + ': paired strategy view did not render')
  const ready = await page
    .waitForFunction(
      () => {
        const select = document.querySelector('select[aria-label="Project"]')
        return Boolean(select && !select.disabled && select.options.length > 0)
      },
      null,
      { timeout: 10000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!ready) fail(tag + ': strategy workspace snapshot did not load')
  await settle(page)
}

const railFacts = (page) =>
  page.evaluate(() => {
    const rail = document.querySelector('[data-testid="strategy-companion-rail"]')
    return {
      count: document.querySelectorAll('[data-testid="strategy-companion-rail"]').length,
      visible: Boolean(rail && rail.getClientRects().length > 0),
      collapsed: rail ? rail.getAttribute('data-collapsed') : null,
      sharedPanes: document.querySelectorAll('[data-testid="strategy-shared-pane"]').length,
      activeElement: document.activeElement?.getAttribute('data-testid') || document.activeElement?.tagName || '',
      opencodeVisible: (() => {
        const pane = document.querySelector('[data-testid="strategy-opencode-pane"]')
        return Boolean(pane && pane.getClientRects().length > 0)
      })(),
    }
  })

try {
  // 1-3. Narrow phone: no collapsed rail strip beside the OpenCode conversation.
  const narrow = await newPage(390, 844, 'narrow')
  await openStrategy(narrow.page, 'narrow')
  const narrowInitial = await railFacts(narrow.page)
  check(
    'narrow: OpenCode pane active hides the companion rail',
    narrowInitial.count === 0 && narrowInitial.sharedPanes === 0 && narrowInitial.opencodeVisible,
    JSON.stringify(narrowInitial),
  )

  await narrow.page.locator('[data-testid="strategy-pane-shared"]').click()
  const sharedFocus = await narrow.page
    .waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'strategy-shared-pane',
      null,
      { timeout: 3000 },
    )
    .then(() => true)
    .catch(() => false)
  await settle(narrow.page)
  const narrowShared = await railFacts(narrow.page)
  check(
    'narrow: Shared pane shows the expanded companion rail',
    narrowShared.count === 1 && narrowShared.visible && narrowShared.collapsed === 'false',
    JSON.stringify(narrowShared),
  )
  check(
    'narrow: switching to Shared keeps focus on the shared pane',
    sharedFocus && narrowShared.sharedPanes === 1 && narrowShared.activeElement === 'strategy-shared-pane',
    JSON.stringify({ sharedFocus, ...narrowShared }),
  )

  await narrow.page.locator('[data-testid="strategy-pane-opencode"]').click()
  await settle(narrow.page)
  const narrowBack = await railFacts(narrow.page)
  check(
    'narrow: switching back to OpenCode removes the companion rail again',
    narrowBack.count === 0 && narrowBack.sharedPanes === 0 && narrowBack.opencodeVisible,
    JSON.stringify(narrowBack),
  )
  if (narrow.errors.length) fail('narrow: browser errors:\n  ' + narrow.errors.slice(0, 8).join('\n  '))
  else log('narrow: zero browser console or page errors')

  // 4. Desktop keeps the companion rail visible and expanded.
  const desktop = await newPage(1440, 900, 'desktop')
  await openStrategy(desktop.page, 'desktop')
  const desktopFacts = await railFacts(desktop.page)
  check(
    'desktop: companion rail stays visible and expanded',
    desktopFacts.count === 1 && desktopFacts.visible && desktopFacts.collapsed === 'false',
    JSON.stringify(desktopFacts),
  )
  if (desktop.errors.length) fail('desktop: browser errors:\n  ' + desktop.errors.slice(0, 8).join('\n  '))
  else log('desktop: zero browser console or page errors')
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
console.log('\nstrategy rail narrow gate passed')
process.exit(0)
