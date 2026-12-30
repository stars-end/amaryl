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
 *   4. discussions: one entry per question under every linked home, alias/title
 *      search, domain/participant/mode/open-request/activity filters, honest
 *      empty/unavailable states and in-memory checkpoint catch-up;
 *   5. topic reader: direct #/strategy/discussions/<topic-id> URLs, ?since=N
 *      checkpoint deltas, refresh delta with no checkpoint, synthesis, distinct
 *      first pass vs informed follow-up, guest/relay provenance, dissent,
 *      questions, evidence, decisions index matches, history, closed
 *      non-dispatch never settled/decided, unavailable/nosynthesis/ambiguous
 *      honesty and keyboard tabs;
 *   6. compare: within/across domains, every take kept with provenance,
 *      disagreement/convergence/missing first takes, synthesis version links,
 *      desktop side-by-side and phone stacked layout;
 *   6b. decisions and research: fresh /api/strategy/index read, accepted vs
 *      superseded vs proposal, authority, source/version, all five dispositions,
 *      unknowns, linked decision record (ready/unavailable), empty/malformed/
 *      unavailable recovery, Issues direct entries to the same reader, direct
 *      URL/back/forward/refresh and keyboard tabs;
 *   7. modes: unknown, mismatch, stale, unbound, unavailable and empty stay
 *      honest and distinct from live; switching fixture state and revisiting
 *      Overview fetches fresh live data (no cached owners/status/gates);
 *   8. read-only: zero write controls in the destination, zero non-GET requests
 *      across the whole run, zero browser console/page errors, and no sensitive
 *      session/root/binding values rendered;
 *   9. review PNGs at 3440x1440, 1440x900 and 390x844 in SHOTS_DIR
 *      (strategy-destination-<WxH>.png, strategy-discussions-<WxH>.png,
 *      strategy-topic-<WxH>.png, strategy-compare-<WxH>.png).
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
const setStrategyDest = (mode = 'populated', options = {}) => {
  const params = new URLSearchParams({ mode })
  if (options.topicMode) params.set('topic_mode', options.topicMode)
  if (options.delta != null) params.set('delta', options.delta ? '1' : '0')
  if (options.indexMode) params.set('index_mode', options.indexMode)
  return fetch(`${BASE}/__fixture/strategy-destination?${params}`, { method: 'POST' })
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
    const controls = [...view.querySelectorAll('input, textarea, select, form')]
      .filter((el) => {
        const tag = el.tagName.toLowerCase()
        if (tag === 'input' || tag === 'select') return el.getAttribute('data-readonly-filter') !== 'true'
        return true
      })
      .map((el) => {
        const testId = el.getAttribute('data-testid')
        return el.tagName.toLowerCase() + (testId ? `:${testId}` : '')
      })
    const filterControls = [...view.querySelectorAll('[data-readonly-filter="true"]')].map((el) => {
      const tag = el.tagName.toLowerCase()
      const testId = el.getAttribute('data-testid')
      return tag + (testId ? `:${testId}` : '')
    })
    const buttons = [...view.querySelectorAll('button')].map((el) =>
      ((el.getAttribute('aria-label') || el.textContent || '') + '').replace(/\s+/g, ' ').trim(),
    )
    const risky = buttons.filter((label) => /\b(bind|enroll|send|write|save|delete|remove|approve|reject|submit|answer|launch)\b/i.test(label))
    const overviewButtons = [...document.querySelectorAll('[data-testid="strategy-overview"] button')].length
    return { missing: false, controls, filterControls, buttons, risky, overviewButtons }
  })
  if (audit.missing) fail(`${tag}: strategy view missing for read-only audit`)
  else if (audit.controls.length) fail(`${tag}: strategy view contains write controls: ${audit.controls.join(', ')}`)
  else if (audit.risky.length) fail(`${tag}: strategy view contains bind/enroll/send/write controls: ${audit.risky.join(' | ')}`)
  else if (audit.overviewButtons > 0) fail(`${tag}: overview contains ${audit.overviewButtons} button(s); it must be read-only`)
  else log(`${tag}: read-only destination has no write/bind/enroll/send controls${audit.filterControls.length ? ` (read-only filters: ${audit.filterControls.length})` : ''}`)
}

