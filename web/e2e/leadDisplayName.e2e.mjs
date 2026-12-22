/**
 * Binding gate for `[web.leads.<slug>] display_name`: a lead is shown under its display name
 * while every route, filter and target stays keyed on the canonical slug.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up repos and
 * leads only. `POST /__fixture/lead-display` gives two leads a `display_name`, the way the
 * real `/api/board` serializer emits it for a configured lead.
 *
 *   node e2e/leadDisplayName.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates (3440x1440, 1440x900, 390x844):
 *   1. desktop: the pane header's session switcher (the column's identity) names the lead by
 *      its display name, and so does its dropdown's group heading; an unrenamed lead is untouched;
 *   2. desktop: the collapsed sidebar rail's dot for the lead is named by its display name;
 *   3. every view: nothing keyed changed. No `data-repo`, `data-repo-group`, `data-key` or
 *      `data-session` carries a display name, the canonical slug is still there, and the
 *      route hash keeps the slug;
 *   4. desktop: the lead is still found by typing its canonical slug into the switcher;
 *   5. phone (390x844): the title bar names the open session by its display name;
 *   6. with the fixture off, no display name is shown anywhere.
 *
 * Writes PNGs (`lead-display-<state>-<WxH>.png`) to SHOTS_DIR for lead review; they are CI
 * artifacts, never committed.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, slotsDoc } from './seedLayout.mjs'
import { waitForSessionModel } from './slotsDocument.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]
const DESKTOP = VIEWPORTS.filter((v) => v.width > 767)
const PHONE = VIEWPORTS.find((v) => v.width <= 767)

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

// Synthetic: the renamed lead and a lead that keeps its slug.
const RENAMED = 'lumen-park'
const RENAMED_DISPLAY = 'Lumen Park Studio'
const OTHER_DISPLAY = 'Quill Ferry'
const PLAIN = 'orchid-bay'

const ocUrl = (repo) => `/session/ses_${repo.replace(/-/g, '_')}`
const AGY = (repo) => ({ targetName: `${repo}:agy`, url: `agy-acp://${repo}%3Aagy`, kind: 'agy' })

const control = async (query) => {
  const res = await fetch(`${BASE}/__fixture/lead-display${query}`)
  if (!res.ok) fail(`fixture control lead-display${query} answered ${res.status}`)
}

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
    fail(`${name.split(' ')[0]}: ${String(e.message).split('\n')[0].slice(0, 240)}`)
  }
  for (const ctx of openContexts) await ctx.close().catch(() => {})
}

const HEADER = 'header[aria-label="Session"]'
const TRIGGER = '[data-testid="session-switcher"]'
const LIST = '[data-testid="session-switcher-list"]'
const shot = (page, state, tag) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `lead-display-${state}-${tag}.png`) }) : Promise.resolve())

/** Open Sessions on the desktop with the renamed lead in column 1 and the plain lead in column 2. */
async function openLeadsDesktop(page) {
  await openSeededSessions(page, `${BASE}/#/s`, slotsDoc({ visible: 2, preset: 'row', slots: [AGY(RENAMED), AGY(PLAIN)] }))
  await page.locator(HEADER).first().waitFor({ timeout: 15000 })
  await waitForSessionModel(page)
  await page.waitForTimeout(500)
}

/** Open Sessions on the phone: the bottom sheet's open session is the first lead. (The sidebar's
 *  worker rows - what `waitForSessionModel` waits on - are not rendered on the phone, so the phone
 *  title's own repo label is the readiness signal here.) */
async function openLeadsPhone(page) {
  await page.goto(`${BASE}/#/s`)
  await page.locator('.oc-phone-bar').waitFor({ timeout: 15000 })
  await page.locator('.oc-phone-bar [data-testid="switcher-repo"]').waitFor({ timeout: 15000 })
  await page.waitForTimeout(800)
}

const textOf = (loc) => loc.textContent().then((t) => (t || '').trim())

/** Every key the DOM carries for a repo: none may ever hold a display name. */
const keyAttributes = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-repo], [data-repo-group], [data-key], [data-session]')].flatMap((n) =>
      ['data-repo', 'data-repo-group', 'data-key', 'data-session'].map((a) => n.getAttribute(a)).filter(Boolean),
    ),
  )

const displayNames = [RENAMED_DISPLAY, OTHER_DISPLAY]
const assertKeysCanonical = async (page, tag) => {  const keys = await keyAttributes(page)
  const leaked = keys.filter((k) => displayNames.some((d) => k.includes(d)))
  if (leaked.length) fail(`${tag}: a key carries the display name: ${JSON.stringify(leaked)}`)
  else log(`no key carries a display name (${keys.length} keys checked)`)
  if (!keys.some((k) => k.startsWith(RENAMED))) fail(`${tag}: the canonical slug ${RENAMED} is gone from the keys`)
  const hash = new URL(page.url()).hash
  if (displayNames.some((d) => hash.includes(d))) fail(`${tag}: the route hash carries the display name: ${hash}`)
}

/** Switch the display-name fixtures on (they are off after a `/__fixture/reset`). */
const displayOn = async () => {
  await fetch(`${BASE}/__fixture/lead-display`)
}

