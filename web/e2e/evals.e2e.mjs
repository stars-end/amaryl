/**
 * Visual + layout gate for Fleet -> Model Evals against the synthetic fixture
 * backend (e2e/fixture-server.mjs). Made-up providers, models, repos and paths only.
 *
 *   node e2e/evals.e2e.mjs     (env: FIXTURE_URL, EVALS_SHOTS_DIR)
 *
 * For each viewport (3440x1440, 1440x900, 390x844) and every state:
 *   (a) absent optional projection sections -> nothing rendered for them: no
 *       placeholder cards, no "not yet produced" text, no amber banner; active
 *       behavioral_findings + coverage stay present;
 *   (b) genuine error -> the amber coverage banner stays visible and no
 *       placeholder cards render;
 *   (c) stale active section -> the stale warning stays visible and no
 *       placeholder cards render;
 *   (d) active behavioral_findings/coverage absent -> missing-section warnings
 *       surface for both active sections while optional placeholders stay hidden.
 * Asserts zero horizontal overflow at every size/state, and writes PNGs to
 * EVALS_SHOTS_DIR for lead review (CI artifact, never committed).
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.EVALS_SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const VIEWPORTS = [
  { width: 3440, height: 1440, tag: '3440x1440' },
  { width: 1440, height: 900, tag: '1440x900' },
  { width: 390, height: 844, tag: '390x844' },
]

const OPTIONAL_MISSING = ['weekly_report', 'founder_questions', 'pairing', 'lead_overhead', 'clobber_events']
const QUALITY_KEYS = [
  'churn_3d_pct',
  'churn_3d_fix_pct',
  'churn_7d_pct',
  'churn_7d_fix_pct',
  'churn_3d_finalized_rows',
  'churn_7d_finalized_rows',
  'lead_defect_escape_rate',
  'ic_drift_call_ratio',
  'founder_steering_per_10_beads',
  'lead_hold_catches_total',
  'companion_hold_catches_total',
  'lead_review_verdicts_total',
  'companion_review_verdicts_total',
  'lead_hold_rate',
  'companion_hold_rate',
  'escaped_beads',
  'total_defect_beads',
  'merged_beads',
  'steered_beads',
  'founder_steering_count',
  'founder_kickoff_count',
  'founder_steering_unknown_merged',
  'post_merge_escape_unknown',
]
const stripQuality = (row) => {
  const copy = { ...row }
  for (const key of QUALITY_KEYS) delete copy[key]
  if (Array.isArray(copy.by_repo)) copy.by_repo = copy.by_repo.map(stripQuality)
  return copy
}

const browser = await chromium.launch()
const errors = []

const base = await (await fetch(`${BASE}/api/evals?window=7d`)).json()
if (!base.behavioral_findings || !base.coverage) {
  fail('fixture must provide active behavioral_findings and coverage sections')
}
// Simulate an older producer that still emits placeholder missing_section banners
// for optional sections: the view must ignore them rather than render placeholder chrome.
const missingBanners = OPTIONAL_MISSING.map((source) => ({
  source,
  reason: 'missing_section',
  detail: `Projection section '${source}' not provided by the producer.`,
}))
// Clean fixture: active behavioral_findings + coverage stay present; only the five
// optional projection sections are absent.
const unproducedPayload = {
  ...base,
  weekly_report: null,
  founder_questions: [],
  founder_questions_cap: 5,
  founder_questions_deferred_count: 0,
  pairing: null,
  lead_overhead: null,
  clobber_events: null,
  coverage_banners: missingBanners,
}
const genuinePayload = {
  ...unproducedPayload,
  coverage_banners: [
    { source: 'ledger', reason: 'not_configured', detail: 'No eval ledger file found.' },
    ...missingBanners,
  ],
}
const stalePayload = {
  ...unproducedPayload,
  coverage_banners: [
    { source: 'summary', reason: 'stale', detail: 'summary.json not used (stale); falling back to the raw ledger.' },
    ...missingBanners,
  ],
}
const activeMissingPayload = {
  ...unproducedPayload,
  behavioral_findings: null,
  coverage: null,
  coverage_banners: [
    ...missingBanners,
    {
      source: 'behavioral_findings',
      reason: 'missing_section',
      detail: "Projection section 'behavioral_findings' not provided by the producer.",
    },
    {
      source: 'coverage',
      reason: 'missing_section',
      detail: "Projection section 'coverage' not provided by the producer.",
    },
  ],
}
const legacyPayload = {
  ...unproducedPayload,
  quality: null,
  workers: unproducedPayload.workers.map((worker, index) => {
    const copy = stripQuality(worker)
    if (index === 1) {
      // Partial producer: explicitly null quality fields must render dashes, never 0.
      for (const key of QUALITY_KEYS) copy[key] = null
    }
    return copy
  }),
  leads: unproducedPayload.leads.map(stripQuality),
}
const policyAmbiguousPayload = {
  ...unproducedPayload,
  policy: { source_revision: null, experimental_arm: null, source: 'unknown', available: false },
  policy_economics: {
    cost_per_accepted_outcome: null,
    accepted_outcomes_per_worker_hour: null,
    total_requests_per_outcome: null,
    inputs: {
      accepted_outcomes: 25,
      total_cost_usd: 62.5,
      worker_cost_usd: 40.0,
      total_requests: 106,
      worker_hours: 16.6667,
      unfinalized: false,
      lead_attribution_ambiguous: true,
    },
    blocked_reason: 'lead_attribution_ambiguous',
  },
}
const policyMissingPayload = {
  ...unproducedPayload,
  policy: null,
  policy_economics: null,
}
const STATES = [
  { key: 'unproduced', payload: unproducedPayload },
  { key: 'genuine-error', payload: genuinePayload },
  { key: 'stale-summary', payload: stalePayload },
  { key: 'active-missing', payload: activeMissingPayload },
  { key: 'legacy-null', payload: legacyPayload },
  { key: 'policy-ambiguous', payload: policyAmbiguousPayload },
  { key: 'policy-missing', payload: policyMissingPayload },
]

async function openEvals(viewport, payload) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  await page.route('**/api/evals*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) }),
  )
  await page.goto(`${BASE}/#/fleet?tab=evals`)
  await page.getByRole('heading', { name: 'Worker Objective Code Quality' }).waitFor({ state: 'visible', timeout: 8000 })
  await page.waitForTimeout(250)
  return { ctx, page }
}

