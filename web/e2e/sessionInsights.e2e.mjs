/**
 * Binding behavioural gate for the Session Insights surfaces across 3440x1440 (4x1),
 * 1440x900 (2x1) and 390x844 (phone):
 *   - Context X-Ray drawer: OpenCode upstream context stats (source breakdown, compactions,
 *     per-turn cache-bust bars, runaway growth hint) and the Agy derived fallback; the drawer
 *     opens from the pane header, fits the viewport with zero clipping, and closes;
 *   - compact thinking headline pill: one calm single-line pill with the display update and
 *     title tooltip, height <= 26px, never rendering the raw thoughts wall in compact view;
 *   - ACP -32003 / provider.quota exhausted banner: inline banner (not the generic session
 *     error banner), both actions visible, Switch account selects the signed-in spare account,
 *     and Open Quotas navigates to Fleet -> Usage & Quotas.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs) decorated through
 * /__fixture/session-insights and /__fixture/agy-accounts; fixtures are synthetic only.
 *
 *   node e2e/sessionInsights.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Writes PNGs session-insights-<state>-<WxH>.png and summary.txt to SHOTS_DIR when set.
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, seedSlots, slotsDoc } from './seedLayout.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const AGY = (repo) => ({ targetName: `${repo}:agy`, url: `agy-acp://${repo}%3Aagy`, kind: 'agy' })
const OC = (repo) => ({ targetName: `${repo}:oc`, url: `/session/ses_${repo.replace(/-/g, '_')}`, kind: 'opencode' })

const QUAD_DOC = slotsDoc({
  visible: 4,
  preset: 'row',
  slots: [AGY('lumen-park'), OC('lumen-park'), AGY('quill-ferry'), AGY('orchid-bay')],
})
const PAIR_DOC = slotsDoc({ visible: 2, preset: 'row', slots: QUAD_DOC.slots.slice(0, 2) })
// The phone shows slot 0 only; xray/thinking exercise the OpenCode lead, quota the Agy buddy.
const OC_PHONE_DOC = slotsDoc({ visible: 2, preset: 'row', slots: [OC('lumen-park'), AGY('lumen-park')] })
const AGY_PHONE_DOC = slotsDoc({ visible: 2, preset: 'row', slots: [AGY('lumen-park'), OC('lumen-park')] })

const VIEWPORTS = [
  { width: 3440, height: 1440, tag: '3440x1440', kind: 'quad' },
  { width: 1440, height: 900, tag: '1440x900', kind: 'pair' },
  { width: 390, height: 844, tag: '390x844', kind: 'phone' },
]

const STATES = ['context-xray', 'thinking-headline', 'quota-banner']
const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)
const screenshots = []

const setState = async (state) => {
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`fixture reset answered ${reset.status}`)
  if (state === 'quota-banner') {
    const acc = await fetch(`${BASE}/__fixture/agy-accounts?active=primary`)
    if (!acc.ok) fail(`agy-accounts fixture answered ${acc.status}`)
  }
  const q = state === 'context-xray' ? '?xray=1' : state === 'thinking-headline' ? '?thinking=1' : '?quota=1'
  const res = await fetch(`${BASE}/__fixture/session-insights${q}`)
  if (!res.ok) fail(`session-insights fixture ${q} answered ${res.status}`)
}

async function settle(page, ms = 300) {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await page.waitForTimeout(ms)
}

const errors = []
const browser = await chromium.launch()

async function openState(viewport, state) {
  await setState(state)
  const ctx = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`${viewport.tag} ${state} pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) {
      errors.push(`${viewport.tag} ${state} console: ${m.text()}`)
    }
  })
  // Demo-bypass challenge so Switch account needs no WebAuthn authenticator.
  await page.route('**/api/auth/challenge', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
    }),
  )
  if (viewport.kind === 'phone') {
    const doc = state === 'quota-banner' ? AGY_PHONE_DOC : OC_PHONE_DOC
    await seedSlots(page, doc)
    await page.goto(`${BASE}/#/s`)
    await page.locator('.oc-phone-bar').waitFor({ timeout: 15000 })
    await page.waitForFunction(
      (name) => document.querySelector('.oc-phone-bar [data-testid="session-switcher"]')?.getAttribute('data-session') === name,
      doc.slots[0].targetName,
      { timeout: 15000 },
    )
    await page.locator('textarea[data-composer]').first().waitFor({ state: 'visible', timeout: 15000 })
  } else {
    const doc = viewport.kind === 'quad' ? QUAD_DOC : PAIR_DOC
    await openSeededSessions(page, `${BASE}/#/s`, doc)
  }
  if (state === 'context-xray') {
    await page.locator('[data-testid="context-xray-toggle"]:visible').first().waitFor({ timeout: 15000 })
  } else if (state === 'thinking-headline') {
    await page.locator('[data-testid="thinking-headline-pill"]:visible').first().waitFor({ timeout: 15000 })
  } else {
    await page.locator('[data-testid="quota-exhausted-banner"]:visible').first().waitFor({ timeout: 15000 })
  }
  await settle(page)
  return { ctx, page }
}

