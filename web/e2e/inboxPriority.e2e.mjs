/**
 * Home inbox alert priority-ranking gate against the synthetic fixture backend.
 *
 *   node e2e/inboxPriority.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Alerts arrive with System-1 decision-model metadata (`priority_score`,
 * `priority_tier`, `noul_scores`). Gates:
 *   1. Alerts section rows rank by `priority_score` desc, then severity
 *      (critical > error > warn > info), then recency; active error/critical
 *      alerts always stay in Alerts even when scored low;
 *   2. alert rows in Updates rank by the same comparator while feed rows keep
 *      their recency order;
 *   3. when priority metadata is absent/unavailable, both sections fall back
 *      cleanly to severity then recency without dropping any alert;
 *   4. no horizontal overflow, and review PNGs land in SHOTS_DIR:
 *      inbox-priority-3440x1440.png, inbox-priority-1440x900.png and
 *      inbox-priority-390x844.png (the inbox-priority-shots artifact).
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
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const agoMin = (m) => new Date(Date.now() - m * 60_000).toISOString()

const makeAlert = (key, severity, over = {}) => ({
  version: 1,
  key,
  severity,
  status: 'active',
  source: 'fixture',
  repo: 'lumen-park',
  bead: 'fx-alert',
  summary: `Synthetic ${key}`,
  action: `Inspect ${key}`,
  created_at: agoMin(45),
  updated_at: agoMin(10),
  resolved_at: null,
  ttl_seconds: 86_400,
  needs_founder: false,
  ...over,
})

const SCORED_ALERTS = [
  // Alerts section (active error/critical): scores outrank recency.
  makeAlert('prio-low-error', 'error', {
    updated_at: agoMin(1),
    priority_score: 0.35,
    priority_tier: 'normal',
    noul_scores: { needs_founder_action: 0.2, active_p0_p1_blocker: 0.9, self_healed_or_routine: 0.8, lead_can_resolve_alone: 0.4 },
  }),
  makeAlert('prio-top-critical', 'critical', {
    updated_at: agoMin(30),
    priority_score: 0.92,
    priority_tier: 'top',
    noul_scores: { needs_founder_action: 0.95, active_p0_p1_blocker: 0.9, self_healed_or_routine: 0.05, lead_can_resolve_alone: 0.1 },
  }),
  makeAlert('prio-tie-error-old', 'error', {
    updated_at: agoMin(20),
    priority_score: 0.7,
    priority_tier: 'top',
    noul_scores: { needs_founder_action: 0.8, active_p0_p1_blocker: 0.8, self_healed_or_routine: 0.1, lead_can_resolve_alone: 0.2 },
  }),
  makeAlert('prio-tie-critical', 'critical', {
    updated_at: agoMin(12),
    priority_score: 0.7,
    priority_tier: 'top',
    noul_scores: { needs_founder_action: 0.8, active_p0_p1_blocker: 0.8, self_healed_or_routine: 0.1, lead_can_resolve_alone: 0.2 },
  }),
  makeAlert('prio-tie-error-new', 'error', {
    updated_at: agoMin(2),
    priority_score: 0.7,
    priority_tier: 'top',
    noul_scores: { needs_founder_action: 0.8, active_p0_p1_blocker: 0.8, self_healed_or_routine: 0.1, lead_can_resolve_alone: 0.2 },
  }),
  // Updates alert rows (warn/info): score outranks recency; tie-break severity.
  makeAlert('prio-warn-routine', 'warn', {
    updated_at: agoMin(0.5),
    priority_score: 0.05,
    priority_tier: 'low',
    noul_scores: { needs_founder_action: 0.05, active_p0_p1_blocker: 0.05, self_healed_or_routine: 0.95, lead_can_resolve_alone: 0.9 },
  }),
  makeAlert('prio-info-tie', 'info', {
    updated_at: agoMin(1),
    priority_score: 0.4,
    priority_tier: 'normal',
    noul_scores: { needs_founder_action: 0.4, active_p0_p1_blocker: 0.4, self_healed_or_routine: 0.3, lead_can_resolve_alone: 0.4 },
  }),
  makeAlert('prio-warn-tie', 'warn', {
    updated_at: agoMin(10),
    priority_score: 0.4,
    priority_tier: 'normal',
    noul_scores: { needs_founder_action: 0.4, active_p0_p1_blocker: 0.4, self_healed_or_routine: 0.3, lead_can_resolve_alone: 0.4 },
  }),
  makeAlert('prio-warn-urgent', 'warn', {
    updated_at: agoMin(25),
    priority_score: 0.88,
    priority_tier: 'top',
    noul_scores: { needs_founder_action: 0.9, active_p0_p1_blocker: 0.7, self_healed_or_routine: 0.05, lead_can_resolve_alone: 0.1 },
  }),
]

const FALLBACK_ALERTS = [
  // No priority_score / priority_tier: honest unavailable fallback.
  makeAlert('prio-fb-error-new', 'error', { updated_at: agoMin(1), priority_unavailable: true }),
  makeAlert('prio-fb-critical-old', 'critical', { updated_at: agoMin(30), priority_unavailable: true }),
  makeAlert('prio-fb-critical-new', 'critical', { updated_at: agoMin(2), priority_unavailable: true }),
  makeAlert('prio-fb-info-new', 'info', { updated_at: agoMin(0.5), priority_unavailable: true }),
  makeAlert('prio-fb-warn-old', 'warn', { updated_at: agoMin(20), priority_unavailable: true }),
  makeAlert('prio-fb-warn-new', 'warn', { updated_at: agoMin(1), priority_unavailable: true }),
]

const SCORED_EXPECT = {
  alerts: [
    'alert:prio-top-critical',
    'alert:prio-tie-critical',
    'alert:prio-tie-error-new',
    'alert:prio-tie-error-old',
    'alert:prio-low-error',
  ],
  updates: [
    'alert:prio-warn-urgent',
    'alert:prio-warn-tie',
    'alert:prio-info-tie',
    'alert:prio-warn-routine',
  ],
}

const FALLBACK_EXPECT = {
  alerts: ['alert:prio-fb-critical-new', 'alert:prio-fb-critical-old', 'alert:prio-fb-error-new'],
  updates: ['alert:prio-fb-warn-new', 'alert:prio-fb-warn-old', 'alert:prio-fb-info-new'],
}

const SYNTHETIC_CLOSED = [
  { id: 'fx-prio-shipped-1', title: 'Shipped: Synthetic priority fix 1', priority: 1, closed_at: agoMin(12), age: '12m' },
  { id: 'fx-prio-shipped-2', title: 'Shipped: Synthetic priority fix 2', priority: 1, closed_at: agoMin(18), age: '18m' },
]
const SYNTHETIC_ACTIVITY = [
  {
    id: 'fx-prio-comment-1',
    time: agoMin(15),
    created_at: agoMin(15),
    author_display: 'Fixture lead',
    author_lead: 'lumen-park:oc',
    issue_lead: 'lumen-park:oc',
    issue_id: 'fx-prio-comment-issue-1',
    kind: 'result',
    detail: 'Comment on synthetic PR #601',
  },
  {
    id: 'fx-prio-comment-2',
    time: agoMin(22),
    created_at: agoMin(22),
    author_display: 'Fixture lead',
    author_lead: 'lumen-park:oc',
    issue_lead: 'lumen-park:oc',
    issue_id: 'fx-prio-comment-issue-2',
    kind: 'result',
    detail: 'Comment on synthetic PR #602',
  },
]

const OVERFLOW = (page) =>
  page.evaluate(() => {
    const root = document.documentElement
    return root.scrollWidth > window.innerWidth + 1
      ? `document scrollWidth ${root.scrollWidth} > ${window.innerWidth}`
      : ''
  })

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
  await page.waitForTimeout(100)
}

/** Intercept fixture endpoints so the inbox sees only our synthetic payload. */
async function injectSyntheticFixture(ctx, state) {
  const jsonBody = async (route, mutate) => {
    const response = await route.fetch()
    const body = await response.json()
    mutate(body)
    await route.fulfill({ response, json: body })
  }
  await ctx.route('**/api/queue', (route) =>
    jsonBody(route, (body) => {
      body.items = []
      body.counts = {}
      body.intents = []
      body.alerts = state.alerts
    }),
  )
  await ctx.route('**/api/alerts', (route) => route.fulfill({ json: { alerts: state.alerts } }))
  await ctx.route('**/api/board', (route) =>
    jsonBody(route, (body) => {
      body.closed = SYNTHETIC_CLOSED
      body.activity = SYNTHETIC_ACTIVITY
    }),
  )
  await ctx.route('**/api/scopes*', (route) =>
    jsonBody(route, (body) => {
      body.products = []
    }),
  )
  await ctx.route('**/api/review-targets', (route) =>
    jsonBody(route, (body) => {
      body.targets = []
    }),
  )
}

