/**
 * Binding behavioural gate for the Rex terminal pane's composer submit.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): a made-up repo
 * and lead, no real session, path or host, and no Rex.
 *
 *   node e2e/rexTerminalSubmit.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The composer's text and its Enter travel to the server as ONE request, and the server
 * decides how they reach the pane: on a Rex that supports it the text and Enter are one
 * atomic call (`method: "submit"`), on an older one the two-step send + Enter
 * (`method: "send-enter"`). The pane records which, so a live readback can prove it.
 *
 * Gates:
 *   1. a multiline message is one request carrying the whole text with press_enter, and
 *      the pane then reports the path the server took (submit, then send-enter);
 *   2. a refused send keeps the draft in the composer and says why; nothing is lost;
 *   3. at 3440x1440 (4x1), 1440x900 (2x1) and 390x844 the pane has no horizontal
 *      overflow and its composer placeholder is not clipped.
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
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const browser = await chromium.launch()
const errors = []
const openContexts = new Set()

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  openContexts.add(ctx)
  ctx.on('close', () => openContexts.delete(ctx))
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

async function gate(name, fn) {
  console.log(`\n== ${name} ==`)
  try {
    await fn()
  } catch (e) {
    fail(`${name.split(' ')[0]}: ${String(e.message).split('\n')[0].slice(0, 220)}`)
  }
  for (const ctx of openContexts) await ctx.close().catch(() => {})
}

const REPO = 'lumen-park'
const TARGET = `${REPO}:agy`
const REX_PANE = '.rex-term'
const COMPOSER = `${REX_PANE} textarea[data-composer="agy"]`

/** Switch the Rex terminal fixture on (with a given server-side path, or a refused send), or
 *  off with `?off=1`. A POST: a GET of the same path is the readback. */
async function fixture(params = '') {
  const res = await fetch(`${BASE}/__fixture/rex-terminal${params}`, { method: 'POST' })
  return res.json()
}
const recorded = async () => (await fetch(`${BASE}/__fixture/rex-terminal`)).json()

/** Open Sessions with the Rex terminal pane in the first slot, and wait until that pane is
 *  on screen with its screen loaded. Seeded through the documented pre-app init script (see
 *  seedLayout.mjs). The shared `waitSeededLayout` readiness waiter is not used: it identifies a
 *  seeded column by its header switcher's `data-session`, which a Rex terminal pane's header does
 *  not carry, so the pane itself (mounted, past `loading`, its composer present) is the signal. */
async function openRexPane(page, { visible = 1, slots } = {}) {
  const first = slots?.[0] || { targetName: TARGET, url: `rex-terminal://${encodeURIComponent(TARGET)}`, kind: 'agy' }
  await seedSlots(page, slotsDoc({ visible, preset: 'row', slots: slots || [first] }))
  await page.goto(`${BASE}/#/s`)
  await page.locator(COMPOSER).first().waitFor({ timeout: 15000 })
  await page.waitForFunction(
    (sel) => {
      const state = document.querySelector(sel)?.getAttribute('data-state')
      return Boolean(state && state !== 'loading')
    },
    REX_PANE,
    { timeout: 15000 },
  )
  // The persisted document must be the seed: the app re-saves its layout after its sessions load.
  await page.waitForFunction(
    ({ visible, name }) => {
      const cur = JSON.parse(localStorage.getItem('amaryl.cockpit.slots.v3') || 'null')
      return Boolean(cur && cur.visible === visible && (cur.slots?.[0]?.targetName ?? '') === name)
    },
    { visible, name: first.targetName },
    { timeout: 10000 },
  )
}

/** The pane's horizontal fit: the document has no sideways scroll, and nothing inside the pane
 *  spills its own box (a clipped composer, a toolbar pushed off the edge). */
const fit = (page) =>
  page.evaluate((sel) => {
    const root = document.querySelector(sel)
    if (!root) return { found: false }
    const box = root.getBoundingClientRect()
    const spilled = [...root.querySelectorAll('*')]
      .filter((el) => {
        const cs = getComputedStyle(el)
        if (cs.overflowX !== 'visible' || cs.position === 'absolute') return false
        return el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0
      })
      .map((el) => el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : ''))
    return {
      found: true,
      docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      paneOverflow: root.scrollWidth > root.clientWidth + 1,
      paneInViewport: box.left >= -1 && box.right <= window.innerWidth + 1,
      spilled,
    }
  }, REX_PANE)