const pane = (page, slot) => page.locator(`[data-pane-slot="${slot}"]`)

/**
 * Assert the page has no horizontal overflow and each scoped element stays inside the
 * viewport, does not clip horizontally, and clips no visible text (ellipsis truncation is
 * intentional and excluded).
 */
async function assertLayout(page, label, scopes) {
  const doc = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  if (doc.scrollWidth > doc.innerWidth + 1) {
    fail(`${label}: document overflows horizontally (${doc.scrollWidth} > ${doc.innerWidth})`)
  }
  for (const [name, locator] of scopes) {
    const count = await locator.count()
    if (!count) {
      fail(`${label}: ${name} is missing`)
      continue
    }
    const facts = await locator.first().evaluate((el) => {
      const r = el.getBoundingClientRect()
      const clipped = []
      for (const child of [el, ...el.querySelectorAll('*')]) {
        const cs = getComputedStyle(child)
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue
        if (!child.getClientRects().length) continue
        const ownText = [...child.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())
        if (!ownText) continue
        if (child.scrollWidth > child.clientWidth + 1 && cs.textOverflow !== 'ellipsis') {
          const cls = String(child.className || '').split(/\s+/).slice(0, 2).join('.')
          clipped.push(`${child.tagName.toLowerCase()}${cls ? '.' + cls : ''}`)
        }
      }
      return {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        vw: window.innerWidth,
        vh: window.innerHeight,
        clipped,
      }
    })
    if (facts.left < -1 || facts.right > facts.vw + 1 || facts.top < -1 || facts.bottom > facts.vh + 1) {
      fail(
        `${label}: ${name} leaves the viewport (rect ${facts.left.toFixed(0)},${facts.top.toFixed(0)}–${facts.right.toFixed(0)},${facts.bottom.toFixed(0)} in ${facts.vw}x${facts.vh})`,
      )
    }
    if (facts.scrollWidth > facts.clientWidth + 1) {
      fail(`${label}: ${name} clips horizontally (${facts.scrollWidth} > ${facts.clientWidth})`)
    }
    if (facts.clipped.length) {
      fail(`${label}: ${name} clips text in ${facts.clipped.slice(0, 4).join(', ')}`)
    }
  }
}

async function shot(page, state, viewport) {
  if (!SHOTS) return
  const file = path.join(SHOTS, `session-insights-${state}-${viewport.tag}.png`)
  await page.screenshot({ path: file })
  screenshots.push(path.basename(file))
}

