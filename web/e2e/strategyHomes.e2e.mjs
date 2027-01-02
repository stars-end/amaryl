/**
 * Behavioural gate for read-only strategy discovery in the Issues surface.
 *
 *   node e2e/strategyHomes.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * domains, records and decisions only. Gates:
 *   1. three labeled strategy homes (domain-alpha, domain-beta, domain-gamma)
 *      render read-only in Issues -> All with truthful state, open retained-topic
 *      counts, and resume guidance by domain name only (same native chat vs a
 *      fresh chat, no launch or session-activity claim);
 *   2. retained topics keep closed, deferred, archived, opted-out and unbound
 *      distinct, and closed/deferred records that are absent from all_issues
 *      still appear;
 *   3. existing detail reads are reused: opening a topic or a related decision
 *      opens the existing issue detail, and a blocking link (fx-201) is never
 *      offered as a related decision;
 *   4. a newly contributed deferred topic appears after Refresh, and the
 *      "Strategy only" filter hides non-strategy rows;
 *   5. empty, duplicate/ambiguous and unavailable states stay honest: duplicate
 *      homes are never picked, ambiguous/unknown homes stay unclassified, and
 *      failed detail reads read as unavailable;
 *   6. a shared strategy-topic linked to multiple strategy homes is shown once
 *      with every participating home, its reader renders the latest synthesis,
 *      coverage, incremental contributions, distinct dissent, aggregated
 *      questions/evidence, full history and explicit missing-data states,
 *      redacts bindings/sessions/credentials, refreshes detail in place, and
 *      keeps strategy modals read-only (no Bead controls or review request);
 *   7. the strategy section exposes no bind, send, answer, worker, gate or write
 *      control, and the whole run issues no non-refresh write request;
 *   8. no horizontal overflow and review PNGs at 3440x1440, 1440x900 and
 *      390x844 in SHOTS_DIR (strategy-homes-<WxH>.png and
 *      strategy-homes-discussion-<WxH>.png, plus one detail shot).
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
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
const strategy = (query = '') => fetch(`${BASE}/__fixture/strategy${query}`, { method: 'POST' })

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

const writeRequests = []
const browser = await chromium.launch()

async function newPage(width, height, { allowNotFound = false, allowServerErrors = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
  page.on('request', (req) => {
    const method = req.method().toUpperCase()
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
    const url = new URL(req.url())
    // Refresh is the one expected write: it only reloads the board.
    if (url.pathname === '/api/refresh') return
    writeRequests.push(`${method} ${url.pathname}`)
  })
  const report = (tag) => {
    const real = errors.filter((e) => {
      if (allowNotFound && /404|Failed to load resource/.test(e)) return false
      if (allowServerErrors && /500|Failed to load resource/.test(e)) return false
      return true
    })
    if (real.length) fail(`${tag}: browser errors:\n  ${real.slice(0, 8).join('\n  ')}`)
    else log(`${tag}: no browser errors`)
  }
  return { ctx, page, report }
}

let loads = 0

async function waitForLinks(page, tag) {
  const settled = await page
    .waitForFunction(
      () => {
        const root = document.querySelector('[data-testid="strategy-homes"]')
        if (!root) return false
        return root.querySelectorAll('[data-testid="strategy-links-loading"]').length === 0
      },
      null,
      { timeout: 15000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!settled) fail(`${tag}: linked-decision reads never settled (strategy-links-loading still shown)`)
  return settled
}

async function openIssues(page, tag = 'issues') {
  await page.goto(`${BASE}/?reload=${++loads}#/issues?filter=all`)
  await page.locator('[data-testid="strategy-homes"]').waitFor({ state: 'visible', timeout: 15000 })
  await waitForLinks(page, tag)
  await settle(page)
}

const cardFacts = (page, domain) =>
  page.evaluate((d) => {
    const card = document.querySelector(`[data-testid="strategy-home"][data-domain="${d}"]`)
    if (!card) return null
    const text = (sel) => (card.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
    return {
      state: card.getAttribute('data-home-state'),
      domain: text('[data-testid="strategy-home-domain"]'),
      stateLabel: text('[data-testid="strategy-home-state"]'),
      openCount: text('[data-testid="strategy-open-count"]'),
      resume: text('[data-testid="strategy-resume"]'),
      homeIds: [...card.querySelectorAll('[data-testid="strategy-home-open"]')].map((b) => b.getAttribute('data-home-id')),
      topicStates: Object.fromEntries(
        [...card.querySelectorAll('[data-testid="strategy-topic"]')].map((t) => [
          t.getAttribute('data-topic-id'),
          t.getAttribute('data-topic-state'),
        ]),
      ),
    }
  }, domain)

const linksFor = (page, topicId) =>
  page.evaluate((id) => {
    const button = document.querySelector(`[data-testid="strategy-topic"][data-topic-id="${id}"]`)
    const row = button?.closest('[data-testid="strategy-topic-row"]')
    if (!row) return null
    return {
      decisions: [...row.querySelectorAll('[data-testid="strategy-linked-decision"]')].map((b) => ({
        id: b.getAttribute('data-decision-id'),
        status: b.getAttribute('data-decision-status'),
      })),
      empty: Boolean(row.querySelector('[data-testid="strategy-links-empty"]')),
      loading: Boolean(row.querySelector('[data-testid="strategy-links-loading"]')),
      unavailable: Boolean(row.querySelector('[data-testid="strategy-links-unavailable"]')),
    }
  }, topicId)

async function openDetail(page, trigger, expectText, tag) {
  await trigger.click()
  const shown = await page
    .waitForFunction(
      (expected) => {
        const dialog = document.querySelector('[role="dialog"]')
        return Boolean(dialog && (dialog.textContent || '').includes(expected))
      },
      expectText,
      { timeout: 8000 },
    )
    .then(() => true)
    .catch(() => false)
  if (!shown) {
    const text = ((await page.locator('[role="dialog"]').first().innerText().catch(() => '')) || '')
      .replace(/\s+/g, ' ')
      .slice(0, 140)
    fail(`${tag}: existing issue detail does not show "${expectText}" (dialog: ${text || 'not open'})`)
    return false
  }
  log(`${tag}: existing issue detail shows "${expectText}"`)
  return true
}

async function closeDetail(page, tag) {
  await page.getByRole('button', { name: 'Close issue detail' }).click({ timeout: 5000 })
  const closed = await page
    .waitForFunction(() => !document.querySelector('[role="dialog"]'), null, { timeout: 5000 })
    .then(() => true)
    .catch(() => false)
  if (!closed) fail(`${tag}: detail dialog did not close`)
  await settle(page)
}


const discussionFacts = (page) =>
  page.evaluate(() => {
    const root = document.querySelector('[data-testid="strategy-discussion"]')
    const dialog = document.querySelector('[role="dialog"]')
    const norm = (value) => (value || '').replace(/\s+/g, ' ').trim()
    const text = (sel, scope = root) => norm(scope?.querySelector(sel)?.textContent)
    const all = (sel, scope = root) => [...(scope?.querySelectorAll(sel) || [])]
    const dialogText = dialog?.textContent || ''
    const controls = all('button, a, input, select, textarea')
    return {
      present: Boolean(root),
      topicId: root?.getAttribute('data-topic-id') || '',
      shared: root?.getAttribute('data-shared') || '',
      boardState: root?.getAttribute('data-board-state') || '',
      homes: all('[data-testid="strategy-discussion-home"]').map((el) => ({
        id: el.getAttribute('data-home-id'),
        domain: el.getAttribute('data-home-domain'),
        text: norm(el.textContent),
      })),
      resume: all('[data-testid="strategy-discussion-resume-domain"]').map((el) => ({
        domain: el.getAttribute('data-domain'),
        text: norm(el.textContent),
      })),
      resumeMissing: text('[data-testid="strategy-discussion-resume-missing"]'),
      noHomes: text('[data-testid="strategy-discussion-no-homes"]'),
      boardUnavailable: text('[data-testid="strategy-discussion-board-unavailable"]'),
      noSynthesis: text('[data-testid="strategy-discussion-no-synthesis"]'),
      latestSummary: text('[data-testid="strategy-latest-synthesis-summary"]'),
      latestBlock: text('[data-testid="strategy-latest-synthesis"]'),
      coverage: text('[data-testid="strategy-latest-synthesis-coverage"]'),
      warning: text('[data-testid="strategy-latest-synthesis-warning"]'),
      latestKey: root?.querySelector('[data-testid="strategy-latest-synthesis"]')?.getAttribute('data-synthesis-key') || '',
      contributions: all('[data-testid="strategy-contribution"]').map((el) => ({
        key: el.getAttribute('data-capture-key'),
        position: el.getAttribute('data-position'),
        index: el.getAttribute('data-comment-index'),
        summary: text('[data-testid="strategy-contribution-summary"]', el),
        text: norm(el.textContent),
      })),
      noCaptures: text('[data-testid="strategy-discussion-no-captures"]'),
      dissent: all('[data-testid="strategy-dissent-capture"]').map((el) => ({
        key: el.getAttribute('data-capture-key'),
        position: el.getAttribute('data-position'),
        summary: text('[data-testid="strategy-dissent-capture-summary"]', el),
      })),
      dissentSection: text('[data-testid="strategy-discussion-dissent"]'),
      noDissent: text('[data-testid="strategy-discussion-no-dissent"]'),
      questions: all('[data-testid="strategy-open-question"]').map((el) => norm(el.textContent)),
      noQuestions: text('[data-testid="strategy-discussion-no-questions"]'),
      evidence: all('[data-testid="strategy-evidence-item"]').map((el) => norm(el.textContent)),
      noEvidence: text('[data-testid="strategy-discussion-no-evidence"]'),
      historyCaptures: all('[data-testid="strategy-history-capture"]').length,
      historySyntheses: all('[data-testid="strategy-history-synthesis"]').length,
      historyText: text('[data-testid="strategy-discussion-history"]'),
      noHistory: text('[data-testid="strategy-discussion-no-history"]'),
      ignored: text('[data-testid="strategy-discussion-ignored"]'),
      skipped: text('[data-testid="strategy-discussion-skipped-markers"]'),
      malformedCount: text('[data-testid="strategy-discussion-malformed-count"]'),
      malformedCaptures: all('[data-testid="strategy-capture-malformed"]').length,
      controls: controls.map((el) => ({
        tag: el.tagName.toLowerCase(),
        testid: el.getAttribute('data-testid') || '',
        text: norm(el.textContent).slice(0, 48),
      })),
      beadControls: document.querySelectorAll('[role="dialog"] [aria-label="Bead controls"]').length,
      reviewRequest: dialogText.includes('Request a peer review'),
      reviewPrompt: Boolean(dialog?.querySelector('[aria-label="Copy review prompt"]')),
      draftCard: Boolean(dialog?.querySelector('[data-testid="issue-draft-card"]')),
      evidenceLinks: Boolean(dialog?.querySelector('[data-testid="issue-evidence-links"]')),
      dominantSignal: Boolean(dialog?.querySelector('[data-testid="issue-dominant-signal"]')),
      peerReviewsSection: Boolean(dialog?.querySelector('[data-testid="issue-peer-reviews"]')),
      peerReviewCount: document.querySelectorAll('[role="dialog"] [data-testid="issue-peer-review"]').length,
      blockedByLabel: dialogText.includes('Blocked by ('),
      blocksLabel: dialogText.includes('Blocks ('),
      description: text('[data-testid="issue-description"]', dialog),
      metadata: Object.fromEntries(
        all('[data-testid="issue-metadata"] [data-metadata-key]', dialog).map((row) => [
          row.getAttribute('data-metadata-key'),
          norm(row.querySelector('[data-testid="issue-metadata-value"]')?.textContent),
        ]),
      ),
      rawCommentSanitized: dialogText.includes('Strategy binding details are not displayed.'),
      structuredCommentSanitized: dialogText.includes('Structured strategy comment — parsed in the shared discussion.'),
      rawLeaks: [
        'STRATEGY_BINDING',
        'STRATEGY_CAPTURE',
        'STRATEGY_SYNTHESIS',
        'CAPTURE_KEY',
        'SYNTHESIS_KEY',
        'ses_fixture_capture_session',
        'ses_fixture_shared_binding',
        'ses_fixture_author_session',
        'ses_fixture_owner_session',
        'op://fixture/shared/binding',
        'fixture-meta-session',
        'fixture-meta-binding',
        'fixture-meta-locator',
        'fixture-meta-root-ref',
        'fixture-meta-token',
        'fixture-meta-secret',
        'fixture-meta-ref',
        'fixture-nested-session',
        'fixture-nested-token',
        'fixture-nested-root',
        'fixture-note-session',
        'fixture-note-token',
        'fixture-desc-session',
        'fixture-desc-token',
        '/private/fixture/notes.txt',
        'fixture-peer-review-raw-summary',
        'fixture-peer-token',
        'fixture-peer-blocker',
        'fixture-peer-note',
        'Peer reviews (',
        'fixture-related-token',
        'fx-strategy-related-sensitive',
      ].filter((token) => dialogText.includes(token)),
      dialogOpen: Boolean(dialog),    }
  })
const EXPECTED_HOMES = {
  'domain-alpha': {
    state: 'ready',
    stateLabel: 'Available',
    openCount: '1 open retained topic',
    homeIds: ['fx-strategy-home-alpha'],
    topics: {
      'fx-strategy-topic-alpha-open': 'open',
      'fx-strategy-topic-alpha-closed': 'closed',
    },
  },
  'domain-beta': {
    state: 'ready',
    stateLabel: 'Available',
    openCount: '0 open retained topics',
    homeIds: ['fx-strategy-home-beta'],
    topics: {
      'fx-strategy-topic-beta-deferred': 'deferred',
      'fx-strategy-topic-beta-opted': 'opted-out',
    },
  },
  'domain-gamma': {
    state: 'ready',
    stateLabel: 'Available',
    openCount: '1 open retained topic',
    homeIds: ['fx-strategy-home-gamma'],
    topics: {
      'fx-strategy-topic-gamma-open': 'open',
      'fx-strategy-topic-gamma-archived': 'archived',
    },
  },
}

const sameMap = (a, b) => {
  if (!a || !b) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k])
}

// ---- 1-3. Read-only discovery, retained topics, links and detail reuse ----------------
{
  await reset()
  await strategy('?mode=default')
  const { ctx, page, report } = await newPage(1440, 900)
  try {
    await openIssues(page, 'default')

    const homeCount = await page.locator('[data-testid="strategy-home"]').count()
    if (homeCount !== 3) fail(`default: expected 3 strategy homes, found ${homeCount}`)
    else log('default: three strategy homes render by domain')

    for (const [domain, want] of Object.entries(EXPECTED_HOMES)) {
      const facts = await cardFacts(page, domain)
      if (!facts) {
        fail(`default: no home card for ${domain}`)
        continue
      }
      if (facts.domain !== domain) fail(`default: card domain reads "${facts.domain}", expected ${domain}`)
      if (facts.state !== want.state) fail(`default: ${domain} state reads "${facts.state}", expected ${want.state}`)
      if (facts.state === 'archived') fail(`default: ${domain} closed strategy home was misclassified as archived`)
      if (facts.stateLabel !== want.stateLabel)
        fail(`default: ${domain} state label reads "${facts.stateLabel}", expected ${want.stateLabel}`)
      if (facts.openCount !== want.openCount)
        fail(`default: ${domain} open count reads "${facts.openCount}", expected "${want.openCount}"`)
      if (!sameMap(facts.homeIds, want.homeIds))
        fail(`default: ${domain} home ids read ${JSON.stringify(facts.homeIds)}, expected ${JSON.stringify(want.homeIds)}`)
      if (!sameMap(facts.topicStates, want.topics))
        fail(`default: ${domain} topics read ${JSON.stringify(facts.topicStates)}, expected ${JSON.stringify(want.topics)}`)
      for (const needle of [
        `Resume ${domain}`,
        'same native chat',
        'fresh chat',
        `Beads home for ${domain}`,
        'does not launch a desktop app or prove that a session is active',
      ]) {
        if (!facts.resume.includes(needle)) fail(`default: ${domain} resume guidance is missing "${needle}"`)
      }
      log(`default: ${domain} is ${want.stateLabel} with ${want.openCount} and honest resume guidance`)
    }

    const unbound = await page.evaluate(() => {
      const section = document.querySelector('[data-testid="strategy-unbound-topics"]')
      const topic = document.querySelector(
        '[data-testid="strategy-unbound-topics"] [data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-unbound"]',
      )
      return {
        section: Boolean(section),
        state: topic?.getAttribute('data-topic-state') || '',
        text: (section?.textContent || '').replace(/\s+/g, ' ').trim(),
      }
    })
    if (!unbound.section || unbound.state !== 'unbound') fail(`default: unbound retained topic is not kept separate (${JSON.stringify(unbound)})`)
    else if (!/no home is guessed/.test(unbound.text)) fail('default: unbound topics do not explain that no home is guessed')
    else log('default: unbound retained topic stays separate with state unbound')

    const alphaOpenLinks = await linksFor(page, 'fx-strategy-topic-alpha-open')
    if (!alphaOpenLinks) fail('default: alpha open topic row is missing')
    else {
      const byId = Object.fromEntries(alphaOpenLinks.decisions.map((d) => [d.id, d.status]))
      if (alphaOpenLinks.decisions.length !== 2) fail(`default: alpha open topic shows ${alphaOpenLinks.decisions.length} linked decisions, expected 2`)
      if (byId['fx-strategy-decision-closed'] !== 'closed') fail('default: the closed related decision is missing or not marked closed')
      if (byId['fx-strategy-decision-open'] !== 'open') fail('default: the open related decision is missing or not marked open')
      if ('fx-201' in byId) fail('default: a blocking link (fx-201) was offered as a related decision')
      else if (alphaOpenLinks.decisions.length === 2 && byId['fx-strategy-decision-closed'] === 'closed' && byId['fx-strategy-decision-open'] === 'open')
        log('default: related decisions come from detail links, including closed, and never from a blocking link')
    }
    const alphaClosedLinks = await linksFor(page, 'fx-strategy-topic-alpha-closed')
    if (!alphaClosedLinks || alphaClosedLinks.decisions.length !== 1 || alphaClosedLinks.decisions[0].id !== 'fx-strategy-decision-closed')
      fail(`default: closed retained topic linked decisions read ${JSON.stringify(alphaClosedLinks)}`)
    else log('default: closed retained topic keeps its related decision')
    const betaDeferredLinks = await linksFor(page, 'fx-strategy-topic-beta-deferred')
    if (!betaDeferredLinks || betaDeferredLinks.decisions.length !== 1 || betaDeferredLinks.decisions[0].id !== 'fx-strategy-decision-open')
      fail(`default: deferred retained topic linked decisions read ${JSON.stringify(betaDeferredLinks)}`)
    else log('default: deferred retained topic keeps its related decision')
    const gammaOpenLinks = await linksFor(page, 'fx-strategy-topic-gamma-open')
    if (!gammaOpenLinks || gammaOpenLinks.decisions.length !== 0 || !gammaOpenLinks.empty)
      fail(`default: gamma topic without links reads ${JSON.stringify(gammaOpenLinks)}`)
    else log('default: a topic with no related links says so')

    // Read-only structural audit: every control in the section is a filter, an open-detail
    // button, or a direct anchor into the read-only Strategy destination.
    const controls = await page
      .locator(
        '[data-testid="strategy-homes"] button, [data-testid="strategy-homes"] a, [data-testid="strategy-homes"] input, [data-testid="strategy-homes"] select, [data-testid="strategy-homes"] textarea',
      )
      .evaluateAll((els) =>
        els.map((el) => ({
          tag: el.tagName.toLowerCase(),
          testid: el.getAttribute('data-testid') || '',
          href: el.getAttribute('href') || '',
          text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48),
        })),
      )
    const allowedControls = new Set(['strategy-filter-toggle', 'strategy-home-open', 'strategy-topic', 'strategy-linked-decision'])
    const allowedLinks = new Set([
      'strategy-home-strategy-link',
      'strategy-topic-strategy-link',
      'strategy-linked-decision-strategy-link',
    ])
    const stray = controls.filter((c) => {
      if (c.tag === 'button') return !allowedControls.has(c.testid)
      if (c.tag === 'a') return !allowedLinks.has(c.testid) || !c.href.startsWith('#/strategy')
      return true
    })
    if (stray.length) fail(`read-only: strategy section exposes unexpected controls: ${JSON.stringify(stray.slice(0, 5))}`)
    else log(`read-only: all ${controls.length} strategy controls are filter/open-detail buttons or direct Strategy links`)

    // Direct links into the read-only Strategy destination preserve the existing modal read
    // and open the same reader with URL/back/refresh state.
    const directLinks = await page.evaluate(() => {
      const root = document.querySelector('[data-testid="strategy-homes"]')
      const link = (sel) => root?.querySelector(sel)?.getAttribute('href') || ''
      return {
        topic: link('[data-testid="strategy-topic-strategy-link"][data-topic-id="fx-strategy-topic-alpha-open"]'),
        sharedTopic: link('[data-testid="strategy-topic-strategy-link"][data-topic-id="fx-strategy-topic-shared"]'),
        home: link('[data-testid="strategy-home-strategy-link"][data-home-id="fx-strategy-home-alpha"]'),
        decision: link('[data-testid="strategy-linked-decision-strategy-link"][data-decision-id="fx-strategy-decision-open"]'),
      }
    })
    if (directLinks.topic !== '#/strategy/discussions/fx-strategy-topic-alpha-open')
      fail(`direct-links: topic link href reads ${directLinks.topic}`)
    else if (directLinks.sharedTopic !== '#/strategy/discussions/fx-strategy-topic-shared')
      fail(`direct-links: shared topic link href reads ${directLinks.sharedTopic}`)
    else if (directLinks.home !== '#/strategy')
      fail(`direct-links: home link href reads ${directLinks.home}`)
    else if (directLinks.decision !== '#/strategy/decisions')
      fail(`direct-links: decision link href reads ${directLinks.decision}`)
    else log('direct-links: topic, shared topic, home and decision entries expose direct Strategy destination hrefs')

    const topicLink = page.locator(
      '[data-testid="strategy-topic-strategy-link"][data-topic-id="fx-strategy-topic-alpha-open"]',
    )
    if ((await topicLink.count()) === 0) fail('direct-links: no topic direct link to click')
    else {
      await topicLink.first().click()
      const landed = await page
        .waitForFunction(
          () =>
            window.location.hash === '#/strategy/discussions/fx-strategy-topic-alpha-open' &&
            !!document.querySelector('[data-testid="strategy-view"]'),
          null,
          { timeout: 8000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!landed)
        fail(`direct-links: topic link did not open the Strategy reader (hash=${await page.evaluate(() => location.hash)})`)
      else {
        await page.reload()
        const refreshed = await page
          .waitForFunction(
            () =>
              window.location.hash === '#/strategy/discussions/fx-strategy-topic-alpha-open' &&
              !!document.querySelector('[data-testid="strategy-view"]') &&
              !!document.querySelector('[data-testid="strategy-companion-rail"][data-collapsed="false"]') &&
              !!document.querySelector(
                '[data-testid="strategy-topic-reader"], [data-testid="strategy-topic-unavailable"]',
              ),
            null,
            { timeout: 8000 },
          )
          .then(() => true)
          .catch(() => false)
        if (!refreshed) fail('direct-links: refresh did not preserve the Strategy reader route')
        else {
          await page.goBack()
          await page.locator('[data-testid="strategy-homes"]').waitFor({ state: 'visible', timeout: 15000 })
          const backHash = await page.evaluate(() => location.hash)
          if (!backHash.startsWith('#/issues'))
            fail(`direct-links: Back from Strategy reader did not return to Issues (${backHash})`)
          else log('direct-links: topic link opens the Strategy reader, survives refresh and Back returns to Issues')
        }
      }
      await waitForLinks(page, 'direct-links')
    }

    const decisionLink = page.locator(
      '[data-testid="strategy-linked-decision-strategy-link"][data-decision-id="fx-strategy-decision-open"]',
    )
    if ((await decisionLink.count()) === 0) fail('direct-links: no decision direct link to click')
    else {
      await decisionLink.first().click()
      const landed = await page
        .waitForFunction(
          () =>
            window.location.hash === '#/strategy/decisions' &&
            !!document.querySelector('[data-testid="strategy-view"]'),
          null,
          { timeout: 8000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!landed) fail(`direct-links: decision link did not open Decisions (hash=${await page.evaluate(() => location.hash)})`)
      else {
        await page.goBack()
        await page.locator('[data-testid="strategy-homes"]').waitFor({ state: 'visible', timeout: 15000 })
        await waitForLinks(page, 'direct-links-decision-back')
        log('direct-links: decision link opens the Strategy Decisions destination and Back returns to Issues')
      }
    }

    const openedTopic = await openDetail(
      page,
      page.locator('[data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-alpha-open"]'),
      'Retained topic — domain alpha',
      'topic-detail',
    )
    if (openedTopic) await closeDetail(page, 'topic-detail')

    const openedDecision = await openDetail(
      page,
      page.locator('[data-testid="strategy-linked-decision"][data-decision-id="fx-strategy-decision-closed"]').first(),
      'Decision — domain alpha rollout',
      'decision-detail',
    )
    if (SHOTS && openedDecision) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, 'strategy-homes-detail-1440x900.png') })
    }
    if (openedDecision) await closeDetail(page, 'decision-detail')

    // Reload: discovery and guidance do not depend on in-memory state.
    await page.reload()
    await page.locator('[data-testid="strategy-homes"]').waitFor({ state: 'visible', timeout: 15000 })
    await waitForLinks(page, 'reload')
    await settle(page)
    const reloadedHomes = await page.locator('[data-testid="strategy-home"]').count()
    const reloadedAlpha = await cardFacts(page, 'domain-alpha')
    if (reloadedHomes !== 3 || !reloadedAlpha?.resume.includes('Resume domain-alpha'))
      fail(`reload: expected 3 homes and resume guidance after reload, got ${reloadedHomes} homes`)
    else log('reload: three homes and resume guidance are still discoverable')

    // ---- 4. New deferred contribution after Refresh, then the Strategy only filter ----
    await strategy('?mode=default&new=1')
    const beforeRefresh = await page
      .locator('[data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-alpha-new"]')
      .count()
    if (beforeRefresh !== 0) fail('refresh: the new contribution is visible before Refresh')
    await page.locator('[data-testid="top-refresh-btn"]:visible').first().click()
    const appeared = await page
      .locator('[data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-alpha-new"]')
      .waitFor({ state: 'visible', timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    if (!appeared) fail('refresh: the new deferred retained topic did not appear after Refresh')
    else {
      const newState = await page
        .locator('[data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-alpha-new"]')
        .getAttribute('data-topic-state')
      const underAlpha = await page.evaluate(() =>
        Boolean(
          document.querySelector(
            '[data-testid="strategy-home"][data-domain="domain-alpha"] [data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-alpha-new"]',
          ),
        ),
      )
      if (newState !== 'deferred') fail(`refresh: new contribution state reads "${newState}", expected deferred`)
      else if (!underAlpha) fail('refresh: new deferred contribution is not grouped under domain-alpha')
      else log('refresh: new deferred contribution appears under domain-alpha after Refresh')
    }
    await waitForLinks(page, 'refresh')

    await page.locator('[data-testid="strategy-filter-toggle"]').click()
    const pressed = await page.locator('[data-testid="strategy-filter-toggle"]').getAttribute('aria-pressed')
    if (pressed !== 'true') fail(`strategy filter: toggle aria-pressed reads "${pressed}"`)
    const nonStrategyHidden = await page
      .waitForFunction(() => !document.querySelector('[data-issue-id="fx-201"]'), null, { timeout: 5000 })
      .then(() => true)
      .catch(() => false)
    let filterListed = true
    if (!nonStrategyHidden) {
      fail('strategy filter: non-strategy issue fx-201 is still listed')
      filterListed = false
    }
    const openRowCount = await page.locator('[data-issue-id="fx-strategy-topic-alpha-open"]').count()
    if (openRowCount !== 1) {
      fail(`strategy filter: open strategy row appears ${openRowCount} times, expected once`)
      filterListed = false
    }
    const durableClosedIds = ['fx-strategy-home-alpha', 'fx-strategy-topic-alpha-closed']
    for (const id of durableClosedIds) {
      const rowCount = await page.locator(`[data-issue-id="${id}"]`).count()
      if (rowCount !== 1) {
        fail(`strategy filter: durable closed strategy row ${id} appears ${rowCount} times, expected once`)
        filterListed = false
      }
    }
    const closedRowCheckboxes = await page.evaluate((ids) => {
      const out = {}
      for (const id of ids) {
        const row = document.querySelector(`[data-issue-id="${id}"]`)
        out[id] = row
          ? row.querySelectorAll('[role="checkbox"], [data-slot="checkbox"], input[type="checkbox"]').length
          : -1
      }
      return out
    }, durableClosedIds)
    for (const id of durableClosedIds) {
      if (closedRowCheckboxes[id] !== 0) {
        fail(`strategy filter: durable-only row ${id} exposes ${closedRowCheckboxes[id]} checkbox(es), expected none`)
        filterListed = false
      }
    }
    const liveCheckbox = page.locator(
      '[data-issue-id="fx-strategy-topic-alpha-open"] [role="checkbox"], [data-issue-id="fx-strategy-topic-alpha-open"] [data-slot="checkbox"]',
    )
    if ((await liveCheckbox.count()) === 0) {
      fail('strategy filter: live all_issues strategy row lost its selection checkbox')
      filterListed = false
    } else {
      await liveCheckbox.first().click()
      const batchShown = await page
        .locator('[data-testid="issues-batch-bar"]')
        .waitFor({ state: 'visible', timeout: 5000 })
        .then(() => true)
        .catch(() => false)
      if (!batchShown) {
        fail('strategy filter: selecting the live strategy row did not open the batch bar')
        filterListed = false
      } else {
        const batchText = ((await page.locator('[data-testid="issues-batch-bar"]').innerText()) || '').replace(/\s+/g, ' ')
        if (!/1 selected/.test(batchText)) {
          fail(`strategy filter: batch bar reads "${batchText}" after selecting one live row`)
          filterListed = false
        }
        if (/Select all/.test(batchText)) {
          fail(`strategy filter: durable-only rows are counted for batch selection (${batchText})`)
          filterListed = false
        }
        await page.locator('[data-testid="issues-batch-bar"]').getByRole('button', { name: 'Clear' }).click()
        const batchCleared = await page
          .locator('[data-testid="issues-batch-bar"]')
          .waitFor({ state: 'hidden', timeout: 5000 })
          .then(() => true)
          .catch(() => false)
        if (!batchCleared) {
          fail('strategy filter: batch selection did not clear')
          filterListed = false
        }
      }
    }
    if (filterListed) log('strategy filter: non-strategy rows are hidden while live and durable strategy rows stay listed once')

    const closedRowTrigger = page.locator('[data-issue-id="fx-strategy-topic-alpha-closed"] button').first()
    if ((await closedRowTrigger.count()) === 0) {
      fail('strategy filter: closed strategy row is not listed, so its detail cannot be opened')
    } else {
      const openedClosedRow = await openDetail(
        page,
        closedRowTrigger,
        'Closed retained topic — domain alpha',
        'closed-row-detail',
      )
      if (openedClosedRow) await closeDetail(page, 'closed-row-detail')
      const stillFiltered = await page.evaluate(() => ({
        pressed: document.querySelector('[data-testid="strategy-filter-toggle"]')?.getAttribute('aria-pressed'),
        nonStrategyListed: Boolean(document.querySelector('[data-issue-id="fx-201"]')),
        closedRowListed: Boolean(document.querySelector('[data-issue-id="fx-strategy-topic-alpha-closed"]')),
      }))
      if (stillFiltered.pressed !== 'true' || stillFiltered.nonStrategyListed || !stillFiltered.closedRowListed)
        fail(`strategy filter: filter did not stay active after closing a closed row detail (${JSON.stringify(stillFiltered)})`)
      else log('strategy filter: closed strategy row opens existing detail and the filter stays active after close')
    }

    // ---- 5a. Empty state: strategy-only filter keeps the section, then honest absence ----
    await strategy('?mode=empty')
    await page.locator('[data-testid="top-refresh-btn"]:visible').first().click()
    const emptyShown = await page
      .locator('[data-testid="strategy-empty"]')
      .waitFor({ state: 'visible', timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    if (!emptyShown) fail('empty: strategy-empty did not appear after refresh with no strategy records')
    else {
      const emptyText = ((await page.locator('[data-testid="strategy-empty"]').innerText()) || '').replace(/\s+/g, ' ')
      const noCards = (await page.locator('[data-testid="strategy-home"]').count()) === 0
      const noTopics = (await page.locator('[data-testid="strategy-topic"]').count()) === 0
      if (!/No strategy records yet/.test(emptyText) || !noCards || !noTopics)
        fail(`empty: empty state is not honest (text: ${emptyText}, noCards: ${noCards}, noTopics: ${noTopics})`)
      else log('empty: strategy-empty is shown with no cards or topics')
    }
    const listEmpty = await page
      .waitForFunction(() => (document.querySelector('main.am-main')?.textContent || '').includes('No strategy issues in this view'), null, {
        timeout: 5000,
      })
      .then(() => true)
      .catch(() => false)
    if (!listEmpty) fail('empty: the strategy-only list does not name its empty state')
    else log('empty: the strategy-only list names its empty state')
    const emptyStrategyRows = await page.evaluate(() => ({
      strategyRows: document.querySelectorAll('[data-issue-id^="fx-strategy-"]').length,
      issueRows: document.querySelectorAll('[data-issue-row]').length,
    }))
    if (emptyStrategyRows.strategyRows !== 0 || emptyStrategyRows.issueRows !== 0)
      fail(`empty: strategy rows are still listed in the strategy-only view (${JSON.stringify(emptyStrategyRows)})`)
    else log('empty: the strategy-only list shows no strategy rows')

    await page.reload()
    await page.locator('[data-issue-id="fx-201"]').waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    if ((await page.locator('[data-testid="strategy-homes"]').count()) !== 0)
      fail('empty: the strategy section is shown with no strategy records and no filter')
    else log('empty: the strategy section is absent when there are no records and no filter')

    report('default-run')
  } finally {
    await ctx.close()
  }
}

// ---- 5b. Duplicate / ambiguous / unknown homes stay honest -----------------------------
{
  await reset()
  await strategy('?mode=ambiguous')
  const { ctx, page, report } = await newPage(1440, 900)
  try {
    await openIssues(page, 'ambiguous')
    const alpha = await cardFacts(page, 'domain-alpha')
    if (!alpha || alpha.state !== 'duplicate' || alpha.stateLabel !== 'Duplicate homes')
      fail(`ambiguous: alpha home state reads ${JSON.stringify(alpha && { state: alpha.state, label: alpha.stateLabel })}`)
    else if (alpha.homeIds.length !== 2 || !alpha.homeIds.includes('fx-strategy-home-alpha-one') || !alpha.homeIds.includes('fx-strategy-home-alpha-two'))
      fail(`ambiguous: duplicate alpha homes read ${JSON.stringify(alpha.homeIds)}`)
    else if (!alpha.resume.includes('Multiple strategy homes'))
      fail('ambiguous: duplicate resume guidance does not name the duplicate homes')
    else log('ambiguous: duplicate homes stay duplicate, none is picked')

    const unclassified = await page.evaluate(() => {
      const section = document.querySelector('[data-testid="strategy-unclassified-homes"]')
      if (!section) return null
      return [...section.querySelectorAll('[data-testid="strategy-unclassified-home"]')].map((el) => ({
        id: el.getAttribute('data-home-id'),
        state: el.getAttribute('data-home-state'),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
      }))
    })
    if (!unclassified || unclassified.length !== 2) {
      fail(`ambiguous: expected 2 unclassified homes, got ${JSON.stringify(unclassified)}`)
    } else {
      const ambiguous = unclassified.find((u) => u.id === 'fx-strategy-home-ambiguous')
      const unknown = unclassified.find((u) => u.id === 'fx-strategy-home-unknown')
      if (!ambiguous || ambiguous.state !== 'ambiguous' || !/more than one candidate domain label/.test(ambiguous.text) || !ambiguous.text.includes('domain-a') || !ambiguous.text.includes('domain-b'))
        fail(`ambiguous: ambiguous home reads ${JSON.stringify(ambiguous)}`)
      else if (!unknown || unknown.state !== 'unknown' || !/no domain label/.test(unknown.text))
        fail(`ambiguous: unknown home reads ${JSON.stringify(unknown)}`)
      else log('ambiguous: homes with two candidate labels or no label stay unclassified, never guessed')
    }
    const guessed = await page.evaluate(
      () =>
        ['domain-a', 'domain-b'].filter((d) => document.querySelector(`[data-testid="strategy-home"][data-domain="${d}"]`)).length,
    )
    if (guessed) fail('ambiguous: a domain card was guessed from a multi-label home')
    else log('ambiguous: no domain group is guessed for an ambiguous home')

    report('ambiguous-run')
  } finally {
    await ctx.close()
  }
}

// ---- 5c. Unavailable homes and failed detail reads stay truthful ----------------------
{
  await reset()
  await strategy('?mode=unavailable')
  const { ctx, page, report } = await newPage(1440, 900, { allowNotFound: true })
  try {
    await openIssues(page, 'unavailable')
    const alpha = await cardFacts(page, 'domain-alpha')
    const beta = await cardFacts(page, 'domain-beta')
    const gamma = await cardFacts(page, 'domain-gamma')
    if (!alpha || alpha.state !== 'unavailable' || alpha.stateLabel !== 'Unavailable')
      fail(`unavailable: alpha state reads ${JSON.stringify(alpha && { state: alpha.state, label: alpha.stateLabel })}`)
    else if (!alpha.resume.includes('deferred or marked unavailable'))
      fail('unavailable: alpha resume guidance does not name the unavailable home')
    else if (!beta || beta.state !== 'unavailable') fail(`unavailable: deferred beta home state reads ${beta && beta.state}`)
    else if (!gamma || gamma.state !== 'ready') fail(`unavailable: gamma home state reads ${gamma && gamma.state}`)
    else log('unavailable: unavailable/deferred homes stay unavailable while a ready home stays available')

    const failedReads = await page
      .waitForFunction(
        () =>
          document.querySelectorAll('[data-testid="strategy-links-unavailable"]').length > 0 &&
          document.querySelectorAll('[data-testid="strategy-links-loading"]').length === 0,
        null,
        { timeout: 15000 },
      )
      .then(() => true)
      .catch(() => false)
    if (!failedReads) fail('unavailable: failed detail reads never showed as unavailable')
    else {
      const unavailableCount = await page.locator('[data-testid="strategy-links-unavailable"]').count()
      const decisionCount = await page.locator('[data-testid="strategy-linked-decision"]').count()
      if (unavailableCount < 2 || decisionCount !== 0)
        fail(`unavailable: expected unavailable markers and no decisions, got ${unavailableCount} markers and ${decisionCount} decisions`)
      else log('unavailable: failed detail reads show as unavailable with no guessed decisions')
    }

    report('unavailable-run')
  } finally {
    await ctx.close()
  }
}

// ---- 4b. Shared strategy discussion: one topic from every home, reader, redaction, refresh ----
{
  await reset()
  await strategy('?mode=default')
  const { ctx, page, report } = await newPage(1440, 900)
  try {
    await openIssues(page, 'shared')
    const sharedList = await page.evaluate(() => {
      const norm = (value) => (value || '').replace(/\s+/g, ' ').trim()
      const section = document.querySelector('[data-testid="strategy-shared-topics"]')
      const rows = [...document.querySelectorAll('[data-testid="strategy-shared-topic-row"]')]
      const buttons = [
        ...document.querySelectorAll('[data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-shared"]'),
      ]
      const homes = [...document.querySelectorAll('[data-testid="strategy-shared-home"]')].map((el) => ({
        id: el.getAttribute('data-home-id'),
        domain: el.getAttribute('data-home-domain'),
        text: norm(el.textContent),
      }))
      return {
        section: Boolean(section),
        rows: rows.length,
        buttons: buttons.length,
        sharedAttr: buttons[0]?.getAttribute('data-shared') || '',
        inDomainCard: document.querySelectorAll(
          '[data-testid="strategy-home"] [data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-shared"]',
        ).length,
        homes,
        summary: norm(document.querySelector('[data-testid="strategy-shared-summary"]')?.textContent),
        alphaOpenCount: norm(
          document.querySelector(
            '[data-testid="strategy-home"][data-domain="domain-alpha"] [data-testid="strategy-open-count"]',
          )?.textContent,
        ),
      }
    })
    if (
      !sharedList.section ||
      sharedList.rows !== 1 ||
      sharedList.buttons !== 1 ||
      sharedList.sharedAttr !== 'true' ||
      sharedList.inDomainCard !== 0
    ) {
      fail(`shared: shared topic is not listed once outside domain cards (${JSON.stringify(sharedList)})`)
    } else if (
      sharedList.homes.map((home) => home.domain).sort().join(',') !== 'domain-alpha,domain-beta,domain-gamma' ||
      sharedList.homes.some((home) => !home.text.includes(home.domain))
    ) {
      fail(`shared: participating homes read ${JSON.stringify(sharedList.homes)}`)
    } else if (!/Latest synthesis:/.test(sharedList.summary) || !/Malformed: 1/.test(sharedList.summary)) {
      fail(`shared: list summary is missing latest synthesis or malformed note (${sharedList.summary})`)
    } else if (!/1 open retained topic/.test(sharedList.alphaOpenCount)) {
      fail(`shared: shared topic changed the alpha open count (${sharedList.alphaOpenCount})`)
    } else {
      log('shared: topic is listed once with every participating home and excluded from domain cards')
    }

    const detailRequests = []
    page.on('request', (req) => {
      if (req.method() === 'GET' && new URL(req.url()).pathname === '/api/detail/fx-strategy-topic-shared') {
        detailRequests.push(req.url())
      }
    })
    const openedShared = await openDetail(
      page,
      page.locator('[data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-shared"]'),
      'Shared strategy discussion — alpha beta gamma',
      'shared-detail',
    )
    if (openedShared) {
      const ready = await page
        .waitForFunction(
          () => document.querySelector('[data-testid="strategy-discussion"]')?.getAttribute('data-board-state') === 'ready',
          null,
          { timeout: 10000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!ready) {
        fail('shared-detail: strategy discussion did not become ready')
      } else {
        const facts = await discussionFacts(page)
        if (
          facts.shared !== 'true' ||
          facts.homes.map((home) => home.domain).sort().join(',') !== 'domain-alpha,domain-beta,domain-gamma'
        ) {
          fail(`shared-detail: participating homes read ${JSON.stringify(facts.homes)}`)
        } else {
          log('shared-detail: all three participating homes are named')
        }

        const resumeOk =
          facts.resume.length === 3 &&
          facts.resume.every((item) => {
            const domain = item.domain
            return (
              domain &&
              item.text.includes(`Resume ${domain}`) &&
              item.text.includes('same native chat') &&
              item.text.includes('fresh chat') &&
              item.text.includes('does not launch a desktop app or prove that a session is active') &&
              !/ses_|https?:\/\//.test(item.text)
            )
          })
        if (!resumeOk) fail(`shared-detail: resume guidance reads ${JSON.stringify(facts.resume)}`)
        else log('shared-detail: resume guidance uses domain names only and never claims to launch a session')

        const latestOk =
          facts.latestSummary === 'Shared synthesis: adopt a reversible staged rollout with a checkpoint.' &&
          facts.latestBlock.includes('#7') &&
          facts.latestBlock.includes('fixture-synthesizer') &&
          facts.latestBlock.includes('model-fixture-synth') &&
          facts.latestBlock.includes('Synthesis evidence: staged rollout keeps rollback available.') &&
          facts.latestBlock.includes('Synthesis evidence: checkpoint metrics agreed across domains.') &&
          facts.latestBlock.includes('Confirm the checkpoint owner?') &&
          facts.coverage.includes('Covers comments through #6') &&
          facts.coverage.includes('4 covered') &&
          facts.coverage.includes('2 incremental')
        if (!latestOk) fail(`shared-detail: latest synthesis block reads ${JSON.stringify(facts.latestBlock)}`)
        else log('shared-detail: latest synthesis shows summary, actor/model, evidence, open question and coverage')

        const contributionKeys = facts.contributions.map((item) => item.key)
        if (
          contributionKeys.join(',') !== 'cap-alpha-post,cap-malformed' ||
          facts.contributions.map((item) => item.position).join(',') !== 'agree,unknown' ||
          !facts.contributions.some((item) => item.summary.includes('Domain alpha confirms the checkpoint proposal.')) ||
          !facts.contributions[0]?.text.includes('#8') ||
          !facts.contributions[1]?.text.includes('#9') ||
          facts.malformedCaptures < 1 ||
          !facts.malformedCount.includes('1 structured entry is malformed')
        ) {
          fail(`shared-detail: incremental contributions read ${JSON.stringify(facts.contributions)}`)
        } else {
          log('shared-detail: only post-synthesis contributions are incremental, with malformed capture flagged')
        }

        const dissentKeys = facts.dissent.map((item) => item.key)
        if (
          dissentKeys.join(',') !== 'cap-beta-amend,cap-gamma-object,cap-founder-uncertain' ||
          facts.dissent.map((item) => item.position).join(',') !== 'amend,object,uncertain' ||
          dissentKeys.includes('cap-alpha-agree') ||
          dissentKeys.includes('cap-alpha-post') ||
          !facts.dissentSection.includes('never treated as consensus')
        ) {
          fail(`shared-detail: dissent reads ${JSON.stringify(facts.dissent)}`)
        } else {
          log('shared-detail: dissent is distinct and never treated as consensus')
        }

        const questionText = facts.questions.join(' | ')
        const expectedQuestions = [
          'Should the rollout pause during the fixture freeze?',
          'Can the freeze move one week later?',
          'Which checkpoint proves the rollout is safe?',
          'Confirm the checkpoint owner?',
        ]
        if (
          facts.questions.length !== 4 ||
          expectedQuestions.some((needle) => !questionText.includes(needle)) ||
          !facts.questions[0].includes('Contribution #2') ||
          !facts.questions[0].includes('fixture-alpha') ||
          !facts.questions[3].includes('Synthesis #7') ||
          !facts.questions[3].includes('fixture-synthesizer')
        ) {
          fail(`shared-detail: aggregated open questions read ${JSON.stringify(facts.questions)}`)
        } else {
          log('shared-detail: open questions are aggregated and attributed')
        }

        const evidenceText = facts.evidence.join(' | ')
        const expectedEvidence = [
          'Evidence note alpha: baseline latency within target.',
          'Evidence note beta: staged migration reduces risk.',
          'Evidence note beta: rollback drill passed.',
          'Evidence note gamma: freeze conflicts with scheduled maintenance.',
          'Synthesis evidence: staged rollout keeps rollback available.',
          'Synthesis evidence: checkpoint metrics agreed across domains.',
          'Evidence note alpha: checkpoint metrics agreed.',
          'Evidence note incomplete: fields are missing.',
        ]
        if (
          facts.evidence.length !== 8 ||
          expectedEvidence.some((needle) => !evidenceText.includes(needle))
        ) {
          fail(`shared-detail: aggregated evidence reads ${JSON.stringify(facts.evidence)}`)
        } else {
          log('shared-detail: evidence is aggregated across captures and synthesis')
        }

        if (
          facts.historyCaptures !== 6 ||
          facts.historySyntheses !== 1 ||
          !facts.historyText.includes('Shared synthesis: adopt a reversible staged rollout with a checkpoint.') ||
          !facts.historyText.includes('Incomplete contribution missing model and position.')
        ) {
          fail(
            `shared-detail: full history reads ${facts.historyCaptures} captures / ${facts.historySyntheses} syntheses`,
          )
        } else {
          log('shared-detail: full chronological history includes every structured entry')
        }

        if (
          !facts.ignored.includes('Plain comments (1)') ||
          !facts.skipped.includes('(1)') ||
          facts.rawLeaks.length > 0 ||
          !facts.rawCommentSanitized ||
          !facts.structuredCommentSanitized
        ) {
          fail(
            `shared-detail: ignored/skipped/redaction state is wrong (leaks: ${JSON.stringify(facts.rawLeaks)})`,
          )
        } else {
          log('shared-detail: plain comments are ignored, binding blocks are omitted and raw markers/sessions are redacted')
        }

        const strayControls = facts.controls.filter(
          (control) => control.tag !== 'button' || control.testid !== 'strategy-discussion-refresh',
        )
        if (
          facts.controls.length !== 1 ||
          strayControls.length > 0 ||
          facts.beadControls !== 0 ||
          facts.reviewRequest
        ) {
          fail(
            `shared-detail: reader exposes write or unexpected controls (${JSON.stringify(facts.controls)}, beadControls=${facts.beadControls}, reviewRequest=${facts.reviewRequest})`,
          )
        } else {
          log('shared-detail: reader has only Refresh and strategy modal hides Bead controls and review request')
        }

        const meta = facts.metadata
        const metadataSensitiveOk =
          meta.session_id === '[redacted]' &&
          meta.binding === '[redacted]' &&
          meta.locator === '[redacted]' &&
          meta.root_ref === '[redacted]' &&
          meta.token === '[redacted]' &&
          meta.secret === '[redacted]' &&
          meta.ref === '[redacted]' &&
          meta.safe === 'fixture-safe-value' &&
          meta.repo === 'fixture-repo-safe' &&
          typeof meta.nested === 'string' &&
          meta.nested.includes('[redacted]') &&
          meta.nested.includes('fixture-nested-safe') &&
          typeof meta.note === 'string' &&
          meta.note.includes('[redacted]')
        const boundaryOk =
          !facts.draftCard &&
          !facts.reviewPrompt &&
          !facts.evidenceLinks &&
          !facts.dominantSignal &&
          !facts.peerReviewsSection &&
          facts.peerReviewCount === 0 &&
          !facts.blockedByLabel &&
          !facts.blocksLabel &&
          facts.description.includes('Safe description note.') &&
          (facts.description.match(/https?:\/\/[^\s"'<>)]+/g) || []).some((url) => url === 'https://github.com/example/fixture/pull/12') &&
          facts.description.includes('[redacted]') &&
          metadataSensitiveOk
        if (!boundaryOk) {
          fail(
            `shared-boundary: read-only redaction state is wrong (${JSON.stringify({
              draftCard: facts.draftCard,
              reviewPrompt: facts.reviewPrompt,
              evidenceLinks: facts.evidenceLinks,
              dominantSignal: facts.dominantSignal,
              peerReviewsSection: facts.peerReviewsSection,
              peerReviewCount: facts.peerReviewCount,
              blockedByLabel: facts.blockedByLabel,
              blocksLabel: facts.blocksLabel,
              description: facts.description,
              metadata: meta,
            })})`,
          )
        } else {
          log(
            'shared-boundary: strategy modal hides review prompt, draft card, evidence, signal, peer reviews and related blockers, and redacts metadata/description/owner/author',
          )
        }

        const detailBefore = detailRequests.length
        await strategy('?mode=default&later=1')
        await page.locator('[data-testid="strategy-discussion-refresh"]').click()
        const refreshed = await page
          .waitForFunction(
            () =>
              Boolean(
                document.querySelector(
                  '[data-testid="strategy-discussion"] [data-testid="strategy-contribution"][data-capture-key="cap-refresh-later"]',
                ),
              ),
            null,
            { timeout: 10000 },
          )
          .then(() => true)
          .catch(() => false)
        if (!refreshed) {
          fail('shared-refresh: later contribution did not appear in the open dialog')
        } else {
          const after = await discussionFacts(page)
          const keys = after.contributions.map((item) => item.key)
          if (
            !after.dialogOpen ||
            !after.present ||
            keys.join(',') !== 'cap-alpha-post,cap-malformed,cap-refresh-later' ||
            !after.contributions.some((item) =>
              item.summary.includes('Later contribution surfaced after refresh: domain beta objects to the checkpoint date.'),
            ) ||
            !after.questions.some((question) => question.includes('Should the checkpoint move one day earlier?')) ||
            after.historyCaptures !== 7 ||
            detailRequests.length <= detailBefore
          ) {
            fail(
              `shared-refresh: in-place refresh state is wrong (keys=${keys.join(',')}, history=${after.historyCaptures}, detailCalls=${detailRequests.length - detailBefore})`,
            )
          } else {
            log('shared-refresh: refresh re-fetched detail and surfaced the later contribution in place')
          }
        }

        if (SHOTS) {
          await settle(page)
          await page.screenshot({ path: path.join(SHOTS, 'strategy-homes-discussion-1440x900.png') })
          log('shared-detail: review PNG written')
        }
      }
      await closeDetail(page, 'shared-detail')
    }
    report('shared-run')
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 4c. Legacy, unlinked and domain-less topics keep explicit missing-data states ----
{
  await reset()
  await strategy('?mode=default')
  const { ctx, page, report } = await newPage(1440, 900)
  try {
    await openIssues(page, 'discussion-legacy')
    const openedLegacy = await openDetail(
      page,
      page.locator('[data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-alpha-open"]'),
      'Retained topic — domain alpha',
      'legacy-discussion',
    )
    if (openedLegacy) {
      const ready = await page
        .waitForFunction(
          () => document.querySelector('[data-testid="strategy-discussion"]')?.getAttribute('data-board-state') === 'ready',
          null,
          { timeout: 10000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!ready) {
        fail('legacy-discussion: reader did not become ready')
      } else {
        const facts = await discussionFacts(page)
        if (facts.shared !== 'false') fail(`legacy-discussion: legacy topic shared attr reads ${facts.shared}`)
        else if (
          !facts.noHomes.includes('No linked homes') ||
          !facts.noHomes.includes('legacy single topic or unlinked record is still readable')
        ) {
          fail(`legacy-discussion: no-homes state reads ${facts.noHomes}`)
        } else if (!facts.noSynthesis.includes('No synthesis yet')) {
          fail(`legacy-discussion: no-synthesis state reads ${facts.noSynthesis}`)
        } else if (!facts.noCaptures.includes('No contributions yet')) {
          fail(`legacy-discussion: no-captures state reads ${facts.noCaptures}`)
        } else if (
          !facts.noDissent.includes('No object, amend or uncertain') ||
          !facts.noQuestions.includes('No open questions recorded') ||
          !facts.noEvidence.includes('No evidence recorded') ||
          !facts.noHistory.includes('No structured history yet')
        ) {
          fail('legacy-discussion: empty dissent/question/evidence/history states are missing')
        } else if (
          facts.resume.length !== 1 ||
          facts.resume[0].domain !== 'domain-alpha' ||
          !facts.resume[0].text.includes('Resume domain-alpha')
        ) {
          fail(`legacy-discussion: resume guidance reads ${JSON.stringify(facts.resume)}`)
        } else if (
          facts.controls.length !== 1 ||
          facts.controls[0].testid !== 'strategy-discussion-refresh' ||
          facts.beadControls !== 0 ||
          facts.reviewRequest
        ) {
          fail('legacy-discussion: legacy strategy modal exposes write controls')
        } else if (
          facts.rawLeaks.length > 0 ||
          facts.draftCard ||
          facts.reviewPrompt ||
          facts.evidenceLinks ||
          facts.dominantSignal ||
          facts.peerReviewsSection ||
          facts.blockedByLabel ||
          !facts.blocksLabel
        ) {
          fail(
            `legacy-discussion: strategy read-only boundary reads wrong (leaks=${JSON.stringify(facts.rawLeaks)}, blockedBy=${facts.blockedByLabel}, blocks=${facts.blocksLabel})`,
          )
        } else {
          log(
            'legacy: unlinked single topic stays readable with explicit no-synthesis/no-captures/no-homes states and related links stay non-blocking',
          )
        }
      }
      await closeDetail(page, 'legacy-discussion')
    }

    const openedUnbound = await openDetail(
      page,
      page.locator(
        '[data-testid="strategy-unbound-topics"] [data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-unbound"]',
      ),
      'Unbound retained topic',
      'unbound-discussion',
    )
    if (openedUnbound) {
      const ready = await page
        .waitForFunction(
          () => document.querySelector('[data-testid="strategy-discussion"]')?.getAttribute('data-board-state') === 'ready',
          null,
          { timeout: 10000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!ready) {
        fail('unbound-discussion: reader did not become ready')
      } else {
        const facts = await discussionFacts(page)
        if (facts.shared !== 'false' || facts.homes.length !== 0) {
          fail(`unbound-discussion: homes read ${JSON.stringify(facts.homes)}`)
        } else if (!facts.resumeMissing.includes('No domain name is available for this topic')) {
          fail(`unbound-discussion: resume missing state reads ${facts.resumeMissing}`)
        } else if (!facts.noSynthesis.includes('No synthesis yet') || !facts.noCaptures.includes('No contributions yet')) {
          fail('unbound-discussion: missing synthesis/capture states are absent')
        } else if (
          facts.controls.length !== 1 ||
          facts.controls[0].testid !== 'strategy-discussion-refresh' ||
          facts.beadControls !== 0 ||
          facts.reviewRequest
        ) {
          fail('unbound-discussion: domain-less strategy modal exposes write controls')
        } else {
          log('unbound: domain-less topic shows explicit no-resume, no-synthesis and no-captures states')
        }
      }
      await closeDetail(page, 'unbound-discussion')
    }
    report('discussion-legacy-run')
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 4c2. A strategy home is never a discussion reader, even with capture markers ----
{
  await reset()
  await strategy('?mode=default')
  const { ctx, page, report } = await newPage(1440, 900)
  try {
    await openIssues(page, 'gamma-home')
    const opened = await openDetail(
      page,
      page.locator('[data-testid="strategy-home-open"][data-home-id="fx-strategy-home-gamma"]'),
      'Strategy home — domain gamma',
      'gamma-home',
    )
    if (opened) {
      await settle(page)
      const facts = await page.evaluate(() => {
        const dialog = document.querySelector('[role="dialog"]')
        const dialogText = dialog?.textContent || ''
        return {
          hasDiscussion: Boolean(document.querySelector('[data-testid="strategy-discussion"]')),
          noHomes: dialogText.includes('No linked homes'),
          noSynthesis: dialogText.includes('No synthesis yet'),
          structuredSanitized: dialogText.includes('Structured strategy comment — parsed in the shared discussion.'),
          draftCard: Boolean(dialog?.querySelector('[data-testid="issue-draft-card"]')),
          reviewPrompt: Boolean(dialog?.querySelector('[aria-label="Copy review prompt"]')),
          rawLeaks: ['STRATEGY_CAPTURE', 'CAPTURE_KEY', 'cap-home-gamma', 'fixture-gamma-home', 'model-fixture-home'].filter(
            (token) => dialogText.includes(token),
          ),
        }
      })
      if (facts.hasDiscussion) {
        fail('gamma-home: a strategy home opened a strategy discussion reader')
      } else if (facts.noHomes || facts.noSynthesis) {
        fail(
          `gamma-home: home detail shows discussion missing states (noHomes=${facts.noHomes}, noSynthesis=${facts.noSynthesis})`,
        )
      } else if (!facts.structuredSanitized || facts.rawLeaks.length > 0 || facts.draftCard || facts.reviewPrompt) {
        fail(`gamma-home: home detail is not read-only/sanitized (${JSON.stringify(facts)})`)
      } else {
        log('gamma-home: strategy home carries capture markers without opening a discussion reader and stays read-only')
      }
      await closeDetail(page, 'gamma-home')
    }
    report('gamma-home-run')
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 4d. THROUGH mismatch stays explicit and hides no captures ----
{
  await reset()
  await strategy('?mode=default&mismatch=1')
  const { ctx, page, report } = await newPage(1440, 900)
  try {
    await openIssues(page, 'discussion-mismatch')
    const opened = await openDetail(
      page,
      page.locator('[data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-shared"]'),
      'Shared strategy discussion — alpha beta gamma',
      'mismatch-discussion',
    )
    if (opened) {
      const ready = await page
        .waitForFunction(
          () => document.querySelector('[data-testid="strategy-discussion"]')?.getAttribute('data-board-state') === 'ready',
          null,
          { timeout: 10000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!ready) {
        fail('mismatch-discussion: reader did not become ready')
      } else {
        const facts = await discussionFacts(page)
        if (facts.latestKey !== 'syn-shared-mismatch') {
          fail(`mismatch-discussion: latest synthesis key reads ${facts.latestKey}`)
        } else if (!facts.coverage.includes('Covers comments through #99') || !facts.coverage.includes('out of range')) {
          fail(`mismatch-discussion: coverage note reads ${facts.coverage}`)
        } else if (
          !facts.warning.includes('exceeds the') ||
          !facts.warning.includes('all are shown as contributions')
        ) {
          fail(`mismatch-discussion: coverage warning reads ${facts.warning}`)
        } else if (
          facts.contributions.length !== 6 ||
          !facts.contributions.some((item) => item.key === 'cap-alpha-agree') ||
          !facts.contributions.some((item) => item.key === 'cap-malformed') ||
          facts.dissent.length !== 3
        ) {
          fail(
            `mismatch-discussion: captures are hidden or misclassified (${facts.contributions.map((item) => item.key).join(',')})`,
          )
        } else {
          log('mismatch: THROUGH out-of-range is explicit and all 6 captures stay visible as contributions')
        }
      }
      await closeDetail(page, 'mismatch-discussion')
    }
    report('discussion-mismatch-run')
  } finally {
    await ctx.close()
    await reset()
  }
}
// ---- 4e. Stepping topics cancels in-flight refresh and clears stale errors ----
{
  await reset()
  await strategy('?mode=default')
  const { ctx, page, report } = await newPage(1440, 900, { allowServerErrors: true })
  try {
    await openIssues(page, 'stepping')
    const opened = await openDetail(
      page,
      page.locator('[data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-shared"]'),
      'Shared strategy discussion — alpha beta gamma',
      'stepping-shared',
    )
    if (opened) {
      const ready = await page
        .waitForFunction(
          () => document.querySelector('[data-testid="strategy-discussion"]')?.getAttribute('data-board-state') === 'ready',
          null,
          { timeout: 10000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!ready) fail('stepping: shared reader did not become ready')
      else {
        await strategy('?mode=default&fail=fx-strategy-topic-shared')
        await page.locator('[data-testid="strategy-discussion-refresh"]').click()
        const errored = await page
          .waitForFunction(
            () => {
              const el = document.querySelector('[data-testid="strategy-discussion-refresh-error"]')
              return Boolean(el && (el.textContent || '').includes('Fixture: detail read failed'))
            },
            null,
            { timeout: 8000 },
          )
          .then(() => true)
          .catch(() => false)
        if (!errored) {
          fail('stepping: failed refresh did not surface the refresh error')
        } else {
          await page.getByRole('button', { name: 'Next issue (Alt+Down)' }).click()
          const stepped = await page
            .waitForFunction(
              () => {
                const root = document.querySelector('[data-testid="strategy-discussion"]')
                return (
                  root?.getAttribute('data-topic-id') === 'fx-strategy-topic-unbound' &&
                  root?.getAttribute('data-board-state') === 'ready' &&
                  Boolean(root.querySelector('[data-testid="strategy-discussion-resume-missing"]'))
                )
              },
              null,
              { timeout: 10000 },
            )
            .then(() => true)
            .catch(() => false)
          if (!stepped) {
            fail('stepping: next-issue did not open the unbound strategy topic')
          } else {
            const stale = await page.evaluate(() => {
              const dialogText = document.querySelector('[role="dialog"]')?.textContent || ''
              return {
                error: document.querySelector('[data-testid="strategy-discussion-refresh-error"]')?.textContent || '',
                sharedSummary: dialogText.includes(
                  'Shared synthesis: adopt a reversible staged rollout with a checkpoint.',
                ),
                sharedTitle: dialogText.includes('Shared strategy discussion — alpha beta gamma'),
              }
            })
            if (stale.error || stale.sharedSummary || stale.sharedTitle) {
              fail(`stepping: stale refresh error/content survived the step (${JSON.stringify(stale)})`)
            } else {
              log('stepping: a failed refresh error is cleared and replaced by the next topic without stale content')
            }
          }
        }

        // Slow in-flight refresh from shared must not overwrite the next topic.
        await strategy('?mode=default')
        await page.getByRole('button', { name: 'Previous issue (Alt+Up)' }).click()
        const backToShared = await page
          .waitForFunction(
            () => {
              const root = document.querySelector('[data-testid="strategy-discussion"]')
              return (
                root?.getAttribute('data-topic-id') === 'fx-strategy-topic-shared' &&
                root?.getAttribute('data-board-state') === 'ready' &&
                Boolean(root.querySelector('[data-testid="strategy-latest-synthesis"]'))
              )
            },
            null,
            { timeout: 10000 },
          )
          .then(() => true)
          .catch(() => false)
        if (!backToShared) {
          fail('stepping: could not step back to the shared topic')
        } else {
          await strategy('?mode=default&slow=fx-strategy-topic-shared&delay=1500')
          const slowRequest = page.waitForRequest(
            (req) =>
              req.method() === 'GET' && new URL(req.url()).pathname === '/api/detail/fx-strategy-topic-shared',
            { timeout: 5000 },
          )
          await page.locator('[data-testid="strategy-discussion-refresh"]').click()
          const slowStarted = await slowRequest.then(() => true).catch(() => false)
          if (!slowStarted) {
            fail('stepping: slow refresh request never started')
          } else {
            await page.getByRole('button', { name: 'Next issue (Alt+Down)' }).click()
            const nextReady = await page
              .waitForFunction(
                () => {
                  const root = document.querySelector('[data-testid="strategy-discussion"]')
                  return (
                    root?.getAttribute('data-topic-id') === 'fx-strategy-topic-unbound' &&
                    root?.getAttribute('data-board-state') === 'ready' &&
                    Boolean(root.querySelector('[data-testid="strategy-discussion-resume-missing"]'))
                  )
                },
                null,
                { timeout: 10000 },
              )
              .then(() => true)
              .catch(() => false)
            if (!nextReady) {
              fail('stepping: next topic did not load while a slow refresh was in flight')
            } else {
              await page.waitForTimeout(1800)
              const afterSlow = await page.evaluate(() => {
                const root = document.querySelector('[data-testid="strategy-discussion"]')
                const dialogText = document.querySelector('[role="dialog"]')?.textContent || ''
                return {
                  topicId: root?.getAttribute('data-topic-id') || '',
                  resumeMissing: Boolean(
                    root.querySelector('[data-testid="strategy-discussion-resume-missing"]'),
                  ),
                  sharedSummary: dialogText.includes(
                    'Shared synthesis: adopt a reversible staged rollout with a checkpoint.',
                  ),
                  sharedTitle: dialogText.includes('Shared strategy discussion — alpha beta gamma'),
                  error: document.querySelector('[data-testid="strategy-discussion-refresh-error"]')?.textContent || '',
                }
              })
              if (
                afterSlow.topicId !== 'fx-strategy-topic-unbound' ||
                !afterSlow.resumeMissing ||
                afterSlow.sharedSummary ||
                afterSlow.sharedTitle ||
                afterSlow.error
              ) {
                fail(`stepping: slow shared refresh overwrote the next topic (${JSON.stringify(afterSlow)})`)
              } else {
                log('stepping: in-flight refresh from the previous topic is discarded after stepping')
              }
            }
          }
        }
      }
      await closeDetail(page, 'stepping-detail')
    }
    report('stepping-run')
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 4f. Live revision refresh only advances the same open topic ----
{
  await reset()
  await strategy('?mode=default&live=1')
  const { ctx, page, report } = await newPage(1440, 900)
  try {
    await openIssues(page, 'live-revision')
    const sharedRequests = []
    page.on('request', (req) => {
      if (req.method() === 'GET' && new URL(req.url()).pathname === '/api/detail/fx-strategy-topic-shared') {
        sharedRequests.push(Date.now())
      }
    })
    const openedUnbound = await openDetail(
      page,
      page.locator(
        '[data-testid="strategy-unbound-topics"] [data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-unbound"]',
      ),
      'Unbound retained topic',
      'live-unbound',
    )
    if (openedUnbound) {
      const ready = await page
        .waitForFunction(
          () => {
            const root = document.querySelector('[data-testid="strategy-discussion"]')
            return (
              root?.getAttribute('data-topic-id') === 'fx-strategy-topic-unbound' &&
              root?.getAttribute('data-board-state') === 'ready' &&
              Boolean(root.querySelector('[data-testid="strategy-discussion-resume-missing"]'))
            )
          },
          null,
          { timeout: 10000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!ready) {
        fail('live: unbound reader did not become ready')
      } else {
        await page.waitForTimeout(300)
        const baseline = sharedRequests.length
        await page.getByRole('button', { name: 'Previous issue (Alt+Up)' }).click()
        const stepped = await page
          .waitForFunction(
            () => {
              const root = document.querySelector('[data-testid="strategy-discussion"]')
              return (
                root?.getAttribute('data-topic-id') === 'fx-strategy-topic-shared' &&
                root?.getAttribute('data-board-state') === 'ready' &&
                Boolean(root.querySelector('[data-testid="strategy-latest-synthesis"]'))
              )
            },
            null,
            { timeout: 10000 },
          )
          .then(() => true)
          .catch(() => false)
        if (!stepped) {
          fail('live: stepping to the shared topic did not load its discussion')
        } else {
          await page.waitForTimeout(600)
          const stepRequests = sharedRequests.length - baseline
          if (stepRequests !== 1) {
            fail(`live: stepping to a topic with a live revision issued ${stepRequests} detail requests, expected 1`)
          } else {
            log('live: stepping to a topic with a live revision fetches detail once with no redundant refresh')
          }
          const beforeBump = sharedRequests.length
          const bumped = await strategy('?mode=default&live=1&later=1&bump=1')
          if (!bumped.ok) fail('live: bump fixture request failed')
          const surfaced = await page
            .waitForFunction(
              () =>
                Boolean(
                  document.querySelector(
                    '[data-testid="strategy-discussion"] [data-testid="strategy-contribution"][data-capture-key="cap-refresh-later"]',
                  ),
                ),
              null,
              { timeout: 10000 },
            )
            .then(() => true)
            .catch(() => false)
          if (!surfaced) {
            fail('live: advancing the live revision did not refresh the same open topic')
          } else {
            const after = await discussionFacts(page)
            if (
              after.topicId !== 'fx-strategy-topic-shared' ||
              !after.contributions.some((item) => item.key === 'cap-refresh-later') ||
              after.historyCaptures !== 7 ||
              after.boardState !== 'ready' ||
              sharedRequests.length <= beforeBump
            ) {
              fail(
                `live: same-topic refresh state is wrong (topic=${after.topicId}, keys=${after.contributions.map((item) => item.key).join(',')}, history=${after.historyCaptures}, requests=${sharedRequests.length - beforeBump})`,
              )
            } else {
              log('live: advancing the revision on the same open topic refreshes detail in place and surfaces the later contribution')
            }
          }
        }
      }
      await closeDetail(page, 'live-detail')
    }
    report('live-revision-run')
  } finally {
    await ctx.close()
    await reset()
  }
}
// ---- 6. No non-refresh write request was issued by the whole run ----------------------
if (writeRequests.length) fail(`read-only: non-refresh write requests were issued: ${JSON.stringify(writeRequests.slice(0, 5))}`)
else log('read-only: no non-refresh write request was issued across the run')

// ---- 7. Screenshots and overflow at all three viewports ------------------------------
const VIEWPORTS = [
  [3440, 1440],
  [1440, 900],
  [390, 844],
]
for (const [width, height] of VIEWPORTS) {
  const tag = `${width}x${height}`
  await reset()
  await strategy('?mode=default')
  const { ctx, page, report } = await newPage(width, height)
  try {
    await openIssues(page, `viewport-${tag}`)
    const count = await page.locator('[data-testid="strategy-home"]').count()
    if (count !== 3) fail(`${tag}: expected 3 strategy homes, found ${count}`)
    else log(`${tag}: three strategy homes render`)
    const alpha = await cardFacts(page, 'domain-alpha')
    if (!alpha || !alpha.resume.includes('Resume domain-alpha') || !alpha.resume.includes('does not launch a desktop app'))
      fail(`${tag}: resume guidance is missing or wrong`)
    else log(`${tag}: resume guidance is present by domain name only`)

    const overflow = await page.evaluate(() => {
      const section = document.querySelector('[data-testid="strategy-homes"]')
      const cards = [...document.querySelectorAll('[data-testid="strategy-home"], [data-testid="strategy-unbound-topics"]')]
      return {
        page: document.documentElement.scrollWidth > window.innerWidth + 1,
        section: section ? section.scrollWidth > section.clientWidth + 1 : false,
        cards: cards.filter((c) => c.getBoundingClientRect().right > window.innerWidth + 1).length,
      }
    })
    if (overflow.page || overflow.section || overflow.cards) fail(`${tag}: horizontal overflow ${JSON.stringify(overflow)}`)
    else log(`${tag}: no horizontal overflow in the strategy section`)

    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, `strategy-homes-${tag}.png`) })
      log(`${tag}: review PNG written`)
    }

    const openedShared = await openDetail(
      page,
      page.locator('[data-testid="strategy-topic"][data-topic-id="fx-strategy-topic-shared"]'),
      'Shared strategy discussion — alpha beta gamma',
      `viewport-shared-${tag}`,
    )
    if (openedShared) {
      const ready = await page
        .waitForFunction(
          () => document.querySelector('[data-testid="strategy-discussion"]')?.getAttribute('data-board-state') === 'ready',
          null,
          { timeout: 10000 },
        )
        .then(() => true)
        .catch(() => false)
      if (!ready) {
        fail(`${tag}: shared discussion reader did not become ready`)
      } else {
        const overflow = await page.evaluate(() => {
          const dialog = document.querySelector('[role="dialog"]')
          const discussion = document.querySelector('[data-testid="strategy-discussion"]')
          return {
            page: document.documentElement.scrollWidth > window.innerWidth + 1,
            dialog: dialog ? dialog.scrollWidth > dialog.clientWidth + 1 : false,
            discussion: discussion ? discussion.scrollWidth > discussion.clientWidth + 1 : false,
          }
        })
        if (overflow.page || overflow.dialog || overflow.discussion) {
          fail(`${tag}: horizontal overflow in shared discussion detail ${JSON.stringify(overflow)}`)
        } else {
          log(`${tag}: no horizontal overflow in shared discussion detail`)
        }
        if (SHOTS) {
          await settle(page)
          await page.screenshot({ path: path.join(SHOTS, `strategy-homes-discussion-${tag}.png`) })
          log(`${tag}: shared discussion review PNG written`)
        }
      }
      await closeDetail(page, `viewport-shared-${tag}`)
    }
    report(`viewport-${tag}`)
  } finally {
    await ctx.close()
    await reset()
  }
}

await browser.close()
if (failures.length) {
  console.error(`strategy-homes: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('strategy-homes: read-only discovery, retained topics, detail reuse, filter, refresh and screenshots passed')