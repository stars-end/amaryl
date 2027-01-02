/**
 * Behavioural gate for the paired Strategy destination (#/strategy and #/w/strategy).
 *
 *   node web/e2e/strategyDestination.e2e.mjs   (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Synthetic fixtures only (web/e2e/fixture-server.mjs): made-up domains, topics and clients.
 * Gates:
 *   A1 normal entry from / via visible controls (desktop Sidebar, compact sidebar, command
 *      palette, G G chord, iPhone 390x844 TabBar) -> PairedStrategyView + companion rail,
 *      zero legacy StrategyOverview / strategy-tabs / strategy-tab-* / strategy-collaborators
 *      DOM, zero hidden aria-hidden compat DOM, zero desktop outer Execution sidebar.
 *   A4 desktop Execution Open Strategy window opens/focuses one named Strategy window while
 *      Execution stays mounted with its unsent draft intact; reciprocal Open Execution on the
 *      Strategy window; phone TabBar switches in-app full-screen with zero window.open.
 *   A3 deep links (#/strategy/discussions/<topic>, #/strategy/decisions, #/strategy/research,
 *      #/w/strategy/discussions/<topic>) focus topic/section in StrategyCompanionRail; rail
 *      topic clicks never eject to legacy overview; an open rail topic survives a project
 *      switch (agyKey change) via POST /api/strategy/workspaces/select; passive opens are
 *      GET-only and render no sensitive session/path/root-ref tokens.
 *   Viewports 3440x1440, 1440x900, 390x844: zero horizontal overflow and review PNGs.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureBundle } from '../ensure-bundle.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const WEB_DIST = path.join(ROOT, 'amaryl/web_dist')
const FIXTURE_SERVER = path.join(HERE, 'fixture-server.mjs')
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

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

// Map the installed Playwright revision onto the worker VM's cached browser directory.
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

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolve(port))
    })
  })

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

const FORBIDDEN = [
  'ses_fixture_dest_focus_must_not_render',
  'fixture_dest_focus_must_not_render',
  'ses_fixture_dest_participant_must_not_render',
  'ses_fixture_dest_topic_must_not_render',
  'fixture-dest-root-ref-must-not-render',
  'fixture-dest-binding-alias-must-not-render',
  'fixture-related-token',
  '/var/fixture/secret',
  '/private/fixture/private',
  '/home/',
  '/Users/',
  'STRATEGY_BINDING',
  'ses_fixture_collab_must_not_render',
  'fixture-collab-root-ref-must-not-render',
  'transcript-fixture-collab-must-not-render',
  '/var/fixture/collab-secret',
  'ses_fixture_forum_must_not_render',
  'fixture-forum-root-ref-must-not-render',
  'transcript-fixture-forum-must-not-render',
  '/var/fixture/forum-private',
]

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

const spyWindowOpen = () => {
  window.__opens = []
  window.__openHandles = []
  window.__blockOpen = false
  window.open = function (url, name) {
    if (window.__blockOpen) return null
    const handle = {
      opener: window,
      closed: false,
      __focusCalls: 0,
      focus() {
        this.__focusCalls += 1
      },
      close() {
        this.closed = true
      },
    }
    window.__opens.push({ url: String(url || ''), name: String(name || '') })
    window.__openHandles.push(handle)
    return handle
  }
}

const domFacts = (page) =>
  page.evaluate(() => {
    const count = (sel) => document.querySelectorAll(sel).length
    return {
      view: count('[data-testid="strategy-view"]'),
      rail: count('[data-testid="strategy-companion-rail"]'),
      legacyOverview: count(
        '[data-testid="strategy-overview"], [data-testid="strategy-homes"], [data-testid="strategy-home-card"], [data-testid="strategy-participant"], [data-testid="strategy-collaborators"], [data-testid="strategy-panel"]',
      ),
      legacyTabs: count('[data-testid="strategy-tabs"], [data-testid^="strategy-tab-"]'),
      hiddenCompat: count('[hidden][aria-hidden="true"], [hidden] [data-testid="strategy-overview"], [aria-hidden="true"] [data-testid="strategy-overview"]'),
      navigationAsides: count('aside[aria-label="Navigation"]'),
      hash: location.hash,
    }
  })

function checkPairedSurface(tag, facts) {
  check(tag + ': renders paired view and companion rail', facts.view === 1 && facts.rail === 1, JSON.stringify(facts))
  check(
    tag + ': zero legacy StrategyOverview / tabs / collaborators DOM',
    facts.legacyOverview === 0 && facts.legacyTabs === 0,
    JSON.stringify({ legacyOverview: facts.legacyOverview, legacyTabs: facts.legacyTabs }),
  )
  check(tag + ': zero hidden aria-hidden compat DOM', facts.hiddenCompat === 0, String(facts.hiddenCompat))
  check(tag + ': zero desktop outer Execution sidebar', facts.navigationAsides === 0, String(facts.navigationAsides))
}

async function verifyClean(tag, page, errors, nonGet) {
  check(tag + ': passive open is GET-only', nonGet.length === 0, JSON.stringify(nonGet))
  const body = await page.locator('body').innerText()
  const hits = FORBIDDEN.filter((token) => body.includes(token))
  check(tag + ': no sensitive session/path/root-ref tokens rendered', hits.length === 0, hits.join(', '))
  check(tag + ': no browser console or page errors', errors.length === 0, errors.slice(0, 5).join(' | '))
}

preparePlaywrightEnv()
ensureBundle()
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

const setDestinationFixture = async () => {
  const reset = await fetch(baseUrl + '/__fixture/reset', { method: 'POST' })
  if (!reset.ok) throw new Error('fixture reset failed: ' + reset.status)
  const dest = await fetch(baseUrl + '/__fixture/strategy-destination?mode=populated')
  if (!dest.ok) throw new Error('strategy destination fixture failed: ' + dest.status)
}

let loads = 0
const open = (page, hash = '') => page.goto(baseUrl + '/?e2e=dest-' + ++loads + hash, { waitUntil: 'domcontentloaded' })

async function withPage(opts, fn) {
  const ctx = await browser.newContext({ viewport: { width: opts.width, height: opts.height }, deviceScaleFactor: 1 })
  try {
    await ctx.addInitScript(spyWindowOpen)
    if (opts.standalone) {
      await ctx.addInitScript(() => {
        const realMatchMedia = window.matchMedia.bind(window)
        window.matchMedia = (query) => {
          if (/display-mode:\s*standalone/.test(String(query))) {
            return {
              matches: true,
              media: String(query),
              onchange: null,
              addEventListener() {},
              removeEventListener() {},
              addListener() {},
              removeListener() {},
              dispatchEvent() {
                return false
              },
            }
          }
          return realMatchMedia(query)
        }
      })
    }
    if (opts.collapsed) {
      await ctx.addInitScript(() => {
        try {
          localStorage.setItem('amaryl.sidebar.collapsed', '1')
        } catch {
          /* ignore */
        }
      })
    }
    await ctx.addInitScript(() => {
      try {
        localStorage.removeItem('amaryl.strategy.setups.v1')
      } catch {
        /* ignore */
      }
    })
    const page = await ctx.newPage()
    const errors = []
    const nonGet = []
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push('console: ' + m.text())
    })
    page.on('request', (req) => {
      const method = req.method().toUpperCase()
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
      nonGet.push({ method, path: new URL(req.url()).pathname, body: req.postData() || '' })
    })
    await fn({ ctx, page, errors, nonGet })
  } finally {
    await ctx.close().catch(() => {})
  }
}

