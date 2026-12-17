/**
 * Visual + layout gate for Fleet -> Model Evals against the synthetic fixture
 * backend (e2e/fixture-server.mjs). Made-up providers, models, repos and paths only.
 *
 *   node e2e/evals.e2e.mjs     (env: FIXTURE_URL, EVALS_SHOTS_DIR)
 *
 * For each viewport (3440x1440, 1440x900, 390x844) and both states:
 *   (a) unproduced optional projection sections -> exactly one muted line, no dead
 *       cards, no amber coverage banner;
 *   (b) genuine error + unproduced sections -> the genuine amber banner stays
 *       visible alongside the muted line, and the dead cards stay hidden.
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

const MISSING = ['weekly_report', 'founder_questions', 'behavioral_findings', 'pairing', 'coverage']
const MISSING_LABELS = ['weekly report', 'founder questions', 'behavioral findings', 'pairing', 'coverage']

const browser = await chromium.launch()
const errors = []

const base = await (await fetch(`${BASE}/api/evals?window=7d`)).json()
const missingBanners = MISSING.map((source) => ({
  source,
  reason: 'missing_section',
  detail: `Projection section '${source}' not provided by the producer.`,
}))
const unproducedPayload = {
  ...base,
  weekly_report: null,
  founder_questions: [],
  founder_questions_cap: 5,
  founder_questions_deferred_count: 0,
  behavioral_findings: null,
  pairing: null,
  coverage: null,
  coverage_banners: missingBanners,
}
const genuinePayload = {
  ...unproducedPayload,
  coverage_banners: [
    { source: 'ledger', reason: 'not_configured', detail: 'No eval ledger file found.' },
    ...missingBanners,
  ],
}
const STATES = [
  { key: 'unproduced', payload: unproducedPayload },
  { key: 'genuine-error', payload: genuinePayload },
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
  await page.locator('[data-testid="evals-unproduced-sections"]').waitFor({ state: 'visible', timeout: 5000 })
  await page.waitForTimeout(250)
  return { ctx, page }
}

for (const { width, height, tag } of VIEWPORTS) {
  for (const state of STATES) {
    const { ctx, page } = await openEvals({ width, height }, state.payload)
    try {
      const unproduced = page.locator('[data-testid="evals-unproduced-sections"]')
      const unproducedCount = await unproduced.count()
      if (unproducedCount !== 1) fail(`${tag} ${state.key}: expected one muted unproduced line, got ${unproducedCount}`)
      const unproducedText = (await unproduced.innerText()).toLowerCase()
      for (const label of MISSING_LABELS) {
        if (!unproducedText.includes(label)) fail(`${tag} ${state.key}: unproduced line missing '${label}'`)
      }
      const unproducedClass = (await unproduced.getAttribute('class')) || ''
      if (!/text-muted-foreground/.test(unproducedClass)) {
        fail(`${tag} ${state.key}: unproduced line should be muted, got class ${unproducedClass}`)
      }
      for (const deadCard of ['evals-weekly-report', 'evals-behavioral-findings', 'evals-pairing']) {
        if ((await page.locator(`[data-testid="${deadCard}"]`).count()) !== 0) {
          fail(`${tag} ${state.key}: unproduced card ${deadCard} should not render`)
        }
      }

      const banners = page.locator('[data-testid="evals-coverage-banners"]')
      const bannerCount = await banners.count()
      if (state.key === 'unproduced') {
        if (bannerCount !== 0) fail(`${tag} unproduced: amber coverage banner should not render`)
        else log(`${tag} unproduced: one muted line, no dead cards, no amber banner`)
      } else {
        if (bannerCount !== 1) fail(`${tag} genuine-error: expected the amber coverage banner, got ${bannerCount}`)
        else if (!(await banners.isVisible())) fail(`${tag} genuine-error: amber coverage banner not visible`)
        const genuineItems = await page.locator('[data-testid="evals-coverage-banner"]').count()
        if (genuineItems !== 1) fail(`${tag} genuine-error: expected only the genuine banner item, got ${genuineItems}`)
        const bannerText = bannerCount ? await banners.innerText() : ''
        if (!/No eval ledger file found/.test(bannerText)) {
          fail(`${tag} genuine-error: genuine error text missing: ${bannerText}`)
        }
        if (!(await unproduced.isVisible())) fail(`${tag} genuine-error: muted line should stay visible alongside banner`)
        else log(`${tag} genuine-error: genuine amber banner + muted line visible`)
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
