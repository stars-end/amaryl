/**
 * Binding behavioural gate for durable Rex terminal drafts and restore-on-error,
 * against the synthetic fixture backend.
 *
 *   node e2e/rexDraft.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. an unsent draft survives unmounting the Sessions route and remounting it;
 *   2. a successful send carries the pre-paste guard fields (expected_state,
 *      expected_pid, expected_identity) of the screen it was composed against,
 *      and a pane that moved to another state/pid before the paste is refused
 *      with a 409 conflict that restores the draft;
 *   3. a 409 conflict send restores the draft and shows a clear inline alert that
 *      names the conflict and says the draft was kept;
 *   4. a failed send also restores the draft with the inline alert;
 *   5. no horizontal overflow and review PNGs at 3440x1440, 1440x900 and
 *      390x844 in SHOTS_DIR (rex-draft-conflict-<WxH>.png).
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { seedSlots, slotsDoc } from './seedLayout.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error('FAIL ' + msg)
}
const log = (msg) => console.log('  ok ' + msg)

const REPO = 'lumen-park'
const TARGET = REPO + ':agy'
const REX_PANE = '.rex-term'
const COMPOSER = REX_PANE + ' textarea[data-composer="agy"]'

async function fixture(params = '') {
  const res = await fetch(BASE + '/__fixture/rex-terminal' + params, { method: 'POST' })
  return res.json()
}
const reset = () => fetch(BASE + '/__fixture/reset', { method: 'POST' })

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

async function openRexPane(page, { visible = 1, slots } = {}) {
  const first = slots?.[0] || { targetName: TARGET, url: 'rex-terminal://' + encodeURIComponent(TARGET), kind: 'agy' }
  await seedSlots(page, slotsDoc({ visible, preset: 'row', slots: slots || [first] }))
  await page.goto(BASE + '/#/s')
  await page.locator(COMPOSER).first().waitFor({ timeout: 15000 })
  await page.waitForFunction(
    (sel) => {
      const state = document.querySelector(sel)?.getAttribute('data-state')
      return Boolean(state && state !== 'loading')
    },
    REX_PANE,
    { timeout: 15000 },
  )
  await page.waitForFunction(
    ({ visible, name }) => {
      const cur = JSON.parse(localStorage.getItem('amaryl.cockpit.slots.v3') || 'null')
      return Boolean(cur && cur.visible === visible && (cur.slots?.[0]?.targetName ?? '') === name)
    },
    { visible, name: first.targetName },
    { timeout: 10000 },
  )
}

const browser = await chromium.launch()

async function newPage(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
  return { ctx, page, errors }
}

// ---- 1. Draft persists across route unmount/remount
{
  await reset()
  const { ctx, page, errors } = await newPage(1440, 900)
  try {
    await fixture()
    await openRexPane(page)
    const text = 'draft that must survive a remount'
    await page.locator(COMPOSER).fill(text)
    const home = page.locator('.am-sidebar[data-variant="side"] nav[aria-label="Views"] button', { hasText: 'Home' }).first()
    await home.click()
    await page.locator('[data-testid="unified-inbox"]').waitFor({ timeout: 10000 })
    const sessions = page.locator('.am-sidebar[data-variant="side"] nav[aria-label="Views"] button', { hasText: 'Sessions' }).first()
    await sessions.click()
    await page.locator(COMPOSER).first().waitFor({ timeout: 15000 })
    const restored = await page.locator(COMPOSER).first().inputValue()
    if (restored !== text) fail('remount: draft was lost across unmount/remount (' + JSON.stringify(restored) + ')')
    else log('remount: unsent draft survives unmounting and remounting the Sessions route')
    for (const e of errors.filter((x) => !/Failed to load resource/.test(x))) fail('remount: ' + e)
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 2. Pre-paste guard fields on success; a moved pane refuses with 409
{
  await reset()
  const { ctx, page, errors } = await newPage(1440, 900)
  try {
    await fixture()
    await openRexPane(page)
    const text = 'guarded prompt for the live pane'
    await page.locator(COMPOSER).fill(text)
    await page.locator(COMPOSER).press('Enter')
    await page
      .waitForFunction(() => document.querySelector('textarea[data-composer="agy"]')?.value === '', null, { timeout: 8000 })
      .catch(() => {})
    const sent = await (await fetch(BASE + '/__fixture/rex-terminal')).json()
    const first = (sent.sends || [])[sent.sends.length - 1]
    if (!first) {
      fail('guard: successful send was not recorded')
    } else if (first.text !== text) {
      fail('guard: recorded text mismatch (' + JSON.stringify(first.text) + ')')
    } else if (
      first.expected_state !== 'idle' ||
      first.expected_pid !== 4242 ||
      first.expected_identity !== 'acp-lumen-park:4242'
    ) {
      fail(
        'guard: successful send missing guard fields (' +
          JSON.stringify({
            state: first.expected_state,
            pid: first.expected_pid,
            identity: first.expected_identity,
          }) +
          ')',
      )
    } else {
      log('guard: successful send carries expected_state, expected_pid and expected_identity')
    }
    if ((await page.locator('[data-testid="rex-send-error"]').count()) !== 0) {
      fail('guard: successful send left an error alert')
    }

    // Freeze the client's screen at idle/4242, then move the live pane on (blocked/5252).
    const staleScreen = await (await fetch(BASE + '/api/pane-screen/' + encodeURIComponent(TARGET))).json()
    await page.route('**/api/pane-screen/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(staleScreen) }),
    )
    await fixture('?state=blocked&pid=5252')
    await page.waitForTimeout(150)
    const text2 = 'keep this prompt when the live pane moves'
    await page.locator(COMPOSER).fill(text2)
    await page.locator(COMPOSER).press('Enter')
    const alert = page.locator('[data-testid="rex-send-error"]')
    await alert.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const shown = ((await alert.textContent().catch(() => '')) || '').trim()
    if (!/conflict/i.test(shown) || !/draft was kept/i.test(shown)) {
      fail('guard mismatch: inline alert missing conflict/draft copy (' + JSON.stringify(shown) + ')')
    } else if (!/changed before input was sent/i.test(shown)) {
      fail('guard mismatch: inline alert did not report the moved pane (' + JSON.stringify(shown) + ')')
    } else {
      log('guard mismatch: 409 conflict refuses the paste and names the moved pane')
    }
    if ((await page.locator(COMPOSER).inputValue()) !== text2) fail('guard mismatch: draft was not restored')
    else log('guard mismatch: the draft is restored in the composer')
    const after = await (await fetch(BASE + '/__fixture/rex-terminal')).json()
    const stale = (after.sends || [])[after.sends.length - 1]
    if (
      !stale ||
      stale.expected_state !== 'idle' ||
      stale.expected_pid !== 4242 ||
      stale.expected_identity !== 'acp-lumen-park:4242'
    ) {
      fail('guard mismatch: refused send did not carry the stale guard fields (' + JSON.stringify(stale) + ')')
    } else {
      log('guard mismatch: the refused send carried the stale guard fields the client held')
    }
    for (const e of errors.filter((x) => !/Failed to load resource/.test(x))) fail('guard: ' + e)
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 3. 409 conflict restores draft and shows a clear inline alert
{
  await reset()
  const { ctx, page, errors } = await newPage(1440, 900)
  try {
    await fixture('?conflict=1')
    await openRexPane(page)
    const text = 'keep me when the pane state conflicts'
    await page.locator(COMPOSER).fill(text)
    await page.locator(COMPOSER).press('Enter')
    const alert = page.locator('[data-testid="rex-send-error"]')
    await alert.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const shown = ((await alert.textContent().catch(() => '')) || '').trim()
    if (!/conflict/i.test(shown) || !/draft was kept/i.test(shown)) {
      fail('conflict: inline alert missing conflict/draft copy (' + JSON.stringify(shown) + ')')
    } else {
      log('conflict: inline alert names the conflict and says the draft was kept')
    }
    const draft = await page.locator(COMPOSER).inputValue()
    if (draft !== text) fail('conflict: draft was not restored (' + JSON.stringify(draft) + ')')
    else log('conflict: the draft is restored in the composer')

    // A failed send (400) also keeps the draft and shows the alert.
    await fixture('?fail=1')
    await page.locator(COMPOSER).press('Enter')
    await page.waitForFunction(
      () => /Rex send failed/.test(document.querySelector('[data-testid="rex-send-error"]')?.textContent || ''),
      null,
      { timeout: 8000 },
    ).catch(() => {})
    const failText = ((await alert.textContent().catch(() => '')) || '').trim()
    if (!/Rex send failed/.test(failText) || !/draft was kept/i.test(failText)) {
      fail('failed: inline alert missing failure/draft copy (' + JSON.stringify(failText) + ')')
    } else {
      log('failed: inline alert names the failure and says the draft was kept')
    }
    const draft2 = await page.locator(COMPOSER).inputValue()
    if (draft2 !== text) fail('failed: draft was not restored (' + JSON.stringify(draft2) + ')')
    else log('failed: the draft is restored in the composer')
    for (const e of errors.filter((x) => !/Failed to load resource/.test(x))) fail('errors: ' + e)
  } finally {
    await ctx.close()
    await reset()
  }
}