// ---- 1. Context X-Ray ------------------------------------------------------------
async function testXray(viewport) {
  const tag = `${viewport.tag} context-xray`
  const { ctx, page } = await openState(viewport, 'context-xray')
  try {
    const isPhone = viewport.kind === 'phone'
    const ocSlot = isPhone ? 0 : 1
    const ocPane = pane(page, ocSlot)
    const agyPane = pane(page, 0)

    // OpenCode upstream stats
    const ocToggle = ocPane.locator('[data-testid="context-xray-toggle"]')
    await ocToggle.waitFor({ state: 'visible', timeout: 10000 })
    await ocToggle.click()
    const ocDrawer = ocPane.locator('[data-testid="context-xray-drawer"]')
    await ocDrawer.waitFor({ state: 'visible', timeout: 5000 })
    const used = (await ocDrawer.locator('[data-testid="context-xray-used"]').innerText()).trim()
    if (used !== '128k / 200k · 64%') fail(`${tag}: OpenCode context window reads ${JSON.stringify(used)}`)
    for (const key of ['system', 'tools', 'messages', 'cache', 'media']) {
      if (!(await ocDrawer.locator(`[data-testid="xray-source-${key}"]`).isVisible())) {
        fail(`${tag}: OpenCode source row ${key} missing`)
      }
      if (!(await ocDrawer.locator(`[data-testid="xray-source-segment-${key}"]`).isVisible())) {
        fail(`${tag}: OpenCode source segment ${key} missing`)
      }
    }
    const sourceRows = await ocDrawer.locator('[data-testid^="xray-source-"]:not([data-testid*="-segment-"])').allInnerTexts()
    if (sourceRows.length !== 5) fail(`${tag}: OpenCode source rows = ${sourceRows.length}, expected 5`)
    const compactions = (await ocDrawer.locator('[data-testid="xray-compaction-count"]').innerText()).trim()
    if (compactions !== '2') fail(`${tag}: OpenCode compactions reads ${compactions}, expected 2`)
    const bars = ocDrawer.locator('[data-testid="xray-turn-bar"]')
    if ((await bars.count()) !== 4) fail(`${tag}: OpenCode turn bars = ${await bars.count()}, expected 4`)
    const busts = await ocDrawer.locator('[data-testid="xray-turn-bar"][data-cache-bust="true"]').count()
    if (busts !== 2) fail(`${tag}: OpenCode cache-bust bars = ${busts}, expected 2`)
    const bustText = (await ocDrawer.locator('[data-testid="xray-cache-busts"]').innerText()).trim()
    if (!/2 cache busts/.test(bustText)) fail(`${tag}: OpenCode cache-bust label reads ${JSON.stringify(bustText)}`)
    const growth = (await ocDrawer.locator('[data-testid="xray-growth-hint"]').innerText()).trim()
    if (growth !== 'Runaway loop risk') fail(`${tag}: OpenCode growth hint reads ${JSON.stringify(growth)}`)
    if (!(await ocDrawer.getByText('Reported by the server context panel.').isVisible())) {
      fail(`${tag}: OpenCode drawer is missing its upstream origin note`)
    }
    await assertLayout(page, tag, [
      ['OpenCode drawer', ocDrawer],
      ['OpenCode header row 2', ocPane.locator('.am-pane-hd__r2')],
      ...(!isPhone ? [['Agy header row 2', agyPane.locator('.am-pane-hd__r2')]] : []),
    ])
    log(`${tag}: OpenCode upstream drawer shows 128k / 200k (64%), 5 sources, 2 compactions, 4 turns, 2 cache busts, runaway growth`)
    await shot(page, 'context-xray', viewport)
    await ocDrawer.locator('[data-testid="context-xray-close"]').click()
    await ocDrawer.waitFor({ state: 'detached', timeout: 5000 })

    if (!isPhone) {
      // Agy derived fallback (usage + message tokens)
      const agyToggle = agyPane.locator('[data-testid="context-xray-toggle"]')
      await agyToggle.waitFor({ state: 'visible', timeout: 10000 })
      await agyToggle.click()
      const agyDrawer = agyPane.locator('[data-testid="context-xray-drawer"]')
      await agyDrawer.waitFor({ state: 'visible', timeout: 5000 })
      const agyUsed = (await agyDrawer.locator('[data-testid="context-xray-used"]').innerText()).trim()
      if (!/^82(?:\.0)?k \/ 128k · 64%$/.test(agyUsed)) fail(`${tag}: Agy derived context window reads ${JSON.stringify(agyUsed)}`)
      const agyRows = await agyDrawer.locator('[data-testid^="xray-source-"]:not([data-testid*="-segment-"])').allInnerTexts()
      if (agyRows.length !== 5) fail(`${tag}: Agy derived source rows = ${agyRows.length}, expected 5`)
      const agyCompactions = (await agyDrawer.locator('[data-testid="xray-compaction-count"]').innerText()).trim()
      if (agyCompactions !== '1') fail(`${tag}: Agy derived compactions reads ${agyCompactions}, expected 1`)
      const agyBars = await agyDrawer.locator('[data-testid="xray-turn-bar"]').count()
      if (agyBars !== 12) fail(`${tag}: Agy derived turn bars = ${agyBars}, expected 12`)
      const agyBusts = await agyDrawer.locator('[data-testid="xray-turn-bar"][data-cache-bust="true"]').count()
      if (agyBusts !== 1) fail(`${tag}: Agy derived cache-bust bars = ${agyBusts}, expected 1`)
      if (!(await agyDrawer.getByText('Derived from session tokens and messages.').isVisible())) {
        fail(`${tag}: Agy drawer is missing its derived origin note`)
      }
      await assertLayout(page, tag, [['Agy drawer', agyDrawer], ['Agy header row 2', agyPane.locator('.am-pane-hd__r2')]])
      log(`${tag}: Agy derived drawer shows 82.0k / 128k (64%), 5 sources, 1 compaction, 12 turns, 1 cache bust`)
      await agyDrawer.locator('[data-testid="context-xray-close"]').click()
      await agyDrawer.waitFor({ state: 'detached', timeout: 5000 })
    }
  } finally {
    await ctx.close()
  }
}

