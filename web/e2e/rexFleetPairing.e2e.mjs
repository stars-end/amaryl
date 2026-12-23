/**
 * Binding gate for Fleet -> Usage & Quotas Host card Rex device pairing.
 *
 * Routes /api/usage to a synthetic fixture whose Host card reports an expired
 * Rex pairing readiness warning, and /api/rex/pairing on demand with a synthetic
 * token/deep link and synthetic QR matrix. No real token, host or account data.
 *
 * Gates at 3440x1440, 1440x900 and 390x844:
 *   1. the Host card surfaces the Rex pairing readiness warning without a token;
 *   2. /api/rex/pairing is not requested until "Pair Rex device" is clicked;
 *   3. the pairing modal renders a scannable SVG QR, an "Open in Rex" rex://pair
 *      link, expiry/refresh controls and a copy fallback;
 *   4. refresh handles an unavailable pairing response and a server error
 *      gracefully, with no token in errors;
 *   5. zero horizontal overflow and zero clipping at all three viewports;
 *   6. no pairing token appears outside the modal.
 *
 * Writes PNGs to SHOTS_DIR: rex-fleet-pairing-host-<WxH>.png and
 * rex-fleet-pairing-modal-<WxH>.png (element screenshots after settle).
 *
 *   node e2e/rexFleetPairing.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import {
  fleetUsageRexPairingFixture,
  rexPairingReadyFixture,
  SYNTHETIC_REX_PAIR_TOKEN,
} from './fleetUsageFixture.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const VIEWPORTS = [
  [3440, 1440],
  [1440, 900],
  [390, 844],
]

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const browser = await chromium.launch()
const errors = []

async function open(viewport, pairingQueue) {
  const ctx = await browser.newContext({
    viewport: { width: viewport[0], height: viewport[1] },
    deviceScaleFactor: 1,
  })
  await ctx.addInitScript(() => {
    window.__copied = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { window.__copied.push(String(text)) } },
    })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  const usage = fleetUsageRexPairingFixture()
  const fulfillUsage = (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(usage) })
  await page.route('**/api/usage', fulfillUsage)
  await page.route('**/api/usage?*', fulfillUsage)

  let pairingCalls = 0
  await page.route('**/api/rex/pairing', async (route) => {
    pairingCalls += 1
    const next = pairingQueue[Math.min(pairingCalls - 1, pairingQueue.length - 1)]
    if (next === 'error') {
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Rex server failed to answer.' }),
      })
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(next) })
  })

  await page.goto(`${BASE}/#/fleet?tab=usage`)
  await page.locator('[data-card="host"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  return { ctx, page, pairingCalls: () => pairingCalls }
}

async function assertNoOverflow(page, tag) {
  const result = await page.evaluate(() => {
    const doc = document.documentElement
    const content = document.querySelector('[data-testid="fleet-content"]')
    const card = document.querySelector('[data-card="host"]')
    const clipped = [...card.querySelectorAll('*')].filter(
      (el) =>
        !['INPUT', 'TEXTAREA'].includes(el.tagName) &&
        el.scrollWidth > el.clientWidth + 1 &&
        getComputedStyle(el).textOverflow !== 'ellipsis',
    )
    return {
      pageOverflow: doc.scrollWidth > doc.clientWidth + 1,
      contentOverflow: Boolean(content && content.scrollWidth > content.clientWidth + 1),
      cardOverflow: Boolean(card && card.scrollWidth > card.clientWidth + 1),
      clipped: clipped.map((el) => (el.className || el.tagName).toString().slice(0, 80)),
    }
  })
  if (result.pageOverflow) fail(`${tag}: horizontal page overflow`)
  if (result.contentOverflow) fail(`${tag}: horizontal overflow inside Fleet content`)
  if (result.cardOverflow) fail(`${tag}: horizontal overflow inside Host card`)
  if (result.clipped.length) {
    fail(`${tag}: Host card clips text: ${result.clipped.slice(0, 3).join(' / ')}`)
  }
}

