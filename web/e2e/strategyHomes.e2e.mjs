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
 *   6. the strategy section exposes no bind, send, answer, worker, gate or write
 *      control, and the whole run issues no non-refresh write request;
 *   7. no horizontal overflow and review PNGs at 3440x1440, 1440x900 and
 *      390x844 in SHOTS_DIR (strategy-homes-<WxH>.png, plus one detail shot).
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

async function newPage(width, height, { allowNotFound = false } = {}) {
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
    const real = errors.filter((e) => !(allowNotFound && /404|Failed to load resource/.test(e)))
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

    // Read-only structural audit: every control in the section is filter or open-detail.
    const controls = await page
      .locator(
        '[data-testid="strategy-homes"] button, [data-testid="strategy-homes"] a, [data-testid="strategy-homes"] input, [data-testid="strategy-homes"] select, [data-testid="strategy-homes"] textarea',
      )
      .evaluateAll((els) =>
        els.map((el) => ({
          tag: el.tagName.toLowerCase(),
          testid: el.getAttribute('data-testid') || '',
          text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48),
        })),
      )
    const allowedControls = new Set(['strategy-filter-toggle', 'strategy-home-open', 'strategy-topic', 'strategy-linked-decision'])
    const stray = controls.filter((c) => c.tag !== 'button' || !allowedControls.has(c.testid))
    if (stray.length) fail(`read-only: strategy section exposes unexpected controls: ${JSON.stringify(stray.slice(0, 5))}`)
    else log(`read-only: all ${controls.length} strategy controls are filter or open-detail buttons`)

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