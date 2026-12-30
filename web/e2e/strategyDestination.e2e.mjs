/**
 * Behavioural gate for the read-only Strategy destination (#/strategy).
 *
 *   node e2e/strategyDestination.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * domains (domain-alpha/beta/gamma), participants, harnesses and hosts only. Gates:
 *   1. routes: #/strategy defaults to Overview; #/strategy/overview,
 *      #/strategy/discussions, #/strategy/discussions/<topic-id>,
 *      #/strategy/decisions and #/strategy/research load directly, survive
 *      back/forward, and keep the section tabs URL-backed and keyboard accessible;
 *   2. navigation: desktop sidebar expanded and collapsed strip, phone TabBar
 *      (five tabs), command palette Go-to Strategy and the G G chord, with
 *      aria-current and updated shortcut help text;
 *   3. populated overview: three homes and six distinct permanent participants,
 *      intended pairing vs observed harness/model/version/binding state with
 *      explicit unknown/mismatch/stale/unbound/ambiguous states, retained
 *      viewpoints, historical authorship preserved (model/thread replacement
 *      never rewrites old contributions or viewpoints), open requests and
 *      preference states with the not-consent caveat;
 *   4. modes: unknown, mismatch, stale, unbound, unavailable and empty stay
 *      honest and distinct from live; switching fixture state and revisiting
 *      Overview fetches fresh live data (no cached owners/status/gates);
 *   5. read-only: zero write controls in the destination, zero non-GET requests
 *      across the whole run, zero browser console/page errors, and no sensitive
 *      session/root/binding values rendered;
 *   6. review PNGs at 3440x1440, 1440x900 and 390x844 in SHOTS_DIR
 *      (strategy-destination-<WxH>.png).
 */
import { chromium } from 'playwright'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error('FAIL ' + msg)
}
const log = (msg) => console.log('  ok ' + msg)

const reset = () => fetch(BASE + '/__fixture/reset', { method: 'POST' })
const setStrategyDest = (mode = 'populated') =>
  fetch(`${BASE}/__fixture/strategy-destination?mode=${encodeURIComponent(mode)}`, { method: 'POST' })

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

const nonGet = []
const browser = await chromium.launch()
let loads = 0

async function newPage(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  const requests = { overview: 0 }
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
  page.on('request', (req) => {
    const method = req.method().toUpperCase()
    const url = new URL(req.url())
    if (method === 'GET' && url.pathname === '/api/strategy/overview') requests.overview += 1
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
    nonGet.push(`${method} ${url.pathname}${url.search}`)
  })
  const report = (tag) => {
    if (errors.length) fail(`${tag}: browser errors:\n  ${errors.slice(0, 8).join('\n  ')}`)
    else log(`${tag}: no browser console or page errors`)
  }
  return { ctx, page, errors, requests, report }
}

async function openStrategy(page, hash = '#/strategy', tag = 'strategy') {
  await page.goto(`${BASE}/?e2e=${++loads}${hash}`)
  const visible = await page
    .locator('[data-testid="strategy-view"]')
    .waitFor({ state: 'visible', timeout: 8000 })
    .then(() => true)
    .catch(() => false)
  if (!visible) fail(`${tag}: Strategy destination did not render at ${hash}`)
  else await settle(page)
  return visible
}