// ---- 1. One request carries the text and its Enter; the pane reports the path taken
await gate('1. one request carries a multiline message and its Enter', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  const requests = []
  page.on('request', (req) => {
    // The client encodes the ':' of the target in the path, so compare the decoded pathname.
    if (req.method() === 'POST' && decodeURIComponent(new URL(req.url()).pathname) === `/api/pane-input/${TARGET}`) requests.push(req.postDataJSON())
  })

  const state = await fixture()
  if (!state.on || state.target !== TARGET) {
    fail(`fixture: the Rex terminal fixture did not switch on (${JSON.stringify(state)})`)
    return
  }
  await openRexPane(page)
  const text = 'first line of a review request\n\n- second point\n- third point with a reasonably long line to test wrapping in the composer before it is sent'

  await page.locator(COMPOSER).fill(text)
  await page.locator(COMPOSER).press('Enter')
  await page.locator(`${REX_PANE}[data-submit]`).waitFor({ timeout: 8000 }).catch(() => {})

  // The request: exactly one, and it carries the whole text together with the Enter.
  if (requests.length !== 1) fail(`submit: expected one /api/pane-input request, saw ${requests.length}`)
  else log('submit: exactly one /api/pane-input request for the whole message')
  const body = requests[0] || {}
  if (body.text !== text) fail(`submit: the request text differs from what was typed (${JSON.stringify(body.text)?.slice(0, 80)}…)`)
  else log('submit: the request carries the multiline text verbatim (newlines, blank line, dashes)')
  if (body.press_enter !== true) fail(`submit: press_enter was ${JSON.stringify(body.press_enter)}, expected true`)
  else log('submit: the same request asks for the Enter (press_enter: true)')
  if (body.key) fail(`submit: the composer request also carried a key (${body.key})`)

  // The server's record agrees, and the pane reports the path it took.
  const rec = await recorded()
  if (rec.sends.length !== 1) fail(`submit: the server recorded ${rec.sends.length} sends, expected 1`)
  else if (rec.sends[0].text !== text || rec.sends[0].press_enter !== true) fail(`submit: the server's record differs: ${JSON.stringify(rec.sends[0]).slice(0, 80)}`)
  else log('submit: the server recorded one send with the text and the Enter together')
  const method = await page.locator(REX_PANE).getAttribute('data-submit')
  if (method !== 'submit') fail(`submit: the pane reports data-submit=${JSON.stringify(method)}, expected "submit"`)
  else log('submit: the pane reports the atomic path (data-submit="submit")')

  // The draft is cleared only because the send was accepted.
  const draft = await page.locator(COMPOSER).inputValue()
  if (draft !== '') fail(`submit: the composer still holds the draft after an accepted send (${draft.length} chars)`)
  else log('submit: the composer cleared after the accepted send')
  await ctx.close()
})

await gate('1b. on an older Rex the pane reports the two-step path', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await fixture('?method=send-enter')
  await openRexPane(page)
  await page.locator(COMPOSER).fill('hello from the two-step path')
  await page.locator(COMPOSER).press('Enter')
  await page.locator(`${REX_PANE}[data-submit="send-enter"]`).waitFor({ timeout: 8000 }).catch(() => {})
  const method = await page.locator(REX_PANE).getAttribute('data-submit')
  if (method !== 'send-enter') fail(`send-enter: the pane reports data-submit=${JSON.stringify(method)}, expected "send-enter"`)
  else log('send-enter: the pane reports the fallback path (data-submit="send-enter")')
  const rec = await recorded()
  if (rec.sends.length !== 1) fail(`send-enter: ${rec.sends.length} sends recorded, expected 1`)
  else log('send-enter: still exactly one request from the composer')
  await ctx.close()
})