for (const vp of DESKTOP) {
  await gate(`${vp.tag}: 1. the pane header switcher names the lead by its display name`, async () => {
    const { ctx, page } = await newPage({ width: vp.width, height: vp.height })
    await displayOn()
    await openLeadsDesktop(page)
    const label = await textOf(page.locator(`[data-pane-slot="0"] ${TRIGGER} [data-testid="switcher-repo"]`))
    if (!label.includes(RENAMED_DISPLAY)) fail(`${vp.tag}: switcher trigger is "${label}", expected the display name`)
    else log(`the column 1 identity reads "${label}"`)
    // The canonical slug is still what the trigger carries as its session.
    const session = await page.locator(`[data-pane-slot="0"] ${TRIGGER}`).getAttribute('data-session')
    if (!session.startsWith(RENAMED)) fail(`${vp.tag}: the trigger's session is "${session}", expected the ${RENAMED} target`)
    // An unrenamed lead keeps its slug.
    const plain = await textOf(page.locator(`[data-pane-slot="1"] ${TRIGGER} [data-testid="switcher-repo"]`))
    if (!plain.includes(PLAIN)) fail(`${vp.tag}: the unrenamed lead reads "${plain}", expected ${PLAIN}`)
    await shot(page, 'on', vp.tag)
    await ctx.close()
  })

  await gate(`${vp.tag}: 1b. the dropdown group heading shows the display name; 4. the slug still finds the lead`, async () => {
    const { ctx, page } = await newPage({ width: vp.width, height: vp.height })
    await displayOn()
    await openLeadsDesktop(page)
    await page.locator(`[data-pane-slot="0"] ${TRIGGER}`).first().click({ timeout: 5000 })
    const list = page.locator(`${LIST}:visible`).last()
    await list.waitFor({ timeout: 5000 })
    const group = list.locator('[data-repo-group]').filter({ hasText: RENAMED_DISPLAY }).first()
    const heading = await textOf(group.locator('p').first())
    if (!heading.includes(RENAMED_DISPLAY)) fail(`${vp.tag}: switcher group heading is "${heading}"`)
    else log(`the group heading reads "${heading}"`)
    const groupKey = await group.getAttribute('data-repo-group')
    if (groupKey !== RENAMED) fail(`${vp.tag}: the group key is "${groupKey}", expected ${RENAMED}`)
    await shot(page, 'switcher', vp.tag)
    // Typing the canonical slug still finds the lead.
    await list.locator('[data-testid="session-switcher-search"]').fill(RENAMED)
    await page.waitForTimeout(250)
    const rows = list.locator('[data-testid="session-switcher-row"]')
    const n = await rows.count()
    if (n === 0) fail(`${vp.tag}: typing "${RENAMED}" finds no session`)
    else log(`typing "${RENAMED}" finds ${n} session(s)`)
    await page.keyboard.press('Escape')
    await ctx.close()
  })

  await gate(`${vp.tag}: 2. the collapsed rail names the lead by its display name`, async () => {
    const { ctx, page } = await newPage({ width: vp.width, height: vp.height })
    await displayOn()
    await openLeadsDesktop(page)
    await page.keyboard.press('Control+Backslash')
    const dots = page.locator('.sb-repo__rail')
    await dots.first().waitFor({ timeout: 5000 })
    const names = await dots.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') || ''))
    if (!names.includes(RENAMED_DISPLAY)) fail(`${vp.tag}: the rail dots are named ${JSON.stringify(names)}`)
    else log(`a rail dot is named "${RENAMED_DISPLAY}" (${names.length} dots)`)
    await shot(page, 'rail', vp.tag)
    await ctx.close()
  })

  await gate(`${vp.tag}: 3. keys stay on the canonical slug`, async () => {
    const { ctx, page } = await newPage({ width: vp.width, height: vp.height })
    await displayOn()
    await openLeadsDesktop(page)
    await assertKeysCanonical(page, vp.tag)
    await ctx.close()
  })
}

await gate(`${PHONE.tag}: 1. the phone title bar names the open session by its display name; 3. keys stay canonical`, async () => {
  const { ctx, page } = await newPage({ width: PHONE.width, height: PHONE.height })
  await displayOn()
  await openLeadsPhone(page)
  const title = await textOf(page.locator('.oc-phone-bar [data-testid="switcher-repo"]'))
  const open = await page.locator('.oc-phone-bar').getAttribute('data-repo')
  if (displayNames.some((d) => title.includes(d))) log(`the phone title reads "${title}"`)
  else fail(`${PHONE.tag}: the phone title reads "${title}" (open repo "${open}"), expected a display name`)
  // Whatever is open, its key is the canonical repo.
  if (open && displayNames.some((d) => open.includes(d))) fail(`${PHONE.tag}: the phone title's repo key is "${open}"`)
  await assertKeysCanonical(page, PHONE.tag)
  await shot(page, 'on', PHONE.tag)
  await ctx.close()
})

await gate('6. with the fixture off, no display name is shown', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await control('?off=1')
  await openLeadsDesktop(page)
  const label = await textOf(page.locator(`[data-pane-slot="0"] ${TRIGGER} [data-testid="switcher-repo"]`))
  if (displayNames.some((d) => label.includes(d))) fail(`off: the display name is shown with the fixture off ("${label}")`)
  else log(`no display name with the fixture off (column 1 reads "${label}")`)
  await shot(page, 'off', '1440x900')
  await control('')
  await ctx.close()
})

await browser.close()
for (const e of errors) fail(`browser: ${e}`)
if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nlead display_name: all gates passed')