for (const { width, height, tag } of VIEWPORTS) {
  for (const state of STATES) {
    const { ctx, page } = await openEvals({ width, height }, state.payload)
    try {
      const unproduced = page.locator('[data-testid="evals-unproduced-sections"]')
      if ((await unproduced.count()) !== 0) {
        fail(`${tag} ${state.key}: placeholder line should not render`)
      }
      const bodyText = (await page.locator('body').innerText()).toLowerCase()
      if (bodyText.includes('not yet produced')) {
        fail(`${tag} ${state.key}: page still contains 'not yet produced' placeholder text`)
      }
      for (const deadCard of ['evals-weekly-report', 'evals-pairing']) {
        if ((await page.locator(`[data-testid="${deadCard}"]`).count()) !== 0) {
          fail(`${tag} ${state.key}: absent optional card ${deadCard} should not render`)
        }
      }
      // Policy economics + effective policy provenance: populated values on the fixture,
      // honest dashes + a blocked-reason note on ambiguous/missing payloads (never 0).
      const policyCard = page.locator('[data-testid="evals-policy-economics"]')
      if ((await policyCard.count()) !== 1 || !(await policyCard.isVisible())) {
        fail(`${tag} ${state.key}: policy economics card should stay visible`)
      }
      const metricValue = async (id) => {
        const text = await page.locator(`[data-testid="${id}"] span`).last().innerText()
        return text.replace(/\s+/g, ' ').trim()
      }
      const policyFacts = {
        cost: await metricValue('evals-cost-per-outcome'),
        perHour: await metricValue('evals-outcomes-per-worker-hour'),
        requests: await metricValue('evals-requests-per-outcome'),
        revision: (await page.locator('[data-testid="evals-policy-revision"]').innerText()).replace(/\s+/g, ' ').trim(),
        arm: (await page.locator('[data-testid="evals-policy-arm"]').innerText()).replace(/\s+/g, ' ').trim(),
        source: (await page.locator('[data-testid="evals-policy-source"]').innerText()).replace(/\s+/g, ' ').trim(),
        noteCount: await page.locator('[data-testid="evals-policy-economics-note"]').count(),
        noteText: (await page.locator('[data-testid="evals-policy-economics-note"]').count())
          ? (await page.locator('[data-testid="evals-policy-economics-note"]').innerText()).replace(/\s+/g, ' ').trim()
          : '',
      }
      if (state.key === 'policy-ambiguous' || state.key === 'policy-missing') {
        for (const [name, value] of [['cost', policyFacts.cost], ['per hour', policyFacts.perHour], ['requests', policyFacts.requests]]) {
          if (value !== '—') fail(`${tag} ${state.key}: ${name} should render only a dash, got ${JSON.stringify(value)}`)
        }
        if (!policyFacts.revision.includes('—') || !policyFacts.arm.includes('—')) {
          fail(`${tag} ${state.key}: policy provenance should render dashes, got ${JSON.stringify([policyFacts.revision, policyFacts.arm])}`)
        }
        if (!policyFacts.source.includes('unknown')) {
          fail(`${tag} ${state.key}: policy source should read unknown, got ${JSON.stringify(policyFacts.source)}`)
        }
        if (policyFacts.noteCount !== 1) {
          fail(`${tag} ${state.key}: expected the blocked-reason note, got ${policyFacts.noteCount}`)
        } else if (state.key === 'policy-ambiguous' && !/Lead attribution is ambiguous/.test(policyFacts.noteText)) {
          fail(`${tag} ${state.key}: ambiguous note missing: ${policyFacts.noteText}`)
        } else if (state.key === 'policy-missing' && !/Policy economics unavailable/.test(policyFacts.noteText)) {
          fail(`${tag} ${state.key}: missing note missing: ${policyFacts.noteText}`)
        }
        log(`${tag} ${state.key}: policy economics render dashes with an honest blocked-reason note`)
      } else {
        if (policyFacts.cost !== '$2.50') fail(`${tag} ${state.key}: cost/outcome wrong: ${JSON.stringify(policyFacts.cost)}`)
        if (policyFacts.perHour !== '1.50/h') fail(`${tag} ${state.key}: outcomes/worker-hour wrong: ${JSON.stringify(policyFacts.perHour)}`)
        if (policyFacts.requests !== '4.25 req') fail(`${tag} ${state.key}: requests/outcome wrong: ${JSON.stringify(policyFacts.requests)}`)
        if (!policyFacts.revision.includes('fixture-policy-rev-7')) fail(`${tag} ${state.key}: policy revision wrong: ${JSON.stringify(policyFacts.revision)}`)
        if (!policyFacts.arm.includes('fixture-arm-b')) fail(`${tag} ${state.key}: policy arm wrong: ${JSON.stringify(policyFacts.arm)}`)
        if (!policyFacts.source.includes('summary')) fail(`${tag} ${state.key}: policy source wrong: ${JSON.stringify(policyFacts.source)}`)
        if (policyFacts.noteCount !== 0) fail(`${tag} ${state.key}: blocked-reason note should not render when metrics are available`)
        log(`${tag} ${state.key}: policy economics + provenance render`)
      }

      const behavioralCard = page.locator('[data-testid="evals-behavioral-findings"]')
      if (state.key === 'active-missing') {
        if ((await behavioralCard.count()) !== 0) {
          fail(`${tag} ${state.key}: absent active behavioral_findings card should not render`)
        }
      } else if ((await behavioralCard.count()) !== 1 || !(await behavioralCard.isVisible())) {
        fail(`${tag} ${state.key}: active behavioral_findings card should stay visible`)
      }

      const banners = page.locator('[data-testid="evals-coverage-banners"]')
      const bannerCount = await banners.count()
      if (state.key === 'unproduced' || state.key === 'legacy-null' || state.key === 'policy-ambiguous' || state.key === 'policy-missing') {
        if (bannerCount !== 0) fail(`${tag} ${state.key}: amber coverage banner should not render`)
        else log(`${tag} ${state.key}: no placeholder chrome, active sections visible, no amber banner`)
      } else if (state.key === 'active-missing') {
        if (bannerCount !== 1) fail(`${tag} active-missing: expected the amber coverage banner, got ${bannerCount}`)
        else if (!(await banners.isVisible())) fail(`${tag} active-missing: amber coverage banner not visible`)
        const activeItems = await page.locator('[data-testid="evals-coverage-banner"]').count()
        if (activeItems !== 2) {
          fail(`${tag} active-missing: expected missing-section banners for both active sections, got ${activeItems}`)
        }
        const bannerText = bannerCount ? await banners.innerText() : ''
        if (!/Projection section 'behavioral_findings' not provided by the producer/.test(bannerText)) {
          fail(`${tag} active-missing: behavioral_findings warning missing: ${bannerText}`)
        } else if (!/Projection section 'coverage' not provided by the producer/.test(bannerText)) {
          fail(`${tag} active-missing: coverage warning missing: ${bannerText}`)
        } else {
          log(`${tag} active-missing: active missing-section warnings visible, optional placeholders hidden`)
        }
      } else {
        if (bannerCount !== 1) fail(`${tag} ${state.key}: expected the amber coverage banner, got ${bannerCount}`)
        else if (!(await banners.isVisible())) fail(`${tag} ${state.key}: amber coverage banner not visible`)
        const genuineItems = await page.locator('[data-testid="evals-coverage-banner"]').count()
        if (genuineItems !== 1) fail(`${tag} ${state.key}: expected only the genuine banner item, got ${genuineItems}`)
        const bannerText = bannerCount ? await banners.innerText() : ''
        if (state.key === 'genuine-error') {
          if (!/No eval ledger file found/.test(bannerText)) {
            fail(`${tag} genuine-error: genuine error text missing: ${bannerText}`)
          } else log(`${tag} genuine-error: genuine amber banner visible, no placeholder chrome`)
        } else {
          if (!/summary\.json not used \(stale\)/.test(bannerText)) {
            fail(`${tag} stale-summary: stale warning text missing: ${bannerText}`)
          } else log(`${tag} stale-summary: stale warning visible, no placeholder chrome`)
        }
      }

      // Quality columns + repo breakdown: populated values on the fixture, dashes on legacy/null rows.
      for (const col of [
        'evals-worker-churn-col',
        'evals-lead-churn-col',
        'evals-lead-defect-escape-col',
        'evals-lead-ic-drift-col',
        'evals-lead-founder-steers-col',
      ]) {
        if ((await page.locator(`[data-testid="${col}"]`).count()) !== 1) {
          fail(`${tag} ${state.key}: missing quality column ${col}`)
        }
      }
      const byRepoButton = page.getByRole('button', { name: 'By repo' })
      if ((await byRepoButton.count()) !== 1) {
        fail(`${tag} ${state.key}: By repo breakdown button missing`)
      } else {
        await byRepoButton.click()
        await page.locator('tr', { hasText: 'repo-alpha' }).waitFor({ state: 'visible', timeout: 4000 })
      }
      const workerChurn = page.locator('[data-testid="evals-worker-churn"]')
      const leadChurn = page.locator('[data-testid="evals-lead-churn"]').first()
      const leadDefect = page.locator('[data-testid="evals-lead-defect-escape"]').first()
      const leadDrift = page.locator('[data-testid="evals-lead-ic-drift"]').first()
      const leadSteers = page.locator('[data-testid="evals-lead-founder-steers"]').first()
      const repoAlphaChurn = page.locator('tr', { hasText: 'repo-alpha' }).locator('[data-testid="evals-worker-churn"]').first()
      const repoBetaChurn = page.locator('tr', { hasText: 'repo-beta' }).locator('[data-testid="evals-worker-churn"]').first()
      const cleanText = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim()
      if (state.key === 'legacy-null') {
        const cells = [
          ['worker churn', workerChurn.first()],
          ['repo-alpha churn', repoAlphaChurn],
          ['repo-beta churn', repoBetaChurn],
          ['lead churn', leadChurn],
          ['lead defect escape', leadDefect],
          ['lead IC drift', leadDrift],
          ['lead founder steers', leadSteers],
        ]
        for (const [label, locator] of cells) {
          const text = await cleanText(locator)
          if (text !== '—' || /\d|%/.test(text)) {
            fail(`${tag} legacy-null: ${label} should render only a dash, got ${JSON.stringify(text)}`)
          }
        }
        log(`${tag} legacy-null: legacy/missing quality fields render dashes, no 0% coercion`)
      } else {
        const modelChurnText = await cleanText(workerChurn.first())
        if (!/11\.4%/.test(modelChurnText) || !/fix 1\.9%/.test(modelChurnText) || !/14\/16 finalized/.test(modelChurnText)) {
          fail(`${tag} ${state.key}: worker churn cell missing expected values: ${modelChurnText}`)
        }
        const modelChurnTitle = await workerChurn.first().locator('[title]').first().getAttribute('title')
        if (modelChurnTitle !== '7d line churn 11.4% · fix churn 1.9% · 14/16 rows finalized') {
          fail(`${tag} ${state.key}: worker churn hover detail wrong: ${modelChurnTitle}`)
        }
        const alphaText = await cleanText(repoAlphaChurn)
        if (!/9\.8%/.test(alphaText) || !/fix 1\.2%/.test(alphaText)) {
          fail(`${tag} ${state.key}: repo-alpha churn row missing expected values: ${alphaText}`)
        }
        const betaText = await cleanText(repoBetaChurn)
        if (!/14\.2%/.test(betaText) || !/fix 3\.1%/.test(betaText) || !/5\/7 finalized/.test(betaText)) {
          fail(`${tag} ${state.key}: repo-beta churn row missing expected values: ${betaText}`)
        }
        if ((await cleanText(leadChurn)) !== '12.8%') {
          fail(`${tag} ${state.key}: lead churn cell wrong: ${await cleanText(leadChurn)}`)
        }
        if ((await cleanText(leadDefect)) !== '8.0%') {
          fail(`${tag} ${state.key}: lead defect escape cell wrong: ${await cleanText(leadDefect)}`)
        }
        const defectTitle = await leadDefect.getAttribute('title')
        if (!/Defect escape 8\.0% · lead HOLD 3 \(20\.0%\) · companion HOLD 1 \(10\.0%\) · escaped 2\/6/.test(defectTitle || '')) {
          fail(`${tag} ${state.key}: lead defect escape breakdown wrong: ${defectTitle}`)
        }
        if ((await cleanText(leadDrift)) !== '6.0%') {
          fail(`${tag} ${state.key}: lead IC drift cell wrong: ${await cleanText(leadDrift)}`)
        }
        if ((await cleanText(leadSteers)) !== '1.3') {
          fail(`${tag} ${state.key}: lead founder steers cell wrong: ${await cleanText(leadSteers)}`)
        }
        const steersTitle = await leadSteers.getAttribute('title')
        if (!/steered 3\/25 · kickoffs excluded \(1\)/.test(steersTitle || '')) {
          fail(`${tag} ${state.key}: lead founder steering breakdown wrong: ${steersTitle}`)
        }
        log(`${tag} ${state.key}: quality columns, hover breakdowns, and repo churn rows render`)
      }

      const overflow = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="fleet-content"]')
        const clipped = (el) => {
          for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
            const s = getComputedStyle(node)
            if (['hidden', 'clip', 'auto', 'scroll'].includes(s.overflowX)) return true
          }
          return false
        }
        const offenders = [...(root ? [root, ...root.querySelectorAll('*')] : [])]
          .filter((el) => getComputedStyle(el).position !== 'fixed' && !clipped(el))
          .map((el) => {
            const r = el.getBoundingClientRect()
            return { tag: el.tagName.toLowerCase(), testid: el.getAttribute('data-testid') || '', cls: String(el.className || '').slice(0, 80), right: r.right }
          })
          .filter((el) => el.right > window.innerWidth + 1)
          .sort((a, b) => b.right - a.right)
          .slice(0, 5)
        return {
          doc: document.documentElement.scrollWidth,
          body: document.body.scrollWidth,
          inner: window.innerWidth,
          offenders,
        }
      })
      if (overflow.doc > overflow.inner + 1 || overflow.body > overflow.inner + 1) {
        fail(`${tag} ${state.key}: horizontal overflow doc=${overflow.doc} body=${overflow.body} viewport=${overflow.inner}`)
      } else if (overflow.offenders.length) {
        fail(`${tag} ${state.key}: content paints past viewport ${JSON.stringify(overflow.offenders)}`)
      } else {
        log(`${tag} ${state.key}: zero horizontal overflow (scrollWidth=${overflow.doc}, viewport=${overflow.inner})`)
      }

      if (SHOTS) {
        await page.screenshot({ path: path.join(SHOTS, `evals-${state.key}-${tag}.png`) })
      }
    } finally {
      await ctx.close()
    }
  }
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
const summary = 'model evals e2e: all gates passed'
console.log(`\n${summary}`)
if (SHOTS) writeFileSync(path.join(SHOTS, 'summary.txt'), `${summary}\n`)