async function assertModalFits(page, tag) {
  const result = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    if (!dialog) return { ok: false, reason: 'no dialog' }
    const rect = dialog.getBoundingClientRect()
    const inner = dialog.querySelector('[data-testid="rex-pairing-modal-body"]') || dialog
    const clipped = [...inner.querySelectorAll('*')].filter(
      (el) =>
        !['INPUT', 'TEXTAREA', 'svg'].includes(el.tagName) &&
        el.scrollWidth > el.clientWidth + 1 &&
        getComputedStyle(el).textOverflow !== 'ellipsis',
    )
    const qr = dialog.querySelector('[data-testid="rex-pairing-qr"]')
    const qrRect = qr?.getBoundingClientRect()
    const controls = [...dialog.querySelectorAll('a, button')].map((el) => el.getBoundingClientRect())
    return {
      ok: true,
      pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      dialogOverflow: dialog.scrollWidth > dialog.clientWidth + 1,
      innerOverflow: inner.scrollWidth > inner.clientWidth + 1,
      clipped: clipped.map((el) => (el.className || el.tagName).toString().slice(0, 80)),
      inViewport:
        rect.left >= -1 && rect.top >= -1 &&
        rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1,
      qrInside:
        Boolean(qrRect) &&
        qrRect.left >= rect.left - 1 && qrRect.right <= rect.right + 1 &&
        qrRect.top >= rect.top - 1 && qrRect.bottom <= rect.bottom + 1 &&
        qrRect.width >= 150 && qrRect.height >= 150,
      controlsInside: controls.every(
        (r) => r.left >= rect.left - 1 && r.right <= rect.right + 1,
      ),
    }
  })
  if (!result.ok) {
    fail(`${tag}: pairing modal missing (${result.reason})`)
    return
  }
  if (result.pageOverflow) fail(`${tag}: modal causes horizontal page overflow`)
  if (result.dialogOverflow || result.innerOverflow) fail(`${tag}: horizontal overflow inside pairing modal`)
  if (result.clipped.length) {
    fail(`${tag}: pairing modal clips text: ${result.clipped.slice(0, 3).join(' / ')}`)
  }
  if (!result.inViewport) fail(`${tag}: pairing modal extends outside the viewport`)
  if (!result.qrInside) fail(`${tag}: QR code is missing, too small or clipped outside the modal`)
  if (!result.controlsInside) fail(`${tag}: a modal control extends past the modal edge`)
}

async function waitSettled(page) {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await page.waitForTimeout(250)
}

