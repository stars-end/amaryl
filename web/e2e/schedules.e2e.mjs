/**
 * Active session schedules in the agy session pane, against the synthetic fixture.
 *
 *   node e2e/schedules.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The fixture has no schedule daemon, so the page-layer routes stand in for it:
 * two active schedules and one completed schedule are served for the seeded
 * agy session, and DELETE removes the cancelled schedule from the list.
 * Gates (at 3440x1440, 1440x900 and 390x844):
 *   1. the pane lists only the two active schedules with name, plain-words
 *      cadence (or raw cron), relative next run, runs left when max_runs is set,
 *      and last status; the completed schedule never renders;
 *   2. Cancel asks for confirmation first (no DELETE yet, row still there) and
 *      Confirm cancel calls DELETE once and removes the row;
 *   3. no horizontal overflow, and review PNGs land in SHOTS_DIR:
 *      schedules-3440x1440.png, schedules-1440x900.png and schedules-390x844.png
 *      (the schedules-shots artifact).
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, seedSlots, slotsDoc } from './seedLayout.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const TARGET = 'lumen-park:agy'
const AGY_SLOT = { targetName: TARGET, url: 'agy-acp://lumen-park%3Aagy', kind: 'agy' }
const DOC = slotsDoc({ visible: 1, preset: 'row', slots: [AGY_SLOT] })

const nowSeconds = () => Math.floor(Date.now() / 1000)
const makeSchedules = () => {
  const now = nowSeconds()
  return [
    {
      id: 41,
      target: TARGET,
      name: 'Morning review',
      prompt: 'Review open work',
      kind: 'every',
      spec: '15m',
      tz: 'UTC',
      max_runs: 3,
      runs_completed: 1,
      expires_at: null,
      next_run_at: now + 15 * 60,
      last_run_at: now - 15 * 60,
      last_status: 'fired',
      status: 'active',
      created_at: now - 3600,
      created_by: 'api',
    },
    {
      id: 42,
      target: TARGET,
      name: 'Weekday triage',
      prompt: 'Triage the queue',
      kind: 'cron',
      spec: '0 9 * * 1-5',
      tz: 'UTC',
      max_runs: null,
      runs_completed: 0,
      expires_at: null,
      next_run_at: now + 2 * 3600,
      last_run_at: null,
      last_status: '',
      status: 'active',
      created_at: now - 7200,
      created_by: 'api',
    },
    {
      id: 43,
      target: TARGET,
      name: 'Finished sweep',
      prompt: 'One-off sweep',
      kind: 'once',
      spec: 'in 1h',
      tz: 'UTC',
      max_runs: 1,
      runs_completed: 1,
      expires_at: null,
      next_run_at: null,
      last_run_at: now - 600,
      last_status: 'completed',
      status: 'completed',
      created_at: now - 7200,
      created_by: 'api',
    },
  ]
}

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

/** Stand in for the daemon's schedule routes + demo write auth on the page. */
async function injectSchedules(ctx) {
  let rows = makeSchedules()
  const deletes = []
  await ctx.route('**/api/auth/challenge', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
    }),
  )
  await ctx.route(/\/api\/sessions\/[^/]+\/schedules$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fulfill({ status: 405, body: '{}' })
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, schedules: rows }),
    })
  })
  await ctx.route(/\/api\/schedules\/\d+$/, async (route) => {
    const req = route.request()
    const id = Number(req.url().match(/\/api\/schedules\/(\d+)$/)?.[1] || 0)
    if (req.method() !== 'DELETE') return route.fulfill({ status: 405, body: '{}' })
    deletes.push(id)
    rows = rows.map((row) =>
      row.id === id ? { ...row, status: 'cancelled', next_run_at: null } : row,
    )
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, cancelled: true, id, status: 'cancelled' }),
    })
  })
  return { deletes }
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
  const fixture = await injectSchedules(ctx)
  try {
    if (vp.tag === '390x844') {
      await seedSlots(page, DOC)
      await page.goto(`${BASE}/#/s`)
      await page.locator('.oc-phone-bar').waitFor({ timeout: 15000 })
      await page.waitForFunction(
        (name) =>
          document.querySelector('.oc-phone-bar [data-testid="session-switcher"]')?.getAttribute('data-session') === name,
        TARGET,
        { timeout: 15000 },
      )
    } else {
      await openSeededSessions(page, `${BASE}/#/s`, DOC, { headerSelector: 'header[aria-label="Session"]' })
    }
    const list = page.locator('[data-testid="agy-schedules"]')
    await list.waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)

    const overflow = await OVERFLOW(page)
    if (overflow) fail(`${vp.tag}: horizontal overflow (${overflow})`)
    else log(`${vp.tag}: no horizontal overflow`)

    const rows = list.locator('[data-testid="agy-schedule-row"]')
    const ids = await rows.evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-schedule-id'))))
    if (JSON.stringify(ids) !== JSON.stringify([41, 42])) {
      fail(`${vp.tag}: active schedule rows ${JSON.stringify(ids)} != [41, 42] (completed schedule must stay hidden)`)
    } else {
      log(`${vp.tag}: two active schedules listed, completed schedule hidden`)
    }

    const text = (await list.textContent()) || ''
    for (const want of ['Morning review', 'every 15 min', '2 runs left', 'fired', 'Weekday triage', '0 9 * * 1-5', 'never run']) {
      if (!text.includes(want)) fail(`${vp.tag}: schedules list is missing ${JSON.stringify(want)}`)
    }
    if (text.includes('next in 15 min') && /next in \d+ (min|minute|hours?|days?)/.test(text)) {
      log(`${vp.tag}: relative next-run times rendered`)
    } else {
      fail(`${vp.tag}: schedules list has no relative next-run time: ${JSON.stringify(text)}`)
    }
    if (text.includes('Finished sweep')) fail(`${vp.tag}: completed schedule leaked into the active list`)

    const row41 = list.locator('[data-testid="agy-schedule-row"][data-schedule-id="41"]')
    const row42 = list.locator('[data-testid="agy-schedule-row"][data-schedule-id="42"]')
    if ((await row41.count()) !== 1 || (await row42.count()) !== 1) {
      fail(`${vp.tag}: expected one row for each active schedule (got ${await row41.count()}/${await row42.count()})`)
    } else {
      await row41.getByRole('button', { name: 'Cancel', exact: true }).click()
      const confirm = row41.locator('[data-testid="agy-schedule-confirm"]')
      await confirm.waitFor({ state: 'visible', timeout: 5000 })
      if (fixture.deletes.length !== 0) {
        fail(`${vp.tag}: Cancel called DELETE before confirmation (${JSON.stringify(fixture.deletes)})`)
      } else {
        log(`${vp.tag}: Cancel asks for confirmation without calling DELETE`)
      }
      if ((await rows.count()) !== 2) fail(`${vp.tag}: row disappeared before confirmation`)
      if (SHOTS) {
        await settle(page)
        await page.screenshot({ path: path.join(SHOTS, `schedules-${vp.tag}.png`) })
      }
      await confirm.getByRole('button', { name: 'Confirm cancel', exact: true }).click()
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="agy-schedule-row"]').length === 1,
        null,
        { timeout: 8000 },
      )
      const remaining = await rows.evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-schedule-id'))))
      if (JSON.stringify(remaining) !== JSON.stringify([42])) {
        fail(`${vp.tag}: after cancelling 41 remaining rows ${JSON.stringify(remaining)} != [42]`)
      } else if (JSON.stringify(fixture.deletes) !== JSON.stringify([41])) {
        fail(`${vp.tag}: DELETE calls ${JSON.stringify(fixture.deletes)} != [41]`)
      } else {
        log(`${vp.tag}: Confirm cancel removed the row and called DELETE once`)
      }
    }

    for (const e of errors) fail(`${vp.tag}: ${e}`)
  } finally {
    await ctx.close()
  }
}

await browser.close()
if (failures.length) {
  console.error(`schedules: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('schedules: active schedules render and confirm-cancel works at every viewport')
