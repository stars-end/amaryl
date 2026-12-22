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
 *   5. phone (390x844): the title bar names the open session by its display name, and the
 *      phone switcher sheet's repo heading names the lead by its display name (its group
 *      and row keys stay canonical);
 *   6. with the fixture off, no display name is shown anywhere;
 *   7. desktop: the empty-pane quick-pick names the lead by its display name, and picking
 *      it opens the canonical target;
 *   8. desktop: the Issues lane heading names the lead by its display name while the lane
 *      section's aria-label stays the canonical slug;
 *   9. desktop: Home's brief row and brief pane name the product by the lead's display
 *      name (over the server's humanized product_name), with canonical row/pane keys;
 *  10. desktop: the Feed drawer's owner labels follow the display name, leaving unrenamed
 *      and role-suffixed labels intact;
 *  11. desktop: the Inbox alert receipt's Discuss button names the lead by its display name,
 *      an unrenamed lead keeps the canonical repo, and the target it opens stays canonical.
 *
 * Writes PNGs (`lead-display-<state>-<WxH>.png`) to SHOTS_DIR for lead review; they are CI
 * artifacts, never committed.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, seedSlots, slotsDoc } from './seedLayout.mjs'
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

await gate('7. the empty-pane quick-pick names each lead by its display name and opens the canonical target', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await displayOn()
  // A stale target with no URL heals to an empty slot, so the empty canvas renders the quick-pick.
  await seedSlots(
    page,
    slotsDoc({ visible: 1, preset: 'row', slots: [{ targetName: 'ghost:oc', url: null, kind: 'opencode' }] }),
  )
  await page.goto(`${BASE}/#/s`)
  const pick = page.locator('.am-canvas button', { hasText: RENAMED_DISPLAY }).first()
  await pick.waitFor({ state: 'visible', timeout: 15000 })
  const pickText = await textOf(pick.locator('span.truncate').first())
  if (pickText !== RENAMED_DISPLAY) fail(`quick-pick: renamed lead reads "${pickText}", expected "${RENAMED_DISPLAY}"`)
  else log(`quick-pick: renamed lead reads "${pickText}"`)
  const other = page.locator('.am-canvas button', { hasText: OTHER_DISPLAY }).first()
  const otherText = await textOf(other.locator('span.truncate').first())
  if (otherText !== OTHER_DISPLAY) fail(`quick-pick: second renamed lead reads "${otherText}"`)
  else log(`quick-pick: second renamed lead reads "${otherText}"`)
  const plainPick = page.locator('.am-canvas button', { hasText: PLAIN }).first()
  const plainPickText = await textOf(plainPick.locator('span.truncate').first())
  if (plainPickText !== PLAIN) fail(`quick-pick: unrenamed lead reads "${plainPickText}", expected ${PLAIN}`)
  else log(`quick-pick: unrenamed lead reads "${plainPickText}"`)
  const quickAttrs = await page
    .locator('.am-canvas button')
    .evaluateAll((els) => els.flatMap((el) => [...el.attributes].map((a) => a.value)))
  if (quickAttrs.some((v) => displayNames.some((d) => v.includes(d)))) {
    fail('quick-pick: a quick-pick button attribute carries the display name')
  }
  await shot(page, 'quickpick', '1440x900')
  // Picking the renamed lead opens its canonical target, never the display name.
  await pick.click()
  const trigger = page.locator(`[data-pane-slot="0"] ${TRIGGER}`)
  await trigger.waitFor({ state: 'visible', timeout: 8000 })
  const opened = await trigger.getAttribute('data-session')
  if (opened !== `${RENAMED}:oc`) fail(`quick-pick: picking the renamed lead opened "${opened}", expected ${RENAMED}:oc`)
  else log(`quick-pick: picking the renamed lead opens the canonical target ${opened}`)
  await assertKeysCanonical(page, 'quick-pick-opened-1440x900')
  await ctx.close()
})

