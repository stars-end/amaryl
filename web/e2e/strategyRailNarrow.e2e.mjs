/**
 * Behavioural gate for the paired Strategy workspace chrome (#/w/strategy):
 * readable client identity labels, symmetric panes, unconnected empty states,
 * full-height companion rail, project pills, compact phone header, and the
 * narrow companion-rail visibility rules.
 *
 *   node web/e2e/strategyRailNarrow.e2e.mjs   (env: FIXTURE_URL)
 *
 * Runs against synthetic fixtures only (web/e2e/fixture-server.mjs for the
 * static bundle and shell endpoints, with /api/workspaces, /api/strategy/workspaces,
 * /api/strategy/workspaces/select and /api/strategy/overview route-stubbed with
 * made-up domains and labels). Gates:
 *   1. 390x844 with the OpenCode pane active: no companion rail renders beside
 *      the conversation (no collapsed strip duplicating the Shared pane switcher);
 *   2. clicking Shared shows the rail expanded (data-collapsed="false") and keeps
 *      focus on the shared pane;
 *   3. switching back to OpenCode hides the rail again;
 *   4. readable identity labels (display · label; OpenCode / Antigravity fallbacks,
 *      never raw ids) in the left rail, both pane headers and the narrow pane switcher;
 *   5. no raw client ids while clients are empty or the snapshot is still loading;
 *   6. both panes have headers and a Continue in Amaryl empty state when unconnected,
 *      with no Imported/Coverage/Source/omissions/no-sync metadata;
 *   7. desktop project pills replace the select and switch projects in one click;
 *   8. the phone header drops the duplicate brand prefix and stays compact;
 *   9. 1440x900 keeps the desktop rail visible, expanded and full height;
 *   10. unsupported servers and workspace errors show an honest unavailable body
 *      (no stuck loading placeholder) with Open Execution still reachable.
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
const PROJECT_ONE = 'rail-project-one'
const PROJECT_TWO = 'rail-project-two'
const STRATEGY_REVISION = 'rail-strategy-rev-1'
const CLIENTS = [
  {
    id: 'opencode',
    label: 'OpenCode',
    participant: 'rail-coder',
    display: 'Aster',
    app: 'rail-app',
    capability: 'paired',
    reason: '',
  },
  {
    id: 'agy',
    label: 'Antigravity',
    participant: 'rail-buddy',
    display: 'Nova',
    app: 'rail-app',
    capability: 'paired',
    reason: '',
  },
]
const OPENCODE_IDENTITY = 'Aster · OpenCode'
const AGY_IDENTITY = 'Nova · Antigravity'
// An unconnected setup: the server still sends import/coverage/no-sync metadata.
const UNCONNECTED_AGY_SETUP = {
  client: 'agy',
  project: PROJECT_ONE,
  destination: '',
  participant: 'rail-buddy',
  display: 'Nova',
  app: 'rail-app',
  mode: '',
  session_handle: '',
  handoff_key: '',
  title: '',
  imported: false,
  native_only: false,
  reason: '',
  source: { app: 'rail-app', host: 'rail-host' },
  coverage: { turns: 0 },
  omissions: ['Synthetic omission'],
  no_sync_notice: 'Sync is paused until a conversation is connected.',
  updated_at: OBSERVED_AT,
  preferred: false,
}

function strategySnapshot(selectedId = PROJECT_ONE, clients = CLIENTS) {
  return {
    ok: true,
    revision: STRATEGY_REVISION,
    selected_project: selectedId,
    available: true,
    reason: '',
    no_sync_notice: '',
    omissions: [],
    projects: [
      {
        id: PROJECT_ONE,
        label: 'Rail Project',
        selected: selectedId === PROJECT_ONE,
        setups: { agy: UNCONNECTED_AGY_SETUP },
        preferred: {},
        shortcuts: [],
        authorship: [],
      },
      {
        id: PROJECT_TWO,
        label: 'Rail Project Two',
        selected: selectedId === PROJECT_TWO,
        setups: {},
        preferred: {},
        shortcuts: [],
        authorship: [],
      },
    ],
    clients,
  }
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
  strategy_sessions: strategySnapshot(),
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

async function newPage(width, height, tag, options = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  contexts.push(ctx)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
  const baseSnapshot = options.snapshot === undefined ? strategySnapshot() : options.snapshot
  let selectedId = baseSnapshot?.selected_project || PROJECT_ONE
  const snapshotFor = (id) => {
    const base = baseSnapshot || strategySnapshot(id)
    return {
      ...base,
      selected_project: id,
      projects: (base.projects || []).map((project) => ({ ...project, selected: project.id === id })),
    }
  }
  let releaseStrategy = null
  const strategyGate = options.holdStrategy
    ? new Promise((resolve) => {
        releaseStrategy = resolve
      })
    : null
  await page.route(/\/api\/workspaces(\?.*)?$/, (route) => {
    const payload = { ...WORKSPACES_PAYLOAD }
    if (options.unsupported) {
      delete payload.strategy_sessions
    } else {
      payload.strategy_sessions =
        options.holdStrategy || options.strategyError ? null : snapshotFor(selectedId)
    }
    route.fulfill({ json: payload })
  })
  await page.route(/\/api\/strategy\/workspaces\/select(\?.*)?$/, async (route) => {
    let body = {}
    try {
      body = route.request().postDataJSON() || {}
    } catch {
      body = {}
    }
    if (body.project) selectedId = String(body.project)
    await route.fulfill({
      json: { ok: true, revision: STRATEGY_REVISION + '-selected', strategy_sessions: snapshotFor(selectedId) },
    })
  })
  await page.route(/\/api\/strategy\/workspaces(\?.*)?$/, async (route) => {
    if (strategyGate) await strategyGate
    if (options.strategyError) {
      await route.fulfill({ status: 500, json: { detail: 'Strategy workspace unavailable in fixture' } })
      return
    }
    await route.fulfill({ json: snapshotFor(selectedId) })
  })
  await page.route(/\/api\/auth\/challenge(\?.*)?$/, (route) =>
    route.fulfill({ json: { challenge_id: 'e2e-challenge', demo_bypass: true } }),
  )
  await page.route(/\/api\/strategy\/overview(\?.*)?$/, (route) => route.fulfill({ json: STRATEGY_OVERVIEW }))
  return { ctx, page, errors, tag, releaseStrategy: () => releaseStrategy?.(), selectedId: () => selectedId }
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
        const pill = document.querySelector('[data-testid="strategy-project-rail-project-one"]')
        return Boolean(pill && !pill.disabled && pill.getAttribute('aria-pressed') === 'true')
      },
      null,
      { timeout: 10000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!ready) fail(tag + ': strategy workspace snapshot did not load')
  await settle(page)
}

const viewText = (page) =>
  page.evaluate(() => (document.querySelector('[data-testid="strategy-view"]')?.innerText || '').replace(/\s+/g, ' ').trim())

// Raw ids are lowercase wire tokens; the readable labels are OpenCode / Antigravity.
const rawClientIdLeak = (text) => /\bopencode\b/.test(text) || /\bagy\b/.test(text)

const railFacts = (page) =>
  page.evaluate(() => {
    const rail = document.querySelector('[data-testid="strategy-companion-rail"]')
    const view = document.querySelector('[data-testid="strategy-view"]')
    const panel = rail?.querySelector('[role="tabpanel"]')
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
      railHeight: rail ? Math.round(rail.getBoundingClientRect().height) : 0,
      viewHeight: view ? Math.round(view.getBoundingClientRect().height) : 0,
      panelOverflowY: panel ? getComputedStyle(panel).overflowY : '',
    }
  })

const headerFacts = (page) =>
  page.evaluate(() => {
    const header = document.querySelector('[data-testid="strategy-view"] > header')
    const rect = header?.getBoundingClientRect()
    const text = (header?.innerText || '').replace(/\s+/g, ' ').trim()
    const group = header?.querySelector('[role="group"][aria-label="Project"]')
    const groupRect = group?.getBoundingClientRect()
    return {
      text,
      height: rect ? Math.round(rect.height) : 0,
      hasBrand: /amaryl/i.test(text),
      hasBrandPipe: /amaryl\s*\|\s*strategy/i.test(text),
      projectGroup: Boolean(group),
      projectCenter: groupRect ? Math.round(groupRect.left + groupRect.width / 2) : 0,
    }
  })

const paneFacts = (page) =>
  page.evaluate(() => {
    const read = (testid) => {
      const el = document.querySelector('[data-testid="' + testid + '"]')
      if (!el) return null
      const header = el.querySelector('header')
      const cta = el.querySelector('[data-testid="strategy-continue-open"]')
      return {
        hasHeader: Boolean(header),
        headerText: (header?.textContent || '').replace(/\s+/g, ' ').trim(),
        continueText: (cta?.textContent || '').replace(/\s+/g, ' ').trim(),
        hasComposer: Boolean(el.querySelector('[data-testid="strategy-agy-composer"]')),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
      }
    }
    return { opencode: read('strategy-opencode-pane'), agy: read('strategy-agy-pane') }
  })

const hasUnconnectedMetadata = (text) =>
  /Imported:/.test(text) ||
  /Coverage:/.test(text) ||
  /Source:/.test(text) ||
  /Omissions:/.test(text) ||
  /Sync is paused/.test(text) ||
  /Synthetic omission/.test(text)

const leftRailFacts = (page) =>
  page.evaluate(() => {
    const aside = document.querySelector('[data-testid="strategy-view"] aside')
    if (!aside) return null
    const asideRect = aside.getBoundingClientRect()
    const buttons = [...aside.querySelectorAll('button')]
    const openExecution = buttons.find((b) => (b.textContent || '').trim() === 'Open Execution')
    const openRect = openExecution?.getBoundingClientRect()
    return {
      text: (aside.innerText || '').replace(/\s+/g, ' ').trim(),
      openExecution: Boolean(openExecution),
      openExecutionGapBottom: openRect ? Math.round(asideRect.bottom - openRect.bottom) : -1,
    }
  })

try {
  // 1-3. Narrow phone: no collapsed rail strip beside the OpenCode conversation.
  const narrow = await newPage(390, 844, 'narrow')
  await openStrategy(narrow.page, 'narrow')
  const narrowHeader = await headerFacts(narrow.page)
  const narrowPanes = await paneFacts(narrow.page)
  const narrowText = await viewText(narrow.page)
  check(
    'narrow: phone header drops the duplicate AMARYL | Strategy brand prefix',
    !narrowHeader.hasBrand && !narrowHeader.hasBrandPipe && narrowHeader.text.length > 0,
    JSON.stringify(narrowHeader),
  )
  check('narrow: phone header is compact instead of four stacked rows', narrowHeader.height <= 100, JSON.stringify(narrowHeader))
  check('narrow: no raw client ids in buttons or empty copy', !rawClientIdLeak(narrowText), narrowText.slice(0, 240))
  const narrowTabs = await narrow.page.evaluate(() => ({
    opencode: (document.querySelector('[data-testid="strategy-pane-opencode"]')?.textContent || '').trim(),
    agy: (document.querySelector('[data-testid="strategy-pane-agy"]')?.textContent || '').trim(),
    shared: (document.querySelector('[data-testid="strategy-pane-shared"]')?.textContent || '').trim(),
  }))
  check(
    'narrow: pane switcher tabs use readable identity labels',
    narrowTabs.opencode.includes(OPENCODE_IDENTITY) &&
      narrowTabs.agy.includes(AGY_IDENTITY) &&
      narrowTabs.shared === 'Shared',
    JSON.stringify(narrowTabs),
  )
  check(
    'narrow: both panes have headers with readable identity labels',
    Boolean(narrowPanes.opencode?.hasHeader) &&
      narrowPanes.opencode.headerText.includes(OPENCODE_IDENTITY) &&
      Boolean(narrowPanes.agy?.hasHeader) &&
      narrowPanes.agy.headerText.includes(AGY_IDENTITY),
    JSON.stringify(narrowPanes),
  )
  check(
    'narrow: both panes offer Continue in Amaryl when unconnected',
    narrowPanes.opencode?.continueText === 'Continue in Amaryl' &&
      narrowPanes.agy?.continueText === 'Continue in Amaryl' &&
      !narrowPanes.opencode.hasComposer &&
      !narrowPanes.agy.hasComposer,
    JSON.stringify(narrowPanes),
  )
  check(
    'narrow: unconnected panes hide import/coverage/no-sync metadata',
    !hasUnconnectedMetadata(narrowPanes.opencode?.text || '') && !hasUnconnectedMetadata(narrowPanes.agy?.text || ''),
    JSON.stringify({ opencode: narrowPanes.opencode?.text, agy: narrowPanes.agy?.text }),
  )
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

  // 4-8. Desktop: full-height rail, symmetric panes, identity labels, project pills.
  const desktop = await newPage(1440, 900, 'desktop')
  await openStrategy(desktop.page, 'desktop')
  const desktopFacts = await railFacts(desktop.page)
  check(
    'desktop: companion rail stays visible and expanded',
    desktopFacts.count === 1 && desktopFacts.visible && desktopFacts.collapsed === 'false',
    JSON.stringify(desktopFacts),
  )
  check(
    'desktop: companion rail fills the pane column height and scrolls inside',
    desktopFacts.viewHeight > 0 &&
      desktopFacts.railHeight >= desktopFacts.viewHeight * 0.8 &&
      ['auto', 'scroll'].includes(desktopFacts.panelOverflowY),
    JSON.stringify(desktopFacts),
  )
  const desktopHeader = await headerFacts(desktop.page)
  check(
    'desktop: header keeps the Strategy brand and a centered project pill group',
    desktopHeader.hasBrand &&
      desktopHeader.projectGroup &&
      desktopHeader.projectCenter > 1440 * 0.3 &&
      desktopHeader.projectCenter < 1440 * 0.7,
    JSON.stringify(desktopHeader),
  )
  const desktopRail = await leftRailFacts(desktop.page)
  check(
    'desktop: left SESSIONS rail uses readable identity labels',
    Boolean(desktopRail) && desktopRail.text.includes(OPENCODE_IDENTITY) && desktopRail.text.includes(AGY_IDENTITY),
    JSON.stringify(desktopRail),
  )
  check(
    'desktop: Open Execution is pinned to the bottom of the left rail',
    Boolean(desktopRail?.openExecution) && desktopRail.openExecutionGapBottom >= 0 && desktopRail.openExecutionGapBottom <= 24,
    JSON.stringify(desktopRail),
  )
  const desktopPanes = await paneFacts(desktop.page)
  check(
    'desktop: both panes have headers with readable identity labels',
    Boolean(desktopPanes.opencode?.hasHeader) &&
      desktopPanes.opencode.headerText.includes(OPENCODE_IDENTITY) &&
      Boolean(desktopPanes.agy?.hasHeader) &&
      desktopPanes.agy.headerText.includes(AGY_IDENTITY),
    JSON.stringify(desktopPanes),
  )
  check(
    'desktop: both panes offer Continue in Amaryl when unconnected',
    desktopPanes.opencode?.continueText === 'Continue in Amaryl' &&
      desktopPanes.agy?.continueText === 'Continue in Amaryl',
    JSON.stringify(desktopPanes),
  )
  check(
    'desktop: unconnected panes hide import/coverage/no-sync metadata',
    !hasUnconnectedMetadata(desktopPanes.opencode?.text || '') && !hasUnconnectedMetadata(desktopPanes.agy?.text || ''),
    JSON.stringify({ opencode: desktopPanes.opencode?.text, agy: desktopPanes.agy?.text }),
  )
  const desktopText = await viewText(desktop.page)
  check('desktop: no raw client ids in buttons or empty copy', !rawClientIdLeak(desktopText), desktopText.slice(0, 240))

  const pillFacts = await desktop.page.evaluate(() => {
    const group = document.querySelector('[role="group"][aria-label="Project"]')
    return {
      hasSelect: Boolean(document.querySelector('select[aria-label="Project"]')),
      exists: Boolean(group),
      buttons: group
        ? [...group.querySelectorAll('button')].map((b) => ({
            testid: b.getAttribute('data-testid'),
            label: (b.textContent || '').trim(),
            pressed: b.getAttribute('aria-pressed'),
            disabled: b.disabled,
          }))
        : [],
    }
  })
  check(
    'desktop: project pills replace the select with one-click pressed state',
    !pillFacts.hasSelect &&
      pillFacts.exists &&
      pillFacts.buttons.length === 2 &&
      pillFacts.buttons[0].testid === 'strategy-project-rail-project-one' &&
      pillFacts.buttons[0].label === 'Rail Project' &&
      pillFacts.buttons[0].pressed === 'true' &&
      pillFacts.buttons[0].disabled === false &&
      pillFacts.buttons[1].testid === 'strategy-project-rail-project-two' &&
      pillFacts.buttons[1].label === 'Rail Project Two' &&
      pillFacts.buttons[1].pressed === 'false',
    JSON.stringify(pillFacts),
  )
  await desktop.page.locator('[data-testid="strategy-project-rail-project-two"]').click({ timeout: 5000 })
  const switched = await desktop.page
    .waitForFunction(
      () => {
        const one = document.querySelector('[data-testid="strategy-project-rail-project-one"]')
        const two = document.querySelector('[data-testid="strategy-project-rail-project-two"]')
        return Boolean(one && two && two.getAttribute('aria-pressed') === 'true' && one.getAttribute('aria-pressed') === 'false')
      },
      null,
      { timeout: 5000 },
    )
    .then(() => true)
    .catch(() => false)
  check('desktop: project pills switch projects on one click', switched, 'pressed state did not move to Rail Project Two')
  if (desktop.errors.length) fail('desktop: browser errors:\n  ' + desktop.errors.slice(0, 8).join('\n  '))
  else log('desktop: zero browser console or page errors')

  // 5. Loading: neutral placeholder, no raw ids, banner clears when the snapshot resolves.
  const loading = await newPage(390, 844, 'loading', { holdStrategy: true })
  await loading.page.goto(baseUrl + '/?e2e=rail-' + ++loads + '#/w/strategy')
  const loadingVisible = await loading.page
    .locator('[data-testid="strategy-view"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  if (!loadingVisible) fail('loading: paired strategy view did not render')
  await loading.page
    .waitForFunction(() => /Loading strategy workspace/.test(document.body.innerText || ''), null, { timeout: 5000 })
    .catch(() => {})
  const loadingText = await viewText(loading.page)
  const loadingFacts = await loading.page.evaluate(() => ({
    banner: (document.body.innerText || '').includes('Loading strategy workspace'),
    placeholder: Boolean(document.querySelector('[data-testid="strategy-workspace-loading"]')),
    tabs: [...document.querySelectorAll('[data-testid="strategy-pane-switcher"] button')].map((b) => (b.textContent || '').trim()),
  }))
  check(
    'loading: neutral loading placeholder without raw client ids',
    loadingFacts.banner && loadingFacts.placeholder && !rawClientIdLeak(loadingText),
    JSON.stringify({ ...loadingFacts, text: loadingText.slice(0, 200) }),
  )
  check(
    'loading: narrow switcher uses fallback labels while clients are empty',
    loadingFacts.tabs.includes('OpenCode') && loadingFacts.tabs.includes('Antigravity'),
    JSON.stringify(loadingFacts.tabs),
  )
  loading.releaseStrategy()
  const loaded = await loading.page
    .waitForFunction(
      () => {
        const pill = document.querySelector('[data-testid="strategy-project-rail-project-one"]')
        return Boolean(pill && !pill.disabled) && !document.querySelector('[data-testid="strategy-workspace-loading"]')
      },
      null,
      { timeout: 10000 },
    )
    .then(() => true)
    .catch(() => false)
  await settle(loading.page)
  const loadedFacts = await loading.page.evaluate(() => ({
    banner: (document.body.innerText || '').includes('Loading strategy workspace'),
    placeholder: Boolean(document.querySelector('[data-testid="strategy-workspace-loading"]')),
    pills: Boolean(document.querySelector('[data-testid="strategy-project-rail-project-one"]')),
  }))
  check(
    'loading: banner clears once the snapshot resolves',
    loaded && !loadedFacts.banner && !loadedFacts.placeholder && loadedFacts.pills,
    JSON.stringify(loadedFacts),
  )
  if (loading.errors.length) fail('loading: browser errors:\n  ' + loading.errors.slice(0, 8).join('\n  '))
  else log('loading: zero browser console or page errors')

  // 5b. Unsupported server: honest unavailable body, no stuck loading placeholder.
  const unsupported = await newPage(390, 844, 'unsupported', { unsupported: true })
  await unsupported.page.goto(baseUrl + '/?e2e=rail-' + ++loads + '#/w/strategy')
  const unsupportedVisible = await unsupported.page
    .locator('[data-testid="strategy-view"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  if (!unsupportedVisible) fail('unsupported: paired strategy view did not render')
  await unsupported.page
    .locator('[data-testid="strategy-workspace-unavailable"]')
    .waitFor({ state: 'visible', timeout: 10000 })
    .catch(() => {})
  await settle(unsupported.page)
  const unsupportedFacts = await unsupported.page.evaluate(() => {
    const body = document.querySelector('[data-testid="strategy-workspace-unavailable"]')
    const openExecution = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').trim() === 'Open Execution',
    )
    return {
      loading: Boolean(document.querySelector('[data-testid="strategy-workspace-loading"]')),
      loadingBanner: (document.body.innerText || '').includes('Loading strategy workspace'),
      unavailable: Boolean(body && body.getClientRects().length > 0),
      role: body ? body.getAttribute('role') : null,
      copy: (body?.innerText || '').replace(/\s+/g, ' ').trim(),
      openExecution: Boolean(openExecution && !openExecution.disabled),
      allText: (document.querySelector('[data-testid="strategy-view"]')?.innerText || '').replace(/\s+/g, ' ').trim(),
    }
  })
  check(
    'unsupported: no stuck loading placeholder or loading banner',
    !unsupportedFacts.loading && !unsupportedFacts.loadingBanner,
    JSON.stringify(unsupportedFacts),
  )
  check(
    'unsupported: honest unavailable body with Open Execution reachable',
    unsupportedFacts.unavailable &&
      unsupportedFacts.role === 'status' &&
      /unavailable/i.test(unsupportedFacts.copy) &&
      !/will appear once the workspace loads/.test(unsupportedFacts.allText) &&
      unsupportedFacts.openExecution,
    JSON.stringify(unsupportedFacts),
  )
  if (unsupported.errors.length) fail('unsupported: browser errors:\n  ' + unsupported.errors.slice(0, 8).join('\n  '))
  else log('unsupported: zero browser console or page errors')

  // 5c. Workspace request failure: honest error body, no stuck loading placeholder.
  const errored = await newPage(390, 844, 'workspace-error', { strategyError: true })
  await errored.page.goto(baseUrl + '/?e2e=rail-' + ++loads + '#/w/strategy')
  const erroredVisible = await errored.page
    .locator('[data-testid="strategy-view"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  if (!erroredVisible) fail('workspace-error: paired strategy view did not render')
  await errored.page
    .locator('[data-testid="strategy-workspace-unavailable"]')
    .waitFor({ state: 'visible', timeout: 10000 })
    .catch(() => {})
  await settle(errored.page)
  const erroredFacts = await errored.page.evaluate(() => {
    const body = document.querySelector('[data-testid="strategy-workspace-unavailable"]')
    const openExecution = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').trim() === 'Open Execution',
    )
    return {
      loading: Boolean(document.querySelector('[data-testid="strategy-workspace-loading"]')),
      loadingBanner: (document.body.innerText || '').includes('Loading strategy workspace'),
      unavailable: Boolean(body && body.getClientRects().length > 0),
      role: body ? body.getAttribute('role') : null,
      copy: (body?.innerText || '').replace(/\s+/g, ' ').trim(),
      openExecution: Boolean(openExecution && !openExecution.disabled),
      allText: (document.querySelector('[data-testid="strategy-view"]')?.innerText || '').replace(/\s+/g, ' ').trim(),
    }
  })
  check(
    'workspace-error: no stuck loading placeholder or loading banner',
    !erroredFacts.loading && !erroredFacts.loadingBanner,
    JSON.stringify(erroredFacts),
  )
  check(
    'workspace-error: honest error body with Open Execution reachable',
    erroredFacts.unavailable &&
      erroredFacts.role === 'alert' &&
      /could not be loaded/i.test(erroredFacts.copy) &&
      !/will appear once the workspace loads/.test(erroredFacts.allText) &&
      erroredFacts.openExecution,
    JSON.stringify(erroredFacts),
  )
  log('workspace-error: rendered honest error state (expected fixture 500)')

  // 6. Empty clients list: fallback labels, never raw ids.
  const emptyClients = await newPage(1440, 900, 'empty-clients', { snapshot: strategySnapshot(PROJECT_ONE, []) })
  await openStrategy(emptyClients.page, 'empty-clients')
  const emptyText = await viewText(emptyClients.page)
  const emptyFacts = await emptyClients.page.evaluate(() => {
    const aside = document.querySelector('[data-testid="strategy-view"] aside')
    const headers = [
      ...document.querySelectorAll('[data-testid="strategy-opencode-pane"] header, [data-testid="strategy-agy-pane"] header'),
    ].map((h) => (h.textContent || '').replace(/\s+/g, ' ').trim())
    const buttons = [...document.querySelectorAll('[data-testid="strategy-view"] button')].map((b) => (b.textContent || '').trim())
    return { rail: (aside?.innerText || '').replace(/\s+/g, ' ').trim(), headers, buttons }
  })
  check(
    'empty clients: no raw client ids in buttons or empty copy',
    !rawClientIdLeak(emptyText),
    emptyText.slice(0, 240),
  )
  check(
    'empty clients: OpenCode and Antigravity fallback labels render in rail, buttons and headers',
    emptyFacts.rail.includes('OpenCode') &&
      emptyFacts.rail.includes('Antigravity') &&
      emptyFacts.headers.some((text) => text.includes('OpenCode')) &&
      emptyFacts.headers.some((text) => text.includes('Antigravity')) &&
      emptyFacts.buttons.some((text) => text.includes('OpenCode')) &&
      emptyFacts.buttons.some((text) => text.includes('Antigravity')),
    JSON.stringify(emptyFacts),
  )
  if (emptyClients.errors.length) fail('empty-clients: browser errors:\n  ' + emptyClients.errors.slice(0, 8).join('\n  '))
  else log('empty-clients: zero browser console or page errors')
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
