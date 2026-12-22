/**
 * Fleet -> Usage & Quotas Colab CU & Worker Pool card with a DRAINING VM.
 *
 * Routes `/api/usage` to the synthetic draining fixture (one ACTIVE VM with
 * 7/8 slots busy, one DRAINING VM with 3 running workers and 8 slots no longer
 * schedulable) and checks that the card shows schedulable slots separately
 * from the draining note, in attention tone, without clipping.
 *
 *   node e2e/fleetUsageDraining.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Writes scrolled-in element screenshots of the Colab card
 * `fleet-usage-draining-<WxH>.png` at 3440x1440, 1440x900 and 390x844 into
 * SHOTS_DIR, which the existing e2e-shots CI artifact uploads.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fleetUsageDrainingFixture } from './fleetUsageFixture.mjs'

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

async function open(viewport) {
  const ctx = await browser.newContext({
    viewport: { width: viewport[0], height: viewport[1] },
    deviceScaleFactor: 1,
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  const payload = fleetUsageDrainingFixture()
  const fulfill = (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) })
  await page.route('**/api/usage', fulfill)
  await page.route('**/api/usage?*', fulfill)
  await page.goto(`${BASE}/#/fleet?tab=usage`)
  await page.locator('[data-card="colab"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForLoadState('networkidle')
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  return { ctx, page }
}

for (const viewport of VIEWPORTS) {
  const tag = `${viewport[0]}x${viewport[1]}`
  const { ctx, page } = await open(viewport)
  const card = page.locator('[data-card="colab"]')
  await card.scrollIntoViewIfNeeded()

  const cardText = await card.innerText()
  for (const expected of [
    'Colab CU & Worker Pool',
    'Worker Slots',
    '7/8 schedulable',
    'max 16',
    '1 VM draining · 3 workers',
    '1 active VM',
    '0 stopped',
  ]) {
    if (!cardText.includes(expected)) fail(`${tag}: Colab card missing "${expected}"`)
  }
  if (cardText.includes('10/16 active')) fail(`${tag}: draining workers were still counted as schedulable`)

  const slotsText = page.locator('[data-testid="colab-worker-slots-text"]')
  if (!(await slotsText.innerText()).includes('7/8 schedulable · max 16')) {
    fail(`${tag}: worker slots text was "${await slotsText.innerText()}"`)
  }
  const slotsClass = (await slotsText.getAttribute('class')) || ''
  if (!slotsClass.includes('text-[var(--color-attn)]')) fail(`${tag}: schedulable slots are not in attention tone`)
  const drainingBadge = page.locator('[data-testid="colab-draining-badge"]')
  if (!(await drainingBadge.innerText()).includes('1 VM draining · 3 workers')) {
    fail(`${tag}: draining badge was "${await drainingBadge.innerText()}"`)
  }
  const drainingClass = (await drainingBadge.getAttribute('class')) || ''
  if (!drainingClass.includes('text-[var(--color-attn)]')) fail(`${tag}: draining badge is not in attention tone`)

  const layout = await page.evaluate(() => {
    const content = document.querySelector('[data-testid="fleet-content"]')
    const colab = document.querySelector('[data-card="colab"]')
    const clipped = [...colab.querySelectorAll('*')].filter(
      (el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow !== 'ellipsis',
    )
    const badge = colab.querySelector('[data-testid="colab-draining-badge"]')
    const badgeRect = badge?.getBoundingClientRect()
    const cardRect = colab.getBoundingClientRect()
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      clipped: clipped.map((el) => (el.className || el.tagName).toString().slice(0, 80)),
      badgeInsideCard:
        Boolean(badgeRect) &&
        badgeRect.left >= cardRect.left - 1 &&
        badgeRect.right <= cardRect.right + 1 &&
        badgeRect.top >= cardRect.top - 1 &&
        badgeRect.bottom <= cardRect.bottom + 1,
      contentOverflow: content.scrollWidth > content.clientWidth + 1,
    }
  })
  if (layout.overflow) fail(`${tag}: horizontal page overflow`)
  if (layout.contentOverflow) fail(`${tag}: horizontal overflow inside Fleet Usage`)
  if (layout.clipped.length) {
    fail(`${tag}: ${layout.clipped.length} element(s) clip their text: ${layout.clipped.slice(0, 3).join(' / ')}`)
  }
  if (!layout.badgeInsideCard) fail(`${tag}: draining badge is clipped outside the Colab card`)

  if (SHOTS) {
    await card.scrollIntoViewIfNeeded()
    await card.screenshot({ path: path.join(SHOTS, `fleet-usage-draining-${tag}.png`) })
  }
  log(`${tag}: 7/8 schedulable · 1 VM draining · 3 workers, overflow=0`)
  await ctx.close()
}

await browser.close()
const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors: ${realErrors.slice(0, 3).join(' | ')}`)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('fleetUsageDraining e2e: all gates green')