async function waitForPaired(page, tag) {
  const visible = await page
    .locator('[data-testid="strategy-view"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  if (!visible) {
    fail(tag + ': paired Strategy view did not render')
    return false
  }
  const ready = await page
    .locator('[data-testid="strategy-project-domain-alpha"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  if (!ready) fail(tag + ': paired Strategy workspace did not load project pills')
  await settle(page)
  return visible && ready
}

const overflowFacts = (page) =>
  page.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, width: window.innerWidth }))

const checkOverflow = async (tag, page) => {
  const overflow = await overflowFacts(page)
  check(tag + ': zero horizontal overflow', overflow.doc <= overflow.width + 1 && overflow.body <= overflow.width + 1, JSON.stringify(overflow))
}

async function scenarioA1() {
  await setDestinationFixture()
  const entries = [
    {
      name: 'sidebar',
      opts: { width: 1440, height: 900 },
      async act(page) {
        const nav = page.locator('aside[aria-label="Navigation"] nav[aria-label="Views"]')
        await nav.waitFor({ state: 'visible', timeout: 15000 })
        await nav.locator('button', { hasText: 'Strategy' }).first().click()
      },
    },
    {
      name: 'compact sidebar',
      opts: { width: 1440, height: 900, collapsed: true },
      async act(page) {
        const aside = page.locator('aside[aria-label="Navigation"]')
        await aside.waitFor({ state: 'visible', timeout: 15000 })
        check('A1 compact sidebar: starts collapsed', (await aside.getAttribute('data-open')) === 'false')
        const button = aside.locator('button[aria-label="Strategy"]')
        await button.waitFor({ state: 'visible', timeout: 15000 })
        await button.click()
      },
    },
    {
      name: 'palette',
      opts: { width: 1440, height: 900 },
      async act(page) {
        await page.locator('aside[aria-label="Navigation"]').waitFor({ state: 'visible', timeout: 15000 })
        await page.locator('aside[aria-label="Navigation"] button', { hasText: 'Quick Search' }).first().click()
        const input = page.locator('[cmdk-input]').first()
        await input.waitFor({ state: 'visible', timeout: 5000 })
        await input.fill('Strategy')
        await page.locator('[cmdk-item]', { hasText: 'Strategy' }).first().click()
      },
    },
    {
      name: 'chord',
      opts: { width: 1440, height: 900 },
      async act(page) {
        await page.locator('aside[aria-label="Navigation"]').waitFor({ state: 'visible', timeout: 15000 })
        await page.evaluate(() => document.activeElement?.blur?.())
        await page.keyboard.press('g')
        await page.waitForTimeout(120)
        await page.keyboard.press('g')
      },
    },
    {
      name: 'phone',
      opts: { width: 390, height: 844 },
      async act(page) {
        const tabbar = page.locator('nav[aria-label="Primary"]')
        await tabbar.waitFor({ state: 'visible', timeout: 15000 })
        await tabbar.locator('button', { hasText: 'Strategy' }).first().click()
      },
    },
  ]
  for (const entry of entries) {
    const tag = 'A1 ' + entry.name
    await withPage(entry.opts, async ({ page, errors, nonGet }) => {
      await open(page)
      await entry.act(page)
      if (!(await waitForPaired(page, tag))) return
      if (entry.name === 'phone') {
        await page.locator('[data-testid="strategy-pane-shared"]').click()
        const rail = page.locator('[data-testid="strategy-companion-rail"]')
        await rail.waitFor({ state: 'visible', timeout: 5000 })
        check(tag + ': Shared reveals the expanded companion rail', (await rail.getAttribute('data-collapsed')) === 'false')
        const opens = await page.evaluate(() => window.__opens)
        check(tag + ': TabBar switches in-app with zero window.open', opens.length === 0, JSON.stringify(opens))
      }
      const facts = await domFacts(page)
      checkPairedSurface(tag, facts)
      check(tag + ': lands on #/strategy', facts.hash === '#/strategy', facts.hash)
      await verifyClean(tag, page, errors, nonGet)
    })
  }
}

