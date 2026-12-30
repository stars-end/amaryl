/**
 * Binding gate for obligation-focused Work rows (Issues -> Active) against the
 * synthetic fixture backend (e2e/fixture-server.mjs). Made-up repos, beads and
 * paths only.
 *
 *   node e2e/workObligations.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates at 3440x1440, 1440x900 and 390x844:
 *   1. existing Stuck / In flight / Shipped in 24h lanes stay intact;
 *   2. each row renders its desired outcome, responsible owner, last progress,
 *      next transition and (when needed) the founder decision;
 *   3. owners come from the row evidence: Founder, Lead, GitHub, Release, Worker;
 *   4. missing progress timestamps render an honest dash, never a fabricated time;
 *   5. zero horizontal overflow and no browser errors.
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

const VIEWPORTS = [
  { width: 3440, height: 1440, tag: '3440x1440' },
  { width: 1440, height: 900, tag: '1440x900' },
  { width: 390, height: 844, tag: '390x844' },
]

const browser = await chromium.launch()
const errors = []
const clean = (text) => (text || '').replace(/\s+/g, ' ').trim()

const control = async (url, init) => {
  const res = await fetch(`${BASE}${url}`, init)
  if (!res.ok) fail(`fixture control ${url} answered ${res.status}`)
}

await control('/__fixture/reset', { method: 'POST' })
await control('/__fixture/lead-display')

for (const { width, height, tag } of VIEWPORTS) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  try {
    await page.goto(`${BASE}/?reload=${Date.now()}#/issues`)
    await page.locator('[data-route="issues"]').waitFor({ state: 'visible', timeout: 15000 })
    await page.locator('[data-testid="work-item-fx-241"]').waitFor({ state: 'visible', timeout: 10000 })

    const bodyText = await page.locator('body').innerText()
    for (const lane of ['Stuck', 'In flight', 'Shipped in 24h']) {
      if (!bodyText.includes(lane)) fail(`${tag}: lane heading "${lane}" is missing`)
    }

    const facts = await page.evaluate(() => {
      const text = (sel, root = document) => (root.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
      const row = (id) => {
        const item = document.querySelector(`[data-testid="work-item-${id}"]`)
        const strip = document.querySelector(`[data-testid="work-obligation-${id}"]`)
        if (!item || !strip) return null
        return {
          owner: strip.getAttribute('data-owner'),
          founder: strip.getAttribute('data-founder-decision'),
          outcome: text('[data-testid="work-obligation-outcome"]', strip),
          ownerText: text('[data-testid="work-obligation-owner"]', strip),
          progress: text('[data-testid="work-obligation-progress"]', strip),
          next: text('[data-testid="work-obligation-next"]', strip),
          founderText: text('[data-testid="work-obligation-founder"]', strip),
        }
      }
      return {
        fx201: row('fx-201'),
        fx241: row('fx-241'),
        fx242: row('fx-242'),
        fx243: row('fx-243'),
        fx244: row('fx-244'),
        doc: document.documentElement.scrollWidth,
        inner: window.innerWidth,
      }
    })

    const expectRow = (id, key, want, pattern) => {
      const r = facts[key]
      if (!r) {
        fail(`${tag}: obligation strip for ${id} did not render`)
        return
      }
      for (const [field, expected] of Object.entries(want)) {
        if (r[field] !== expected) fail(`${tag} ${id}: ${field} is ${JSON.stringify(r[field])}, expected ${JSON.stringify(expected)}`)
      }
      for (const [field, re] of Object.entries(pattern)) {
        if (!re.test(r[field] || '')) fail(`${tag} ${id}: ${field} ${JSON.stringify(r[field])} does not match ${re}`)
      }
    }

    expectRow('fx-201', 'fx201', { owner: 'Worker', founder: 'false', outcome: 'Tighten fixture search ranking' }, { ownerText: /^Owner: Worker$/, progress: /^Progress: \S/, next: /^Next: Worker/ })
    expectRow(
      'fx-241',
      'fx241',
      { owner: 'Founder', founder: 'true', outcome: 'Approve fixture rollout', progress: 'Progress: —', founderText: 'Founder decision: waiting on you' },
      { ownerText: /^Owner: Founder$/, next: /^Next: Founder decision required/ },
    )
    expectRow('fx-242', 'fx242', { owner: 'Lead', founder: 'false', outcome: 'Unblock fixture migration' }, { ownerText: /^Owner: Lead$/, progress: /^Progress: \S/, next: /^Next: Lead to unblock/ })
    expectRow('fx-244', 'fx244', { owner: 'GitHub', founder: 'false', outcome: 'Merge fixture retry path' }, { ownerText: /^Owner: GitHub$/, next: /^Next: CI or merge queue/ })
    expectRow('fx-243', 'fx243', { owner: 'Release', founder: 'false', outcome: 'Ship fixture health probe' }, { ownerText: /^Owner: Release$/, next: /^Next: Outcome shipped/ })

    if (facts.doc > facts.inner + 1) fail(`${tag}: horizontal overflow doc=${facts.doc} viewport=${facts.inner}`)
    else log(`${tag}: obligations render for Founder, Lead, GitHub, Release and Worker with zero horizontal overflow`)

    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `work-obligations-${tag}.png`) })
  } catch (e) {
    fail(`${tag}: ${String(e.message).split('\n')[0].slice(0, 240)}`)
  } finally {
    await ctx.close()
  }
}

await control('/__fixture/reset', { method: 'POST' })
await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nwork obligations e2e: all gates passed')
