/**
 * Binding gate for the per-provider/account Antigravity quotas in Fleet -> Usage & Quotas
 * (#/fleet?tab=usage), against the synthetic fixture backend (e2e/fixture-server.mjs).
 *
 *   node e2e/fleetUsageAgyQuotaRows.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The backend polls every configured Antigravity account and returns full per-account
 * groups. Provider Quotas must show every one of them, not only the active account:
 *
 *   1. each signed-in account contributes its Gemini and Claude & GPT rows, with 5h / 7d
 *      bars and reset times, the active account first and the rest in configured order;
 *   2. every row carries a `agy . <label>` account tag; exactly the active account's rows
 *      carry the active pill;
 *   3. row keys are the composite `agy:<accountId>:<groupId>`, so the repeated group ids
 *      `gemini` / `3p` never collide across accounts;
 *   4. a signed-out or errored account renders one calm status row instead of vanishing;
 *   5. no address is rendered, and the right-hand account switcher still offers a switch;
 *   6. zero horizontal overflow and no element clips its text at 3440x1440, 1440x900 and
 *      390x844.
 *
 * Writes element screenshots (scrolled into view first; Fleet Usage scrolls inside an
 * inner container) as `fleet-usage-agy-quotas-<WxH>.png` (the whole quotas card) and
 * `fleet-usage-agy-quotas-column-<WxH>.png` (the Provider Quotas column) into SHOTS_DIR,
 * which the existing e2e-shots CI artifact uploads. They are CI artifacts, never committed.
 *
 * The fixture uses invented account ids and labels only.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { ACCOUNT_GROUP_IDS, accountFixture, activeGroups } from './agyAccountFixture.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)
/**
 * Log a block's summary only when it had no failure: an unconditional "ok" next to FAIL
 * lines reads as a pass to someone skimming a CI log.
 */
const okIfClean = (since, msg) => {
  if (failures.length === since) log(msg)
}

/** The synthetic `/api/usage` payload: the fixture server's own, with the agy block swapped for the accounts under test. */
const usageWithAgy = async (accounts, activeId) => {
  const res = await fetch(`${BASE}/api/usage`)
  if (!res.ok) throw new Error(`fixture /api/usage answered ${res.status}`)
  const base = await res.json()
  return {
    ...base,
    agy: {
      available: true,
      updated_at: base.agy?.updated_at || new Date().toISOString(),
      stale: false,
      error: '',
      active_account: activeId,
      groups: activeGroups(activeId),
      accounts,
    },
  }
}

const browser = await chromium.launch()
const errors = []

/**
 * Open Fleet Usage with `/api/usage` and `/api/agy/accounts` served from the given accounts.
 * `activeId` selects the active account; `signedOut` and `errored` add the dormant accounts.
 */
async function open(viewport, { activeId = 'primary', signedOut = false, errored = false } = {}) {
  const payload = accountFixture(activeId, { withSpare: signedOut, withErrored: errored })
  const usage = await usageWithAgy(payload.accounts, activeId)
  const ctx = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`${viewport.tag} pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`${viewport.tag} console: ${m.text()}`)
  })
  const json = (body) => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(body),
  })
  await page.route('**/api/usage', (route) => route.fulfill(json(usage)))
  await page.route('**/api/usage?*', (route) => route.fulfill(json(usage)))
  await page.route('**/api/agy/accounts**', (route) => route.fulfill(json(payload)))
  await page.goto(`${BASE}/#/fleet?tab=usage`)
  await page.locator('[data-card="llm-logins"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  return { ctx, page }
}

/** The composite keys of every Antigravity row in Provider Quotas, in render order. */
const quotaKeys = (page) =>
  page
    .locator('[data-card="llm-logins"] [data-testid="fleet-quotas-grid"] > div')
    .first()
    .locator('[data-agy-quota-key]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-agy-quota-key')))

/**
 * The keys Provider Quotas is expected to render for these accounts: the active account's
 * rows first, then the remaining accounts in configured order. Built from the spec's own
 * understanding of the rule, never from the page, so it is a real oracle.
 */
const expectedKeys = (accounts) => {
  const keysFor = (account) =>
    account.groups?.length
      ? account.groups.map((g) => `agy:${account.id}:${g.id}`)
      : [`agy:${account.id}:status`]
  const ordered = [...accounts.filter((a) => a.active), ...accounts.filter((a) => !a.active)]
  return ordered.flatMap(keysFor)
}