for (const [w, h] of VIEWPORTS) {
  const tag = `${w}x${h}`
  const ready = rexPairingReadyFixture()
  const unavailable = {
    available: true,
    ready: false,
    state: 'unavailable',
    warning: 'Rex pairing is unavailable.',
    reason: 'unavailable',
    expires_at: '',
    expires_in_seconds: null,
    deep_link: '',
    qr_payload: '',
    qr_matrix: [],
    qr_error: '',
    checked_at: ready.checked_at,
  }
  const { ctx, page, pairingCalls } = await open([w, h], [ready, unavailable, 'error'])

  const bodyBefore = await page.locator('body').innerText()
  if (new RegExp(SYNTHETIC_REX_PAIR_TOKEN).test(bodyBefore)) {
    fail(`${tag}: pairing token present before opening the pairing modal`)
  }
  if (/rex:\/\/pair/.test(bodyBefore)) {
    fail(`${tag}: rex://pair link present before opening the pairing modal`)
  }
  if (pairingCalls() !== 0) {
    fail(`${tag}: /api/rex/pairing was fetched ${pairingCalls()} time(s) before the Pair button click`)
  }

  const card = page.locator('[data-card="host"]')
  await card.scrollIntoViewIfNeeded()
  await waitSettled(page)
  const cardText = await card.innerText()
  for (const expected of ['Host Resources', 'Rex pairing', 'Expired', 'Rex pairing code expired.', 'Pair Rex device']) {
    if (!cardText.includes(expected)) fail(`${tag}: Host card missing "${expected}"`)
  }
  if (new RegExp(SYNTHETIC_REX_PAIR_TOKEN).test(cardText)) {
    fail(`${tag}: Host card leaked the pairing token`)
  }
  await assertNoOverflow(page, tag)
  if (SHOTS) {
    await card.screenshot({ path: path.join(SHOTS, `rex-fleet-pairing-host-${tag}.png`) })
  }

  const pairButton = page.locator('[data-testid="pair-rex-device"]')
  if (!(await pairButton.isVisible())) fail(`${tag}: Pair Rex device button is not visible`)
  await pairButton.click()
  const dialog = page.locator('[role="dialog"]')
  await dialog.waitFor({ state: 'visible', timeout: 10000 })
  await page.locator('[data-testid="rex-pairing-qr"]').waitFor({ state: 'visible', timeout: 10000 })
  await waitSettled(page)

  if (pairingCalls() !== 1) fail(`${tag}: expected exactly 1 on-demand pairing fetch, got ${pairingCalls()}`)
  const dialogText = await dialog.innerText()
  for (const expected of [
    'Pair Rex device',
    'iPhone',
    'iPad',
    'iPhone Duo',
    'Open in Rex',
    'expires',
    'Refresh pairing',
    'Copy link',
  ]) {
    const re = new RegExp(expected, 'i')
    if (!re.test(dialogText)) fail(`${tag}: pairing modal missing "${expected}"`)
  }
  const qrSvg = page.locator('[data-testid="rex-pairing-qr"]')
  const qrMeta = await qrSvg.evaluate((el) => ({
    viewBox: el.getAttribute('viewBox') || '',
    darkPath: el.querySelector('path')?.getAttribute('d') || '',
    width: el.getBoundingClientRect().width,
  }))
  if (!/^0 0 \d+ \d+$/.test(qrMeta.viewBox)) fail(`${tag}: QR svg has an invalid viewBox "${qrMeta.viewBox}"`)
  if (qrMeta.darkPath.length < 200) fail(`${tag}: QR svg has no rendered modules`)
  if (qrMeta.width < 150) fail(`${tag}: QR svg is too small to scan (${qrMeta.width}px)`)

  const openLink = page.locator('[data-testid="open-in-rex"]')
  const href = (await openLink.getAttribute('href')) || ''
  if (!/^rex:\/\/pair\?token=synthetic-pair-token-[a-z0-9-]+$/.test(href)) {
    fail(`${tag}: Open in Rex link is not a synthetic rex://pair link (${href})`)
  }
  if (href !== ready.deep_link) fail(`${tag}: Open in Rex link did not use the pairing deep link`)

  await page.locator('[data-testid="rex-pairing-copy"]').click()
  await page.waitForFunction(() => Array.isArray(window.__copied) && window.__copied.length > 0, null, { timeout: 3000 })
    .catch(() => fail(`${tag}: Copy link fallback did not copy the deep link`))
  const copied = await page.evaluate(() => window.__copied || [])
  if (copied[0] !== ready.deep_link) fail(`${tag}: Copy link copied the wrong value`)

  await assertModalFits(page, tag)
  if (SHOTS) {
    await dialog.screenshot({ path: path.join(SHOTS, `rex-fleet-pairing-modal-${tag}.png`) })
  }

  // Refresh to an unavailable response: stays graceful, drops the QR, keeps Refresh.
  await page.locator('[data-testid="rex-pairing-refresh"]').click()
  await page.locator('[data-testid="rex-pairing-unavailable"]').waitFor({ state: 'visible', timeout: 10000 })
  await waitSettled(page)
  if ((await page.locator('[data-testid="rex-pairing-qr"]').count()) !== 0) {
    fail(`${tag}: QR code remained rendered after pairing became unavailable`)
  }
  const unavailableText = await dialog.innerText()
  if (!/Rex pairing is unavailable\./.test(unavailableText)) {
    fail(`${tag}: unavailable pairing state did not show its warning`)
  }
  if (new RegExp(SYNTHETIC_REX_PAIR_TOKEN).test(unavailableText)) {
    fail(`${tag}: unavailable pairing state leaked the pairing token`)
  }

  // Refresh through a server error: graceful error copy, no raw detail leak.
  await page.locator('[data-testid="rex-pairing-refresh"]').click()
  await page.locator('[data-testid="rex-pairing-error"]').waitFor({ state: 'visible', timeout: 10000 })
  const errorText = await dialog.innerText()
  if (!/could not|unreachable|failed/i.test(errorText)) {
    fail(`${tag}: unreachable Rex server did not show a graceful error`)
  }
  if (/Rex server failed to answer/.test(errorText)) {
    fail(`${tag}: raw backend error detail leaked into the pairing modal`)
  }
  if (new RegExp(SYNTHETIC_REX_PAIR_TOKEN).test(errorText)) {
    fail(`${tag}: error state leaked the pairing token`)
  }
  if (pairingCalls() !== 3) fail(`${tag}: expected 3 pairing fetches after refreshes, got ${pairingCalls()}`)

  log(`${tag}: host warning, on-demand QR modal, rex://pair link, copy fallback and zero overflow`)
  await ctx.close()
}

await browser.close()
const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors: ${realErrors.slice(0, 3).join(' | ')}`)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('rexFleetPairing e2e: all gates green')