// ---- 2. A refused send keeps the draft and says why
await gate('2. a refused send keeps the draft and shows the reason', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await fixture('?fail=1')
  await openRexPane(page)
  const text = 'keep me if the send fails'
  await page.locator(COMPOSER).fill(text)
  await page.locator(COMPOSER).press('Enter')
  await page.locator(`${REX_PANE} .text-destructive`).first().waitFor({ timeout: 8000 }).catch(() => {})

  const draft = await page.locator(COMPOSER).inputValue()
  if (draft !== text) fail(`refused: the draft was lost on a refused send (${JSON.stringify(draft)})`)
  else log('refused: the draft is kept in the composer')
  const shown = await page.locator(`${REX_PANE} .text-destructive`).first().textContent().catch(() => '')
  if (!shown || !shown.includes('Rex send failed')) fail(`refused: no reason shown (${JSON.stringify(shown)})`)
  else log(`refused: the reason is shown ("${shown.trim()}")`)
  const method = await page.locator(REX_PANE).getAttribute('data-submit')
  if (method) fail(`refused: a refused send still reported a path (data-submit=${JSON.stringify(method)})`)
  else log('refused: no path is claimed for a send that did not go out')
  // A retry goes out as one request again, once the server accepts.
  await fixture()
  await page.locator(COMPOSER).press('Enter')
  await page.locator(`${REX_PANE}[data-submit="submit"]`).waitFor({ timeout: 8000 }).catch(() => {})
  const rec = await recorded()
  if (rec.sends.length !== 1 || rec.sends[0].text !== text) fail(`refused: the retry was not one send of the kept draft (${JSON.stringify(rec.sends)})`)
  else log('refused: the retry sent the kept draft once')
  await ctx.close()
})

// ---- 3. No horizontal overflow or clipping at the three viewports
const TIERS = [
  { name: '4x1', width: 3440, height: 1440, visible: 4 },
  { name: '2x1', width: 1440, height: 900, visible: 2 },
  { name: 'phone', width: 390, height: 844, visible: 1 },
]
for (const tier of TIERS) {
  await gate(`3. no horizontal overflow or clipping at ${tier.width}x${tier.height} (${tier.name})`, async () => {
    const { ctx, page } = await newPage({ width: tier.width, height: tier.height })
    await fixture()
    const slots = [
      { targetName: TARGET, url: `rex-terminal://${encodeURIComponent(TARGET)}`, kind: 'agy' },
      { targetName: 'quill-ferry:oc', url: '/session/ses_quill_ferry', kind: 'opencode' },
      { targetName: 'orchid-bay:oc', url: '/session/ses_orchid_bay', kind: 'opencode' },
      { targetName: 'sable-ridge:oc', url: '/session/ses_sable_ridge', kind: 'opencode' },
    ].slice(0, tier.visible)
    await openRexPane(page, { visible: tier.visible, slots })
    // The changed area: the composer after a send, with the path it took on record.
    await page.locator(COMPOSER).fill('a line long enough to wrap inside the composer before it is sent as one request')
    await page.locator(COMPOSER).press('Enter')
    await page.locator(`${REX_PANE}[data-submit="submit"]`).waitFor({ timeout: 8000 }).catch(() => {})
    await page.waitForTimeout(400) // let the send settle and the pane re-render the screen

    const f = await fit(page)
    if (!f.found) {
      fail(`${tier.name}: the Rex terminal pane is not on screen`)
    } else {
      if (f.docOverflow) fail(`${tier.name}: the document scrolls sideways`)
      else log(`${tier.name}: the document does not scroll sideways`)
      if (f.paneOverflow) fail(`${tier.name}: the pane overflows horizontally`)
      else log(`${tier.name}: the pane fits its column`)
      if (!f.paneInViewport) fail(`${tier.name}: the pane is partly off the viewport`)
      if (f.spilled.length) fail(`${tier.name}: clipped inside the pane: ${f.spilled.join(', ')}`)
      else log(`${tier.name}: nothing inside the pane is clipped`)
    }
    const ph = await page.locator(COMPOSER).evaluate((el) => ({ text: el.placeholder, cw: el.clientWidth, sw: el.scrollWidth }))
    if (ph.sw > ph.cw + 1) fail(`${tier.name}: the composer placeholder is clipped (${ph.sw} > ${ph.cw}): "${ph.text}"`)
    else log(`${tier.name}: the composer placeholder is not clipped`)
    if (SHOTS) {
      await page.locator(REX_PANE).first().screenshot({ path: path.join(SHOTS, `rex-terminal-submit-${tier.name}-${tier.width}x${tier.height}.png`) })
    }
    await ctx.close()
  })
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

await fixture('?off=1')
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nrex terminal submit e2e: all gates passed')