/** Layout facts: page overflow, card overflow, and any element clipping its own text. */
const layoutOf = (scope) =>
  scope.evaluate((root) => {
    const clipped = [...root.querySelectorAll('*')].filter(
      (el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow !== 'ellipsis',
    )
    const column = root.querySelector('[data-testid="fleet-quotas-grid"] > div')
    const colRect = column?.getBoundingClientRect()
    const rows = [...column.querySelectorAll('[data-agy-quota-key]')]
    const outside = rows.filter((row) => {
      const r = row.getBoundingClientRect()
      return r.width < 1 || r.height < 1 || r.left < colRect.left - 1 || r.right > colRect.right + 1
    })
    return {
      pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      cardOverflow: root.scrollWidth > root.clientWidth + 1,
      clipped: clipped.map((el) => (el.getAttribute('data-agy-quota-key') || el.className || el.tagName).toString().slice(0, 60)),
      outside: outside.map((row) => row.getAttribute('data-agy-quota-key')),
    }
  })

try {
  // ---- 1-3, 5-6. Two signed-in accounts: every group of every account, active first ---------
  for (const vp of VIEWPORTS) {
    const since = failures.length
    const { ctx, page } = await open(vp)
    const card = page.locator('[data-card="llm-logins"]')

    const keys = await quotaKeys(page)
    const want = expectedKeys(accountFixture('primary').accounts)
    if (keys.join(',') !== want.join(',')) fail(`${vp.tag}: quota rows ${keys.join(',')} != ${want.join(',')}`)
    if (new Set(keys).size !== keys.length) fail(`${vp.tag}: quota row keys are not unique`)
    // The same group ids repeat on every account; only the composite key keeps them apart.
    if (keys.length !== ACCOUNT_GROUP_IDS.length * 2) fail(`${vp.tag}: expected ${ACCOUNT_GROUP_IDS.length * 2} rows, got ${keys.length}`)

    // Exactly the active account's rows carry the pill; the other account's do not.
    const activeRows = card.locator('[data-agy-quota-key][data-agy-active="true"]')
    const activeKeys = await activeRows.evaluateAll((els) => els.map((el) => el.getAttribute('data-agy-quota-key')))
    if (activeKeys.join(',') !== 'agy:primary:gemini,agy:primary:3p') {
      fail(`${vp.tag}: active rows ${activeKeys.join(',')} != agy:primary:gemini,agy:primary:3p`)
    }
    if ((await card.locator('[data-testid="agy-quota-active-pill"]').count()) !== ACCOUNT_GROUP_IDS.length) {
      fail(`${vp.tag}: expected one active pill per group of the active account, got ${await card.locator('[data-testid="agy-quota-active-pill"]').count()}`)
    }

    // Each row: provider label, account tag, both windows with a bar, and its own numbers.
    const rows = await card
      .locator('[data-agy-quota-key]')
      .evaluateAll((els) =>
        els.map((el) => ({
          key: el.getAttribute('data-agy-quota-key'),
          account: el.getAttribute('data-agy-account'),
          text: el.innerText.replace(/\s+/g, ' '),
          bars: el.querySelectorAll('[data-slot="progress"]').length,
        })),
      )
    for (const row of rows) {
      const tag = row.account === 'primary' ? 'agy · Primary' : 'agy · Secondary'
      if (!row.text.includes(tag)) fail(`${vp.tag}: ${row.key} is missing its account tag "${tag}"`)
      if (!row.text.includes('5h window') || !row.text.includes('7d window')) fail(`${vp.tag}: ${row.key} is missing its 5h/7d windows`)
      if (row.bars !== 2) fail(`${vp.tag}: ${row.key} renders ${row.bars} bars, expected 2`)
    }
    const textOf = (key) => rows.find((row) => row.key === key)?.text ?? ''
    if (!textOf('agy:primary:gemini').includes('Gemini')) fail(`${vp.tag}: primary Gemini row has no provider label`)
    if (!textOf('agy:primary:3p').includes('Claude & GPT')) fail(`${vp.tag}: primary Claude & GPT row has no provider label`)
    for (const [key, five, seven] of [
      ['agy:primary:gemini', '69% left', '8% left'],
      ['agy:primary:3p', '100% left', '100% left'],
      ['agy:secondary:gemini', '94% left', '86% left'],
      ['agy:secondary:3p', '100% left', '92% left'],
    ]) {
      const text = textOf(key)
      if (!text.includes(five) || !text.includes(seven)) fail(`${vp.tag}: ${key} does not show "${five}" / "${seven}" (got "${text}")`)
    }
    // Reset times reach the Gemini windows (the fixture stamps both); Claude & GPT carries none.
    if (!/resets \d+(h( \d+m)?|d)/.test(textOf('agy:primary:gemini'))) fail(`${vp.tag}: primary Gemini row has no reset time`)
    if (!/resets \d+(h( \d+m)?|d)/.test(textOf('agy:secondary:gemini'))) fail(`${vp.tag}: secondary Gemini row has no reset time`)

    // No address anywhere in the card, and the switcher still offers the one-click switch.
    if (/@/.test(await card.innerText())) fail(`${vp.tag}: the quotas card leaks an address`)
    const switchBtn = card.locator('[data-testid="agy-account-switcher"] [data-account-id="secondary"] button')
    if ((await switchBtn.count()) !== 1) fail(`${vp.tag}: the account switcher no longer offers Secondary`)
    if ((await switchBtn.getAttribute('aria-label')) !== 'Switch Antigravity account to Secondary') {
      fail(`${vp.tag}: Switch button lost its accessible name`)
    }

    const layout = await layoutOf(card)
    if (layout.pageOverflow) fail(`${vp.tag}: horizontal page overflow`)
    if (layout.cardOverflow) fail(`${vp.tag}: the quotas card overflows horizontally`)
    if (layout.clipped.length) fail(`${vp.tag}: ${layout.clipped.length} element(s) clip their text: ${layout.clipped.slice(0, 3).join(' / ')}`)
    if (layout.outside.length) fail(`${vp.tag}: row(s) spill outside Provider Quotas: ${layout.outside.join(', ')}`)

    if (SHOTS) {
      // Fleet Usage scrolls inside an inner container, so scroll each element into view before shooting it.
      await card.scrollIntoViewIfNeeded()
      await card.screenshot({ path: path.join(SHOTS, `fleet-usage-agy-quotas-${vp.tag}.png`) })
      const column = page.locator('[data-testid="fleet-quotas-grid"] > div').first()
      await column.scrollIntoViewIfNeeded()
      await column.screenshot({ path: path.join(SHOTS, `fleet-usage-agy-quotas-column-${vp.tag}.png`) })
    }
    okIfClean(since, `${vp.tag}: 2 accounts x (Gemini + Claude & GPT), active badged, overflow=0`)
    await ctx.close()
  }

  // ---- 4. A signed-out and an errored account stay visible as calm status rows ---------------
  for (const vp of VIEWPORTS) {
    const since = failures.length
    const { ctx, page } = await open(vp, { signedOut: true, errored: true })
    const card = page.locator('[data-card="llm-logins"]')
    const payload = accountFixture('primary', { withSpare: true, withErrored: true })

    const keys = await quotaKeys(page)
    const want = expectedKeys(payload.accounts)
    if (keys.join(',') !== want.join(',')) fail(`${vp.tag}: rows with dormant accounts ${keys.join(',')} != ${want.join(',')}`)
    // Dormant accounts follow the signed-in ones, in configured order, after the active account.
    if (!(keys.indexOf('agy:spare:status') > keys.indexOf('agy:secondary:3p') && keys.indexOf('agy:backup:status') > keys.indexOf('agy:spare:status'))) {
      fail(`${vp.tag}: status rows are out of configured order: ${keys.join(',')}`)
    }

    for (const [id, labelText, status] of [
      ['spare', 'Spare', 'Signed out'],
      ['backup', 'Backup', 'Signed out'],
    ]) {
      const row = card.locator(`[data-testid="agy-account-status"][data-agy-account="${id}"]`)
      if ((await row.count()) !== 1) fail(`${vp.tag}: expected one status row for ${id}, got ${await row.count()}`)
      const text = (await row.innerText()).replace(/\s+/g, ' ')
      for (const expected of [`agy · ${labelText}`, status]) {
        if (!text.includes(expected)) fail(`${vp.tag}: ${id} status row missing "${expected}" (got "${text}")`)
      }
      if ((await row.locator('[data-slot="progress"]').count()) !== 0) fail(`${vp.tag}: ${id} status row renders a quota bar`)
      if ((await row.locator('[data-testid="agy-quota-active-pill"]').count()) !== 0) fail(`${vp.tag}: ${id} status row carries an active pill`)
    }
    // The errored account surfaces its error; the signed-out one keeps the backend's sign-in prompt.
    if (!(await card.locator('[data-agy-account="backup"]').innerText()).includes('quota poll timed out')) {
      fail(`${vp.tag}: the errored account does not surface its error`)
    }
    if (!(await card.locator('[data-agy-account="spare"]').innerText()).includes('Please sign in')) {
      fail(`${vp.tag}: the signed-out account does not surface its sign-in prompt`)
    }
    // Calm: a status row is muted text, never a destructive or attention tone.
    const loud = await card.locator('[data-testid="agy-account-status"]').evaluateAll((els) =>
      els
        .filter((el) => {
          const alertTone = /text-destructive|text-\[var\(--color-attn\)\]|data-slot="badge"/.test(el.innerHTML)
          const muted = getComputedStyle(el).color
          return alertTone || [...el.querySelectorAll('*')].some((child) => getComputedStyle(child).color !== muted)
        })
        .map((el) => el.getAttribute('data-agy-account')),
    )
    if (loud.length) fail(`${vp.tag}: status row(s) use an alert tone: ${loud.join(', ')}`)

    const layout = await layoutOf(card)
    if (layout.pageOverflow) fail(`${vp.tag}: horizontal page overflow with dormant accounts`)
    if (layout.cardOverflow) fail(`${vp.tag}: the quotas card overflows horizontally with dormant accounts`)
    if (layout.clipped.length) fail(`${vp.tag}: ${layout.clipped.length} element(s) clip their text: ${layout.clipped.slice(0, 3).join(' / ')}`)
    if (layout.outside.length) fail(`${vp.tag}: row(s) spill outside Provider Quotas: ${layout.outside.join(', ')}`)

    if (SHOTS) {
      const column = page.locator('[data-testid="fleet-quotas-grid"] > div').first()
      await column.scrollIntoViewIfNeeded()
      await column.screenshot({ path: path.join(SHOTS, `fleet-usage-agy-quotas-dormant-${vp.tag}.png`) })
    }
    okIfClean(since, `${vp.tag}: signed-out and errored accounts stay as calm status rows, overflow=0`)
    await ctx.close()
  }

  // ---- The active account is not necessarily the first configured one ------------------------
  {
    const since = failures.length
    const vp = VIEWPORTS[1]
    const { ctx, page } = await open(vp, { activeId: 'secondary' })
    const keys = await quotaKeys(page)
    const want = expectedKeys(accountFixture('secondary').accounts)
    if (keys.join(',') !== want.join(',')) fail(`active-second: rows ${keys.join(',')} != ${want.join(',')}`)
    const activeKeys = await page
      .locator('[data-agy-quota-key][data-agy-active="true"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-agy-quota-key')))
    if (activeKeys.join(',') !== 'agy:secondary:gemini,agy:secondary:3p') {
      fail(`active-second: active rows ${activeKeys.join(',')} != agy:secondary:gemini,agy:secondary:3p`)
    }
    okIfClean(since, '1440x900: the active account leads the list even when it is not first in config order')
    await ctx.close()
  }

  // ---- Single-account setup keeps the previous, untagged rows --------------------------------
  {
    const since = failures.length
    const vp = VIEWPORTS[1]
    const payload = accountFixture('primary')
    const solo = payload.accounts.slice(0, 1)
    const usage = await usageWithAgy(solo, 'primary')
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => errors.push(`${vp.tag} pageerror: ${e.message}`))
    const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    await page.route('**/api/usage', (route) => route.fulfill(json(usage)))
    await page.route('**/api/usage?*', (route) => route.fulfill(json(usage)))
    await page.route('**/api/agy/accounts**', (route) => route.fulfill(json({ ...payload, accounts: solo })))
    await page.goto(`${BASE}/#/fleet?tab=usage`)
    await page.locator('[data-card="llm-logins"]').waitFor({ state: 'visible', timeout: 15000 })
    await page.waitForLoadState('networkidle')
    const card = page.locator('[data-card="llm-logins"]')
    const keys = await quotaKeys(page)
    if (keys.join(',') !== 'agy:gemini,agy:3p') fail(`single-account: rows ${keys.join(',')} != agy:gemini,agy:3p`)
    if ((await card.locator('[data-agy-active="true"]').count()) !== 0) fail('single-account: a row carries the active pill')
    if ((await card.locator('[data-testid="agy-quota-active-pill"]').count()) !== 0) fail('single-account: an active pill renders')
    if ((await card.innerText()).includes('agy ·')) fail('single-account: an account tag renders')
    if ((await card.locator('[data-testid="agy-account-switcher"]').count()) !== 0) fail('single-account: the switcher renders')
    okIfClean(since, '1440x900: single-account setup keeps the untagged top-level groups')
    await ctx.close()
  }
} finally {
  await browser.close()
}

for (const e of errors) fail(e)

if (failures.length) {
  console.error(`\nfleet-usage-agy-quotas: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log(`\nfleet-usage-agy-quotas: ok${SHOTS ? ` (PNGs in ${SHOTS})` : ''}`)