await gate('8. the Issues lane heading shows the display name; the lane key stays canonical', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await displayOn()
  await page.goto(`${BASE}/#/issues`)
  await page.locator('[data-route="issues"]').waitFor({ state: 'visible', timeout: 15000 })
  const lane = page.locator(`.am-view section[aria-label="${RENAMED}"]`)
  await lane.waitFor({ state: 'visible', timeout: 10000 })
  const heading = await textOf(lane.locator('h3').first())
  if (heading !== RENAMED_DISPLAY) fail(`issues lane: heading is "${heading}", expected "${RENAMED_DISPLAY}"`)
  else log(`issues lane: heading reads "${heading}"`)
  const second = page.locator(`.am-view section[aria-label="${OTHER_DISPLAY.toLowerCase()}"]`)
  if ((await second.count()) !== 0) fail(`issues lane: a section aria-label carries the display name "${OTHER_DISPLAY}"`)
  const plainLane = page.locator(`.am-view section[aria-label="${PLAIN}"]`)
  const plainHeading = await textOf(plainLane.locator('h3').first())
  if (plainHeading !== PLAIN) fail(`issues lane: unrenamed heading is "${plainHeading}", expected ${PLAIN}`)
  else log(`issues lane: unrenamed heading stays "${plainHeading}"`)
  const ariaLabels = await page.locator('.am-view section[aria-label]').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') || ''))
  if (!ariaLabels.includes(RENAMED) || ariaLabels.some((l) => displayNames.some((d) => l.includes(d)))) {
    fail(`issues lane: section aria-labels are ${JSON.stringify(ariaLabels)}`)
  } else log(`issues lane: section aria-labels stay canonical (${JSON.stringify(ariaLabels)})`)
  await assertKeysCanonical(page, 'issues-1440x900')
  await shot(page, 'issues', '1440x900')
  await ctx.close()
})

await gate('9. Home briefs name the product by the lead display name; row and pane keys stay canonical', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await displayOn()
  await page.goto(`${BASE}/#/home`)
  await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
  const row = page.locator(`[data-testid="inbox-brief-row"][data-repo="${RENAMED}"]`)
  await row.waitFor({ state: 'visible', timeout: 10000 })
  const rowTitle = (await row.locator('button').first().innerText()).split('\n')[0].trim()
  if (rowTitle !== RENAMED_DISPLAY) fail(`home brief: row title is "${rowTitle}", expected "${RENAMED_DISPLAY}" (over the product_name)`)
  else log(`home brief: row title reads "${rowTitle}"`)
  const rowKey = await row.getAttribute('data-key')
  if (rowKey !== `brief:${RENAMED}`) fail(`home brief: row key is "${rowKey}", expected brief:${RENAMED}`)
  const refreshName = await row.locator('[data-testid="brief-row-refresh"]').getAttribute('aria-label')
  if (refreshName !== `Refresh ${RENAMED_DISPLAY} brief`) fail(`home brief: refresh label is "${refreshName}"`)
  const plainRow = page.locator('[data-testid="inbox-brief-row"][data-repo="orchid-bay/ledger"]')
  const plainTitle = (await plainRow.locator('button').first().innerText()).split('\n')[0].trim()
  if (plainTitle !== 'ledger') fail(`home brief: unrenamed product title is "${plainTitle}", expected ledger`)
  else log(`home brief: unrenamed product title stays "${plainTitle}"`)
  await row.locator('button').first().click()
  const pane = page.locator(`[data-testid="brief-pane"][data-repo="${RENAMED}"]`)
  await pane.waitFor({ state: 'visible', timeout: 5000 })
  const paneName = await textOf(pane.locator('[data-testid="brief-name"]'))
  if (paneName !== RENAMED_DISPLAY) fail(`home brief: pane name is "${paneName}", expected "${RENAMED_DISPLAY}"`)
  else log(`home brief: pane name reads "${paneName}"`)
  await assertKeysCanonical(page, 'home-brief-1440x900')
  await shot(page, 'home-brief', '1440x900')
  await ctx.close()
})

await gate('10. the Feed drawer owner labels follow the display name; unrenamed and suffixed labels stay intact', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await displayOn()
  await page.goto(`${BASE}/#/home`)
  await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.keyboard.press('Control+i')
  const rail = page.locator('[data-testid="inbox-rail"]')
  await rail.waitFor({ state: 'visible', timeout: 5000 })
  await rail.locator('[data-testid="inbox-rail-tab-feed"]').click()
  const feed = rail.locator('#inbox-rail-panel-feed')
  await feed.waitFor({ state: 'visible', timeout: 5000 })
  const needs = feed.locator('section[aria-label="Needs you"]')
  await needs.waitFor({ state: 'visible', timeout: 5000 })
  const renamedCard = await needs.locator('button', { hasText: 'Ship the retry patch behind a flag?' }).first().innerText()
  if (!renamedCard.includes(RENAMED_DISPLAY) || renamedCard.includes(RENAMED)) {
    fail(`feed needs: renamed owner label is ${JSON.stringify(renamedCard)}`)
  } else log(`feed needs: owner label reads "${RENAMED_DISPLAY}"`)
  const suffixedCard = await needs.locator('button', { hasText: 'Cut over the read replica?' }).first().innerText()
  if (!suffixedCard.includes(`${OTHER_DISPLAY} owner`) || suffixedCard.includes('quill-ferry owner')) {
    fail(`feed needs: suffixed owner label is ${JSON.stringify(suffixedCard)}`)
  } else log(`feed needs: suffixed owner label reads "${OTHER_DISPLAY} owner"`)
  const plainCard = await needs.locator('button', { hasText: 'Rename the feature flag?' }).first().innerText()
  if (!plainCard.includes(`${PLAIN} owner`)) fail(`feed needs: unrenamed owner label is ${JSON.stringify(plainCard)}`)
  else log(`feed needs: unrenamed owner label stays "${PLAIN} owner"`)
  const stuck = feed.locator('section[aria-label="Stuck deliveries and review holds"]')
  await stuck.waitFor({ state: 'visible', timeout: 5000 })
  const stuckText = await stuck.innerText()
  if (!stuckText.includes(`${RENAMED_DISPLAY} worker`) || stuckText.includes(`${RENAMED} worker`)) {
    fail(`feed stuck: owner label is ${JSON.stringify(stuckText)}`)
  } else log(`feed stuck: owner label reads "${RENAMED_DISPLAY} worker"`)
  await assertKeysCanonical(page, 'feed-1440x900')
  await shot(page, 'feed', '1440x900')
  await ctx.close()
})

