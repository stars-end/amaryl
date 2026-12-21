/**
 * Home inbox Alerts section gate against the synthetic fixture backend.
 *
 *   node e2e/inboxAlerts.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The inbox is fed a synthetic payload of one active error alert plus 25
 * shipped/comment update rows (and warn/info/ops notices that must stay in
 * Updates). Gates:
 *   1. an Alerts section renders between Briefings and Updates with the active
 *      error alert, while info/ops/warn notices stay in Updates (never Alerts);
 *   2. at 1440x900 and 390x844 the error alert is visible in the viewport above
 *      the Updates section without any scrolling;
 *   3. no horizontal overflow, and review PNGs land in SHOTS_DIR:
 *      inbox-alerts-3440x1440.png, inbox-alerts-1440x900.png and
 *      inbox-alerts-390x844.png (the inbox-alerts-shots artifact).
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

const makeAlert = (key, severity, source, summary, action, minutesAgo) => ({
  version: 1,
  key,
  severity,
  status: 'active',
  source,
  repo: 'lumen-park',
  bead: 'fx-alert',
  summary,
  action,
  created_at: agoMin(minutesAgo),
  updated_at: agoMin(minutesAgo),
  resolved_at: null,
  ttl_seconds: 86_400,
  needs_founder: false,
})

const SYNTHETIC_ALERTS = [
  makeAlert('inbox-error', 'error', 'fixture', 'Synthetic error blocker', 'Inspect synthetic error', 3),
  makeAlert('inbox-info', 'info', 'fixture', 'Synthetic info notice', 'Read synthetic info', 4),
  makeAlert('ops/inbox-quota', 'warn', 'ops', 'Synthetic ops notice', 'Check synthetic quota', 5),
  makeAlert('inbox-warn', 'warn', 'fixture', 'Synthetic warn notice', 'Read synthetic warn', 6),
]

// 13 shipped beads + 12 comment activity rows = 25 update rows; the signal
// feed caps its visible list at 24, so Updates still stretches well below.
const SYNTHETIC_CLOSED = Array.from({ length: 13 }, (_, i) => ({
  id: `fx-alert-shipped-${i + 1}`,
  title: `Shipped: Synthetic retry fix ${i + 1}`,
  priority: 1,
  closed_at: agoMin(8 + i),
  age: `${8 + i}m`,
}))

const SYNTHETIC_ACTIVITY = Array.from({ length: 12 }, (_, i) => ({
  id: `fx-alert-comment-${i + 1}`,
  time: agoMin(30 + i),
  created_at: agoMin(30 + i),
  author_display: 'Fixture lead',
  author_lead: 'lumen-park:oc',
  issue_lead: 'lumen-park:oc',
  issue_id: `fx-alert-comment-issue-${i + 1}`,
  kind: 'result',
  detail: `Comment on synthetic PR #${500 + i}`,
}))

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

/** Intercept the fixture endpoints so the inbox sees only our synthetic rows. */
async function injectSyntheticFixture(ctx) {
  await ctx.route('**/api/queue', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.items = []
    body.counts = {}
    body.intents = []
    body.alerts = SYNTHETIC_ALERTS
    await route.fulfill({ response, json: body })
  })
  await ctx.route('**/api/board', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.closed = SYNTHETIC_CLOSED
    body.activity = SYNTHETIC_ACTIVITY
    await route.fulfill({ response, json: body })
  })
  await ctx.route('**/api/scopes*', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.products = []
    await route.fulfill({ response, json: body })
  })
  await ctx.route('**/api/review-targets', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.targets = []
    await route.fulfill({ response, json: body })
  })
}

const browser = await chromium.launch()
const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]