async function waitOverviewSettled(page, tag) {
  const ok = await page
    .waitForFunction(
      () => {
        if (!document.querySelector('[data-testid="strategy-view"]')) return false
        if (document.querySelector('[data-testid="strategy-overview-loading"]')) return false
        return !!document.querySelector(
          '[data-testid="strategy-overview"], [data-testid="strategy-overview-unavailable"], [data-testid="strategy-overview-empty"], [data-testid="strategy-overview-error"]',
        )
      },
      null,
      { timeout: 10000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!ok) fail(`${tag}: overview did not settle into a ready/unavailable/empty/error state`)
  return ok
}

async function waitPanelSection(page, section, timeout = 5000) {
  return page
    .waitForFunction(
      (want) => document.querySelector('[data-testid="strategy-panel"]')?.getAttribute('data-section') === want,
      section,
      { timeout },
    )
    .then(() => true)
    .catch(() => false)
}

const tabFacts = (page) =>
  page.evaluate(() => {
    const panel = document.querySelector('[data-testid="strategy-panel"]')
    return {
      selected: [...document.querySelectorAll('[data-testid="strategy-tabs"] [role="tab"]')]
        .filter((el) => el.getAttribute('aria-selected') === 'true')
        .map((el) => el.getAttribute('data-section')),
      labels: [...document.querySelectorAll('[data-testid="strategy-tabs"] [role="tab"]')].map((el) =>
        (el.textContent || '').replace(/\s+/g, ' ').trim(),
      ),
      panelSection: panel?.getAttribute('data-section') || null,
      hash: window.location.hash,
    }
  })

const homeFacts = (page) =>
  page.evaluate(() => {
    const text = (root, sel) => (root.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
    return [...document.querySelectorAll('[data-testid="strategy-home-card"]')].map((card) => ({
      id: card.getAttribute('data-home-id'),
      state: card.getAttribute('data-home-state'),
      title: text(card, '[data-testid="strategy-home-title"]'),
      stateText: text(card, '[data-testid="strategy-home-state"]'),
      focus: text(card, '[data-testid="strategy-home-focus"]'),
      direction: text(card, '[data-testid="strategy-home-direction"]'),
      questions: text(card, '[data-testid="strategy-home-questions"]'),
      evidence: text(card, '[data-testid="strategy-home-evidence"]'),
      topics: [...card.querySelectorAll('[data-testid="strategy-home-topic"]')].map((a) => ({
        id: a.getAttribute('data-topic-id'),
        href: a.getAttribute('href'),
        text: (a.textContent || '').replace(/\s+/g, ' ').trim(),
      })),
    }))
  })

const participantFacts = (page) =>
  page.evaluate(() => {
    const clean = (value) => (value || '').replace(/\s+/g, ' ').trim()
    return [...document.querySelectorAll('[data-testid="strategy-participant"]')].map((card) => {
      const text = (sel) => clean(card.querySelector(sel)?.textContent)
      const observed = {}
      for (const row of card.querySelectorAll('[data-testid="strategy-observed"] [data-observed]')) {
        observed[row.getAttribute('data-observed')] = {
          state: row.getAttribute('data-field-state'),
          text: clean(row.textContent),
        }
      }
      const intended = {}
      for (const row of card.querySelectorAll('[data-testid="strategy-intended"] [data-intended]')) {
        intended[row.getAttribute('data-intended')] = clean(row.textContent)
      }
      return {
        role: card.getAttribute('data-role'),
        pairingState: card.getAttribute('data-pairing-state'),
        display: text('[data-testid="strategy-participant-display"]'),
        roleText: text('[data-testid="strategy-participant-role"]'),
        stateText: text('[data-testid="strategy-participant-state"]'),
        intended,
        observed,
        viewpoint: text('[data-testid="strategy-viewpoint"]'),
        contribution: text('[data-testid="strategy-contribution"]'),
        openRequest: text('[data-testid="strategy-open-request"]'),
        preference: text('[data-testid="strategy-preference"]'),
        preferenceStatus: card
          .querySelector('[data-testid="strategy-preference"]')
          ?.getAttribute('data-preference-status') || '',
      }
    })
  })

const FORBIDDEN = [
  'ses_fixture_dest_focus_must_not_render',
  'fixture_dest_focus_must_not_render',
  'ses_fixture_dest_participant_must_not_render',
  'fixture-dest-root-ref-must-not-render',
  'fixture-dest-binding-alias-must-not-render',
  'fixture-related-token',
  '/home/',
  '/Users/',
  'STRATEGY_BINDING',
]

async function assertNoSensitiveText(page, tag) {
  const body = await page.locator('body').innerText()
  const hits = FORBIDDEN.filter((token) => body.includes(token))
  if (hits.length) fail(`${tag}: sensitive/internal tokens rendered: ${hits.join(', ')}`)
  else log(`${tag}: no session, path, root-ref or binding-alias values rendered`)
}

async function assertReadOnly(page, tag) {
  const audit = await page.evaluate(() => {
    const view = document.querySelector('[data-testid="strategy-view"]')
    if (!view) return { missing: true }
    const controls = [...view.querySelectorAll('input, textarea, select, form')].map((el) => el.tagName.toLowerCase())
    const buttons = [...view.querySelectorAll('button')].map((el) =>
      ((el.getAttribute('aria-label') || el.textContent || '') + '').replace(/\s+/g, ' ').trim(),
    )
    const risky = buttons.filter((label) => /\b(bind|enroll|send|write|save|delete|remove|approve|reject|submit|answer|launch)\b/i.test(label))
    const overviewButtons = [...document.querySelectorAll('[data-testid="strategy-overview"] button')].length
    return { missing: false, controls, buttons, risky, overviewButtons }
  })
  if (audit.missing) fail(`${tag}: strategy view missing for read-only audit`)
  else if (audit.controls.length) fail(`${tag}: strategy view contains write controls: ${audit.controls.join(', ')}`)
  else if (audit.risky.length) fail(`${tag}: strategy view contains bind/enroll/send/write controls: ${audit.risky.join(' | ')}`)
  else if (audit.overviewButtons > 0) fail(`${tag}: overview contains ${audit.overviewButtons} button(s); it must be read-only`)
  else log(`${tag}: read-only destination has no write/bind/enroll/send controls`)
}

async function assertNoOverflow(page, tag) {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement
    const view = document.querySelector('[data-testid="strategy-view"]')
    return {
      page: doc.scrollWidth > window.innerWidth + 1,
      body: document.body.scrollWidth > window.innerWidth + 1,
      view: view ? view.scrollWidth > view.clientWidth + 1 : false,
    }
  })
  if (overflow.page || overflow.body || overflow.view) fail(`${tag}: horizontal overflow ${JSON.stringify(overflow)}`)
  else log(`${tag}: no horizontal overflow`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let desktop
let phone
try {
  await reset()
  await setStrategyDest('populated')

  // ---- 1. Desktop routes, direct URLs, back/forward and keyboard tabs ----
  desktop = await newPage(1440, 900)
  {
    const { page } = desktop
    if (await openStrategy(page, '#/strategy', 'routes-default')) {
      await waitOverviewSettled(page, 'routes-default')
      const facts = await tabFacts(page)
      if (facts.panelSection !== 'overview' || facts.selected.join() !== 'overview')
        fail(`routes-default: #/strategy did not open Overview (${JSON.stringify(facts)})`)
      else log('routes-default: #/strategy opens Overview')
      if (facts.labels.join('|') !== 'Overview|Discussions|Decisions|Research')
        fail(`routes-default: tabs read "${facts.labels.join(' | ')}"`)
      else log('routes-default: four URL-backed section tabs render')

      // Keyboard: ArrowRight moves from Overview to Discussions and activates it.
      await page.locator('[data-testid="strategy-tab-overview"]').focus()
      await page.keyboard.press('ArrowRight')
      await sleep(120)
      if (!(await waitPanelSection(page, 'discussions')))
        fail('routes-default: ArrowRight did not activate Discussions')
      else if ((await tabFacts(page)).hash !== '#/strategy/discussions')
        fail(`routes-default: ArrowRight hash is ${(await tabFacts(page)).hash}`)
      else log('routes-default: ArrowRight activates the Discussions tab and URL')
      await page.keyboard.press('ArrowLeft')
      await sleep(120)
      if (!(await waitPanelSection(page, 'overview')))
        fail('routes-default: ArrowLeft did not return to Overview')
      else if ((await tabFacts(page)).hash !== '#/strategy')
        fail(`routes-default: ArrowLeft hash is ${(await tabFacts(page)).hash}`)
      else log('routes-default: ArrowLeft returns to Overview at #/strategy')
    }

    // Direct URL #/strategy/overview keeps the explicit hash and opens Overview.
    await openStrategy(page, '#/strategy/overview', 'routes-overview-url')
    await waitOverviewSettled(page, 'routes-overview-url')
    {
      const facts = await tabFacts(page)
      if (facts.hash !== '#/strategy/overview') fail(`routes-overview-url: hash changed to ${facts.hash}`)
      else if (facts.panelSection !== 'overview') fail('routes-overview-url: Overview not shown')
      else log('routes-overview-url: direct #/strategy/overview preserved and opens Overview')
    }

    // Click through sections, then back/forward across history entries.
    await page.locator('[data-testid="strategy-tab-discussions"]').click()
    await waitPanelSection(page, 'discussions')
    await page.locator('[data-testid="strategy-tab-decisions"]').click()
    await waitPanelSection(page, 'decisions')
    await page.locator('[data-testid="strategy-tab-research"]').click()
    await waitPanelSection(page, 'research')
    {
      const facts = await tabFacts(page)
      if (facts.hash !== '#/strategy/research') fail(`routes-tabs: research hash is ${facts.hash}`)
      else log('routes-tabs: Discussions, Decisions and Research update the URL')
    }
    await page.locator('[data-testid="strategy-tab-overview"]').click()
    await waitPanelSection(page, 'overview')
    await waitOverviewSettled(page, 'routes-tabs')
    {
      const facts = await tabFacts(page)
      if (facts.hash !== '#/strategy') fail(`routes-tabs: Overview tab hash is ${facts.hash}, expected #/strategy`)
      else log('routes-tabs: Overview tab returns to #/strategy')
    }
    await page.locator('[data-testid="strategy-tab-discussions"]').click()
    await waitPanelSection(page, 'discussions')
    await page.locator('[data-testid="strategy-tab-decisions"]').click()
    await waitPanelSection(page, 'decisions')
    await page.goBack()
    {
      const ok = await waitPanelSection(page, 'discussions')
      const facts = await tabFacts(page)
      if (!ok || facts.hash !== '#/strategy/discussions') fail(`routes-back: back landed at ${facts.hash} / ${facts.panelSection}`)
      else log('routes-back: browser Back returns to Discussions')
    }
    await page.goForward()
    {
      const ok = await waitPanelSection(page, 'decisions')
      const facts = await tabFacts(page)
      if (!ok || facts.hash !== '#/strategy/decisions') fail(`routes-forward: forward landed at ${facts.hash} / ${facts.panelSection}`)
      else log('routes-forward: browser Forward returns to Decisions')
    }

    // Direct discussion topic route keeps the topic id and shows an honest placeholder.
    await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha', 'routes-topic-url')
    {
      const ok = await waitPanelSection(page, 'discussions')
      const facts = await tabFacts(page)
      const placeholder = await page.locator('[data-testid="strategy-placeholder"]').first().getAttribute('data-topic-id').catch(() => null)
      if (!ok || facts.hash !== '#/strategy/discussions/fx-dest-topic-alpha')
        fail(`routes-topic-url: direct topic route lost its hash (${facts.hash})`)
      else if (placeholder !== 'fx-dest-topic-alpha')
        fail(`routes-topic-url: topic placeholder did not keep topic id (${placeholder})`)
      else log('routes-topic-url: #/strategy/discussions/<topic-id> loads directly with the topic id')
    }

    // Direct Decisions and Research URLs.
    for (const section of ['decisions', 'research']) {
      await openStrategy(page, `#/strategy/${section}`, `routes-${section}-url`)
      const ok = await waitPanelSection(page, section)
      const facts = await tabFacts(page)
      const selected = facts.selected.join()
      if (!ok || facts.hash !== `#/strategy/${section}` || selected !== section)
        fail(`routes-${section}-url: direct #/strategy/${section} failed (${JSON.stringify(facts)})`)
      else log(`routes-${section}-url: direct #/strategy/${section} preserved and selected`)
    }

    // Linked topic from a home navigates to the discussion route.
    await openStrategy(page, '#/strategy', 'routes-linked-topic')
    await waitOverviewSettled(page, 'routes-linked-topic')
    {
      const link = page.locator('[data-testid="strategy-home-topic"][data-topic-id="fx-dest-topic-alpha"]').first()
      if ((await link.count()) === 0) fail('routes-linked-topic: no linked topic for domain-alpha')
      else {
        await link.click()
        const ok = await waitPanelSection(page, 'discussions')
        const facts = await tabFacts(page)
        if (!ok || facts.hash !== '#/strategy/discussions/fx-dest-topic-alpha')
          fail(`routes-linked-topic: topic link went to ${facts.hash}`)
        else log('routes-linked-topic: linked topic opens #/strategy/discussions/<topic-id>')
      }
    }

    // ---- 2. Desktop navigation: sidebar, collapsed strip, palette, chord, help ----
    await page.goto(`${BASE}/?e2e=${++loads}#/`)
    await page.waitForTimeout(300)
    {
      const navStrategy = page.locator('nav[aria-label="Views"] button', { hasText: 'Strategy' }).first()
      if ((await navStrategy.count()) === 0) fail('nav-desktop: expanded sidebar has no Strategy item')
      else {
        const title = (await navStrategy.getAttribute('title')) || ''
        if (!title.includes('G G')) fail(`nav-desktop: Strategy title "${title}" does not show G G`)
        await navStrategy.click()
        const visible = await page.locator('[data-testid="strategy-view"]').waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false)
        const current = await navStrategy.getAttribute('aria-current')
        if (!visible || current !== 'page') fail(`nav-desktop: Strategy nav click failed (visible=${visible}, current=${current})`)
        else log('nav-desktop: expanded sidebar Strategy item navigates and is marked current')
      }
    }

    // Collapse the sidebar; the strip still marks Strategy current and navigates back to #/strategy.
    await page.locator('button[aria-label="Collapse sidebar"]').click()
    await page.waitForTimeout(200)
    {
      const stripStrategy = page.locator('aside[aria-label="Navigation"] button[aria-label="Strategy"]').first()
      if ((await stripStrategy.count()) === 0) fail('nav-collapsed: collapsed strip has no Strategy button')
      else {
        const current = await stripStrategy.getAttribute('aria-current')
        const selected = await stripStrategy.getAttribute('data-selected')
        if (current !== 'page' || selected !== 'true')
          fail(`nav-collapsed: Strategy strip button not marked current (aria-current=${current}, data-selected=${selected})`)
        else log('nav-collapsed: collapsed strip marks Strategy current')
        await page.locator('[data-testid="strategy-tab-discussions"]').click()
        await waitPanelSection(page, 'discussions')
        await stripStrategy.click()
        await waitPanelSection(page, 'overview')
        const facts = await tabFacts(page)
        if (facts.hash !== '#/strategy') fail(`nav-collapsed: Strategy strip click landed at ${facts.hash}`)
        else log('nav-collapsed: Strategy strip button navigates back to #/strategy')
      }
      await page.locator('button[aria-label="Expand sidebar"]').click()
      await page.waitForTimeout(150)
    }

    // Command palette Go to Strategy.
    await page.goto(`${BASE}/?e2e=${++loads}#/`)
    await page.waitForTimeout(300)
    await page.keyboard.press('Control+k')
    {
      const input = page.locator('[cmdk-input]').first()
      const open = await input.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)
      if (!open) fail('palette: command palette did not open with Control+K')
      else {
        await input.fill('strategy')
        const item = page.locator('[cmdk-item]', { hasText: 'Strategy' }).first()
        const present = await item.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)
        if (!present) fail('palette: no Go to Strategy row')
        else {
          const text = ((await item.innerText()) || '').replace(/\s+/g, ' ').trim()
          if (!text.includes('Strategy') || !text.includes('G G'))
            fail(`palette: Strategy row reads "${text}", expected Strategy and G G`)
          else {
            await item.click()
            const visible = await page.locator('[data-testid="strategy-view"]').waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false)
            if (!visible || (await tabFacts(page)).hash !== '#/strategy')
              fail(`palette: Go to Strategy did not land on #/strategy (${await tabFacts(page).then((f) => f.hash)})`)
            else log('palette: Go to Strategy row navigates to #/strategy')
          }
        }
      }
    }

    // G G chord from another route.
    await page.goto(`${BASE}/?e2e=${++loads}#/issues`)
    await page.waitForTimeout(350)
    await page.evaluate(() => document.activeElement?.blur?.())
    await page.keyboard.press('g')
    await page.keyboard.press('g')
    {
      const ok = await page
        .waitForFunction(() => window.location.hash === '#/strategy' && !!document.querySelector('[data-testid="strategy-view"]'), null, { timeout: 5000 })
        .then(() => true)
        .catch(() => false)
      if (!ok) fail(`chord: G G did not open #/strategy (hash=${await page.evaluate(() => window.location.hash)})`)
      else log('chord: G G opens the Strategy destination')
    }

    // Help dialog documents the new shortcut.
    await page.evaluate(() => document.activeElement?.blur?.())
    await page.keyboard.press('?')
    {
      const dialog = page.locator('[role="dialog"]').first()
      const open = await dialog.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)
      if (!open) fail('help: shortcuts dialog did not open')
      else {
        const text = ((await dialog.innerText()) || '').replace(/\s+/g, ' ')
        if (!text.includes('Strategy') || !text.includes('G H / S / F / I / G'))
          fail('help: shortcuts dialog does not document Strategy / G G')
        else log('help: shortcuts dialog documents Strategy and the G G chord')
        await page.keyboard.press('Escape')
      }
    }

    // ---- 3. Populated overview facts, pairing states, authorship, preferences ----
    await openStrategy(page, '#/strategy', 'overview-populated')
    if (await waitOverviewSettled(page, 'overview-populated')) {
      const homes = await homeFacts(page)
      const participants = await participantFacts(page)
      if (homes.length !== 3 || homes.map((h) => h.id).join('|') !== 'fx-dest-home-alpha|fx-dest-home-beta|fx-dest-home-gamma')
        fail(`overview-populated: expected three homes alpha/beta/gamma, got ${JSON.stringify(homes.map((h) => h.id))}`)
      else log('overview-populated: three strategy homes render (domain-alpha, domain-beta, domain-gamma)')
      const expectedHomeStates = { alpha: 'live', beta: 'live', gamma: 'stale' }
      for (const home of homes) {
        const key = home.id.replace('fx-dest-home-', '')
        if (home.state !== expectedHomeStates[key]) fail(`overview-populated: home ${key} state is ${home.state}`)
        if (home.state === 'stale' && !/stale/i.test(home.stateText))
          fail(`overview-populated: stale home ${key} label is "${home.stateText}"`)
        if (!home.title.includes(`Domain ${key[0].toUpperCase()}${key.slice(1)} home`))
          fail(`overview-populated: home ${key} title "${home.title}"`)
        if (!home.focus.includes(`Current focus for domain-${key}`))
          fail(`overview-populated: home ${key} focus missing (${home.focus})`)
        if (!home.direction.includes(`Evidence-backed direction for domain-${key}`))
          fail(`overview-populated: home ${key} direction missing (${home.direction})`)
        if (!home.questions.includes(`Open question for domain-${key}?`) || !home.questions.includes(`Evidence gap for domain-${key}`))
          fail(`overview-populated: home ${key} open questions/evidence missing (${home.questions})`)
        if (!home.evidence.includes(`Evidence for domain-${key}`))
          fail(`overview-populated: home ${key} evidence missing (${home.evidence})`)
        const topic = home.topics.find((t) => t.id === `fx-dest-topic-${key}`)
        if (!topic || topic.href !== `#/strategy/discussions/fx-dest-topic-${key}`)
          fail(`overview-populated: home ${key} linked topic missing (${JSON.stringify(home.topics)})`)
      }
      if (!failures.some((f) => f.startsWith('overview-populated: home')))
        log('overview-populated: each home shows current focus, evidence-backed direction, open questions/evidence and linked topics')

      if (participants.length !== 6) fail(`overview-populated: expected 6 participants, got ${participants.length}`)
      else {
        const roles = participants.map((p) => p.role)
        const displays = participants.map((p) => p.display)
        if (new Set(roles).size !== 6 || new Set(displays).size !== 6)
          fail(`overview-populated: participants not distinct (roles=${roles.join(',')}, displays=${displays.join(',')})`)
        else log('overview-populated: six distinct permanent participants render')
      }
      const byRole = Object.fromEntries(participants.map((p) => [p.role, p]))
      const alpha = byRole['role-alpha']
      const beta = byRole['role-beta']
      const gamma = byRole['role-gamma']
      const delta = byRole['role-delta']
      const epsilon = byRole['role-epsilon']
      const zeta = byRole['role-zeta']
      if (!alpha || !beta || !gamma || !delta || !epsilon || !zeta) fail('overview-populated: expected fixture roles missing')
      else {
        if (alpha.display !== 'Alpha Lead' || !alpha.roleText.includes('role-alpha'))
          fail(`overview-populated: alpha display/role wrong (${alpha.display} / ${alpha.roleText})`)
        if (alpha.pairingState !== 'live' || alpha.stateText !== 'Live')
          fail(`overview-populated: alpha pairing state is ${alpha.pairingState} / ${alpha.stateText}`)
        if (
          !alpha.intended.agent?.includes('agent-alpha') ||
          !alpha.intended.harness?.includes('harness-alpha') ||
          !alpha.intended.host?.includes('host-alpha') ||
          !alpha.intended.apps?.includes('app-alpha')
        )
          fail(`overview-populated: alpha intended pairing missing (${JSON.stringify(alpha.intended)})`)
        if (
          alpha.observed.harness?.state !== 'live' ||
          !alpha.observed.harness?.text.includes('harness-alpha') ||
          alpha.observed.model?.state !== 'live' ||
          !alpha.observed.model?.text.includes('model-alpha-current') ||
          alpha.observed.version?.state !== 'live' ||
          !alpha.observed.version?.text.includes('3') ||
          alpha.observed.binding?.state !== 'live' ||
          !/bound/i.test(alpha.observed.binding?.text || '')
        )
          fail(`overview-populated: alpha observed harness/model/version/binding wrong (${JSON.stringify(alpha.observed)})`)
        if (!alpha.viewpoint.includes('Alpha retained viewpoint') || !alpha.viewpoint.includes('model-alpha-original'))
          fail(`overview-populated: alpha retained viewpoint wrong (${alpha.viewpoint})`)
        if (!alpha.contribution.includes('Alpha historical contribution') || !alpha.contribution.includes('model-alpha-history'))
          fail(`overview-populated: alpha last contribution wrong (${alpha.contribution})`)
        if (alpha.contribution.includes('model-alpha-current'))
          fail('overview-populated: alpha last contribution was rewritten with the current model')
        if (!alpha.openRequest.includes('role-beta') || !/pending/i.test(alpha.openRequest))
          fail(`overview-populated: alpha open request wrong (${alpha.openRequest})`)
        if (alpha.preferenceStatus !== 'recorded' || !alpha.preference.includes('Option A'))
          fail(`overview-populated: alpha preference wrong (${alpha.preferenceStatus} / ${alpha.preference})`)

        if (beta.pairingState !== 'mismatch' || beta.stateText !== 'Mismatch')
          fail(`overview-populated: beta pairing state is ${beta.pairingState} / ${beta.stateText}`)
        if (
          beta.observed.harness?.state !== 'mismatch' ||
          !beta.observed.harness?.text.includes('harness-beta-observed') ||
          beta.observed.harness?.text.includes('harness-beta ')
        )
          fail(`overview-populated: beta observed harness mismatch not explicit (${JSON.stringify(beta.observed.harness)})`)
        if (!beta.intended.harness?.includes('harness-beta') || !beta.observed.model?.text.includes('model-beta-current'))
          fail(`overview-populated: beta intended/current model wrong (${JSON.stringify(beta.intended)} / ${JSON.stringify(beta.observed)})`)
        if (!beta.contribution.includes('model-beta-history') || beta.contribution.includes('model-beta-current'))
          fail(`overview-populated: beta historical contribution model was rewritten (${beta.contribution})`)
        if (!beta.viewpoint.includes('model-beta-original'))
          fail(`overview-populated: beta retained viewpoint model wrong (${beta.viewpoint})`)
        if (beta.preferenceStatus !== 'unknown' || !/unknown/i.test(beta.preference))
          fail(`overview-populated: beta preference should be explicit Unknown (${beta.preferenceStatus} / ${beta.preference})`)

        if (gamma.pairingState !== 'stale' || gamma.stateText !== 'Stale')
          fail(`overview-populated: gamma pairing state is ${gamma.pairingState} / ${gamma.stateText}`)
        if (
          gamma.observed.harness?.state !== 'stale' ||
          gamma.observed.model?.state !== 'stale' ||
          gamma.observed.version?.state !== 'stale' ||
          gamma.observed.binding?.state !== 'stale'
        )
          fail(`overview-populated: gamma observed fields not stale (${JSON.stringify(gamma.observed)})`)
        if (!gamma.contribution.includes('model-gamma-history') || gamma.contribution.includes('model-gamma-current'))
          fail(`overview-populated: gamma historical contribution model was rewritten (${gamma.contribution})`)
        if (!gamma.viewpoint.includes('model-gamma-original'))
          fail(`overview-populated: gamma retained viewpoint model wrong (${gamma.viewpoint})`)
        if (gamma.preferenceStatus !== 'recorded' || !gamma.preference.includes('Option C'))
          fail(`overview-populated: gamma preference wrong (${gamma.preferenceStatus} / ${gamma.preference})`)

        if (delta.pairingState !== 'unbound' || delta.stateText !== 'Unbound')
          fail(`overview-populated: delta pairing state is ${delta.pairingState} / ${delta.stateText}`)
        if (delta.observed.binding?.state !== 'unbound' || !/unbound/i.test(delta.observed.binding?.text || ''))
          fail(`overview-populated: delta binding state not explicit unbound (${JSON.stringify(delta.observed.binding)})`)
        for (const field of ['harness', 'model', 'version']) {
          if (delta.observed[field]?.state === 'live') fail(`overview-populated: delta observed ${field} must not read live`)
        }
        if (delta.preferenceStatus !== 'not_recorded' || !/not recorded/i.test(delta.preference))
          fail(`overview-populated: delta preference should be explicit Not recorded (${delta.preferenceStatus} / ${delta.preference})`)
        if (!/no retained viewpoint/i.test(delta.viewpoint) || !/no contribution/i.test(delta.contribution))
          fail(`overview-populated: delta missing viewpoint/contribution not explicit (${delta.viewpoint} / ${delta.contribution})`)

        if (epsilon.pairingState !== 'unknown' || epsilon.stateText !== 'Unknown')
          fail(`overview-populated: epsilon pairing state is ${epsilon.pairingState} / ${epsilon.stateText}`)
        for (const field of ['harness', 'model', 'version', 'binding']) {
          if (epsilon.observed[field]?.state !== 'unknown')
            fail(`overview-populated: epsilon observed ${field} state is ${epsilon.observed[field]?.state}, expected unknown`)
        }
        if (epsilon.preferenceStatus !== 'unknown')
          fail(`overview-populated: epsilon preference status is ${epsilon.preferenceStatus}`)

        if (zeta.pairingState !== 'ambiguous' || !/ambiguous/i.test(zeta.stateText))
          fail(`overview-populated: zeta pairing state is ${zeta.pairingState} / ${zeta.stateText}`)
        if (zeta.observed.binding?.state !== 'ambiguous' || zeta.observed.harness?.state === 'live')
          fail(`overview-populated: zeta ambiguous binding not explicit (${JSON.stringify(zeta.observed)})`)
        if (zeta.preferenceStatus !== 'recorded' || !zeta.preference.includes('Option D'))
          fail(`overview-populated: zeta preference wrong (${zeta.preferenceStatus} / ${zeta.preference})`)
      }
      const caveat = await page.locator('[data-testid="strategy-preference-caveat"]').first().innerText().catch(() => '')
      if (!/consent/i.test(caveat) || !/availability/i.test(caveat) || !/active chat/i.test(caveat))
        fail(`overview-populated: preference caveat missing (${caveat})`)
      else log('overview-populated: preference states render with the not-consent/availability/active-chat caveat')

      const statuses = participants.map((p) => p.preferenceStatus)
      if (!statuses.includes('recorded') || !statuses.includes('unknown') || !statuses.includes('not_recorded'))
        fail(`overview-populated: preference statuses not covered (${statuses.join(',')})`)
      else log('overview-populated: preference covers recorded, unknown and not-recorded states')

      await assertNoSensitiveText(page, 'overview-populated')
      await assertReadOnly(page, 'overview-populated')
      await assertNoOverflow(page, 'overview-populated')

      const cached = await page.evaluate(() => {
        const dump = JSON.stringify({ ...localStorage })
        return ['fx-dest-home-alpha', 'model-alpha-current', 'Alpha Lead'].filter((token) => dump.includes(token))
      })
      if (cached.length) fail(`overview-populated: strategy live data cached in localStorage: ${cached.join(', ')}`)
      else log('overview-populated: no live owners/status cached in localStorage')

      // No stale cache: switch the fixture to stale, leave Overview and return; the UI refetches.
      const before = desktop.requests.overview
      await setStrategyDest('stale')
      await page.locator('[data-testid="strategy-tab-discussions"]').click()
      await waitPanelSection(page, 'discussions')
      await page.locator('[data-testid="strategy-tab-overview"]').click()
      await waitPanelSection(page, 'overview')
      const staleReady = await page
        .waitForFunction(
          () =>
            document.querySelectorAll('[data-testid="strategy-home-card"][data-home-state="stale"]').length === 3 &&
            document.querySelectorAll('[data-testid="strategy-participant"][data-pairing-state="stale"]').length === 6,
          null,
          { timeout: 8000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!staleReady || desktop.requests.overview <= before)
        fail(`overview-fresh: revisiting Overview did not refetch stale data (requests ${before}->${desktop.requests.overview}, ready=${staleReady})`)
      else log('overview-fresh: revisiting Overview refetches live state (no cached owners/status)')
      await setStrategyDest('populated')
    }
  }
  desktop.report('desktop-routes-nav-overview')

  // ---- 4. Fixture modes stay honest ----
  {
    const { page } = desktop
    for (const mode of ['unknown', 'mismatch', 'stale', 'unbound', 'unavailable', 'empty']) {
      await setStrategyDest(mode)
      const opened = await openStrategy(page, '#/strategy', `mode-${mode}`)
      if (!opened) continue
      await waitOverviewSettled(page, `mode-${mode}`)
      if (mode === 'unavailable') {
        const visible = await page.locator('[data-testid="strategy-overview-unavailable"]').isVisible().catch(() => false)
        const overview = await page.locator('[data-testid="strategy-overview"]').count()
        const text = await page.locator('[data-testid="strategy-overview-unavailable"]').innerText().catch(() => '')
        if (!visible || overview !== 0 || !/unavailable/i.test(text))
          fail(`mode-unavailable: unavailable state not honest (visible=${visible}, overview=${overview}, text=${text})`)
        else log('mode-unavailable: unavailable state is shown without live overview')
        if (await page.locator('[data-testid="strategy-participant"]').count())
          fail('mode-unavailable: participants rendered while unavailable')
        await assertReadOnly(page, 'mode-unavailable')
        await assertNoSensitiveText(page, 'mode-unavailable')
        continue
      }
      if (mode === 'empty') {
        const visible = await page.locator('[data-testid="strategy-overview-empty"]').isVisible().catch(() => false)
        const overview = await page.locator('[data-testid="strategy-overview"]').count()
        const homes = await page.locator('[data-testid="strategy-home-card"]').count()
        const participants = await page.locator('[data-testid="strategy-participant"]').count()
        const text = await page.locator('[data-testid="strategy-overview-empty"]').innerText().catch(() => '')
        if (!visible || overview !== 0 || homes !== 0 || participants !== 0 || !/no strategy homes/i.test(text))
          fail(`mode-empty: empty state not honest (visible=${visible}, overview=${overview}, homes=${homes}, participants=${participants})`)
        else log('mode-empty: empty state is shown with no fake homes or participants')
        await assertReadOnly(page, 'mode-empty')
        await assertNoSensitiveText(page, 'mode-empty')
        continue
      }
      const homes = await homeFacts(page)
      const participants = await participantFacts(page)
      if (homes.length !== 3 || participants.length !== 6) {
        fail(`mode-${mode}: expected 3 homes/6 participants, got ${homes.length}/${participants.length}`)
        continue
      }
      const expected = mode === 'unknown' ? 'unknown' : mode === 'mismatch' ? 'mismatch' : mode === 'stale' ? 'stale' : 'unbound'
      if (participants.some((p) => p.pairingState !== expected))
        fail(`mode-${mode}: participants not all ${expected}: ${participants.map((p) => p.pairingState).join(',')}`)
      else log(`mode-${mode}: all six participants render explicit ${expected} pairing state`)
      if (mode === 'unknown') {
        if (homes.some((h) => h.state !== 'unknown')) fail('mode-unknown: homes not marked unknown')
        for (const p of participants) {
          for (const field of ['harness', 'model', 'version', 'binding']) {
            if (p.observed[field]?.state !== 'unknown')
              fail(`mode-unknown: ${p.role} observed ${field} state ${p.observed[field]?.state}, expected unknown`)
          }
          if (!/unknown/i.test(p.stateText)) fail(`mode-unknown: ${p.role} state label "${p.stateText}"`)
        }
        log('mode-unknown: unknown participants/homes never read as live')
      } else if (mode === 'mismatch') {
        for (const p of participants) {
          const key = p.role.replace(/^role-/, '')
          if (p.observed.harness?.state !== 'mismatch')
            fail(`mode-mismatch: ${p.role} harness state ${p.observed.harness?.state}`)
          if (!p.observed.harness?.text.includes(`harness-${key}-observed`))
            fail(`mode-mismatch: ${p.role} observed harness missing (${p.observed.harness?.text})`)
          if (!p.intended.harness?.includes(`harness-${key}`) || p.intended.harness?.includes('-observed'))
            fail(`mode-mismatch: ${p.role} intended harness wrong (${p.intended.harness})`)
        }
        log('mode-mismatch: observed harness is shown separately from intended pairing')
      } else if (mode === 'stale') {
        if (homes.some((h) => h.state !== 'stale')) fail('mode-stale: homes not marked stale')
        for (const p of participants) {
          for (const field of ['harness', 'model', 'version', 'binding']) {
            if (p.observed[field]?.state !== 'stale')
              fail(`mode-stale: ${p.role} observed ${field} state ${p.observed[field]?.state}, expected stale`)
          }
          if (!/stale/i.test(p.stateText)) fail(`mode-stale: ${p.role} state label "${p.stateText}"`)
        }
        log('mode-stale: stale homes and observations never read as live')
      } else if (mode === 'unbound') {
        for (const p of participants) {
          if (p.observed.binding?.state !== 'unbound' || !/unbound/i.test(p.observed.binding?.text || ''))
            fail(`mode-unbound: ${p.role} binding not explicit unbound (${JSON.stringify(p.observed.binding)})`)
          if (p.observed.harness?.state === 'live' || p.observed.model?.state === 'live')
            fail(`mode-unbound: ${p.role} observed fields read live`)
          if (p.preferenceStatus !== 'not_recorded')
            fail(`mode-unbound: ${p.role} preference status ${p.preferenceStatus}`)
        }
        log('mode-unbound: unbound participants never read as live and preferences are not recorded')
      }
      await assertReadOnly(page, `mode-${mode}`)
      await assertNoSensitiveText(page, `mode-${mode}`)
      await assertNoOverflow(page, `mode-${mode}`)
    }
  }
  desktop.report('modes')
  await desktop.ctx.close()
  desktop = null

  // ---- 5. Phone: five-tab TabBar and Strategy destination ----
  await setStrategyDest('populated')
  phone = await newPage(390, 844)
  {
    const { page } = phone
    if (await openStrategy(page, '#/strategy', 'phone')) {
      await waitOverviewSettled(page, 'phone')
      const tabbar = page.locator('nav[aria-label="Primary"]')
      const count = await tabbar.count()
      if (count !== 1) fail(`phone: primary tab bar count is ${count}`)
      else {
        const labels = await tabbar.locator('button').evaluateAll((els) =>
          els.map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim()),
        )
        if (labels.length !== 5 || !labels.includes('Strategy'))
          fail(`phone: tab bar should have 5 tabs including Strategy, got "${labels.join(' | ')}"`)
        else log('phone: bottom tab bar has five tabs including Strategy')
        const strategyTab = tabbar.locator('button', { hasText: 'Strategy' }).first()
        const current = await strategyTab.getAttribute('aria-current')
        if (current !== 'page') fail(`phone: Strategy tab aria-current is ${current}`)
        else log('phone: Strategy tab is marked current')
        const boxes = await tabbar.locator('button').evaluateAll((els) =>
          els.map((el) => {
            const r = el.getBoundingClientRect()
            return { x: r.x, y: r.y, w: r.width, h: r.height }
          }),
        )
        if (boxes.some((b) => b.w < 20 || b.h < 32 || b.x < -1 || b.x + b.w > 391))
          fail(`phone: tab bar buttons clipped or too small: ${JSON.stringify(boxes)}`)
        else log('phone: all five tabs fit the 390px viewport with touch-sized targets')
        const barBox = await tabbar.boundingBox()
        if (!barBox || Math.abs(barBox.y + barBox.height - 844) > 2)
          fail(`phone: tab bar is not docked to the bottom (${JSON.stringify(barBox)})`)
        else log('phone: tab bar stays docked across the bottom edge')
      }
      const tabSizes = await page.locator('[data-testid="strategy-tabs"] [role="tab"]').evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect()
          return { w: r.width, h: r.height }
        }),
      )
      if (tabSizes.length !== 4 || tabSizes.some((b) => b.h < 32 || b.w < 48))
        fail(`phone: strategy section tabs are not phone-friendly: ${JSON.stringify(tabSizes)}`)
      else log('phone: four section tabs are touch-sized on the phone')
      await page.locator('[data-testid="strategy-tab-discussions"]').click()
      await waitPanelSection(page, 'discussions')
      const discussionsHash = (await tabFacts(page)).hash
      await page.locator('nav[aria-label="Primary"] button', { hasText: 'Strategy' }).first().click()
      const returned = await waitPanelSection(page, 'overview')
      await waitOverviewSettled(page, 'phone')
      const facts = await tabFacts(page)
      if (discussionsHash !== '#/strategy/discussions' || !returned || facts.hash !== '#/strategy')
        fail(`phone: Strategy tab did not return to #/strategy (was ${discussionsHash}, now ${facts.hash})`)
      else log('phone: Strategy tab returns to #/strategy from a section')
      await assertNoOverflow(page, 'phone')
      await assertReadOnly(page, 'phone')
      await assertNoSensitiveText(page, 'phone')
    }
  }
  phone.report('phone')
  await phone.ctx.close()
  phone = null

  // ---- 6. Review PNGs at 3440x1440, 1440x900 and 390x844 ----
  await setStrategyDest('populated')
  for (const [width, height] of [
    [3440, 1440],
    [1440, 900],
    [390, 844],
  ]) {
    const tag = `shots-${width}x${height}`
    const view = await newPage(width, height)
    try {
      if (await openStrategy(view.page, '#/strategy', tag)) {
        await waitOverviewSettled(view.page, tag)
        await assertNoOverflow(view.page, tag)
        if (width >= 768) {
          const navCurrent = await view.page
            .locator('nav[aria-label="Views"] button', { hasText: 'Strategy' })
            .first()
            .getAttribute('aria-current')
            .catch(() => null)
          if (navCurrent !== 'page') fail(`${tag}: desktop Strategy nav is not current (${navCurrent})`)
        } else {
          const tabCurrent = await view.page
            .locator('nav[aria-label="Primary"] button', { hasText: 'Strategy' })
            .first()
            .getAttribute('aria-current')
            .catch(() => null)
          if (tabCurrent !== 'page') fail(`${tag}: phone Strategy tab is not current (${tabCurrent})`)
        }
        if (SHOTS) {
          await settle(view.page)
          const file = path.join(SHOTS, `strategy-destination-${width}x${height}.png`)
          await view.page.screenshot({ path: file })
          if (!existsSync(file) || statSync(file).size === 0) fail(`${tag}: screenshot was not written`)
          else log(`${tag}: review PNG written (${path.basename(file)})`)
        }
      }
      view.report(tag)
    } finally {
      await view.ctx.close()
    }
  }

  // ---- 7. Read-only network check across the whole run ----
  if (nonGet.length)
    fail(`read-only: non-GET requests issued: ${JSON.stringify(nonGet.slice(0, 8))}`)
  else log('read-only: zero non-GET requests across the whole run')
} finally {
  if (desktop) await desktop.ctx.close()
  if (phone) await phone.ctx.close()
  await browser.close()
  await reset()
}

if (failures.length) {
  console.error(`strategy-destination: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('strategy-destination: routes, navigation, pairing states, read-only checks and screenshots passed')