async function scenarioA4() {
  await setDestinationFixture()
  await withPage({ width: 1440, height: 900 }, async ({ page, errors, nonGet }) => {
    await open(page, '#/w/execution')
    await page.locator('.oc-session').waitFor({ state: 'visible', timeout: 15000 })
    const control = page.locator('[data-testid="open-strategy-window"]')
    await control.waitFor({ state: 'visible', timeout: 15000 })
    check('A4 desktop: Open Strategy window control is visible', await control.isVisible())
    const composer = page.locator('textarea[data-composer="opencode"]').first()
    await composer.waitFor({ state: 'visible', timeout: 15000 })
    await composer.fill('draft-preserved-123')
    await page.evaluate(() => {
      document.querySelector('[data-testid="open-strategy-window"]').dataset.probe = 'keep'
    })
    await control.click()
    await page.waitForTimeout(200)
    await control.click()
    await page.waitForTimeout(200)
    const state = await page.evaluate(() => ({
      hash: location.hash,
      session: Boolean(document.querySelector('.oc-session')),
      marker: document.querySelector('[data-testid="open-strategy-window"]')?.dataset.probe || null,
      draft: document.querySelector('textarea[data-composer="opencode"]')?.value || '',
      opens: window.__opens,
      handles: window.__openHandles.map((h) => ({ opener: h.opener === null ? null : 'not-null', focus: h.__focusCalls })),
    }))
    check(
      'A4 desktop: Execution stays mounted with its unsent draft',
      state.hash === '#/w/execution' && state.session && state.marker === 'keep' && state.draft === 'draft-preserved-123',
      JSON.stringify({ hash: state.hash, session: state.session, marker: state.marker, draft: state.draft }),
    )
    check(
      'A4 desktop: opens/focuses one named Strategy window',
      state.opens.length === 2 &&
        new Set(state.opens.map((o) => o.name)).size === 1 &&
        state.opens.every((o) => o.name === 'amaryl-strategy-window' && /#\/w\/strategy$/.test(o.url)) &&
        state.handles.every((h) => h.opener === null && h.focus >= 1),
      JSON.stringify({ opens: state.opens, handles: state.handles }),
    )
    await verifyClean('A4 desktop Execution', page, errors, nonGet)
  })

  await withPage({ width: 1440, height: 900 }, async ({ page, errors, nonGet }) => {
    await open(page, '#/w/strategy')
    if (!(await waitForPaired(page, 'A4 reciprocal'))) return
    const openExecution = page.locator('[data-testid="strategy-open-execution"]')
    await openExecution.waitFor({ state: 'visible', timeout: 15000 })
    await openExecution.click()
    await page.waitForTimeout(150)
    const state = await page.evaluate(() => ({
      hash: location.hash,
      view: Boolean(document.querySelector('[data-testid="strategy-view"]')),
      opens: window.__opens,
      handles: window.__openHandles.map((h) => ({ opener: h.opener === null ? null : 'not-null', focus: h.__focusCalls })),
    }))
    check(
      'A4 strategy: reciprocal Open Execution opens the named Execution window',
      state.view &&
        state.hash === '#/w/strategy' &&
        state.opens.length === 1 &&
        state.opens[0].name === 'amaryl-execution-window' &&
        /#\/w\/execution$/.test(state.opens[0].url) &&
        state.handles[0]?.opener === null &&
        state.handles[0]?.focus >= 1,
      JSON.stringify(state),
    )
    await verifyClean('A4 reciprocal', page, errors, nonGet)
  })

  await withPage({ width: 1440, height: 900, standalone: true }, async ({ page, errors, nonGet }) => {
    await open(page, '#/w/execution')
    await page.locator('.oc-session').waitFor({ state: 'visible', timeout: 15000 })
    const control = page.locator('[data-testid="open-strategy-window"]')
    await control.waitFor({ state: 'visible', timeout: 15000 })
    const composer = page.locator('textarea[data-composer="opencode"]').first()
    await composer.waitFor({ state: 'visible', timeout: 15000 })
    await composer.fill('standalone-draft-456')
    await control.click()
    await page.waitForTimeout(200)
    const state = await page.evaluate(() => ({
      hash: location.hash,
      standalone: window.matchMedia('(display-mode: standalone)').matches,
      session: Boolean(document.querySelector('.oc-session')),
      draft: document.querySelector('textarea[data-composer="opencode"]')?.value || '',
      opens: window.__opens,
      handles: window.__openHandles.map((h) => ({ opener: h.opener === null ? null : 'not-null', focus: h.__focusCalls })),
    }))
    check(
      'A4 desktop standalone: keeps the Open Strategy window control and the unsent draft',
      state.standalone && state.session && state.hash === '#/w/execution' && state.draft === 'standalone-draft-456',
      JSON.stringify({ standalone: state.standalone, session: state.session, hash: state.hash, draft: state.draft }),
    )
    check(
      'A4 desktop standalone: opens/focuses one named Strategy window',
      state.opens.length === 1 &&
        state.opens[0].name === 'amaryl-strategy-window' &&
        /#\/w\/strategy$/.test(state.opens[0].url) &&
        state.handles[0]?.opener === null &&
        state.handles[0]?.focus >= 1,
      JSON.stringify(state),
    )
    await verifyClean('A4 desktop standalone', page, errors, nonGet)
  })

  await withPage({ width: 1440, height: 900 }, async ({ page, errors, nonGet }) => {
    await open(page, '#/w/execution')
    await page.locator('.oc-session').waitFor({ state: 'visible', timeout: 15000 })
    const control = page.locator('[data-testid="open-strategy-window"]')
    await control.waitFor({ state: 'visible', timeout: 15000 })
    const composer = page.locator('textarea[data-composer="opencode"]').first()
    await composer.waitFor({ state: 'visible', timeout: 15000 })
    await composer.fill('blocked-draft-789')
    await page.evaluate(() => {
      window.__blockOpen = true
    })
    await control.click()
    const toast = page.locator('[data-testid="app-toast"]')
    await toast.waitFor({ state: 'visible', timeout: 5000 })
    const blocked = await page.evaluate(() => ({
      hash: location.hash,
      session: Boolean(document.querySelector('.oc-session')),
      draft: document.querySelector('textarea[data-composer="opencode"]')?.value || '',
      opens: window.__opens,
      toast: document.querySelector('[data-testid="app-toast"]')?.textContent || '',
      buttons: Array.from(document.querySelectorAll('[data-testid="app-toast"] button')).map((b) => b.textContent.trim()),
    }))
    check(
      'A4 popup blocked: Execution stays mounted with its unsent draft and no window opens',
      blocked.hash === '#/w/execution' && blocked.session && blocked.draft === 'blocked-draft-789' && blocked.opens.length === 0,
      JSON.stringify({ hash: blocked.hash, session: blocked.session, draft: blocked.draft, opens: blocked.opens }),
    )
    check(
      'A4 popup blocked: toast offers the Open here recovery action',
      /blocked/i.test(blocked.toast) && blocked.buttons.includes('Open here'),
      JSON.stringify({ toast: blocked.toast, buttons: blocked.buttons }),
    )
    await toast.locator('button', { hasText: 'Open here' }).click()
    if (!(await waitForPaired(page, 'A4 popup blocked recovery'))) return
    const recovered = await page.evaluate(() => ({
      hash: location.hash,
      view: Boolean(document.querySelector('[data-testid="strategy-view"]')),
      rail: Boolean(document.querySelector('[data-testid="strategy-companion-rail"]')),
      toast: Boolean(document.querySelector('[data-testid="app-toast"]')),
    }))
    check(
      'A4 popup blocked: Open here navigates in-app to the paired Strategy view',
      recovered.hash === '#/w/strategy' && recovered.view && recovered.rail && !recovered.toast,
      JSON.stringify(recovered),
    )
    await verifyClean('A4 popup blocked', page, errors, nonGet)
  })

  await withPage({ width: 390, height: 844 }, async ({ page, errors, nonGet }) => {
    await open(page, '#/session')
    const tabbar = page.locator('nav[aria-label="Primary"]')
    await tabbar.waitFor({ state: 'visible', timeout: 15000 })
    await tabbar.locator('button', { hasText: 'Strategy' }).first().click()
    if (!(await waitForPaired(page, 'A4 phone'))) return
    const state = await page.evaluate(() => ({
      hash: location.hash,
      view: Boolean(document.querySelector('[data-testid="strategy-view"]')),
      navAsides: document.querySelectorAll('aside[aria-label="Navigation"]').length,
      openStrategyControls: document.querySelectorAll('[data-testid="open-strategy-window"]').length,
      opens: window.__opens,
      width: window.innerWidth,
      viewWidth: Math.round(document.querySelector('[data-testid="strategy-view"]')?.getBoundingClientRect().width || 0),
    }))
    check(
      'A4 phone: TabBar Strategy switches in-app full-screen with zero window.open',
      state.hash === '#/strategy' &&
        state.view &&
        state.navAsides === 0 &&
        state.openStrategyControls === 0 &&
        state.opens.length === 0 &&
        state.viewWidth >= state.width - 1,
      JSON.stringify(state),
    )
    await verifyClean('A4 phone', page, errors, nonGet)
  })
}

async function scenarioA3() {
  await setDestinationFixture()
  const deepLinks = [
    { hash: '#/strategy/discussions/fx-dest-topic-alpha', kind: 'topic' },
    { hash: '#/strategy/decisions', kind: 'decisions' },
    { hash: '#/strategy/research', kind: 'research' },
    { hash: '#/w/strategy/discussions/fx-dest-topic-alpha', kind: 'topic' },
  ]
  for (const link of deepLinks) {
    const tag = 'A3 ' + link.hash
    await withPage({ width: 1440, height: 900 }, async ({ page, errors, nonGet }) => {
      await open(page, link.hash)
      if (!(await waitForPaired(page, tag))) return
      if (link.kind === 'topic') {
        await page.locator('[data-testid="strategy-companion-rail"] [data-testid="strategy-topic-reader"]').waitFor({ state: 'visible', timeout: 15000 })
        const state = await page.evaluate(() => {
          const rail = document.querySelector('[data-testid="strategy-companion-rail"]')
          const reader = rail?.querySelector('[data-testid="strategy-topic-reader"]')
          return {
            hash: location.hash,
            activeTab: rail?.getAttribute('data-active-tab'),
            topicId: reader?.getAttribute('data-topic-id'),
            title: (reader?.querySelector('[data-testid="strategy-topic-title"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
          }
        })
        check(
          tag + ': opens paired view with topic focused in the companion rail',
          state.topicId === 'fx-dest-topic-alpha' && state.activeTab === 'discussions' && state.title.includes('Discussion topic for domain-alpha') && state.hash === link.hash,
          JSON.stringify(state),
        )
      } else {
        const selector = link.kind === 'decisions' ? 'strategy-decisions' : 'strategy-research'
        const entryId = link.kind === 'decisions' ? 'strategy-decision-entry' : 'strategy-research-entry'
        await page.locator(`[data-testid="strategy-companion-rail"] [data-testid="${selector}"]`).waitFor({ state: 'visible', timeout: 15000 })
        const state = await page.evaluate(
          ({ selector, entryId }) => ({
            hash: location.hash,
            activeTab: document.querySelector('[data-testid="strategy-companion-rail"]')?.getAttribute('data-active-tab'),
            inRail: Boolean(document.querySelector(`[data-testid="strategy-companion-rail"] [data-testid="${selector}"]`)),
            entries: document.querySelectorAll(`[data-testid="strategy-companion-rail"] [data-testid="${entryId}"]`).length,
          }),
          { selector, entryId },
        )
        check(
          tag + ': opens paired view with ' + link.kind + ' focused in the companion rail',
          state.inRail && state.activeTab === 'decisions' && state.entries >= 1 && state.hash === link.hash,
          JSON.stringify(state),
        )
      }
      checkPairedSurface(tag, await domFacts(page))
      await verifyClean(tag, page, errors, nonGet)
    })
  }

  await withPage({ width: 1440, height: 900 }, async ({ page, errors, nonGet }) => {
    const tag = 'A3 rail topic click'
    await open(page, '#/strategy')
    if (!(await waitForPaired(page, tag))) return
    const openTopic = page.locator('[data-testid="strategy-companion-discussion"][data-topic-id="fx-dest-topic-alpha"] [data-testid="strategy-companion-open-topic"]')
    await openTopic.waitFor({ state: 'visible', timeout: 15000 })
    await openTopic.click()
    await page.locator('[data-testid="strategy-companion-rail"] [data-testid="strategy-topic-reader"]').waitFor({ state: 'visible', timeout: 15000 })
    const state = await page.evaluate(() => ({
      hash: location.hash,
      reader: document.querySelector('[data-testid="strategy-companion-rail"] [data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id'),
      view: Boolean(document.querySelector('[data-testid="strategy-view"]')),
      rail: Boolean(document.querySelector('[data-testid="strategy-companion-rail"]')),
      legacy: document.querySelectorAll('[data-testid="strategy-overview"], [data-testid="strategy-tabs"], [data-testid^="strategy-tab-"]').length,
    }))
    check(
      tag + ': opens topic in rail and never ejects to legacy overview',
      state.view && state.rail && state.reader === 'fx-dest-topic-alpha' && state.legacy === 0 && state.hash === '#/strategy',
      JSON.stringify(state),
    )
    await verifyClean(tag, page, errors, nonGet)
  })

  await withPage({ width: 1440, height: 900 }, async ({ page, errors, nonGet }) => {
    const tag = 'A3 project switch'
    await open(page, '#/strategy/discussions/fx-dest-topic-alpha')
    if (!(await waitForPaired(page, tag))) return
    const reader = page.locator('[data-testid="strategy-companion-rail"] [data-testid="strategy-topic-reader"]')
    await reader.waitFor({ state: 'visible', timeout: 15000 })
    await page.locator('[data-testid="strategy-project-domain-beta"]').click()
    await page
      .waitForFunction(() => document.querySelector('[data-testid="strategy-project-domain-beta"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 15000 })
      .catch(() => {})
    await reader.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
    await settle(page)
    const state = await page.evaluate(() => {
      const rail = document.querySelector('[data-testid="strategy-companion-rail"]')
      const topicReader = rail?.querySelector('[data-testid="strategy-topic-reader"]')
      return {
        hash: location.hash,
        betaSelected: document.querySelector('[data-testid="strategy-project-domain-beta"]')?.getAttribute('aria-pressed'),
        alphaSelected: document.querySelector('[data-testid="strategy-project-domain-alpha"]')?.getAttribute('aria-pressed'),
        reader: topicReader?.getAttribute('data-topic-id'),
        activeTab: rail?.getAttribute('data-active-tab'),
        collapsed: rail?.getAttribute('data-collapsed'),
        legacy: document.querySelectorAll('[data-testid="strategy-overview"], [data-testid="strategy-tabs"], [data-testid^="strategy-tab-"]').length,
      }
    })
    const selectCalls = nonGet.filter((r) => r.method === 'POST' && r.path === '/api/strategy/workspaces/select')
    const otherWrites = nonGet.filter((r) => !(r.method === 'POST' && (r.path === '/api/strategy/workspaces/select' || r.path === '/api/auth/challenge')))
    check(
      tag + ': select POST switches the project to beta',
      selectCalls.length === 1 && state.betaSelected === 'true' && state.alphaSelected === 'false',
      JSON.stringify({ selectCalls: selectCalls.length, beta: state.betaSelected, alpha: state.alphaSelected }),
    )
    check(
      tag + ': open rail topic survives the agyKey change',
      state.hash === '#/strategy/discussions/fx-dest-topic-alpha' &&
        state.reader === 'fx-dest-topic-alpha' &&
        state.activeTab === 'discussions' &&
        state.collapsed === 'false' &&
        state.legacy === 0,
      JSON.stringify(state),
    )
    check(tag + ': no unexpected writes', otherWrites.length === 0, JSON.stringify(otherWrites))
    const body = await page.locator('body').innerText()
    const hits = FORBIDDEN.filter((token) => body.includes(token))
    check(tag + ': no sensitive session/path/root-ref tokens rendered', hits.length === 0, hits.join(', '))
    check(tag + ': no browser console or page errors', errors.length === 0, errors.slice(0, 5).join(' | '))
  })
}

async function scenarioViewports() {
  await setDestinationFixture()
  const viewports = [
    { name: 'ultrawide', width: 3440, height: 1440 },
    { name: 'laptop', width: 1440, height: 900 },
    { name: 'phone', width: 390, height: 844 },
  ]
  for (const vp of viewports) {
    const tag = 'viewport ' + vp.width + 'x' + vp.height
    await withPage({ width: vp.width, height: vp.height }, async ({ page, errors, nonGet }) => {
      await open(page, '#/strategy')
      if (!(await waitForPaired(page, tag))) return
      if (vp.width < 1024) {
        await page.locator('[data-testid="strategy-pane-shared"]').click()
        await page.locator('[data-testid="strategy-companion-rail"]').waitFor({ state: 'visible', timeout: 5000 })
      }
      await settle(page)
      await checkOverflow(tag + ' destination', page)
      checkPairedSurface(tag, await domFacts(page))
      if (SHOTS) {
        const file = path.join(SHOTS, `strategy-destination-${vp.width}x${vp.height}.png`)
        await page.screenshot({ path: file, fullPage: false })
        check(tag + ': wrote screenshot', existsSync(file) && statSync(file).size > 0, file)
      }
      await verifyClean(tag, page, errors, nonGet)
    })

    await withPage({ width: vp.width, height: vp.height }, async ({ page, errors, nonGet }) => {
      const paths = [
        ['#/strategy/discussions/fx-dest-topic-alpha', 'topic reader', 'strategy-topic-reader'],
        ...(vp.width < 1024
          ? [
              ['#/strategy/decisions', 'decisions', 'strategy-decisions'],
              ['#/strategy/research', 'research', 'strategy-research'],
            ]
          : []),
      ]
      for (const [hash, label, testId] of paths) {
        const ptag = `${tag} ${label}`
        await open(page, hash)
        if (!(await waitForPaired(page, ptag))) continue
        await page.locator(`[data-testid="strategy-companion-rail"] [data-testid="${testId}"]`).waitFor({ state: 'visible', timeout: 15000 })
        await settle(page)
        await checkOverflow(ptag, page)
        checkPairedSurface(ptag, await domFacts(page))
      }
      await verifyClean(tag + ' sections', page, errors, nonGet)
    })
  }
}

try {
  const scenarios = [
    ['A1 normal entries', scenarioA1],
    ['A4 named windows', scenarioA4],
    ['A3 deep links and project switch', scenarioA3],
    ['viewports', scenarioViewports],
  ]
  for (const [name, fn] of scenarios) {
    try {
      await fn()
    } catch (err) {
      fail(name + ': ' + (err && err.message ? err.message : String(err)))
    }
  }
} finally {
  await browser.close().catch(() => {})
  if (fixtureChild) {
    try {
      fixtureChild.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }
}

if (failures.length) {
  console.error(`strategy-destination: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('strategy-destination: paired entries, named windows, deep links, project switch, GET-only opens, overflow and screenshots passed')