await gate('11. the Inbox alert Discuss button names the lead by its display name; the target stays canonical', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await displayOn()
  const stamp = new Date(Date.now() - 5 * 60_000).toISOString()
  const makeAlert = (key, repo, summary) => ({
    version: 1,
    key,
    severity: 'error',
    status: 'active',
    source: 'fixture',
    repo,
    bead: 'fx-alert',
    summary,
    action: 'Inspect fixture alert',
    created_at: stamp,
    updated_at: stamp,
    resolved_at: null,
    ttl_seconds: 600,
    needs_founder: false,
  })
  const alerts = [
    makeAlert('fixture:lead-display-renamed', RENAMED, 'Renamed lead fixture alert'),
    makeAlert('fixture:lead-display-plain', PLAIN, 'Plain lead fixture alert'),
  ]
  await ctx.route('**/api/queue', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    await route.fulfill({ response, json: { ...body, alerts } })
  })
  await ctx.route('**/api/alerts', (route) => route.fulfill({ json: { alerts } }))
  await page.goto(`${BASE}/#/home`)
  await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
  await waitForSessionModel(page)
  const renamedRow = page.locator(
    `[data-testid="inbox-section-alerts"] [data-testid="inbox-update-row"][data-id="alert:fixture:lead-display-renamed"]`,
  )
  await renamedRow.waitFor({ state: 'visible', timeout: 10000 })
  await renamedRow.locator('button').first().click()
  const discuss = page.locator('[data-testid="update-discuss-agy-alert"]')
  await discuss.waitFor({ state: 'visible', timeout: 5000 })
  const renamedLabel = await textOf(discuss)
  if (renamedLabel !== `Discuss with ${RENAMED_DISPLAY} · agy`) {
    fail(`alert discuss: renamed lead label is "${renamedLabel}", expected "Discuss with ${RENAMED_DISPLAY} · agy"`)
  } else log(`alert discuss: renamed lead label reads "${renamedLabel}"`)
  const renamedTitle = await discuss.getAttribute('title')
  if (renamedTitle !== `Discuss with ${RENAMED_DISPLAY} · agy`) {
    fail(`alert discuss: renamed lead title is "${renamedTitle}", expected "Discuss with ${RENAMED_DISPLAY} · agy"`)
  } else log(`alert discuss: renamed lead title reads "${renamedTitle}"`)
  // Picking the renamed lead opens its canonical agy target, never the display name.
  await discuss.click()
  await page.waitForFunction(
    (target) =>
      [...document.querySelectorAll('[data-testid="session-switcher"]')].some(
        (el) =>
          el.getAttribute('data-session') === target &&
          (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0),
      ),
    `${RENAMED}:agy`,
    { timeout: 8000 },
  )
  const opened = await page.locator('[data-testid="session-switcher"]').evaluateAll((els) =>
    els
      .filter((el) => el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0)
      .map((el) => el.getAttribute('data-session') || ''),
  )
  if (!opened.includes(`${RENAMED}:agy`)) {
    fail(`alert discuss: picking the renamed lead opened ${JSON.stringify(opened)}, expected ${RENAMED}:agy`)
  } else if (opened.some((s) => s.includes(RENAMED_DISPLAY))) {
    fail(`alert discuss: an opened key carries the display name: ${JSON.stringify(opened)}`)
  } else log(`alert discuss: picking the renamed lead opens the canonical target ${RENAMED}:agy`)
  await page.goto(`${BASE}/#/home`)
  await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
  const plainRow = page.locator(
    `[data-testid="inbox-section-alerts"] [data-testid="inbox-update-row"][data-id="alert:fixture:lead-display-plain"]`,
  )
  await plainRow.waitFor({ state: 'visible', timeout: 10000 })
  await plainRow.locator('button').first().click()
  const plainDiscuss = page.locator('[data-testid="update-discuss-agy-alert"]')
  await plainDiscuss.waitFor({ state: 'visible', timeout: 5000 })
  const plainLabel = await textOf(plainDiscuss)
  if (plainLabel !== `Discuss with ${PLAIN} · agy`) {
    fail(`alert discuss: unrenamed lead label is "${plainLabel}", expected "Discuss with ${PLAIN} · agy"`)
  } else log(`alert discuss: unrenamed lead label stays "${plainLabel}"`)
  await shot(page, 'alert-discuss', '1440x900')
  await ctx.close()
})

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
  // The phone switcher sheet names each repo group by the lead's display name, keys canonical.
  await page.locator('.oc-phone-bar [data-testid="session-switcher"]').click()
  const sheet = page.locator('[data-testid="phone-repo-sheet"]')
  await sheet.waitFor({ state: 'visible', timeout: 5000 })
  const renamedGroup = sheet.locator(`[data-testid="phone-repo-sheet-group"][data-repo="${RENAMED}"]`)
  await renamedGroup.waitFor({ state: 'visible', timeout: 5000 })
  const renamedHeading = await textOf(renamedGroup.locator('[data-testid="phone-repo-sheet-group-name"]'))
  if (renamedHeading !== RENAMED_DISPLAY) fail(`${PHONE.tag}: phone sheet group heading is "${renamedHeading}", expected "${RENAMED_DISPLAY}"`)
  else log(`the phone sheet group heading reads "${renamedHeading}"`)
  const otherHeading = await textOf(
    sheet.locator(`[data-testid="phone-repo-sheet-group"][data-repo="quill-ferry"] [data-testid="phone-repo-sheet-group-name"]`),
  )
  if (otherHeading !== OTHER_DISPLAY) fail(`${PHONE.tag}: phone sheet second heading is "${otherHeading}"`)
  else log(`the phone sheet second heading reads "${otherHeading}"`)
  const plainHeading = await textOf(
    sheet.locator(`[data-testid="phone-repo-sheet-group"][data-repo="${PLAIN}"] [data-testid="phone-repo-sheet-group-name"]`),
  )
  if (plainHeading !== PLAIN) fail(`${PHONE.tag}: phone sheet unrenamed heading is "${plainHeading}", expected ${PLAIN}`)
  else log(`the phone sheet unrenamed heading stays "${plainHeading}"`)
  const sheetKeys = await sheet
    .locator('[data-testid="phone-repo-sheet-row"]')
    .evaluateAll((els) => els.flatMap((el) => ['data-key', 'data-repo'].map((a) => el.getAttribute(a)).filter(Boolean)))
  const leakedSheet = sheetKeys.filter((k) => displayNames.some((d) => k.includes(d)))
  if (leakedSheet.length) fail(`${PHONE.tag}: a phone sheet key carries the display name: ${JSON.stringify(leakedSheet)}`)
  else log(`the phone sheet row keys stay canonical (${sheetKeys.length} keys checked)`)
  await assertKeysCanonical(page, PHONE.tag)
  await shot(page, 'on', PHONE.tag)
  await shot(page, 'sheet', PHONE.tag)
  await ctx.close()
})

await gate('6. with the fixture off, no display name is shown', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await control('?off=1')
  await openLeadsDesktop(page)
  const label = await textOf(page.locator(`[data-pane-slot="0"] ${TRIGGER} [data-testid="switcher-repo"]`))
  if (displayNames.some((d) => label.includes(d))) fail(`off: the display name is shown with the fixture off ("${label}")`)
  else log(`no display name with the fixture off (column 1 reads "${label}")`)
  await page.goto(`${BASE}/#/home`)
  await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
  const homeText = await page.locator('body').innerText()
  if (displayNames.some((d) => homeText.includes(d))) fail('off: a display name is shown on Home with the fixture off')
  else log('off: Home shows no display name')
  await page.goto(`${BASE}/#/issues`)
  await page.locator('[data-route="issues"]').waitFor({ state: 'visible', timeout: 15000 })
  const issuesText = await page.locator('body').innerText()
  if (displayNames.some((d) => issuesText.includes(d))) fail('off: a display name is shown on Issues with the fixture off')
  else log('off: Issues shows no display name')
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