// ---- 4. Screenshots at all three viewports in the conflict state
const TIERS = [
  { tag: '3440x1440', width: 3440, height: 1440, visible: 4 },
  { tag: '1440x900', width: 1440, height: 900, visible: 2 },
  { tag: '390x844', width: 390, height: 844, visible: 1 },
]
for (const tier of TIERS) {
  await reset()
  const { ctx, page, errors } = await newPage(tier.width, tier.height)
  try {
    await fixture('?conflict=1')
    const slots = [
      { targetName: TARGET, url: 'rex-terminal://' + encodeURIComponent(TARGET), kind: 'agy' },
      { targetName: 'quill-ferry:oc', url: '/session/ses_quill_ferry', kind: 'opencode' },
      { targetName: 'orchid-bay:oc', url: '/session/ses_orchid_bay', kind: 'opencode' },
      { targetName: 'sable-ridge:oc', url: '/session/ses_sable_ridge', kind: 'opencode' },
    ].slice(0, tier.visible)
    await openRexPane(page, { visible: tier.visible, slots })
    const text = 'keep this prompt when the pane state conflicts'
    await page.locator(COMPOSER).fill(text)
    await page.locator(COMPOSER).press('Enter')
    const alert = page.locator('[data-testid="rex-send-error"]')
    await alert.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    if ((await page.locator(COMPOSER).inputValue()) !== text) fail(tier.tag + ': draft missing in conflict state')
    else log(tier.tag + ': draft restored with conflict alert')
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow) fail(tier.tag + ': horizontal overflow')
    else log(tier.tag + ': no horizontal overflow')
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, 'rex-draft-conflict-' + tier.tag + '.png') })
    }
    for (const e of errors.filter((x) => !/Failed to load resource/.test(x))) fail(tier.tag + ': ' + e)
  } finally {
    await ctx.close()
    await reset()
  }
}

await browser.close()
if (failures.length) {
  console.error('rex-draft: ' + failures.length + ' failure(s)')
  process.exit(1)
}
console.log('rex-draft: draft remount persistence, pre-paste guard, conflict/failed restore, and screenshots passed')