// ---- 2. Compact thinking headline pill -------------------------------------------
async function testThinking(viewport) {
  const tag = `${viewport.tag} thinking-headline`
  const { ctx, page } = await openState(viewport, 'thinking-headline')
  try {
    const isPhone = viewport.kind === 'phone'
    const slots = isPhone ? [0] : [0, 1]
    for (const slot of slots) {
      const p = pane(page, slot)
      const pills = p.locator('[data-testid="thinking-headline-pill"]:visible')
      if ((await pills.count()) !== 1) fail(`${tag} slot ${slot}: ${await pills.count()} thinking pills, expected 1`)
      const pill = pills.first()
      await pill.waitFor({ state: 'visible', timeout: 10000 })
      const facts = await pill.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const span = el.querySelector('span.truncate') || el.querySelector('span')
        const sr = span?.getBoundingClientRect()
        return {
          text: (el.innerText || '').trim(),
          title: el.getAttribute('title') || '',
          height: r.height,
          spanHeight: sr?.height ?? 0,
          spanRects: span?.getClientRects().length ?? 0,
          top: r.top,
          bottom: r.bottom,
          vh: innerHeight,
        }
      })
      if (facts.text !== 'Reading the fixture snapshot') {
        fail(`${tag} slot ${slot}: pill reads ${JSON.stringify(facts.text)}`)
      }
      if (!facts.title.includes('Tracing the fixture session route') || !facts.title.includes('Reading the fixture snapshot')) {
        fail(`${tag} slot ${slot}: pill tooltip missing the title/update (${JSON.stringify(facts.title)})`)
      }
      if (facts.height > 26) fail(`${tag} slot ${slot}: pill height ${facts.height}px > 26px`)
      if (facts.spanRects !== 1 || facts.spanHeight > 18) {
        fail(`${tag} slot ${slot}: pill headline wraps (${facts.spanRects} line boxes, ${facts.spanHeight}px)`)
      }
      if (facts.top < 0 || facts.bottom > facts.vh + 1) {
        fail(`${tag} slot ${slot}: pill is outside the viewport (${facts.top.toFixed(0)}–${facts.bottom.toFixed(0)} of ${facts.vh})`)
      }
      const paneText = await p.innerText()
      if (paneText.includes('Step one: inspect the fixture ledger.') || paneText.includes('Step two: confirm the fixture route.')) {
        fail(`${tag} slot ${slot}: compact view rendered the raw thoughts text`)
      }
      await assertLayout(page, tag, [
        [`slot ${slot} thinking pill`, pill],
        [`slot ${slot} header row 2`, p.locator('.am-pane-hd__r2')],
      ])
      log(`${tag} slot ${slot}: single-line headline pill "Reading the fixture snapshot" (height ${Math.round(facts.height)}px) with title tooltip; raw thoughts hidden`)
    }
    await settle(page, 200)
    await shot(page, 'thinking-headline', viewport)
  } finally {
    await ctx.close()
  }
}

