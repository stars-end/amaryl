/**
 * Active session schedules in the agy session pane, against the synthetic fixture.
 *
 *   node e2e/schedules.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The fixture has no schedule daemon, so the page-layer routes stand in for it:
 * two named active schedules, one unnamed active schedule whose long prompt is
 * the display-name fallback, and one completed schedule are served for the
 * seeded agy session, and DELETE removes the cancelled schedule from the list.
 * Gates (at 3440x1440, 1440x900 and 390x844):
 *   1. the pane lists only the active schedules with name, plain-words cadence
 *      (or raw cron), relative next run, runs left when max_runs is set, and
 *      last status; the completed schedule never renders; an unnamed schedule
 *      falls back to its prompt text;
 *   2. Cancel asks for confirmation first (no DELETE yet, row still there) and
 *      Confirm cancel calls DELETE once and removes the row; on the phone
 *      Cancel, Confirm cancel and Keep are each at least 36px tall and Confirm
 *      cancel is styled destructive;
 *   3. no horizontal overflow (including the confirm state of the very long
 *      unnamed prompt), and review PNGs land in SHOTS_DIR:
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
const LONG_UNNAMED_PROMPT =
  'Investigate every open pull request across the workspace, summarize all review comments, list every failing CI check, and prepare a prioritized triage plan for the whole team before the morning standup without skipping any repository'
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
    {
      id: 44,
      target: TARGET,
      name: '',
      prompt: LONG_UNNAMED_PROMPT,
      kind: 'every',
      spec: '1h',
      tz: 'UTC',
      max_runs: null,
      runs_completed: 0,
      expires_at: null,
      next_run_at: now + 3600,
      last_run_at: null,
      last_status: '',
      status: 'active',
      created_at: now - 1800,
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

    const checkOverflow = async (state) => {
      const value = await OVERFLOW(page)
      if (value) {
        fail(`${vp.tag}: horizontal overflow (${state}: ${value})`)
        return
      }
      const clipped = await list.evaluate((el) => {
        const vw = window.innerWidth
        const offenders = []
        for (const node of [el, ...el.querySelectorAll('*')]) {
          const r = node.getBoundingClientRect()
          if (r.width === 0 && r.height === 0) continue
          if (r.left < -1 || r.right > vw + 1) {
            const id = node.getAttribute('data-testid')
            offenders.push(
              `${node.tagName.toLowerCase()}${id ? `[${id}]` : ''} ${Math.round(r.left)}..${Math.round(r.right)} > ${vw}`,
            )
          }
        }
        return offenders.slice(0, 3).join('; ')
      })
      if (clipped) fail(`${vp.tag}: schedules overflow the viewport (${state}: ${clipped})`)
      else log(`${vp.tag}: no horizontal overflow (${state})`)
    }
    const assertMinHeight = async (label, locator, minHeight = 36) => {
      const box = await locator.boundingBox()
      const height = box?.height ?? 0
      if (height < minHeight) fail(`${vp.tag}: ${label} is ${height.toFixed(1)}px tall (< ${minHeight}px)`)
      else log(`${vp.tag}: ${label} is ${height.toFixed(1)}px tall`)
    }

    await checkOverflow('default')

    const rows = list.locator('[data-testid="agy-schedule-row"]')
    const ids = await rows.evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-schedule-id'))))
    if (JSON.stringify(ids) !== JSON.stringify([41, 42, 44])) {
      fail(`${vp.tag}: active schedule rows ${JSON.stringify(ids)} != [41, 42, 44] (completed schedule must stay hidden)`)
    } else {
      log(`${vp.tag}: three active schedules listed, completed schedule hidden`)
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
    const row44 = list.locator('[data-testid="agy-schedule-row"][data-schedule-id="44"]')
    if ((await row41.count()) !== 1 || (await row42.count()) !== 1 || (await row44.count()) !== 1) {
      fail(`${vp.tag}: expected one row for each active schedule (got ${await row41.count()}/${await row42.count()}/${await row44.count()})`)
    } else {
      const row44Text = (await row44.textContent()) || ''
      if (!row44Text.includes('Investigate every open pull request')) {
        fail(`${vp.tag}: unnamed schedule did not fall back to its prompt text: ${JSON.stringify(row44Text)}`)
      } else if (row44Text.includes('Schedule 44')) {
        fail(`${vp.tag}: unnamed schedule rendered a generated name instead of its prompt`)
      } else {
        log(`${vp.tag}: unnamed schedule fell back to its prompt text`)
      }

      const cancel41 = row41.getByRole('button', { name: 'Cancel', exact: true })
      if (vp.tag === '390x844') await assertMinHeight('Cancel', cancel41)

      await cancel41.click()
      const confirm = row41.locator('[data-testid="agy-schedule-confirm"]')
      await confirm.waitFor({ state: 'visible', timeout: 5000 })
      if (fixture.deletes.length !== 0) {
        fail(`${vp.tag}: Cancel called DELETE before confirmation (${JSON.stringify(fixture.deletes)})`)
      } else {
        log(`${vp.tag}: Cancel asks for confirmation without calling DELETE`)
      }
      if ((await rows.count()) !== 3) fail(`${vp.tag}: row disappeared before confirmation`)
      await checkOverflow('confirm')
      if (SHOTS) {
        await settle(page)
        await page.screenshot({ path: path.join(SHOTS, `schedules-${vp.tag}.png`) })
      }
      const confirmCancel = confirm.getByRole('button', { name: 'Confirm cancel', exact: true })
      const keep = confirm.getByRole('button', { name: 'Keep', exact: true })
      if (vp.tag === '390x844') {
        await assertMinHeight('Confirm cancel', confirmCancel)
        await assertMinHeight('Keep', keep)
        const cls = (await confirmCancel.getAttribute('class')) || ''
        if (/(^|\s)text-destructive(\s|$)/.test(cls)) {
          log(`${vp.tag}: Confirm cancel is styled destructive`)
        } else {
          fail(`${vp.tag}: Confirm cancel is not styled destructive (class=${JSON.stringify(cls)})`)
        }
      }
      await confirmCancel.click()
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="agy-schedule-row"]').length === 2,
        null,
        { timeout: 8000 },
      )
      const remaining = await rows.evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-schedule-id'))))
      if (JSON.stringify(remaining) !== JSON.stringify([42, 44])) {
        fail(`${vp.tag}: after cancelling 41 remaining rows ${JSON.stringify(remaining)} != [42, 44]`)
      } else if (JSON.stringify(fixture.deletes) !== JSON.stringify([41])) {
        fail(`${vp.tag}: DELETE calls ${JSON.stringify(fixture.deletes)} != [41]`)
      } else {
        log(`${vp.tag}: Confirm cancel removed the row and called DELETE once`)
      }

      await row44.getByRole('button', { name: 'Cancel', exact: true }).click()
      const longConfirm = row44.locator('[data-testid="agy-schedule-confirm"]')
      await longConfirm.waitFor({ state: 'visible', timeout: 5000 })
      await settle(page)
      await checkOverflow('long-prompt confirm')
      const question = longConfirm.locator('[data-testid="agy-schedule-confirm-question"]')
      if ((await question.count()) !== 1) {
        fail(`${vp.tag}: confirm question for the long unnamed prompt is missing`)
      } else {
        const questionText = (await question.textContent()) || ''
        const questionBox = await question.boundingBox()
        if (!questionText.includes('Investigate every open pull request') || !questionText.endsWith('?')) {
          fail(`${vp.tag}: confirm question does not show the prompt fallback: ${JSON.stringify(questionText)}`)
        } else if (!questionBox || questionBox.x < -1 || questionBox.x + questionBox.width > vp.width + 1) {
          fail(`${vp.tag}: confirm question overflows the viewport (${JSON.stringify(questionBox)})`)
        } else {
          const clip = await question.evaluate((el) => {
            const style = getComputedStyle(el)
            return { overflow: style.overflow, textOverflow: style.textOverflow }
          })
          if (clip.overflow !== 'hidden' || clip.textOverflow !== 'ellipsis') {
            fail(`${vp.tag}: confirm question is not truncated (${JSON.stringify(clip)})`)
          } else {
            log(`${vp.tag}: long prompt confirm question stays inside the viewport and truncates`)
          }
        }
      }
      await longConfirm.getByRole('button', { name: 'Keep', exact: true }).click()
      await longConfirm.waitFor({ state: 'hidden', timeout: 5000 })
      if ((await row44.count()) !== 1 || JSON.stringify(fixture.deletes) !== JSON.stringify([41])) {
        fail(`${vp.tag}: Keep did not dismiss the confirm or altered DELETE calls (${JSON.stringify(fixture.deletes)})`)
      } else {
        log(`${vp.tag}: Keep dismissed the confirm without cancelling`)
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