for (const vp of VIEWPORTS) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  await injectSyntheticFixture(ctx)
  try {
    await page.goto(`${BASE}/#/home`)
    const inbox = page.locator('.am-view [data-testid="unified-inbox"]')
    await inbox.waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)

    const overflow = await OVERFLOW(page)
    if (overflow) fail(`${vp.tag}: horizontal overflow (${overflow})`)
    else log(`${vp.tag}: no horizontal overflow`)

    const sections = await inbox
      .locator('[data-testid="inbox-section-decisions"], [data-testid="inbox-section-discussions"], [data-testid="inbox-section-briefings"], [data-testid="inbox-section-alerts"], [data-testid="inbox-section-updates"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-section')))
    const expectedOrder = ['decisions', 'discussions', 'briefings', 'alerts', 'updates']
    if (JSON.stringify(sections) !== JSON.stringify(expectedOrder)) {
      fail(`${vp.tag}: section order ${JSON.stringify(sections)} != ${JSON.stringify(expectedOrder)}`)
    } else {
      log(`${vp.tag}: sections render in order with Alerts above Updates`)
    }

    const alertsSection = inbox.locator('[data-testid="inbox-section-alerts"]')
    if ((await alertsSection.count()) !== 1) {
      fail(`${vp.tag}: expected one Alerts section, got ${await alertsSection.count()}`)
    } else {
      const heading = ((await alertsSection.locator('h2').textContent()) || '').trim()
      if (heading !== 'Alerts') fail(`${vp.tag}: Alerts heading is ${JSON.stringify(heading)}`)
      const alertIds = await alertsSection
        .locator('[data-testid="inbox-update-row"]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-id')))
      if (JSON.stringify(alertIds) !== JSON.stringify(['alert:inbox-error'])) {
        fail(`${vp.tag}: Alerts rows ${JSON.stringify(alertIds)} != ["alert:inbox-error"]`)
      } else {
        log(`${vp.tag}: Alerts lists only the active error alert`)
      }
    }

    const updatesSection = inbox.locator('[data-testid="inbox-section-updates"]')
    const updateIds = await updatesSection
      .locator('[data-testid="inbox-update-row"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-id')))
    for (const notice of ['alert:inbox-info', 'alert:ops/inbox-quota', 'alert:inbox-warn']) {
      if (!updateIds.includes(notice)) fail(`${vp.tag}: Updates is missing ${notice}`)
      if (await alertsSection.locator(`[data-testid="inbox-update-row"][data-id="${notice}"]`).count()) {
        fail(`${vp.tag}: ${notice} leaked into Alerts`)
      }
    }
    if (updateIds.some((id) => id === 'alert:inbox-error')) fail(`${vp.tag}: error alert duplicated in Updates`)
    if (updateIds.filter((id) => id.startsWith('shipped:')).length < 10 || updateIds.filter((id) => id.startsWith('act:')).length < 10) {
      fail(`${vp.tag}: expected shipped + comment rows in Updates, got ${JSON.stringify(updateIds.slice(0, 5))}…`)
    } else {
      log(`${vp.tag}: info/ops/warn notices and shipped/comment rows stay in Updates (${updateIds.length} rows)`)
    }

    const geometry = await page.evaluate(() => {
      const root = document.querySelector('.am-view [data-testid="unified-inbox"]') || document
      const alertRow = root.querySelector('[data-testid="inbox-section-alerts"] [data-testid="inbox-update-row"][data-id="alert:inbox-error"]')
      const alerts = root.querySelector('[data-testid="inbox-section-alerts"]')
      const updates = root.querySelector('[data-testid="inbox-section-updates"]')
      const rect = (el) => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }
      }
      let scrolled = window.scrollY > 0
      for (let el = alertRow?.parentElement; el; el = el.parentElement) {
        if (el.scrollTop > 0) scrolled = true
      }
      return {
        alertRow: rect(alertRow),
        alerts: rect(alerts),
        updates: rect(updates),
        viewport: { width: window.innerWidth, height: window.innerHeight },
        scrolled,
      }
    })
    const { alertRow, alerts, updates, viewport, scrolled } = geometry
    if (!alertRow || !alerts || !updates) {
      fail(`${vp.tag}: could not measure the alert row / Alerts / Updates geometry`)
    } else {
      if (scrolled) fail(`${vp.tag}: the page was scrolled before checking alert visibility`)
      const visible =
        alertRow.top >= 0 && alertRow.bottom <= viewport.height && alertRow.left >= 0 && alertRow.right <= viewport.width
      if (!visible) {
        fail(`${vp.tag}: error alert row is not visible in the viewport without scrolling (${JSON.stringify(alertRow)})`)
      } else {
        log(`${vp.tag}: error alert row is visible in the viewport without scrolling`)
      }
      if (alertRow.bottom > updates.top + 0.5 || alerts.bottom > updates.top + 0.5) {
        fail(`${vp.tag}: error alert is not above Updates (alert bottom ${alertRow.bottom}, updates top ${updates.top})`)
      } else {
        log(`${vp.tag}: error alert sits above the Updates section`)
      }
    }

    for (const e of errors) fail(`${vp.tag}: ${e}`)
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, `inbox-alerts-${vp.tag}.png`) })
    }
  } finally {
    await ctx.close()
  }
}

await browser.close()
if (failures.length) {
  console.error(`inbox-alerts: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('inbox-alerts: active error alert shown above Updates without scrolling at every viewport')