async function waitForInbox(page) {
  const inbox = page.locator('.am-view [data-testid="unified-inbox"]')
  await inbox.waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
  return inbox
}

async function readSectionAlertIds(inbox, section) {
  return inbox
    .locator(`[data-testid="inbox-section-${section}"] [data-testid="inbox-update-row"]`)
    .evaluateAll((els) =>
      els
        .map((el) => el.getAttribute('data-id'))
        .filter((id) => id && id.startsWith('alert:')),
    )
}

async function checkScenario(page, inbox, tag, scenario, expected) {
  const alertsIds = await readSectionAlertIds(inbox, 'alerts')
  if (JSON.stringify(alertsIds) !== JSON.stringify(expected.alerts)) {
    fail(`${tag} ${scenario}: Alerts order ${JSON.stringify(alertsIds)} != ${JSON.stringify(expected.alerts)}`)
  } else {
    log(`${tag} ${scenario}: Alerts rows ranked as expected`)
  }
  const updateIds = await readSectionAlertIds(inbox, 'updates')
  if (JSON.stringify(updateIds) !== JSON.stringify(expected.updates)) {
    fail(`${tag} ${scenario}: Updates alert order ${JSON.stringify(updateIds)} != ${JSON.stringify(expected.updates)}`)
  } else {
    log(`${tag} ${scenario}: Updates alert rows ranked as expected`)
  }
  // Feed rows still render alongside the ranked alert rows (nothing dropped).
  const feedCount = await inbox
    .locator('[data-testid="inbox-section-updates"] [data-testid="inbox-update-row"]')
    .evaluateAll((els) => els.filter((el) => !(el.getAttribute('data-id') || '').startsWith('alert:')).length)
  if (feedCount < 1) fail(`${tag} ${scenario}: feed rows were dropped from Updates`)
}

const browser = await chromium.launch()
const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]

for (const vp of VIEWPORTS) {
  const state = { alerts: SCORED_ALERTS }
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  await injectSyntheticFixture(ctx, state)
  try {
    await page.goto(`${BASE}/#/home`)
    let inbox = await waitForInbox(page)

    const overflow = await OVERFLOW(page)
    if (overflow) fail(`${vp.tag}: horizontal overflow (${overflow})`)
    else log(`${vp.tag}: no horizontal overflow`)

    await checkScenario(page, inbox, vp.tag, 'scored', SCORED_EXPECT)

    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, `inbox-priority-${vp.tag}.png`) })
    }

    // Flip to the unavailable/absent fallback payload and reload the inbox.
    state.alerts = FALLBACK_ALERTS
    await page.reload()
    inbox = await waitForInbox(page)
    await checkScenario(page, inbox, vp.tag, 'fallback', FALLBACK_EXPECT)

    for (const e of errors) fail(`${vp.tag}: ${e}`)
  } finally {
    await ctx.close()
  }
}

await browser.close()
if (failures.length) {
  console.error(`inbox-priority: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('inbox-priority: ranked Alerts/Updates alert rows with score and severity-recency fallback at every viewport')
