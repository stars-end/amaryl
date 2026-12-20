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
const STATES = [
  { key: 'unproduced', payload: unproducedPayload },
  { key: 'genuine-error', payload: genuinePayload },
  { key: 'stale-summary', payload: stalePayload },
  { key: 'active-missing', payload: activeMissingPayload },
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
      if (state.key === 'unproduced') {
        if (bannerCount !== 0) fail(`${tag} unproduced: amber coverage banner should not render`)
        else log(`${tag} unproduced: no placeholder chrome, active sections visible, no amber banner`)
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