// ---- 3. Quota-exhausted banner ---------------------------------------------------
async function testQuota(viewport) {
  const tag = `${viewport.tag} quota-banner`
  const { ctx, page } = await openState(viewport, 'quota-banner')
  try {
    const agyPane = pane(page, 0)
    const banner = agyPane.locator('[data-testid="quota-exhausted-banner"]')
    await banner.waitFor({ state: 'visible', timeout: 10000 })
    const text = await banner.innerText()
    if (!/quota is exhausted/.test(text)) fail(`${tag}: banner text ${JSON.stringify(text)} lacks the exhausted wording`)
    const switchBtn = agyPane.locator('[data-testid="quota-switch-account"]')
    const quotasBtn = agyPane.locator('[data-testid="quota-open-quotas"]')
    if (!(await switchBtn.isVisible())) fail(`${tag}: Switch account action missing`)
    if (!(await quotasBtn.isVisible())) fail(`${tag}: Open Quotas action missing`)
    if ((await agyPane.locator('[data-testid="session-error-banner"]').count()) !== 0) {
      fail(`${tag}: generic session error banner rendered beside the quota banner`)
    }
    await assertLayout(page, tag, [
      ['quota banner', banner],
      ['Switch account button', switchBtn],
      ['Open Quotas button', quotasBtn],
      ['Agy header row 2', agyPane.locator('.am-pane-hd__r2')],
    ])
    log(`${tag}: inline quota banner with Switch account and Open Quotas; no generic error banner`)
    await shot(page, 'quota-banner', viewport)

    if (viewport.kind === 'pair') {
      await switchBtn.click()
      const note = agyPane.locator('[data-testid="quota-switched-note"]')
      await note.waitFor({ state: 'visible', timeout: 10000 })
      const noteText = (await note.innerText()).trim()
      if (noteText !== 'Switched to Secondary.') fail(`${tag}: switched note reads ${JSON.stringify(noteText)}`)
      const accounts = await (await fetch(`${BASE}/api/agy/accounts`)).json()
      if (accounts.active_account !== 'secondary') {
        fail(`${tag}: /api/agy/accounts active_account is ${JSON.stringify(accounts.active_account)}, expected secondary`)
      }
      // The banner stays (the session is still quota-exhausted) and both actions remain usable.
      if (!(await quotasBtn.isVisible())) fail(`${tag}: Open Quotas missing after switching`)
      await quotasBtn.click()
      await page.waitForFunction(() => /^#\/fleet\b/.test(window.location.hash), null, { timeout: 5000 }).catch(() => {})
      const hash = await page.evaluate(() => window.location.hash)
      if (!/^#\/fleet\b/.test(hash)) fail(`${tag}: Open Quotas left hash at ${JSON.stringify(hash)}`)
      const loginsCard = page.locator('[data-card="llm-logins"]')
      await loginsCard.waitFor({ state: 'visible', timeout: 15000 })
      await loginsCard.scrollIntoViewIfNeeded()
      await settle(page, 200)
      await assertLayout(page, `${tag} quotas route`, [['llm logins card', loginsCard]])
      log(`${tag}: Switch account switched to Secondary (accounts active_account=secondary); Open Quotas landed on ${hash} with the llm-logins card`)
    }
  } finally {
    await ctx.close()
  }
}

try {
  for (const viewport of VIEWPORTS) {
    await testXray(viewport)
    await testThinking(viewport)
    await testQuota(viewport)
  }
} finally {
  await browser.close().catch(() => {})
  await fetch(`${BASE}/__fixture/reset`, { method: 'POST' }).catch(() => {})
}

if (SHOTS) {
  const summary = [
    `states: ${STATES.join(', ')}`,
    `viewports: ${VIEWPORTS.map((v) => v.tag).join(', ')}`,
    `screenshots: ${screenshots.length}`,
    ...screenshots.map((name) => `- ${name}`),
    `failures: ${failures.length}`,
  ].join('\n')
  writeFileSync(path.join(SHOTS, 'summary.txt'), `${summary}\n`)
}

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors: ${realErrors.slice(0, 3).join(' | ')}`)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('sessionInsights e2e: all gates green')