async function waitDiscussionsReady(page, tag, expectedCount = 4) {
  const ok = await page
    .waitForFunction(
      (count) => {
        if (!document.querySelector('[data-testid="strategy-discussions"]')) return false
        const entries = [...document.querySelectorAll('[data-testid="strategy-discussion-entry"]')]
        return entries.length === count && entries.every((entry) => entry.getAttribute('data-state') === 'ready')
      },
      expectedCount,
      { timeout: 10000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!ok) fail(`${tag}: discussions did not settle into ${expectedCount} ready entries`)
  return ok
}

async function waitReaderReady(page, tag) {
  const ok = await page
    .waitForFunction(
      () => {
        if (document.querySelector('[data-testid="strategy-topic-loading"]')) return false
        return !!(
          document.querySelector('[data-testid="strategy-topic-reader"]') ||
          document.querySelector('[data-testid="strategy-topic-unavailable"]') ||
          document.querySelector('[data-testid="strategy-topic-error"]')
        )
      },
      null,
      { timeout: 10000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!ok) fail(`${tag}: topic reader did not settle`)
  return ok
}

async function waitDecisionsReady(page, tag) {
  const ok = await page
    .waitForFunction(
      () => {
        if (document.querySelector('[data-testid="strategy-decisions-loading"]')) return false
        return !!(
          document.querySelector('[data-testid="strategy-decisions"]') ||
          document.querySelector('[data-testid="strategy-decisions-unavailable"]') ||
          document.querySelector('[data-testid="strategy-decisions-error"]')
        )
      },
      null,
      { timeout: 10000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!ok) fail(`${tag}: decisions view did not settle`)
  return ok
}

async function waitResearchReady(page, tag) {
  const ok = await page
    .waitForFunction(
      () => {
        if (document.querySelector('[data-testid="strategy-research-loading"]')) return false
        return !!(
          document.querySelector('[data-testid="strategy-research"]') ||
          document.querySelector('[data-testid="strategy-research-unavailable"]') ||
          document.querySelector('[data-testid="strategy-research-error"]')
        )
      },
      null,
      { timeout: 10000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!ok) fail(`${tag}: research view did not settle`)
  return ok
}

async function waitLinkedBeads(page, tag) {
  const ok = await page
    .waitForFunction(
      () => {
        const nodes = [...document.querySelectorAll('[data-testid="strategy-linked-bead"]')]
        return nodes.length > 0 && nodes.every((n) => n.getAttribute('data-state') !== 'loading')
      },
      null,
      { timeout: 10000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!ok) fail(`${tag}: linked decision record details did not settle`)
  return ok
}

const indexFacts = (page, kind = 'decision') =>
  page.evaluate((kind) => {
    const clean = (v) => (v || '').replace(/\s+/g, ' ').trim()
    const rootSel = kind === 'decision' ? '[data-testid="strategy-decisions"]' : '[data-testid="strategy-research"]'
    const entrySel = kind === 'decision' ? '[data-testid="strategy-decision-entry"]' : '[data-testid="strategy-research-entry"]'
    const root = document.querySelector(rootSel)
    const entries = [...(root?.querySelectorAll(entrySel) || [])].map((el) => {
      const q = (sel) => el.querySelector(sel)
      const t = (sel) => clean(q(sel)?.textContent)
      return {
        id: el.getAttribute('data-entry-id') || '',
        status: el.getAttribute('data-entry-status') || '',
        focused: el.getAttribute('data-focused') || '',
        text: clean(el.textContent),
        statusText: t('[data-testid="strategy-entry-status"]'),
        title: t('[data-testid="strategy-entry-title"]'),
        authority: t('[data-testid="strategy-entry-authority"]'),
        sourceHref: q('[data-testid="strategy-entry-source-link"]')?.getAttribute('href') || null,
        sourceText: t('[data-testid="strategy-entry-source-text"]'),
        version: t('[data-testid="strategy-entry-source-version"]'),
        reference: t('[data-testid="strategy-entry-source-reference"]'),
        decides: t('[data-testid="strategy-entry-decides"]'),
        proposes: t('[data-testid="strategy-entry-proposes"]'),
        evidence: [...el.querySelectorAll('[data-testid="strategy-entry-evidence-item"]')].map((n) => clean(n.textContent)),
        unknowns: [...el.querySelectorAll('[data-testid="strategy-entry-unknown-item"]')].map((n) => clean(n.textContent)),
        changeRule: t('[data-testid="strategy-entry-change-rule"]'),
        dispositions: [...el.querySelectorAll('[data-testid="strategy-domain-disposition"]')].map((n) => ({
          disposition: n.getAttribute('data-disposition') || '',
          text: clean(n.textContent),
        })),
        domains: [...el.querySelectorAll('[data-testid="strategy-domain-row"]')].map((n) => ({
          domain: n.getAttribute('data-domain') || '',
          disposition: n.getAttribute('data-disposition') || '',
          text: clean(n.textContent),
          owner: clean(n.querySelector('[data-testid="strategy-domain-owner-reference"]')?.textContent),
          evidence: clean(n.querySelector('[data-testid="strategy-domain-pinned-evidence"]')?.textContent),
          test: clean(n.querySelector('[data-testid="strategy-domain-test"]')?.textContent),
        })),
        linkedState: q('[data-testid="strategy-linked-bead"]')?.getAttribute('data-state') || '',
        linkedReference: q('[data-testid="strategy-linked-bead"]')?.getAttribute('data-reference') || '',
        linkedText: clean(q('[data-testid="strategy-linked-bead"]')?.textContent),
        referenceBead: t('[data-testid="strategy-entry-reference-bead"]'),
        invalidReference: !!q('[data-testid="strategy-entry-reference-invalid"]'),
      }
    })
    const unavailable = document.querySelector(
      kind === 'decision' ? '[data-testid="strategy-decisions-unavailable"]' : '[data-testid="strategy-research-unavailable"]',
    )
    const empty = document.querySelector(
      kind === 'decision' ? '[data-testid="strategy-decisions-empty"]' : '[data-testid="strategy-research-empty"]',
    )
    return {
      root: !!root,
      entries,
      empty: !!empty,
      emptyText: clean(empty?.textContent),
      unavailable: !!unavailable,
      unavailableReason: unavailable?.getAttribute('data-reason') || '',
      unavailableText: clean(unavailable?.textContent),
      partial: clean(
        document.querySelector(
          kind === 'decision' ? '[data-testid="strategy-decisions-partial"]' : '[data-testid="strategy-research-partial"]',
        )?.textContent,
      ),
      warnings: clean(document.querySelector('[data-testid="strategy-index-warnings"]')?.textContent),
      unknownEntries: [...document.querySelectorAll('[data-testid="strategy-unknown-status-entry"]')].map((n) =>
        clean(n.textContent),
      ),
      fullText: clean(root?.textContent),
      proposalNote: clean(document.querySelector('[data-testid="strategy-decisions-proposals-note"]')?.textContent),
      decisionsNote: clean(document.querySelector('[data-testid="strategy-research-decisions-note"]')?.textContent),
    }
  }, kind)

const sameIds = (actual, expected) =>
  actual.length === expected.length && expected.every((id) => actual.includes(id))

const discussionFacts = (page) =>
  page.evaluate(() => {
    const clean = (value) => (value || '').replace(/\s+/g, ' ').trim()
    return {
      count: clean(document.querySelector('[data-testid="strategy-discussion-count"]')?.textContent),
      entries: [...document.querySelectorAll('[data-testid="strategy-discussion-entry"]')].map((entry) => ({
        id: entry.getAttribute('data-topic-id'),
        state: entry.getAttribute('data-state'),
        homes: entry.getAttribute('data-homes') || '',
        modes: entry.getAttribute('data-modes') || '',
        openRequest: entry.getAttribute('data-open-request'),
        activity: entry.getAttribute('data-activity'),
        revision: entry.getAttribute('data-revision'),
        stateLabel: clean(entry.querySelector('[data-testid="strategy-discussion-state"]')?.textContent),
        checkpoint: clean(entry.querySelector('[data-testid="strategy-discussion-checkpoint"]')?.textContent),
        catchup: clean(entry.querySelector('[data-testid="strategy-discussion-catchup"]')?.textContent),
        text: clean(entry.textContent),
      })),
      filteredEmpty: !!document.querySelector('[data-testid="strategy-discussions-filtered-empty"]'),
    }
  })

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

    // Direct discussion topic route keeps the topic id, skips the overview fetch and opens the read-only topic reader.
    const overviewRequestsBeforeTopic = desktop.requests.overview
    await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha', 'routes-topic-url')
    {
      const ok = await waitPanelSection(page, 'discussions')
      await waitReaderReady(page, 'routes-topic-url')
      const facts = await tabFacts(page)
      const topicId = await page
        .locator('[data-testid="strategy-topic-reader"]')
        .getAttribute('data-topic-id')
        .catch(() => null)
      const title = (await page.locator('[data-testid="strategy-topic-title"]').innerText().catch(() => '')).trim()
      const header = (
        (await page.locator('[data-testid="strategy-topic-reader"] header p').first().innerText().catch(() => '')) || ''
      )
        .replace(/\s+/g, ' ')
        .trim()
      const placeholders = await page.locator('[data-testid="strategy-placeholder"]').count()
      if (!ok || facts.hash !== '#/strategy/discussions/fx-dest-topic-alpha')
        fail(`routes-topic-url: direct topic route lost its hash (${facts.hash})`)
      else if (topicId !== 'fx-dest-topic-alpha')
        fail(`routes-topic-url: topic reader did not keep topic id (${topicId})`)
      else if (
        !title.includes('Discussion topic for domain-alpha') ||
        !header.includes('fx-dest-alias-alpha') ||
        placeholders !== 0
      )
        fail(`routes-topic-url: topic reader title/alias/placeholder wrong (${title} / ${header}, placeholders=${placeholders})`)
      else if (desktop.requests.overview !== overviewRequestsBeforeTopic)
        fail(
          `routes-topic-url: direct topic load fetched overview (${overviewRequestsBeforeTopic}->${desktop.requests.overview})`,
        )
      else
        log('routes-topic-url: #/strategy/discussions/<topic-id> loads directly into the topic reader without fetching overview')

      await page.locator('[data-testid="strategy-topic-back"]').click()
      await waitPanelSection(page, 'discussions')
      const backReady = await waitDiscussionsReady(page, 'routes-topic-back')
      const backHash = await page.evaluate(() => location.hash)
      if (!backReady || backHash !== '#/strategy/discussions')
        fail(`routes-topic-back: returning to the list failed (${backHash})`)
      else if (desktop.requests.overview <= overviewRequestsBeforeTopic)
        fail(
          `routes-topic-back: returning to the list did not fetch overview (${overviewRequestsBeforeTopic}->${desktop.requests.overview})`,
        )
      else log('routes-topic-back: returning to the discussions list fetches the overview')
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
        await waitReaderReady(page, 'routes-linked-topic')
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

      const collaboratorFacts = await page.evaluate(() => {
        const clean = (value) => (value || '').replace(/\s+/g, ' ').trim()
        return {
          section: !!document.querySelector('[data-testid="strategy-collaborators"]'),
          cards: [...document.querySelectorAll('[data-testid="strategy-collaborator"]')].map((card) => ({
            role: card.getAttribute('data-role'),
            capability: card.getAttribute('data-capability'),
            available: card.getAttribute('data-available'),
            liveChat: card.getAttribute('data-live-chat'),
            state: card.getAttribute('data-state'),
            capabilityText: clean(card.querySelector('[data-testid="strategy-collaborator-capability"]')?.textContent),
            reason: clean(card.querySelector('[data-testid="strategy-collaborator-capability-reason"]')?.textContent),
            handoffLabel: clean(card.querySelector('[data-testid="strategy-collaborator-handoff-label"]')?.textContent),
            handoffText: clean(card.querySelector('[data-testid="strategy-collaborator-handoff-instructions"]')?.textContent),
            liveChatText: clean(card.querySelector('[data-testid="strategy-collaborator-live-chat"]')?.textContent),
            current: clean(card.querySelector('[data-testid="strategy-collaborator-current-conversation"]')?.textContent),
            history: [...card.querySelectorAll('[data-testid="strategy-collaborator-history-item"]')].map((el) => clean(el.textContent)),
            positions: [...card.querySelectorAll('[data-testid="strategy-collaborator-position"]')].map((el) => clean(el.textContent)),
            obligations: [...card.querySelectorAll('[data-testid="strategy-collaborator-obligation"]')].map((el) => clean(el.textContent)),
            buttons: card.querySelectorAll('button').length,
            anchors: card.querySelectorAll('a').length,
          })),
          buttons: document.querySelectorAll('[data-testid="strategy-collaborators"] button').length,
          anchors: document.querySelectorAll('[data-testid="strategy-collaborators"] a').length,
        }
      })
      const collabByRole = Object.fromEntries(collaboratorFacts.cards.map((card) => [card.role, card]))
      if (!collaboratorFacts.section || collaboratorFacts.cards.length !== 3)
        fail(`overview-populated: collaborator section missing or wrong count (${collaboratorFacts.cards.length})`)
      else if (
        collabByRole['role-alpha']?.capability !== 'board-only' ||
        collabByRole['role-beta']?.capability !== 'board-only' ||
        collabByRole['role-gamma']?.capability !== 'unavailable' ||
        collabByRole['role-gamma']?.available !== 'false' ||
        collaboratorFacts.cards.some((card) => card.liveChat !== 'false' || card.buttons > 0 || card.anchors > 0)
      )
        fail(`overview-populated: collaborator capability/live-chat/control facts wrong (${JSON.stringify(collaboratorFacts)})`)
      else if (
        !/native Desktop/i.test(collabByRole['role-alpha'].handoffLabel) ||
        !/Continue this strategy conversation/i.test(collabByRole['role-alpha'].handoffText) ||
        !/not hosted in Amaryl/i.test(collabByRole['role-alpha'].liveChatText) ||
        !/Desktop · profile-alpha · alias-alpha/.test(collabByRole['role-alpha'].current) ||
        collabByRole['role-alpha'].history.length !== 1 ||
        !collabByRole['role-alpha'].positions.some((item) => item.includes('Alpha collaborator position')) ||
        !collabByRole['role-alpha'].obligations.some((item) => item.includes('Beta still owes a reply')) ||
        !/Unavailable/i.test(collabByRole['role-gamma'].capabilityText) ||
        !/Capability unavailable/i.test(collabByRole['role-gamma'].handoffLabel) ||
        !/helper_failed/i.test(collabByRole['role-gamma'].reason)
      )
        fail(`overview-populated: collaborator handoff/history facts wrong (${JSON.stringify(collabByRole)})`)
      else if (collaboratorFacts.buttons !== 0 || collaboratorFacts.anchors !== 0)
        fail(`overview-populated: collaborators added ${collaboratorFacts.buttons} buttons/${collaboratorFacts.anchors} links`)
      else
        log(
          'overview-populated: collaborators show board-only/unavailable capability, native handoff, history and zero controls',
        )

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

  // ---- 4. Discussions list, search, filters and checkpoint catch-up ----
  {
    const { page } = desktop
    await setStrategyDest('populated', { topicMode: 'populated', delta: false })
    if (await openStrategy(page, '#/strategy/discussions', 'discussions-list')) {
      await waitPanelSection(page, 'discussions')
      const ready = await waitDiscussionsReady(page, 'discussions-list')
      if (ready) {
        let facts = await discussionFacts(page)
        const byId = Object.fromEntries(facts.entries.map((entry) => [entry.id, entry]))
        if (facts.entries.length !== 4)
          fail(`discussions-list: expected 4 entries, got ${facts.entries.length}`)
        else if (facts.entries.filter((entry) => entry.id === 'fx-dest-topic-shared').length !== 1)
          fail('discussions-list: shared topic was duplicated per linked home')
        else if (byId['fx-dest-topic-shared']?.homes !== 'fx-dest-home-alpha,fx-dest-home-beta')
          fail(`discussions-list: shared entry homes are ${byId['fx-dest-topic-shared']?.homes}`)
        else if (byId['fx-dest-topic-gamma']?.stateLabel !== 'Closed · not a decision')
          fail(`discussions-list: closed non-dispatch label is ${byId['fx-dest-topic-gamma']?.stateLabel}`)
        else if (
          !byId['fx-dest-topic-alpha']?.text.includes('Discussion topic for domain-alpha') ||
          !byId['fx-dest-topic-alpha']?.text.includes('fx-dest-alias-alpha')
        )
          fail(`discussions-list: alpha title/alias missing (${byId['fx-dest-topic-alpha']?.text})`)
        else
          log('discussions-list: four topics aggregate one entry per question under every linked home; closed non-dispatch stays not a decision')

        if (/\b(settled|decided)\b/i.test(byId['fx-dest-topic-gamma']?.text || ''))
          fail('discussions-list: closed non-dispatch entry claims settled/decided')
        else log('discussions-list: closed non-dispatch entry never claims settled or decided')

        if (
          byId['fx-dest-topic-alpha']?.modes !== 'first-pass,followup' ||
          byId['fx-dest-topic-alpha']?.openRequest !== 'true' ||
          byId['fx-dest-topic-alpha']?.revision !== '3'
        )
          fail(`discussions-list: alpha runtime facts wrong (${JSON.stringify(byId['fx-dest-topic-alpha'])})`)
        else log('discussions-list: modes, open request and revision render from runtime topic data')

        const search = page.locator('[data-testid="strategy-discussion-search"]')
        await search.fill('shared')
        await page.waitForTimeout(150)
        facts = await discussionFacts(page)
        if (facts.entries.length !== 1 || facts.entries[0].id !== 'fx-dest-topic-shared')
          fail(`discussions-search: title search returned ${facts.entries.map((entry) => entry.id).join(',')}`)
        else log('discussions-search: title search narrows to the shared topic')

        await search.fill('fx-dest-alias-alpha')
        await page.waitForTimeout(150)
        facts = await discussionFacts(page)
        if (facts.entries.length !== 1 || facts.entries[0].id !== 'fx-dest-topic-alpha')
          fail(`discussions-search: alias search returned ${facts.entries.map((entry) => entry.id).join(',')}`)
        else log('discussions-search: topic alias search narrows to domain alpha')

        await search.fill('no-such-discussion-token')
        await page.waitForTimeout(150)
        facts = await discussionFacts(page)
        if (!facts.filteredEmpty || facts.entries.length !== 0)
          fail('discussions-search: unmatched search did not show an honest filtered-empty state')
        else log('discussions-search: unmatched search shows an honest filtered-empty state')
        await search.fill('')
        await page.waitForTimeout(150)

        const domain = page.locator('[data-testid="strategy-discussion-filter-domain"]')
        await domain.selectOption('domain-beta')
        await page.waitForTimeout(150)
        facts = await discussionFacts(page)
        if (!sameIds(facts.entries.map((entry) => entry.id), ['fx-dest-topic-beta', 'fx-dest-topic-shared']))
          fail(`discussions-filter: domain-beta returned ${facts.entries.map((entry) => entry.id).join(',')}`)
        else log('discussions-filter: domain filter keeps topics linked under that home')
        await domain.selectOption('')
        await page.waitForTimeout(150)

        const role = page.locator('[data-testid="strategy-discussion-filter-role"]')
        await role.selectOption('role-beta')
        await page.waitForTimeout(150)
        facts = await discussionFacts(page)
        if (
          !sameIds(facts.entries.map((entry) => entry.id), [
            'fx-dest-topic-alpha',
            'fx-dest-topic-beta',
            'fx-dest-topic-shared',
          ])
        )
          fail(`discussions-filter: role-beta returned ${facts.entries.map((entry) => entry.id).join(',')}`)
        else log('discussions-filter: participant/role filter matches runtime participants')
        await role.selectOption('')
        await page.waitForTimeout(150)

        const mode = page.locator('[data-testid="strategy-discussion-filter-mode"]')
        await mode.selectOption('followup')
        await page.waitForTimeout(150)
        facts = await discussionFacts(page)
        if (!sameIds(facts.entries.map((entry) => entry.id), ['fx-dest-topic-alpha']))
          fail(`discussions-filter: followup mode returned ${facts.entries.map((entry) => entry.id).join(',')}`)
        else log('discussions-filter: mode filter distinguishes follow-up rounds')
        await mode.selectOption('')
        await page.waitForTimeout(150)

        const openRequest = page.locator('[data-testid="strategy-discussion-filter-open-request"]')
        await openRequest.selectOption('with')
        await page.waitForTimeout(150)
        facts = await discussionFacts(page)
        if (!sameIds(facts.entries.map((entry) => entry.id), ['fx-dest-topic-alpha', 'fx-dest-topic-beta']))
          fail(`discussions-filter: open request filter returned ${facts.entries.map((entry) => entry.id).join(',')}`)
        else log('discussions-filter: open-request filter separates open requests')
        await openRequest.selectOption('all')
        await page.waitForTimeout(150)

        const activity = page.locator('[data-testid="strategy-discussion-filter-activity"]')
        await activity.selectOption('idle')
        await page.waitForTimeout(150)
        facts = await discussionFacts(page)
        if (!facts.filteredEmpty || facts.entries.length !== 0)
          fail('discussions-filter: idle activity filter did not report no idle discussions honestly')
        else log('discussions-filter: idle activity filter reports no idle discussions honestly')
        await page.locator('[data-testid="strategy-discussion-clear-filters"]').click()
        await page.waitForTimeout(150)
        facts = await discussionFacts(page)
        if (facts.entries.length !== 4)
          fail(`discussions-filter: Clear filters restored ${facts.entries.length} entries, expected 4`)
        else log('discussions-filter: Clear filters restores all discussions')

        const alphaEntry = page.locator(
          '[data-testid="strategy-discussion-entry"][data-topic-id="fx-dest-topic-alpha"]',
        )
        const catchup = alphaEntry.locator('[data-testid="strategy-discussion-catchup"]')
        const catchupText = ((await catchup.innerText()) || '').trim()
        if (catchupText !== 'Catch up from revision 3')
          fail(`discussions-checkpoint: catch-up button reads "${catchupText}"`)
        else {
          await catchup.click()
          await waitPanelSection(page, 'discussions')
          await waitReaderReady(page, 'discussions-checkpoint')
          const hash = await page.evaluate(() => location.hash)
          const checkpoint = await page
            .locator('[data-testid="strategy-topic-checkpoint"]')
            .getAttribute('data-checkpoint')
            .catch(() => null)
          const checkpointText = (
            (await page.locator('[data-testid="strategy-topic-checkpoint"]').innerText().catch(() => '')) || ''
          )
            .replace(/\s+/g, ' ')
            .trim()
          const changesAttr = await page
            .locator('[data-testid="strategy-topic-checkpoint-changes"]')
            .getAttribute('data-has-changes')
            .catch(() => null)
          const changesText = (
            (await page.locator('[data-testid="strategy-topic-checkpoint-changes"]').innerText().catch(() => '')) || ''
          )
            .replace(/\s+/g, ' ')
            .trim()
          if (hash !== '#/strategy/discussions/fx-dest-topic-alpha')
            fail(`discussions-checkpoint: catch-up navigated to ${hash}`)
          else if (checkpoint !== '3' || !/Checkpoint revision 3/.test(checkpointText))
            fail(`discussions-checkpoint: checkpoint is ${checkpoint} / ${checkpointText}`)
          else if (changesAttr !== 'false' || !/No changes since checkpoint 3/.test(changesText))
            fail(`discussions-checkpoint: unexpected change block ${changesAttr} / ${changesText}`)
          else
            log('discussions-checkpoint: Catch up pins the revision in memory, opens the reader and reports no unseen changes')

          await page.locator('[data-testid="strategy-topic-back"]').click()
          await waitPanelSection(page, 'discussions')
          await waitDiscussionsReady(page, 'discussions-checkpoint-back')
          facts = await discussionFacts(page)
          const pinned = facts.entries.find((entry) => entry.id === 'fx-dest-topic-alpha')
          if (!pinned || !/Checkpoint pinned at revision 3/.test(pinned.checkpoint))
            fail(`discussions-checkpoint: returning to the list did not show pinned checkpoint (${pinned?.checkpoint})`)
          else log('discussions-checkpoint: returning to the list shows the pinned checkpoint')
          const cached = await page.evaluate(() => {
            const dump = JSON.stringify({ ...localStorage })
            return ['fx-dest-topic-alpha', 'checkpoint', 'Domain Alpha home'].filter((token) => dump.includes(token))
          })
          if (cached.length) fail(`discussions-checkpoint: checkpoint/live data cached in localStorage: ${cached.join(', ')}`)
          else log('discussions-checkpoint: checkpoint state stays in memory, not localStorage')
          await page
            .locator(
              '[data-testid="strategy-discussion-entry"][data-topic-id="fx-dest-topic-alpha"] [data-testid="strategy-discussion-clear-checkpoint"]',
            )
            .click()
          await page.waitForTimeout(150)
          facts = await discussionFacts(page)
          const cleared = facts.entries.find((entry) => entry.id === 'fx-dest-topic-alpha')
          if (!cleared || !/Latest revision 3/.test(cleared.checkpoint))
            fail(`discussions-checkpoint: Clear checkpoint did not restore latest revision (${cleared?.checkpoint})`)
          else log('discussions-checkpoint: Clear checkpoint restores the latest revision label')
        }
      }
      await assertReadOnly(page, 'discussions-list')
      await assertNoSensitiveText(page, 'discussions-list')
      await assertNoOverflow(page, 'discussions-list')
    }
  }
  desktop.report('discussions-list')

  // ---- 5. Topic reader direct URL, refresh delta, tabs, keyboard and honest states ----
  {
    const { page } = desktop
    await setStrategyDest('populated', { topicMode: 'populated', delta: false })
    if (await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha?since=3', 'reader-direct')) {
      await waitPanelSection(page, 'discussions')
      await waitReaderReady(page, 'reader-direct')
      const facts = await page.evaluate(() => {
        const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
        return {
          hash: window.location.hash,
          topicId: document.querySelector('[data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id'),
          title: clean('[data-testid="strategy-topic-title"]'),
          header: clean('[data-testid="strategy-topic-reader"] header p'),
          checkpoint: document.querySelector('[data-testid="strategy-topic-checkpoint"]')?.getAttribute('data-checkpoint'),
          checkpointText: clean('[data-testid="strategy-topic-checkpoint"]'),
          changesHas: document
            .querySelector('[data-testid="strategy-topic-checkpoint-changes"]')
            ?.getAttribute('data-has-changes'),
          changesText: clean('[data-testid="strategy-topic-checkpoint-changes"]'),
          synthesis: clean('[data-testid="strategy-topic-synthesis"]'),
        }
      })
      if (
        facts.hash !== '#/strategy/discussions/fx-dest-topic-alpha?since=3' ||
        facts.topicId !== 'fx-dest-topic-alpha'
      )
        fail(`reader-direct: direct topic URL lost its hash/topic (${facts.hash} / ${facts.topicId})`)
      else if (facts.title !== 'Discussion topic for domain-alpha' || !facts.header.includes('fx-dest-alias-alpha'))
        fail(`reader-direct: topic title/alias wrong (${facts.title} / ${facts.header})`)
      else if (facts.checkpoint !== '3' || !/Checkpoint revision 3/.test(facts.checkpointText))
        fail(`reader-direct: checkpoint is ${facts.checkpoint} / ${facts.checkpointText}`)
      else if (facts.changesHas !== 'false' || !/No changes since checkpoint 3/.test(facts.changesText))
        fail(`reader-direct: unexpected initial delta ${facts.changesHas} / ${facts.changesText}`)
      else if (!facts.synthesis.includes('Updated alpha synthesis'))
        fail(`reader-direct: synthesis missing (${facts.synthesis})`)
      else log('reader-direct: direct topic URL with ?since=3 keeps its hash, checkpoint and synthesis')

      await setStrategyDest('populated', { topicMode: 'populated', delta: true })
      await page.locator('[data-testid="strategy-topic-refresh"]').click()
      const deltaReady = await page
        .waitForFunction(
          () =>
            document
              .querySelector('[data-testid="strategy-topic-checkpoint-changes"]')
              ?.getAttribute('data-has-changes') === 'true',
          null,
          { timeout: 8000 },
        )
        .then(() => true)
        .catch(() => false)
      const delta = await page.evaluate(() => {
        const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
        return {
          header: clean('[data-testid="strategy-topic-reader"] header p'),
          changesText: clean('[data-testid="strategy-topic-checkpoint-changes"]'),
          forumChanges: clean('[data-testid="strategy-topic-forum-changes"]'),
          forumText: clean('[data-testid="strategy-topic-forum"]'),
          body: clean('[data-testid="strategy-view"]'),
        }
      })
      if (
        !deltaReady ||
        !delta.header.includes('revision 4') ||
        !/1 new contribution/i.test(delta.changesText) ||
        !delta.changesText.includes('Alpha follow-up after checkpoint') ||
        !delta.forumChanges.includes('Changes since checkpoint 3') ||
        !delta.forumText.includes('Alpha follow-up after checkpoint') ||
        !delta.forumText.includes('Late correction on rollback cost')
      )
        fail(`reader-refresh-delta: refresh delta missing revision 4 / new contribution (${JSON.stringify(delta)})`)
      else if (/\b(settled|decided|unanimous|consensus)\b/i.test(delta.body))
        fail('reader-refresh-delta: reader claims settled/decided/unanimous/consensus')
      else log('reader-refresh-delta: Refresh topic after fixture delta advances to revision 4 and reports the new contribution')

      await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha', 'reader-plain-refresh')
      await waitReaderReady(page, 'reader-plain-refresh')
      const plainBefore = await page.evaluate(() => ({
        checkpoint: document.querySelector('[data-testid="strategy-topic-checkpoint"]')?.getAttribute('data-checkpoint'),
        checkpointText: (document.querySelector('[data-testid="strategy-topic-checkpoint"]')?.textContent || '')
          .replace(/\s+/g, ' ')
          .trim(),
        changes: document.querySelectorAll('[data-testid="strategy-topic-checkpoint-changes"]').length,
      }))
      await page.locator('[data-testid="strategy-topic-refresh"]').click()
      await page.waitForTimeout(400)
      const plainAfter = await page.evaluate(() => ({
        header: (document.querySelector('[data-testid="strategy-topic-reader"] header p')?.textContent || '')
          .replace(/\s+/g, ' ')
          .trim(),
        changes: document.querySelectorAll('[data-testid="strategy-topic-checkpoint-changes"]').length,
        body: (document.querySelector('[data-testid="strategy-view"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
      }))
      if (
        plainBefore.checkpoint !== '' ||
        !/No checkpoint pinned/.test(plainBefore.checkpointText) ||
        plainBefore.changes !== 0 ||
        plainAfter.changes !== 0 ||
        !plainAfter.header.includes('revision 4') ||
        /Changed since checkpoint/.test(plainAfter.body)
      )
        fail(`reader-plain-refresh: plain refresh invented a delta (${JSON.stringify({ plainBefore, plainAfter })})`)
      else log('reader-plain-refresh: plain Refresh topic without a checkpoint shows the live topic without inventing a delta')

      await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha?since=3', 'reader-clear-url-checkpoint')
      await waitPanelSection(page, 'discussions')
      await waitReaderReady(page, 'reader-clear-url-checkpoint')
      const clearUrlButton = page.locator('[data-testid="strategy-topic-clear-checkpoint"]')
      if ((await clearUrlButton.count()) === 0) {
        fail('reader-clear-url-checkpoint: Clear checkpoint button missing for URL ?since checkpoint')
      } else {
        await clearUrlButton.click()
        const unpinned = await page
          .waitForFunction(
            () => {
              const el = document.querySelector('[data-testid="strategy-topic-checkpoint"]')
              return (
                !!el &&
                el.getAttribute('data-checkpoint') === '' &&
                /No checkpoint pinned/.test(el.textContent || '')
              )
            },
            null,
            { timeout: 5000 },
          )
          .then(() => true)
          .catch(() => false)
        const clearedUrl = await page.evaluate(() => {
          const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
          return {
            hash: window.location.hash,
            checkpoint: document
              .querySelector('[data-testid="strategy-topic-checkpoint"]')
              ?.getAttribute('data-checkpoint'),
            checkpointText: clean('[data-testid="strategy-topic-checkpoint"]'),
            changes: document.querySelectorAll('[data-testid="strategy-topic-checkpoint-changes"]').length,
            synthesis: clean('[data-testid="strategy-topic-synthesis"]'),
            reader: !!document.querySelector('[data-testid="strategy-topic-reader"]'),
          }
        })
        if (
          !unpinned ||
          clearedUrl.hash !== '#/strategy/discussions/fx-dest-topic-alpha' ||
          clearedUrl.checkpoint !== '' ||
          !/No checkpoint pinned/.test(clearedUrl.checkpointText) ||
          clearedUrl.changes !== 0 ||
          !clearedUrl.reader ||
          !clearedUrl.synthesis.includes('Updated alpha synthesis')
        )
          fail(`reader-clear-url-checkpoint: clearing a URL-provided checkpoint did not strip ?since and unpin (${JSON.stringify(clearedUrl)})`)
        else {
          log('reader-clear-url-checkpoint: Clear checkpoint strips ?since, unpins the checkpoint and keeps the live topic')
          await page.reload()
          await waitPanelSection(page, 'discussions')
          await waitReaderReady(page, 'reader-clear-url-reload')
          const reloaded = await page.evaluate(() => {
            const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
            return {
              hash: window.location.hash,
              checkpoint: document
                .querySelector('[data-testid="strategy-topic-checkpoint"]')
                ?.getAttribute('data-checkpoint'),
              checkpointText: clean('[data-testid="strategy-topic-checkpoint"]'),
            }
          })
          if (
            reloaded.hash !== '#/strategy/discussions/fx-dest-topic-alpha' ||
            reloaded.checkpoint !== '' ||
            !/No checkpoint pinned/.test(reloaded.checkpointText)
          )
            fail(`reader-clear-url-reload: reload did not stay cleared (${JSON.stringify(reloaded)})`)
          else log('reader-clear-url-reload: reload after Clear checkpoint stays cleared without ?since')
        }
      }

      await setStrategyDest('populated', { topicMode: 'populated', delta: false })
      await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha?since=2', 'reader-later-since')
      await waitPanelSection(page, 'discussions')
      await waitReaderReady(page, 'reader-later-since')
      {
        const laterSince = await page.evaluate(() => {
          const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
          return {
            hash: window.location.hash,
            checkpoint: document
              .querySelector('[data-testid="strategy-topic-checkpoint"]')
              ?.getAttribute('data-checkpoint'),
            changesHas: document
              .querySelector('[data-testid="strategy-topic-checkpoint-changes"]')
              ?.getAttribute('data-has-changes'),
            changesText: clean('[data-testid="strategy-topic-checkpoint-changes"]'),
          }
        })
        if (
          laterSince.hash !== '#/strategy/discussions/fx-dest-topic-alpha?since=2' ||
          laterSince.checkpoint !== '2' ||
          laterSince.changesHas !== 'true' ||
          !/2 new contribution/i.test(laterSince.changesText)
        )
          fail(`reader-later-since: later ?since=2 deep link did not pin checkpoint 2 (${JSON.stringify(laterSince)})`)
        else log('reader-later-since: a later ?since=2 deep link pins checkpoint 2 and reports unseen contributions')
      }

      // Back/Forward between topics clears the previous topic body and restores the target topic.
      await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha', 'reader-history-topics')
      await waitPanelSection(page, 'discussions')
      await waitReaderReady(page, 'reader-history-topics')
      {
        const readTopic = () =>
          page.evaluate(() => {
            const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
            return {
              title: clean('[data-testid="strategy-topic-title"]'),
              body: clean('[data-testid="strategy-reader-panel"]'),
              topic: document.querySelector('[data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id'),
              hash: window.location.hash,
            }
          })
        const alphaBefore = await readTopic()
        await page.evaluate(() => {
          history.pushState(null, '', '#/strategy/discussions/fx-dest-topic-beta')
          window.dispatchEvent(new PopStateEvent('popstate'))
        })
        const betaReady = await page
          .waitForFunction(
            () =>
              document.querySelector('[data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id') ===
                'fx-dest-topic-beta' &&
              (document.querySelector('[data-testid="strategy-topic-title"]')?.textContent || '').includes(
                'Discussion topic for domain-beta',
              ),
            null,
            { timeout: 8000 },
          )
          .then(() => true)
          .catch(() => false)
        const beta = await readTopic()
        await page.goBack()
        const backReady = await page
          .waitForFunction(
            () =>
              document.querySelector('[data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id') ===
                'fx-dest-topic-alpha' &&
              (document.querySelector('[data-testid="strategy-topic-title"]')?.textContent || '').includes(
                'Discussion topic for domain-alpha',
              ),
            null,
            { timeout: 8000 },
          )
          .then(() => true)
          .catch(() => false)
        const back = await readTopic()
        await page.goForward()
        const forwardReady = await page
          .waitForFunction(
            () =>
              document.querySelector('[data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id') ===
                'fx-dest-topic-beta' &&
              (document.querySelector('[data-testid="strategy-topic-title"]')?.textContent || '').includes(
                'Discussion topic for domain-beta',
              ),
            null,
            { timeout: 8000 },
          )
          .then(() => true)
          .catch(() => false)
        const forward = await readTopic()
        const betaMarker = 'Beta first take: independent position on the beta question.'
        const alphaMarker = 'Updated alpha synthesis'
        if (
          alphaBefore.topic !== 'fx-dest-topic-alpha' ||
          !alphaBefore.title.includes('Discussion topic for domain-alpha') ||
          !alphaBefore.body.includes(alphaMarker) ||
          alphaBefore.body.includes(betaMarker)
        )
          fail(`reader-history-topics: initial alpha reader wrong (${JSON.stringify(alphaBefore)})`)
        else if (
          !betaReady ||
          beta.topic !== 'fx-dest-topic-beta' ||
          beta.hash !== '#/strategy/discussions/fx-dest-topic-beta' ||
          !beta.title.includes('Discussion topic for domain-beta') ||
          !beta.body.includes(betaMarker) ||
          beta.body.includes(alphaMarker)
        )
          fail(`reader-history-topics: beta topic did not replace alpha body (${JSON.stringify(beta)})`)
        else if (
          !backReady ||
          back.topic !== 'fx-dest-topic-alpha' ||
          back.hash !== '#/strategy/discussions/fx-dest-topic-alpha' ||
          !back.body.includes(alphaMarker) ||
          back.body.includes(betaMarker)
        )
          fail(`reader-history-topics: Back to alpha kept stale body (${JSON.stringify(back)})`)
        else if (
          !forwardReady ||
          forward.topic !== 'fx-dest-topic-beta' ||
          forward.hash !== '#/strategy/discussions/fx-dest-topic-beta' ||
          !forward.body.includes(betaMarker) ||
          forward.body.includes(alphaMarker)
        )
          fail(`reader-history-topics: Forward to beta kept stale body (${JSON.stringify(forward)})`)
        else log('reader-history-topics: Back/Forward between topics clears the previous topic body and restores the target')
      }

      await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha', 'reader-summary')
      await waitReaderReady(page, 'reader-summary')
      const summary = await page.evaluate(() => {
        const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
        return {
          text: clean('[data-testid="strategy-view"]'),
          synthesis: clean('[data-testid="strategy-topic-synthesis"]'),
          agreement: clean('[data-testid="strategy-topic-agreement"]'),
          later: [...document.querySelectorAll('[data-testid="strategy-topic-later-item"]')].map((el) => ({
            key: el.getAttribute('data-capture-key'),
            take: el.getAttribute('data-take'),
            provenance: el.getAttribute('data-provenance'),
            text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
          })),
          questions: clean('[data-testid="strategy-topic-questions"]'),
        }
      })
      if (
        !summary.synthesis.includes('Updated alpha synthesis') ||
        !summary.text.includes('Beta informed follow-up after alpha relay') ||
        !summary.text.includes('First pass (independent)') ||
        !summary.text.includes('Follow-up (informed response)') ||
        !summary.text.includes('Guest contribution') ||
        !summary.text.includes('Relayed from role-alpha') ||
        !summary.text.includes('Objections, amendments and uncertainty') ||
        !summary.agreement.includes('actor-standalone') ||
        !summary.agreement.includes('Alpha standalone contribution attributed only by author actor-standalone.') ||
        !summary.questions.includes('Which alpha constraint matters most?') ||
        !summary.questions.includes('Should the rollback path be tested?') ||
        !summary.later.some((item) => item.take === 'followup' && item.provenance === 'relayed')
      )
        fail(`reader-summary: synthesis/provenance/dissent/questions missing (${JSON.stringify(summary)})`)
      else log('reader-summary: synthesis, distinct first pass vs informed follow-up, guest/relay provenance, dissent and questions render')
      if (/\b(settled|decided|unanimous|consensus)\b/i.test(summary.text))
        fail('reader-summary: summary claims settled/decided/unanimous/consensus')
      else log('reader-summary: summary never claims settled, decided, unanimous or consensus')

      const forum = await page.evaluate(() => {
        const clean = (value) => (value || '').replace(/\s+/g, ' ').trim()
        const section = document.querySelector('[data-testid="strategy-topic-forum"]')
        return {
          available: section?.getAttribute('data-available') || '',
          synthesis: clean(document.querySelector('[data-testid="strategy-topic-forum-synthesis"]')?.textContent),
          question: clean(document.querySelector('[data-testid="strategy-topic-forum-question"]')?.textContent),
          dissent: clean(document.querySelector('[data-testid="strategy-topic-forum-dissent"]')?.textContent),
          calls: clean(document.querySelector('[data-testid="strategy-topic-forum-evidence-calls"]')?.textContent),
          obligations: [...document.querySelectorAll('[data-testid="strategy-topic-forum-obligation"]')].map((el) =>
            clean(el.textContent),
          ),
          authority: [...document.querySelectorAll('[data-testid="strategy-topic-forum-authority-item"]')].map((el) => ({
            text: clean(el.textContent),
            href: el.querySelector('a')?.getAttribute('href') || '',
          })),
          roles: [...document.querySelectorAll('[data-testid="strategy-topic-forum-role"]')].map(
            (el) => el.getAttribute('data-role') || '',
          ),
          outcomes: [...document.querySelectorAll('[data-testid="strategy-topic-forum-outcome"]')].map((el) => clean(el.textContent)),
          cursor: clean(document.querySelector('[data-testid="strategy-topic-forum-cursor"]')?.textContent),
          readonly: clean(document.querySelector('[data-testid="strategy-topic-forum-readonly"]')?.textContent),
          buttons: section ? section.querySelectorAll('button').length : 0,
          anchors: [...(section?.querySelectorAll('a') || [])].map((a) => a.getAttribute('href') || ''),
          slice: section ? section.outerHTML : '',
        }
      })
      if (
        forum.available !== 'true' ||
        !forum.synthesis.includes('Updated alpha synthesis') ||
        !forum.question.includes('Should domain alpha roll out first?') ||
        !forum.dissent.includes('Object') ||
        !forum.calls.includes('Which alpha constraint matters most?') ||
        !forum.obligations.some((item) => item.includes('role-beta') && item.includes('still owes a reply')) ||
        !forum.authority.some(
          (item) => item.text.includes('Alpha rollout authority record') && item.href === 'https://example.com/decisions/XD-101',
        ) ||
        !forum.authority.some(
          (item) => item.text.includes('Alpha follow-up authority reference') && item.href === 'https://example.com/decisions/XD-102',
        ) ||
        forum.roles.length !== 2 ||
        new Set(forum.roles).size !== 2 ||
        !forum.roles.includes('role-alpha') ||
        !forum.roles.includes('role-beta') ||
        !forum.outcomes.some((item) => item.includes('Alpha rollout outcome')) ||
        !forum.cursor.includes('State hash: hash-fx-dest-topic-alpha') ||
        !/Read-only projection/.test(forum.readonly) ||
        forum.buttons !== 0 ||
        forum.anchors.some((href) => !/^https?:\/\//i.test(href)) ||
        /href="#\/strategy\//.test(forum.slice)
      )
        fail(`reader-summary: forum readback missing or unsafe (${JSON.stringify({ ...forum, slice: undefined })})`)
      else
        log(
          'reader-summary: forum readback shows synthesis, question, dissent, calls, obligations, authority refs, outcomes and safe links only',
        )

      await page.locator('[data-testid="strategy-reader-tab-discussion"]').click()
      await page.waitForTimeout(150)
      const discussionTab = await page.evaluate(() => {
        const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
        return {
          tab: document.querySelector('[data-testid="strategy-reader-panel"]')?.getAttribute('data-tab'),
          rounds: [...document.querySelectorAll('[data-testid="strategy-topic-round"]')].map((el) =>
            (el.textContent || '').replace(/\s+/g, ' ').trim(),
          ),
          text: clean('[data-testid="strategy-reader-panel"]'),
        }
      })
      if (
        discussionTab.tab !== 'discussion' ||
        discussionTab.rounds.length !== 2 ||
        !discussionTab.text.includes('Round markers are coordination receipts, not votes') ||
        !discussionTab.text.includes('actor-standalone') ||
        !discussionTab.rounds.some((round) => round.includes('followup') && round.includes('relayed') && round.includes('incomplete'))
      )
        fail(`reader-discussion: round markers/coordination receipts wrong (${JSON.stringify(discussionTab)})`)
      else log('reader-discussion: round markers stay coordination receipts (not votes) and keep relayed/incomplete modes distinct')

      await page.locator('[data-testid="strategy-reader-tab-evidence"]').click()
      await page.waitForTimeout(150)
      const evidenceTab = await page.evaluate(() => {
        const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
        return {
          tab: document.querySelector('[data-testid="strategy-reader-panel"]')?.getAttribute('data-tab'),
          evidence: clean('[data-testid="strategy-topic-evidence"]'),
          implications: clean('[data-testid="strategy-topic-implications"]'),
        }
      })
      if (
        evidenceTab.tab !== 'evidence' ||
        !evidenceTab.evidence.includes('Alpha evidence one') ||
        !evidenceTab.implications.includes('Rollback test is the next implication for domain alpha')
      )
        fail(`reader-evidence: evidence/implications missing (${JSON.stringify(evidenceTab)})`)
      else log('reader-evidence: evidence and implications render from the topic projection')

      await page.locator('[data-testid="strategy-reader-tab-decisions"]').click()
      await page.waitForTimeout(150)
      const decisionsTab = await page.evaluate(() => {
        const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
        return {
          tab: document.querySelector('[data-testid="strategy-reader-panel"]')?.getAttribute('data-tab'),
          decisions: [...document.querySelectorAll('[data-testid="strategy-topic-decision"]')].map((el) => ({
            status: el.getAttribute('data-status'),
            text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
          })),
          proposals: clean('[data-testid="strategy-topic-proposals"]'),
          text: clean('[data-testid="strategy-reader-panel"]'),
        }
      })
      if (
        decisionsTab.tab !== 'decisions' ||
        decisionsTab.decisions.length !== 1 ||
        decisionsTab.decisions[0].status !== 'accepted' ||
        !decisionsTab.decisions[0].text.includes('Decision — domain alpha rollout') ||
        !decisionsTab.proposals.includes('No proposals recorded.')
      )
        fail(`reader-decisions: accepted index decision missing (${JSON.stringify(decisionsTab)})`)
      else if (/\b(settled|decided)\b/i.test(decisionsTab.text.replace(/not a decision/gi, '')))
        fail(`reader-decisions: decisions tab claims settled/decided (${decisionsTab.text})`)
      else log('reader-decisions: accepted decisions index match renders without claiming settled/decided')

      await page.locator('[data-testid="strategy-reader-tab-history"]').click()
      await page.waitForTimeout(150)
      const historyTab = await page.evaluate(() => {
        const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
        return {
          tab: document.querySelector('[data-testid="strategy-reader-panel"]')?.getAttribute('data-tab'),
          text: clean('[data-testid="strategy-reader-panel"]'),
        }
      })
      if (
        historyTab.tab !== 'history' ||
        !historyTab.text.includes('Prior synthesis version') ||
        !historyTab.text.includes('Initial alpha synthesis from first takes.') ||
        !historyTab.text.includes('Preserved dissent and negative observations')
      )
        fail(`reader-history: prior versions/dissent missing (${JSON.stringify(historyTab)})`)
      else log('reader-history: prior synthesis versions and preserved dissent render')

      await page.locator('[data-testid="strategy-reader-tab-summary"]').focus()
      await page.keyboard.press('ArrowRight')
      await page.waitForTimeout(120)
      const afterRight = await page.evaluate(() => ({
        selected: [...document.querySelectorAll('[data-testid="strategy-reader-tabs"] [role="tab"]')]
          .filter((tab) => tab.getAttribute('aria-selected') === 'true')
          .map((tab) => tab.getAttribute('data-testid')),
        panel: document.querySelector('[data-testid="strategy-reader-panel"]')?.getAttribute('data-tab'),
      }))
      await page.keyboard.press('End')
      await page.waitForTimeout(120)
      const afterEnd = await page.evaluate(() => ({
        selected: [...document.querySelectorAll('[data-testid="strategy-reader-tabs"] [role="tab"]')]
          .filter((tab) => tab.getAttribute('aria-selected') === 'true')
          .map((tab) => tab.getAttribute('data-testid')),
        panel: document.querySelector('[data-testid="strategy-reader-panel"]')?.getAttribute('data-tab'),
      }))
      await page.keyboard.press('Home')
      await page.waitForTimeout(120)
      await page.keyboard.press('ArrowLeft')
      await page.waitForTimeout(120)
      const afterWrap = await page.evaluate(() => ({
        selected: [...document.querySelectorAll('[data-testid="strategy-reader-tabs"] [role="tab"]')]
          .filter((tab) => tab.getAttribute('aria-selected') === 'true')
          .map((tab) => tab.getAttribute('data-testid')),
        panel: document.querySelector('[data-testid="strategy-reader-panel"]')?.getAttribute('data-tab'),
      }))
      if (
        afterRight.selected.join() !== 'strategy-reader-tab-discussion' ||
        afterRight.panel !== 'discussion' ||
        afterEnd.selected.join() !== 'strategy-reader-tab-history' ||
        afterEnd.panel !== 'history' ||
        afterWrap.selected.join() !== 'strategy-reader-tab-history' ||
        afterWrap.panel !== 'history'
      )
        fail(`reader-keyboard: arrow/Home/End tab keyboard failed (${JSON.stringify({ afterRight, afterEnd, afterWrap })})`)
      else log('reader-keyboard: ArrowRight/End/Home/ArrowLeft move and activate reader tabs')

      await assertReadOnly(page, 'reader-summary')
      await assertNoSensitiveText(page, 'reader-summary')
      await assertNoOverflow(page, 'reader-summary')
    }

    await openStrategy(page, '#/strategy/discussions/fx-dest-topic-gamma', 'reader-closed')
    await waitPanelSection(page, 'discussions')
    await waitReaderReady(page, 'reader-closed')
    {
      const status = ((await page.locator('[data-testid="strategy-topic-status"]').innerText().catch(() => '')) || '').trim()
      const title = ((await page.locator('[data-testid="strategy-topic-title"]').innerText().catch(() => '')) || '').trim()
      const headerText = (
        (await page.locator('[data-testid="strategy-topic-reader"] header p').first().innerText().catch(() => '')) || ''
      )
        .replace(/\s+/g, ' ')
        .trim()
      const note = await page.locator('[data-testid="strategy-topic-closed-note"]').innerText().catch(() => '')
      const closedText = ((await page.locator('[data-testid="strategy-view"]').innerText().catch(() => '')) || '')
      await page.locator('[data-testid="strategy-reader-tab-decisions"]').click()
      await page.waitForTimeout(150)
      const closedDecisions = await page.evaluate(() => {
        const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
        return {
          decisions: document.querySelectorAll('[data-testid="strategy-topic-decision"]').length,
          text: clean('[data-testid="strategy-reader-panel"]'),
        }
      })
      if (status !== 'Closed · not a decision' || !/not a decision/i.test(note))
        fail(`reader-closed: closed non-dispatch status/note wrong (${status} / ${note})`)
      else if (title !== 'Discussion topic for domain-gamma' || !headerText.includes('fx-dest-alias-gamma'))
        fail(`reader-closed: closed topic title/alias wrong (${title} / ${headerText})`)
      else if (closedDecisions.decisions !== 0 || !closedDecisions.text.includes('No accepted decisions recorded for this topic.'))
        fail(`reader-closed: closed non-dispatch topic rendered accepted decisions (${JSON.stringify(closedDecisions)})`)
      else if (/\b(settled|decided)\b/i.test(closedText) || /\b(settled|decided)\b/i.test(closedDecisions.text.replace(/not a decision/gi, '')))
        fail('reader-closed: closed non-dispatch topic claims settled/decided')
      else log('reader-closed: ordinary closed non-dispatch topic renders as not a decision and never settled/decided')
      await assertNoSensitiveText(page, 'reader-closed')
    }

    await setStrategyDest('populated', { topicMode: 'nosynthesis', delta: false })
    await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha', 'reader-nosynthesis')
    await waitPanelSection(page, 'discussions')
    await waitReaderReady(page, 'reader-nosynthesis')
    {
      const noSynth = await page.locator('[data-testid="strategy-topic-no-synthesis"]').isVisible().catch(() => false)
      const synthCards = await page.locator('[data-testid="strategy-topic-synthesis"]').count()
      const text = ((await page.locator('[data-testid="strategy-view"]').innerText().catch(() => '')) || '')
      if (!noSynth || synthCards !== 0 || !/No synthesis yet\. Nothing is synthesized to fill the space\./.test(text))
        fail(`reader-nosynthesis: missing synthesis was invented (visible=${noSynth}, cards=${synthCards})`)
      else log('reader-nosynthesis: missing synthesis is shown honestly and never invented')
    }

    await setStrategyDest('populated', { topicMode: 'ambiguous', delta: false })
    await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha', 'reader-ambiguous')
    await waitPanelSection(page, 'discussions')
    await waitReaderReady(page, 'reader-ambiguous')
    {
      const note = await page.locator('[data-testid="strategy-topic-ambiguous-note"]').innerText().catch(() => '')
      if (!/never treated as agreement/i.test(note))
        fail(`reader-ambiguous: ambiguous/malformed note missing (${note})`)
      else log('reader-ambiguous: malformed entries are flagged as ambiguous and never treated as agreement')
    }

    await setStrategyDest('populated', { topicMode: 'unavailable', delta: false })
    await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha', 'reader-unavailable')
    await waitPanelSection(page, 'discussions')
    await waitReaderReady(page, 'reader-unavailable')
    {
      const unavailable = await page.locator('[data-testid="strategy-topic-unavailable"]').isVisible().catch(() => false)
      const text = ((await page.locator('[data-testid="strategy-topic-unavailable"]').innerText().catch(() => '')) || '')
      if (!unavailable || !/unavailable/i.test(text))
        fail(`reader-unavailable: unavailable topic state not honest (visible=${unavailable}, text=${text})`)
      else log('reader-unavailable: unavailable topic renders an honest unavailable state')
      await assertReadOnly(page, 'reader-unavailable')
    }
    await setStrategyDest('populated', { topicMode: 'populated', delta: false })
  }
  desktop.report('reader')

  // ---- 6. Compare participants within/across domains and desktop side-by-side layout ----
  {
    const { page } = desktop
    await setStrategyDest('populated', { topicMode: 'populated', delta: false })
    if (await openStrategy(page, '#/strategy/discussions', 'compare-desktop')) {
      await waitPanelSection(page, 'discussions')
      await waitDiscussionsReady(page, 'compare-desktop')
      const viewState = () =>
        page.evaluate(() => ({
          hash: window.location.hash,
          view: document.querySelector('[data-testid="strategy-discussions"]')?.getAttribute('data-view'),
        }))
      const initialView = await viewState()
      if (initialView.hash !== '#/strategy/discussions' || initialView.view !== 'list')
        fail(`discussions-view-hash: initial hash/view wrong (${JSON.stringify(initialView)})`)
      else log('discussions-view-hash: discussions list starts at #/strategy/discussions')
      await page.locator('[data-testid="strategy-discussions-view-compare"]').click()
      const compareHashReady = await page
        .waitForFunction(
          () =>
            location.hash === '#/strategy/discussions?view=compare' &&
            document.querySelector('[data-testid="strategy-discussions"]')?.getAttribute('data-view') === 'compare' &&
            !!document.querySelector('[data-testid="strategy-compare"]'),
          null,
          { timeout: 6000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!compareHashReady) fail(`discussions-view-hash: compare toggle did not update hash (${JSON.stringify(await viewState())})`)
      else log('discussions-view-hash: toggling Compare updates the URL hash to ?view=compare')
      await page.locator('[data-testid="strategy-discussions-view-list"]').click()
      const listHashReady = await page
        .waitForFunction(
          () =>
            location.hash === '#/strategy/discussions' &&
            document.querySelector('[data-testid="strategy-discussions"]')?.getAttribute('data-view') === 'list',
          null,
          { timeout: 6000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!listHashReady) fail(`discussions-view-hash: list toggle did not restore hash (${JSON.stringify(await viewState())})`)
      else log('discussions-view-hash: toggling Discussions list removes ?view')
      await page.locator('[data-testid="strategy-discussions-view-compare"]').click()
      await page
        .waitForFunction(
          () =>
            location.hash === '#/strategy/discussions?view=compare' &&
            document.querySelector('[data-testid="strategy-discussions"]')?.getAttribute('data-view') === 'compare',
          null,
          { timeout: 6000 },
        )
        .catch(() => {})
      await page.goBack()
      const backViewReady = await page
        .waitForFunction(
          () =>
            location.hash === '#/strategy/discussions' &&
            document.querySelector('[data-testid="strategy-discussions"]')?.getAttribute('data-view') === 'list',
          null,
          { timeout: 6000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!backViewReady) fail(`discussions-view-history: Back did not restore list view (${JSON.stringify(await viewState())})`)
      else log('discussions-view-history: browser Back returns from Compare to Discussions list')
      await page.goForward()
      const forwardViewReady = await page
        .waitForFunction(
          () =>
            location.hash === '#/strategy/discussions?view=compare' &&
            document.querySelector('[data-testid="strategy-discussions"]')?.getAttribute('data-view') === 'compare' &&
            !!document.querySelector('[data-testid="strategy-compare"]'),
          null,
          { timeout: 6000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!forwardViewReady) fail(`discussions-view-history: Forward did not restore Compare view (${JSON.stringify(await viewState())})`)
      else log('discussions-view-history: browser Forward returns to Compare view')
      const compareReady = await page
        .locator('[data-testid="strategy-compare"]')
        .waitFor({ state: 'visible', timeout: 6000 })
        .then(() => true)
        .catch(() => false)
      if (!compareReady) fail('compare-desktop: Compare participants did not render')
      else {
        const facts = await page.evaluate(() => {
          const clean = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
          return {
            view: document.querySelector('[data-testid="strategy-discussions"]')?.getAttribute('data-view'),
            scope: document.querySelector('[data-testid="strategy-compare"]')?.getAttribute('data-scope'),
            columns: [...document.querySelectorAll('[data-testid="strategy-compare-participant"]')].map((column) => ({
              topic: column.getAttribute('data-topic-id'),
              role: column.getAttribute('data-role'),
              missing: column.getAttribute('data-missing'),
              display: (column.querySelector('h3')?.textContent || '').trim(),
              topicTitle: (column.querySelector('[data-testid="strategy-compare-topic-link"]')?.textContent || '').trim(),
              takes: [...column.querySelectorAll('[data-testid="strategy-compare-take"]')].map((take) => ({
                take: take.getAttribute('data-take'),
                provenance: take.getAttribute('data-provenance'),
                position: take.getAttribute('data-position'),
              })),
            })),
            synthesis: [...document.querySelectorAll('[data-testid="strategy-compare-synthesis-topic"]')].map((item) => ({
              topic: item.getAttribute('data-topic-id'),
              changed: item.getAttribute('data-changed'),
              links: [...item.querySelectorAll('[data-testid="strategy-compare-synthesis-link"]')].map((link) =>
                link.getAttribute('href'),
              ),
              text: (item.textContent || '').replace(/\s+/g, ' ').trim(),
            })),
            disagreement: clean('[data-testid="strategy-compare-disagreement"]'),
            convergence: clean('[data-testid="strategy-compare-convergence"]'),
            missingList: clean('[data-testid="strategy-compare-missing-list"]'),
            text: clean('[data-testid="strategy-view"]'),
            boxes: [...document.querySelectorAll('[data-testid="strategy-compare-participant"]')]
              .slice(0, 2)
              .map((el) => {
                const r = el.getBoundingClientRect()
                return { x: r.x, y: r.y, w: r.width, h: r.height }
              }),
          }
        })
        const alphaBeta = facts.columns.find(
          (column) => column.topic === 'fx-dest-topic-alpha' && column.role === 'role-beta',
        )
        const betaDelta = facts.columns.find(
          (column) => column.topic === 'fx-dest-topic-beta' && column.role === 'role-delta',
        )
        const alphaStandalone = facts.columns.find(
          (column) => column.topic === 'fx-dest-topic-alpha' && column.role === 'actor-standalone',
        )
        const alphaSynth = facts.synthesis.find((item) => item.topic === 'fx-dest-topic-alpha')
        if (facts.view !== 'compare' || facts.scope !== 'across')
          fail(`compare-across: view/scope wrong (${facts.view} / ${facts.scope})`)
        else if (
          !alphaBeta ||
          alphaBeta.topicTitle !== 'Discussion topic for domain-alpha' ||
          alphaBeta.takes.length !== 2 ||
          !alphaBeta.takes.some((take) => take.take === 'first' && take.provenance === 'Guest contribution') ||
          !alphaBeta.takes.some((take) => take.take === 'followup' && take.provenance === 'Relayed from role-alpha')
        )
          fail(`compare-across: every take/provenance/title not kept (${JSON.stringify(alphaBeta)})`)
        else if (
          !alphaStandalone ||
          alphaStandalone.display !== 'actor-standalone' ||
          alphaStandalone.topicTitle !== 'Discussion topic for domain-alpha' ||
          alphaStandalone.takes.length !== 1 ||
          alphaStandalone.takes[0].take !== 'first' ||
          alphaStandalone.takes[0].position !== 'agree'
        )
          fail(`compare-across: actor-only attributed column missing (${JSON.stringify(alphaStandalone)})`)
        else if (
          !betaDelta ||
          betaDelta.topicTitle !== 'Discussion topic for domain-beta' ||
          betaDelta.missing !== 'true' ||
          !/Missing first take/.test(facts.missingList) ||
          !/Delta Lead \(role-delta\)/.test(facts.missingList)
        )
          fail(`compare-across: missing first take/title not explicit (${JSON.stringify({ betaDelta, missing: facts.missingList })})`)
        else if (!alphaSynth || !alphaSynth.text.includes('Discussion topic for domain-alpha'))
          fail(`compare-across: synthesis topic title missing (${JSON.stringify(alphaSynth)})`)
        else if (!/Object/.test(facts.disagreement) || !/Amend/.test(facts.disagreement) || !facts.convergence)
          fail(`compare-across: disagreement/convergence missing (${facts.disagreement} / ${facts.convergence})`)
        else if (
          !alphaSynth ||
          alphaSynth.changed !== 'true' ||
          alphaSynth.links[0] !== '#/strategy/discussions/fx-dest-topic-alpha' ||
          !/Synthesis changed across 2 versions/.test(alphaSynth.text)
        )
          fail(`compare-across: synthesis versions/link missing (${JSON.stringify(alphaSynth)})`)
        else
          log('compare-across: across-domain compare keeps every take/provenance, disagreement, convergence, missing first takes and synthesis version links')
        if (/\b(settled|unanimous|consensus)\b/i.test(facts.text))
          fail('compare-across: compare claims settled/unanimous/consensus')
        else log('compare-across: compare never claims settled, unanimous or consensus')
        if (facts.boxes.length < 2 || facts.boxes[1].x <= facts.boxes[0].x + 20)
          fail(`compare-desktop: first two participant columns are not side-by-side: ${JSON.stringify(facts.boxes)}`)
        else log('compare-desktop: participant columns sit side-by-side on desktop')

        await page.locator('[data-testid="strategy-compare-scope-within"]').click()
        await page.waitForTimeout(200)
        const within = await page.evaluate(() => ({
          scope: document.querySelector('[data-testid="strategy-compare"]')?.getAttribute('data-scope'),
          domain: document.querySelector('[data-testid="strategy-compare"]')?.getAttribute('data-domain'),
          domains: [...document.querySelectorAll('[data-testid="strategy-compare-domain"]')].map((button) =>
            button.getAttribute('data-domain'),
          ),
          columns: [...document.querySelectorAll('[data-testid="strategy-compare-participant"]')].map((column) => ({
            topic: column.getAttribute('data-topic-id'),
            role: column.getAttribute('data-role'),
            missing: column.getAttribute('data-missing'),
          })),
        }))
        if (
          within.scope !== 'within' ||
          within.domain !== 'domain-alpha' ||
          !within.columns.length ||
          within.columns.some(
            (column) => column.topic !== 'fx-dest-topic-alpha' && column.topic !== 'fx-dest-topic-shared',
          )
        )
          fail(`compare-within: Within a domain did not scope to domain-alpha (${JSON.stringify(within)})`)
        else log('compare-within: Within a domain scopes to one home domain')

        await page.locator('[data-testid="strategy-compare-domain"][data-domain="domain-beta"]').click()
        await page.waitForTimeout(200)
        const betaWithin = await page.evaluate(() => ({
          domain: document.querySelector('[data-testid="strategy-compare"]')?.getAttribute('data-domain'),
          columns: [...document.querySelectorAll('[data-testid="strategy-compare-participant"]')].map((column) => ({
            topic: column.getAttribute('data-topic-id'),
            role: column.getAttribute('data-role'),
            missing: column.getAttribute('data-missing'),
          })),
          missing: (document.querySelector('[data-testid="strategy-compare-missing-list"]')?.textContent || '')
            .replace(/\s+/g, ' ')
            .trim(),
        }))
        if (
          betaWithin.domain !== 'domain-beta' ||
          !betaWithin.columns.some(
            (column) =>
              column.topic === 'fx-dest-topic-beta' && column.role === 'role-delta' && column.missing === 'true',
          ) ||
          !betaWithin.columns.some((column) => column.topic === 'fx-dest-topic-shared') ||
          !/Missing first take/.test(betaWithin.missing)
        )
          fail(`compare-within: domain-beta switch/shared/missing wrong (${JSON.stringify(betaWithin)})`)
        else log('compare-within: domain switch includes shared topics and reports missing first takes')
      }
      await assertReadOnly(page, 'compare-desktop')
      await assertNoSensitiveText(page, 'compare-desktop')
      await assertNoOverflow(page, 'compare-desktop')
    }
  }
  desktop.report('compare-desktop')
  // ---- 7. Fixture modes stay honest ----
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
  // ---- 7b. Decisions and Research: fresh index, dispositions, unknowns, modes and Issues entry ----
  await setStrategyDest('populated', { topicMode: 'populated', delta: false, indexMode: 'populated' })
  {
    const { page } = desktop
    await openStrategy(page, '#/strategy/decisions?entry=XD-101', 'decisions-direct')
    if (await waitDecisionsReady(page, 'decisions-direct')) {
      await waitLinkedBeads(page, 'decisions-direct')
      const facts = await indexFacts(page, 'decision')
      const accepted = facts.entries.find((entry) => entry.id === 'XD-101')
      const superseded = facts.entries.find((entry) => entry.id === 'XD-103')
      if (facts.entries.length !== 2 || !accepted || !superseded)
        fail(`decisions-populated: expected accepted XD-101 and superseded XD-103, got ${JSON.stringify(facts.entries.map((e) => [e.id, e.status]))}`)
      else if (facts.entries.some((entry) => entry.status === 'proposal' || entry.id === 'XD-102'))
        fail('decisions-populated: proposal entry rendered as a decision')
      else if (facts.fullText.includes('Proposal — domain beta budget'))
        fail('decisions-populated: proposal title leaked into Decisions')
      else if (accepted.focused !== 'true')
        fail(`decisions-populated: ?entry=XD-101 focus was not marked (${accepted.focused})`)
      else if (!/binds only within its source text/i.test(accepted.authority))
        fail(`decisions-populated: authority phrase missing (${accepted.authority})`)
      else if (accepted.sourceHref !== 'https://example.com/decisions/XD-101')
        fail(`decisions-populated: source href reads ${accepted.sourceHref}`)
      else if (!/Pinned version: v2/.test(accepted.version) || !/fixture-ref-101/.test(accepted.reference))
        fail(`decisions-populated: source version/reference wrong (${accepted.version} / ${accepted.reference})`)
      else if (
        !/Accept the domain alpha rollout with a rollback test/.test(accepted.decides) ||
        accepted.evidence.length !== 2 ||
        !/Revisit when evidence changes/.test(accepted.changeRule)
      )
        fail(`decisions-populated: what-it-decides/evidence/rule wrong (${JSON.stringify({ decides: accepted.decides, evidence: accepted.evidence, rule: accepted.changeRule })}) `)
      else if (!accepted.unknowns.includes('Cost range unverified'))
        fail(`decisions-populated: unknowns not preserved (${JSON.stringify(accepted.unknowns)})`)
      else if (accepted.dispositions.map((d) => d.disposition).join(',') !== 'adopted,adapted,rejected,not applicable,unknown')
        fail(`decisions-populated: five dispositions missing (${JSON.stringify(accepted.dispositions)})`)
      else if (
        !accepted.domains.some(
          (row) =>
            row.domain === 'domain-alpha' &&
            /recorded durable pointer, not a live assignee/i.test(row.text) &&
            /fixture-ref-alpha/.test(row.owner) &&
            /rollback test/.test(row.test) &&
            /Alpha evidence one/.test(row.evidence),
        )
      )
        fail('decisions-populated: per-domain adoption row missing pinned evidence, owner reference or test')
      else if (accepted.referenceBead !== 'fx-rec-101' || accepted.linkedReference !== 'fx-rec-101')
        fail(
          `decisions-populated: trailing sentence punctuation in reference_bead was not stripped (${accepted.referenceBead} / ${accepted.linkedReference})`,
        )
      else if (
        accepted.linkedState !== 'ready' ||
        !/Linked record — domain alpha rollout decision/.test(accepted.linkedText)
      )
        fail(`decisions-populated: linked decision record not ready (${accepted.linkedState} / ${accepted.linkedText})`)
      else if (
        superseded.status !== 'superseded' ||
        !/Superseded decision record/.test(superseded.statusText) ||
        superseded.sourceHref !== null ||
        !/Archived decision record/.test(superseded.sourceText) ||
        !/archive\/XD-103\.md/.test(superseded.reference)
      )
        fail(`decisions-populated: superseded entry not distinguished or relative source linked (${JSON.stringify({ status: superseded.status, statusText: superseded.statusText, href: superseded.sourceHref, ref: superseded.reference })})`)
      else if (!/Proposal entries are listed in Research/i.test(facts.proposalNote))
        fail(`decisions-populated: proposal note missing (${facts.proposalNote})`)
      else if ((await page.locator('a[href="archive/XD-103.md"]').count()) !== 0)
        fail('decisions-populated: relative reference rendered as a link')
      else
        log(
          'decisions-populated: accepted and superseded entries render authority, source/version, evidence, rule, all five dispositions, unknowns and linked record',
        )
      await assertReadOnly(page, 'decisions-populated')
      await assertNoSensitiveText(page, 'decisions-populated')
      await assertNoOverflow(page, 'decisions-populated')

      // ?entry= focus follows history.pushState/popstate and back/forward.
      await page.evaluate(() => {
        history.pushState(null, '', '#/strategy/decisions?entry=XD-103')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      const focusShifted = await page
        .waitForFunction(
          () => {
            const focused = [...document.querySelectorAll('[data-testid="strategy-decision-entry"][data-focused="true"]')].map(
              (el) => el.getAttribute('data-entry-id'),
            )
            return focused.length === 1 && focused[0] === 'XD-103'
          },
          null,
          { timeout: 5000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!focusShifted) fail('decisions-popstate: ?entry= focus did not follow history.pushState/popstate')
      else {
        await page.goBack()
        const focusRestored = await page
          .waitForFunction(
            () => {
              const focused = [...document.querySelectorAll('[data-testid="strategy-decision-entry"][data-focused="true"]')].map(
                (el) => el.getAttribute('data-entry-id'),
              )
              return focused.length === 1 && focused[0] === 'XD-101'
            },
            null,
            { timeout: 5000 },
          )
          .then(() => true)
          .catch(() => false)
        if (!focusRestored) fail('decisions-popstate: ?entry= focus did not follow back/forward navigation')
        else log('decisions-popstate: ?entry= focus follows pushState/popstate and back/forward')
      }

      // Fresh read: switching the fixture and refreshing replaces data with no cached owners/status/gates.
      await setStrategyDest('populated', { indexMode: 'partial' })
      await page.locator('[data-testid="strategy-decisions-refresh"]').click()
      const partialReady = await page
        .waitForFunction(
          () => !!document.querySelector('[data-testid="strategy-decisions-partial"]'),
          null,
          { timeout: 10000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!partialReady) fail('decisions-refresh: refresh did not fetch the updated partial index')
      else {
        await waitLinkedBeads(page, 'decisions-refresh')
        const partial = await indexFacts(page, 'decision')
        const xd105 = partial.entries.find((entry) => entry.id === 'XD-105')
        const xd106 = partial.entries.find((entry) => entry.id === 'XD-106')
        const xd108 = partial.entries.find((entry) => entry.id === 'XD-108')
        const malformedEntry = partial.entries.find((entry) => !entry.id)
        if (!/Partial index: 2 malformed entries/.test(partial.partial))
          fail(`decisions-refresh: partial warning reads "${partial.partial}"`)
        else if (!xd105 || !xd106 || !xd108 || !malformedEntry)
          fail(`decisions-refresh: partial entries missing (${JSON.stringify(partial.entries.map((e) => e.id))})`)
        else if (xd105.linkedState !== 'unavailable' || !/unavailable/i.test(xd105.linkedText))
          fail(`decisions-refresh: inaccessible linked record not shown unavailable (${xd105.linkedState} / ${xd105.linkedText})`)
        else if (!/No per-domain adoption rows recorded/.test(xd105.text))
          fail('decisions-refresh: missing per-domain rows not stated honestly')
        else if (xd106.sourceHref !== null || !/Relative record/.test(xd106.sourceText) || !/docs\/relative-106\.md/.test(xd106.reference))
          fail(`decisions-refresh: relative source not kept as plain text (${JSON.stringify({ href: xd106.sourceHref, text: xd106.sourceText, ref: xd106.reference })})`)
        else if ((await page.locator('a[href="docs/relative-106.md"]').count()) !== 0)
          fail('decisions-refresh: relative source rendered as a link')
        else if (xd106.invalidReference !== true || xd108.invalidReference !== true)
          fail(
            `decisions-refresh: dot-dot or trailing-dot reference not rejected as invalid (${JSON.stringify({ xd106: xd106.invalidReference, xd108: xd108.invalidReference })})`,
          )
        else if (!partial.unknownEntries.some((text) => /XD-107/.test(text)) || !/XD-105: missing domains/.test(partial.warnings))
          fail(`decisions-refresh: unknown status or warnings not preserved (${JSON.stringify({ unknown: partial.unknownEntries, warnings: partial.warnings })})`)
        else if (malformedEntry.status !== 'accepted' || !/Partial entry/.test(malformedEntry.text))
          fail('decisions-refresh: malformed entry was not kept with a partial warning')
        else log('decisions-refresh: fresh read picks up partial index, all five dispositions, unknowns, unavailable linked record and plain relative source')
        await assertReadOnly(page, 'decisions-refresh')
        await assertNoOverflow(page, 'decisions-refresh')
      }
    }

    // Research: proposals only, explicitly not an ADR and authorizes nothing.
    await setStrategyDest('populated', { indexMode: 'populated' })
    await page.locator('[data-testid="strategy-tab-research"]').click()
    await waitPanelSection(page, 'research')
    if (await waitResearchReady(page, 'research-populated')) {
      await waitLinkedBeads(page, 'research-populated')
      const facts = await indexFacts(page, 'research')
      const proposal = facts.entries.find((entry) => entry.id === 'XD-102')
      if (facts.entries.length !== 1 || !proposal)
        fail(`research-populated: expected only proposal XD-102, got ${JSON.stringify(facts.entries.map((e) => [e.id, e.status]))}`)
      else if (proposal.status !== 'proposal' || proposal.title !== 'Proposal — domain beta budget')
        fail(`research-populated: proposal status/title wrong (${proposal.status} / ${proposal.title})`)
      else if (!/not an ADR/i.test(proposal.text) || !/authorizes nothing/i.test(proposal.text))
        fail('research-populated: proposal does not state not an ADR / authorizes nothing')
      else if (!/Propose the domain beta budget line/.test(proposal.proposes))
        fail(`research-populated: what-it-proposes missing (${proposal.proposes})`)
      else if (!proposal.unknowns.includes('Budget line ownership unresolved') || !proposal.unknowns.includes('Timeline unknown'))
        fail(`research-populated: unknowns not preserved (${JSON.stringify(proposal.unknowns)})`)
      else if (!/Moves to a decision only after review/.test(proposal.changeRule))
        fail(`research-populated: status-change rule missing (${proposal.changeRule})`)
      else if (proposal.sourceHref !== 'https://example.com/decisions/XD-102' || !/Pinned version: v1/.test(proposal.version))
        fail(`research-populated: source/version wrong (${proposal.sourceHref} / ${proposal.version})`)
      else if (
        proposal.dispositions.map((d) => d.disposition).join(',') !== 'not applicable,adapted'
      )
        fail(`research-populated: per-domain rows wrong (${JSON.stringify(proposal.dispositions)})`)
      else if (proposal.referenceBead !== 'fx-rec-102' || proposal.linkedState !== 'ready' || !/Linked record — domain beta budget proposal/.test(proposal.linkedText))
        fail(`research-populated: reference record missing or unavailable (${JSON.stringify({ ref: proposal.referenceBead, state: proposal.linkedState })})`)
      else if (facts.fullText.includes('Decision — domain alpha rollout') || facts.fullText.includes('Decision — domain gamma old rollout'))
        fail('research-populated: accepted or superseded decision rendered in Research')
      else if (!/Accepted and superseded entries are listed in Decisions/.test(facts.decisionsNote))
        fail(`research-populated: decisions note missing (${facts.decisionsNote})`)
      else log('research-populated: proposal renders not-an-ADR/authorizes-nothing, evidence, unknowns, rule, per-domain rows and reference record')
      await assertReadOnly(page, 'research-populated')
      await assertNoSensitiveText(page, 'research-populated')
      await assertNoOverflow(page, 'research-populated')

      // Keyboard tabs + direct URL/back/forward/refresh between Decisions and Research.
      await page.locator('[data-testid="strategy-tab-decisions"]').focus()
      await page.keyboard.press('ArrowRight')
      await sleep(120)
      if (!(await waitPanelSection(page, 'research')))
        fail('decisions-keyboard: ArrowRight did not activate Research')
      else if ((await tabFacts(page)).hash !== '#/strategy/research')
        fail(`decisions-keyboard: ArrowRight hash is ${(await tabFacts(page)).hash}`)
      else log('decisions-keyboard: ArrowRight moves from Decisions to Research and updates the URL')
      await page.keyboard.press('ArrowLeft')
      await sleep(120)
      if (!(await waitPanelSection(page, 'decisions')) || (await tabFacts(page)).hash !== '#/strategy/decisions')
        fail('decisions-keyboard: ArrowLeft did not return to Decisions')
      else log('decisions-keyboard: ArrowLeft returns to Decisions at #/strategy/decisions')
      await waitDecisionsReady(page, 'decisions-keyboard')
      await page.goBack()
      await waitPanelSection(page, 'research')
      await waitResearchReady(page, 'research-back')
      if ((await tabFacts(page)).hash !== '#/strategy/research') fail('research-back: Back did not return to Research')
      else log('research-back: browser Back returns to Research')
      await page.goForward()
      await waitPanelSection(page, 'decisions')
      await waitDecisionsReady(page, 'decisions-forward')
      if ((await tabFacts(page)).hash !== '#/strategy/decisions') fail('decisions-forward: Forward did not return to Decisions')
      else log('decisions-forward: browser Forward returns to Decisions')
      await page.reload()
      await waitDecisionsReady(page, 'decisions-reload')
      if ((await tabFacts(page)).hash !== '#/strategy/decisions' || !(await page.locator('[data-testid="strategy-decisions"]').isVisible().catch(() => false)))
        fail('decisions-reload: refresh did not preserve the Decisions route')
      else log('decisions-reload: refresh preserves the Decisions destination')
    }

    // Empty, malformed and unavailable index states recover safely; refresh re-reads the index.
    for (const indexMode of ['empty', 'malformed', 'unavailable', 'unconfigured']) {
      await setStrategyDest('populated', { indexMode })
      await openStrategy(page, '#/strategy/decisions', `index-${indexMode}`)
      if (!(await waitDecisionsReady(page, `index-${indexMode}`))) continue
      const facts = await indexFacts(page, 'decision')
      if (indexMode === 'empty') {
        if (!facts.empty || facts.entries.length !== 0 || !/No accepted decisions recorded/.test(facts.emptyText))
          fail(`index-empty: decisions empty state not honest (${JSON.stringify({ empty: facts.empty, entries: facts.entries.length })}) `)
        else log('index-empty: Decisions shows an honest empty state with no fabricated entries')
      } else {
        const expectedReason =
          indexMode === 'malformed' ? 'index_malformed' : indexMode === 'unavailable' ? 'index_unavailable' : 'index_unconfigured'
        if (!facts.unavailable || facts.entries.length !== 0 || facts.unavailableReason !== expectedReason)
          fail(`index-${indexMode}: decisions unavailable state wrong (${JSON.stringify({ unavailable: facts.unavailable, reason: facts.unavailableReason })}) `)
        else if (!/unavailable|not configured|could not be parsed/i.test(facts.unavailableText))
          fail(`index-${indexMode}: decisions unavailable copy missing (${facts.unavailableText})`)
        else log(`index-${indexMode}: Decisions shows unavailable (${expectedReason}) with no fabricated entries`)
      }
      await assertReadOnly(page, `index-${indexMode}`)
      await assertNoOverflow(page, `index-${indexMode}`)
      await page.locator('[data-testid="strategy-tab-research"]').click()
      await waitPanelSection(page, 'research')
      await waitResearchReady(page, `index-${indexMode}-research`)
      const researchFacts = await indexFacts(page, 'research')
      if (indexMode === 'empty') {
        if (!researchFacts.empty || researchFacts.entries.length !== 0 || !/No proposals recorded/.test(researchFacts.emptyText))
          fail(`index-empty: research empty state not honest (${JSON.stringify({ empty: researchFacts.empty, entries: researchFacts.entries.length })}) `)
        else log('index-empty: Research shows an honest empty state with no fabricated proposals')
      } else {
        const expectedReason =
          indexMode === 'malformed' ? 'index_malformed' : indexMode === 'unavailable' ? 'index_unavailable' : 'index_unconfigured'
        if (!researchFacts.unavailable || researchFacts.entries.length !== 0 || researchFacts.unavailableReason !== expectedReason)
          fail(`index-${indexMode}: research unavailable state wrong (${JSON.stringify({ unavailable: researchFacts.unavailable, reason: researchFacts.unavailableReason })}) `)
        else log(`index-${indexMode}: Research shows unavailable (${expectedReason}) with no fabricated proposals`)
      }
      await assertReadOnly(page, `index-${indexMode}-research`)
      await assertNoOverflow(page, `index-${indexMode}-research`)
      if (indexMode === 'unavailable') {
        await setStrategyDest('populated', { indexMode: 'populated' })
        await page.locator('[data-testid="strategy-research-refresh"]').click()
        const recoveredReady = await page
          .waitForFunction(
            () =>
              !document.querySelector('[data-testid="strategy-research-loading"]') &&
              document.querySelectorAll('[data-testid="strategy-research-entry"]').length === 1,
            null,
            { timeout: 10000 },
          )
          .then(() => true)
          .catch(() => false)
        if (!recoveredReady) fail('index-unavailable-recover: refreshed Research did not show the proposal entry')
        const recovered = await indexFacts(page, 'research')
        if (recovered.entries.length !== 1 || recovered.entries[0].id !== 'XD-102')
          fail(`index-unavailable-recover: refresh did not recover the proposal list (${JSON.stringify(recovered.entries.map((e) => e.id))})`)
        else log('index-unavailable-recover: refresh re-reads the index and recovers safely')
      }
    }

    // Issues strategy entry points open the same Strategy destination/reader with direct links.
    await setStrategyDest('populated', { indexMode: 'populated' })
    await fetch(`${BASE}/__fixture/strategy?mode=default`, { method: 'POST' })
    await page.goto(`${BASE}/?e2e=${++loads}#/issues?filter=all`)
    const issuesReady = await page
      .locator('[data-testid="strategy-homes"]')
      .waitFor({ state: 'visible', timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    if (!issuesReady) fail('issues-entry: strategy homes did not render in Issues')
    else {
      await page
        .waitForFunction(
          () => document.querySelectorAll('[data-testid="strategy-links-loading"]').length === 0,
          null,
          { timeout: 15000 },
        )
        .catch(() => {})
      const hrefs = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="strategy-homes"]')
        const href = (sel) => root?.querySelector(sel)?.getAttribute('href') || ''
        return {
          topic: href('[data-testid="strategy-topic-strategy-link"][data-topic-id="fx-strategy-topic-alpha-open"]'),
          home: href('[data-testid="strategy-home-strategy-link"]'),
          decision: href('[data-testid="strategy-linked-decision-strategy-link"]'),
        }
      })
      if (hrefs.topic !== '#/strategy/discussions/fx-strategy-topic-alpha-open')
        fail(`issues-entry: topic direct link reads ${hrefs.topic}`)
      else if (hrefs.home !== '#/strategy' || hrefs.decision !== '#/strategy/decisions')
        fail(`issues-entry: home/decision direct links read ${JSON.stringify(hrefs)}`)
      else log('issues-entry: Issues entries expose direct links to the Strategy destination')

      await page.locator('[data-testid="strategy-topic-strategy-link"][data-topic-id="fx-strategy-topic-alpha-open"]').first().click()
      const landed = await page
        .waitForFunction(
          () =>
            window.location.hash === '#/strategy/discussions/fx-strategy-topic-alpha-open' &&
            !!document.querySelector('[data-testid="strategy-view"]'),
          null,
          { timeout: 10000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!landed) fail(`issues-entry: topic link did not open the Strategy reader (${await page.evaluate(() => location.hash)})`)
      else {
        await waitPanelSection(page, 'discussions')
        await waitReaderReady(page, 'issues-entry')
        const reader = await page.evaluate(() => ({
          topicId: document.querySelector('[data-testid="strategy-topic-reader"]')?.getAttribute('data-topic-id') || '',
          title: (document.querySelector('[data-testid="strategy-topic-title"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
          placeholders: document.querySelectorAll('[data-testid="strategy-placeholder"]').length,
          text: (document.querySelector('[data-testid="strategy-topic-reader"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
        }))
        if (reader.topicId !== 'fx-strategy-topic-alpha-open' || reader.placeholders !== 0 || !/domain-alpha/i.test(reader.title))
          fail(`issues-entry: same reader did not open the topic (${JSON.stringify(reader)})`)
        else if (!/synthesis/i.test(reader.text) || !/evidence/i.test(reader.text))
          fail('issues-entry: Strategy reader did not render the topic content')
        else log('issues-entry: Issues topic entry opens the same Strategy reader with topic content')
        await assertReadOnly(page, 'issues-entry')
        await assertNoSensitiveText(page, 'issues-entry')
        await assertNoOverflow(page, 'issues-entry')

        await page.reload()
        await waitPanelSection(page, 'discussions')
        await waitReaderReady(page, 'issues-entry-reload')
        if ((await page.evaluate(() => location.hash)) !== '#/strategy/discussions/fx-strategy-topic-alpha-open')
          fail('issues-entry: refresh lost the reader route')
        else log('issues-entry: refresh preserves the Strategy reader route')
        await page.goBack()
        await page.locator('[data-testid="strategy-homes"]').waitFor({ state: 'visible', timeout: 15000 })
        if (!(await page.evaluate(() => location.hash)).startsWith('#/issues'))
          fail('issues-entry: Back did not return to Issues')
        else log('issues-entry: Back returns to Issues')
        await page.goForward()
        await waitPanelSection(page, 'discussions')
        await waitReaderReady(page, 'issues-entry-forward')
        if ((await page.evaluate(() => location.hash)) !== '#/strategy/discussions/fx-strategy-topic-alpha-open')
          fail('issues-entry: Forward did not return to the reader')
        else log('issues-entry: Forward returns to the same Strategy reader')

        await page.goBack()
        await page.locator('[data-testid="strategy-homes"]').waitFor({ state: 'visible', timeout: 15000 })
        await page
          .waitForFunction(() => document.querySelectorAll('[data-testid="strategy-links-loading"]').length === 0, null, { timeout: 15000 })
          .catch(() => {})
        const decisionLink = page.locator('[data-testid="strategy-linked-decision-strategy-link"]').first()
        if ((await decisionLink.count()) === 0) fail('issues-entry: no decision direct link in Issues')
        else {
          await decisionLink.click()
          const decisionsLanded = await page
            .waitForFunction(
              () => window.location.hash === '#/strategy/decisions' && !!document.querySelector('[data-testid="strategy-view"]'),
              null,
              { timeout: 10000 },
            )
            .then(() => true)
            .catch(() => false)
          if (!decisionsLanded) fail('issues-entry: decision direct link did not open Decisions')
          else {
            await waitDecisionsReady(page, 'issues-entry-decisions')
            await assertReadOnly(page, 'issues-entry-decisions')
            log('issues-entry: Issues decision entry opens the Strategy Decisions destination')
          }
          await page.goBack()
          await page.locator('[data-testid="strategy-homes"]').waitFor({ state: 'visible', timeout: 15000 })
        }
      }
    }
    await fetch(`${BASE}/__fixture/strategy?off=1`, { method: 'POST' })
  }
  desktop.report('modes')
  await desktop.ctx.close()
  desktop = null

  // ---- 8. Phone: five-tab TabBar, stacked discussions/compare and reader ----
  await setStrategyDest('populated', { topicMode: 'populated', delta: false })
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
      await waitDiscussionsReady(page, 'phone-discussions')
      {
        const filterBoxes = await page
          .locator('[data-testid="strategy-discussions"] [data-readonly-filter="true"]')
          .evaluateAll((els) =>
            els.map((el) => {
              const r = el.getBoundingClientRect()
              return { tag: el.tagName.toLowerCase(), x: r.x, w: r.width, h: r.height }
            }),
          )
        if (filterBoxes.length < 6 || filterBoxes.some((b) => b.x < -1 || b.x + b.w > 391 || b.h < 24))
          fail(`phone-discussions: filters do not fit the 390px viewport: ${JSON.stringify(filterBoxes)}`)
        else log('phone-discussions: search and filters stack and fit the 390px viewport')
        await assertNoOverflow(page, 'phone-discussions')

        await page.locator('[data-testid="strategy-discussions-view-compare"]').click()
        const compareReady = await page
          .locator('[data-testid="strategy-compare"]')
          .waitFor({ state: 'visible', timeout: 6000 })
          .then(() => true)
          .catch(() => false)
        if (!compareReady) fail('phone-compare: Compare participants did not render on the phone')
        else {
          const compare = await page.evaluate(() => ({
            scope: document.querySelector('[data-testid="strategy-compare"]')?.getAttribute('data-scope'),
            boxes: [...document.querySelectorAll('[data-testid="strategy-compare-participant"]')]
              .slice(0, 2)
              .map((el) => {
                const r = el.getBoundingClientRect()
                return { x: r.x, y: r.y, w: r.width, h: r.height }
              }),
          }))
          if (
            compare.scope !== 'across' ||
            compare.boxes.length < 2 ||
            compare.boxes[1].y <= compare.boxes[0].y + 20 ||
            compare.boxes.some((b) => b.x < -1 || b.x + b.w > 391)
          )
            fail(`phone-compare: participant columns are not stacked within 390px: ${JSON.stringify(compare)}`)
          else log('phone-compare: participant columns stack vertically within the 390px viewport')
          await assertNoOverflow(page, 'phone-compare')
          await assertReadOnly(page, 'phone-compare')
        }

        await openStrategy(page, '#/strategy/discussions/fx-dest-topic-alpha', 'phone-reader')
        await waitPanelSection(page, 'discussions')
        await waitReaderReady(page, 'phone-reader')
        const readerTabs = await page.locator('[data-testid="strategy-reader-tabs"] [role="tab"]').evaluateAll((els) =>
          els.map((el) => {
            const r = el.getBoundingClientRect()
            return { w: r.width, h: r.height }
          }),
        )
        if (readerTabs.length !== 5 || readerTabs.some((b) => b.h < 32 || b.w < 48))
          fail(`phone-reader: reader tabs are not touch-sized on the phone: ${JSON.stringify(readerTabs)}`)
        else log('phone-reader: five reader tabs are touch-sized on the phone')
        await assertNoOverflow(page, 'phone-reader')
        await assertReadOnly(page, 'phone-reader')
        await assertNoSensitiveText(page, 'phone-reader')

        await openStrategy(page, '#/strategy/discussions', 'phone-return')
        await waitPanelSection(page, 'discussions')
        await waitDiscussionsReady(page, 'phone-return')
      }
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

      // Decisions and Research on the 390x844 phone: stacked layout, keyboard tabs, read-only.
      await setStrategyDest('populated', { indexMode: 'populated' })
      await openStrategy(page, '#/strategy/decisions', 'phone-decisions')
      await waitPanelSection(page, 'decisions')
      if (await waitDecisionsReady(page, 'phone-decisions')) {
        await waitLinkedBeads(page, 'phone-decisions')
        const stacked = await page.evaluate(() => {
          const entries = [...document.querySelectorAll('[data-testid="strategy-decision-entry"]')].map((el) => {
            const r = el.getBoundingClientRect()
            return { x: r.x, y: r.y, w: r.width }
          })
          const rows = [...document.querySelectorAll('[data-testid="strategy-decision-entry"] [data-testid="strategy-domain-row"]')].map(
            (el) => {
              const r = el.getBoundingClientRect()
              return { x: r.x, y: r.y, w: r.width }
            },
          )
          return { entries, rows }
        })
        if (stacked.entries.length !== 2 || stacked.entries.some((b) => b.x < -1 || b.x + b.w > 391))
          fail(`phone-decisions: decision entries do not fit the 390px viewport (${JSON.stringify(stacked.entries)})`)
        else if (stacked.entries[1].y <= stacked.entries[0].y + 20)
          fail('phone-decisions: decision entries are not stacked vertically')
        else if (stacked.rows.length < 5 || stacked.rows.some((b) => b.x < -1 || b.x + b.w > 391))
          fail(`phone-decisions: per-domain rows overflow the 390px viewport (${JSON.stringify(stacked.rows)})`)
        else log('phone-decisions: decision entries and all five disposition rows stack within the 390px viewport')
        await assertNoOverflow(page, 'phone-decisions')
        await assertReadOnly(page, 'phone-decisions')
        await assertNoSensitiveText(page, 'phone-decisions')
        await page.locator('[data-testid="strategy-tab-decisions"]').focus()
        await page.keyboard.press('ArrowRight')
        await sleep(120)
        if (!(await waitPanelSection(page, 'research')) || (await tabFacts(page)).hash !== '#/strategy/research')
          fail('phone-research: keyboard ArrowRight did not open Research')
        else {
          await waitResearchReady(page, 'phone-research')
          await waitLinkedBeads(page, 'phone-research')
          await assertNoOverflow(page, 'phone-research')
          await assertReadOnly(page, 'phone-research')
          log('phone-research: keyboard tab opens stacked proposal view within 390px')
        }
        await page.keyboard.press('ArrowLeft')
        await sleep(120)
        await waitPanelSection(page, 'decisions')
      }
    }
  }
  phone.report('phone')
  await phone.ctx.close()
  phone = null

  // ---- 8b. Config-driven workspace panels share one overview readback ----
  {
    const view = await newPage(1440, 900)
    try {
      const configured = await fetch(`${BASE}/__fixture/workspaces?action=configure`, { method: 'POST' })
        .then((res) => res.ok)
        .catch(() => false)
      if (!configured) fail('workspace-panels: could not configure workspace fixture')
      else {
        await setStrategyDest('populated', { topicMode: 'populated', delta: false })
        const before = view.requests.overview
        await view.page.goto(`${BASE}/?e2e=${++loads}#/w/ops-desk`)
        const ready = await view.page
          .waitForFunction(
            () =>
              document.querySelectorAll('[data-testid="workspace-panels"] [data-testid="strategy-view"]').length === 2 &&
              document.querySelectorAll('[data-testid="strategy-collaborator"]').length >= 3 &&
              document.querySelectorAll('[data-testid="strategy-discussions"] [data-testid="strategy-discussion-entry"]').length === 4,
            null,
            { timeout: 12000 },
          )
          .then(() => true)
          .catch(() => false)
        await settle(view.page)
        const facts = await view.page.evaluate(() => ({
          workspace: document.querySelector('[data-testid="workspace-panels"]')?.getAttribute('data-workspace-id'),
          views: document.querySelectorAll('[data-testid="workspace-panels"] [data-testid="strategy-view"]').length,
          sections: [...document.querySelectorAll('[data-testid="workspace-panels"] [data-testid="strategy-panel"]')].map(
            (el) => el.getAttribute('data-section'),
          ),
          collaborators: document.querySelectorAll('[data-testid="strategy-collaborator"]').length,
          entries: document.querySelectorAll('[data-testid="strategy-discussion-entry"]').length,
        }))
        const overviewRequests = view.requests.overview - before
        if (
          !ready ||
          facts.workspace !== 'ops-desk' ||
          facts.views !== 2 ||
          !facts.sections.includes('overview') ||
          !facts.sections.includes('discussions') ||
          facts.collaborators < 3 ||
          facts.entries !== 4
        )
          fail(`workspace-panels: config-driven strategy panels did not render (${JSON.stringify({ ...facts, overviewRequests })})`)
        else if (overviewRequests !== 1)
          fail(`workspace-panels: two strategy panels issued ${overviewRequests} overview GETs instead of one shared readback`)
        else
          log(
            'workspace-panels: config-driven overview + discussions panels render through WorkspacePanels with one shared overview GET',
          )
        await assertReadOnly(view.page, 'workspace-panels')
        await assertNoSensitiveText(view.page, 'workspace-panels')
        await assertNoOverflow(view.page, 'workspace-panels')
      }
    } finally {
      await view.ctx.close()
    }
  }
  // ---- 9. Review PNGs at 3440x1440, 1440x900 and 390x844 ----
  await setStrategyDest('populated', { topicMode: 'populated', delta: false })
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

        // Discussions list at this viewport
        await openStrategy(view.page, '#/strategy/discussions', tag)
        await waitPanelSection(view.page, 'discussions')
        await waitDiscussionsReady(view.page, tag)
        await assertNoOverflow(view.page, tag)
        if (SHOTS) {
          await settle(view.page)
          const file = path.join(SHOTS, `strategy-discussions-${width}x${height}.png`)
          await view.page.screenshot({ path: file })
          if (!existsSync(file) || statSync(file).size === 0)
            fail(`${tag}: discussions screenshot was not written`)
          else log(`${tag}: review PNG written (${path.basename(file)})`)
        }

        // Topic reader at this viewport
        await openStrategy(view.page, '#/strategy/discussions/fx-dest-topic-alpha', tag)
        await waitPanelSection(view.page, 'discussions')
        await waitReaderReady(view.page, tag)
        await assertNoOverflow(view.page, tag)
        if (SHOTS) {
          await settle(view.page)
          const file = path.join(SHOTS, `strategy-topic-${width}x${height}.png`)
          await view.page.screenshot({ path: file })
          if (!existsSync(file) || statSync(file).size === 0)
            fail(`${tag}: topic reader screenshot was not written`)
          else log(`${tag}: review PNG written (${path.basename(file)})`)
        }

        // Compare participants at this viewport
        await openStrategy(view.page, '#/strategy/discussions?view=compare', tag)
        await waitPanelSection(view.page, 'discussions')
        const compareSettled = await view.page
          .waitForFunction(
            () =>
              document.querySelectorAll('[data-testid="strategy-compare-participant"]').length > 0 &&
              !document.querySelector('[data-testid="strategy-discussions-loading"]'),
            null,
            { timeout: 10000 },
          )
          .then(() => true)
          .catch(() => false)
        if (!compareSettled) fail(`${tag}: compare view did not settle with participant columns`)
        else {
          await assertNoOverflow(view.page, tag)
          await assertReadOnly(view.page, tag)
          if (SHOTS) {
            await settle(view.page)
            const file = path.join(SHOTS, `strategy-compare-${width}x${height}.png`)
            await view.page.screenshot({ path: file })
            if (!existsSync(file) || statSync(file).size === 0)
              fail(`${tag}: compare screenshot was not written`)
            else log(`${tag}: review PNG written (${path.basename(file)})`)
          }
        }

        // Decisions at this viewport
        await openStrategy(view.page, '#/strategy/decisions', tag)
        await waitPanelSection(view.page, 'decisions')
        if (await waitDecisionsReady(view.page, tag)) {
          await waitLinkedBeads(view.page, tag).catch(() => false)
          await assertNoOverflow(view.page, tag)
          await assertReadOnly(view.page, tag)
          if (SHOTS) {
            await settle(view.page)
            const file = path.join(SHOTS, `strategy-decisions-${width}x${height}.png`)
            await view.page.screenshot({ path: file })
            if (!existsSync(file) || statSync(file).size === 0)
              fail(`${tag}: decisions screenshot was not written`)
            else log(`${tag}: review PNG written (${path.basename(file)})`)
          }
        }

        // Research at this viewport
        await openStrategy(view.page, '#/strategy/research', tag)
        await waitPanelSection(view.page, 'research')
        if (await waitResearchReady(view.page, tag)) {
          await waitLinkedBeads(view.page, tag).catch(() => false)
          await assertNoOverflow(view.page, tag)
          await assertReadOnly(view.page, tag)
          if (SHOTS) {
            await settle(view.page)
            const file = path.join(SHOTS, `strategy-research-${width}x${height}.png`)
            await view.page.screenshot({ path: file })
            if (!existsSync(file) || statSync(file).size === 0)
              fail(`${tag}: research screenshot was not written`)
            else log(`${tag}: review PNG written (${path.basename(file)})`)
          }
        }
      }
      view.report(tag)
    } finally {
      await view.ctx.close()
    }
  }

  // ---- 10. Read-only network check across the whole run ----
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
console.log('strategy-destination: routes, navigation, pairing states, discussions, reader, compare, read-only checks and screenshots passed')