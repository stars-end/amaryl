/**
 * Binding gate for published artifacts in the Inbox and the side-by-side
 * Artifact pane.
 *
 *   node e2e/inboxArtifacts.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repositories and artifacts only, no real session, path or host. The artifact
 * is the draft prototype fixture (artifactFixture.mjs), owned by a live session.
 *
 * Gates:
 *   1. a published artifact (status ready) waits in the Inbox under
 *      Discussions & Artifacts and counts toward the section badge;
 *   2. selecting it opens the Artifact pane BESIDE its owning session on an
 *      ultrawide (about 45%) and a laptop (about 55%), the session still live to
 *      its left, its Send button whole and inside its own pane; on a laptop only
 *      the focused owning session shows beside the pane (the grid returns when it
 *      closes); on a phone it is the whole screen with a Back bar;
 *   2b. an artifact with no live owning session opens on the route it was opened
 *      from and stays there (the phone sheet keeps its Back bar);
 *   3. window.amaryl.sendDraft from the pane's frame queues the draft into the
 *      owning session's composer (nothing sent) and marks the artifact reviewed,
 *      so its Inbox row leaves; on a phone a calm banner offers Open session;
 *   4. Done removes the row, survives a reload, and the artifact is still in
 *      #/artifacts (nothing deleted server-side); Done in the pane's header marks
 *      it reviewed and closes the pane;
 *   5. PNGs at 3440x1440, 1440x900 and 390x844 into SHOTS_DIR
 *      (`inbox-artifacts-*.png`), with no horizontal overflow or clipping; the
 *      phone sheet's Back, Done and Open session are at least 36px tall.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { ARTIFACT_DRAFT_HTML_PATH } from './artifactFixture.mjs'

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
const hostErrors = []

const TITLE = 'Inbox draft prototype'
const UNOWNED_TITLE = 'Unowned draft prototype'
const INBOX = 'main.am-main [data-testid="unified-inbox"]'
// Scope every Inbox locator to the main view: on an ultrawide the rail's Inbox tab is docked
// and open by default, so the page holds two unified inboxes (the main one and the rail's).
const ROW = 'main.am-main [data-testid="inbox-published-artifact-row"]'
/** The published row for an artifact, by its title (the seeded gallery adds its own ready artifacts). */
const rowFor = (title = TITLE) => `${ROW}:has-text("${title}")`
const ROW_FOR = rowFor()
const SECTION = 'main.am-main [data-testid="inbox-section-discussions"]'
const DONE = 'main.am-main [data-testid="inbox-artifact-done"]'
const PANE = '[data-testid="artifact-side-pane"]'
const FRAME = '[data-testid="sandboxed-artifact-frame"] iframe'
const STAGE = '.am-stage'
const CANVAS = '.am-canvas'

const VIEWPORTS = {
  ultra: { width: 3440, height: 1440, tier: 'ultra', share: 0.45 },
  laptop: { width: 1440, height: 900, tier: 'laptop', share: 0.55 },
  phone: { width: 390, height: 844, tier: 'phone', share: 1 },
}

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => hostErrors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') hostErrors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `inbox-artifacts-${name}.png`) }) : Promise.resolve())

/** Publish one artifact through the fixture's ingest endpoint. */
async function publishArtifact(body) {
  const ingest = await fetch(`${BASE}/api/artifacts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!ingest.ok) {
    fail(`fixture: ingest answered ${ingest.status} (${await ingest.text()})`)
    return null
  }
  const manifest = await ingest.json()
  if (!manifest?.id) {
    fail('fixture: the artifact manifest is missing')
    return null
  }
  return manifest
}

/** Reset the fixture store to its seeded gallery, then publish the HTML prototype owned by a live session. */
async function resetAndSeed() {
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`fixture: reset answered ${reset.status}`)
  return publishArtifact({
    repo: 'lumen-park',
    title: TITLE,
    ownerTarget: 'lumen-park:oc',
    ownerHarness: 'opencode',
    files: [ARTIFACT_DRAFT_HTML_PATH],
  })
}

async function openInbox(page, title = TITLE) {
  await page.goto(`${BASE}/#/home`)
  await page.locator(INBOX).waitFor({ state: 'visible', timeout: 15000 })
  // The listing is read on Home; give it a moment, then the row.
  await page.locator(rowFor(title)).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => fail(`the published artifact ${title} is not in the Inbox`))
  await page.waitForTimeout(250)
}

/** The section badge's count. */
const badgeCount = (page) =>
  page.evaluate((sel) => {
    const section = document.querySelector(sel)
    const badge = section?.querySelector('h2 + *')
    return badge ? Number(badge.textContent.trim()) : NaN
  }, SECTION)

/** Open the pane from the Inbox row and wait for its sandboxed frame to run. */
async function openPaneFromInbox(page, label) {
  await page.locator(ROW_FOR).first().click()
  await page.locator(PANE).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the Artifact pane did not open`))
  await page.locator(`${PANE} ${FRAME}`).waitFor({ state: 'attached', timeout: 8000 }).catch(() => fail(`${label}: the pane's frame did not attach`))
  await page
    .frameLocator(`${PANE} ${FRAME}`)
    .locator('#draft-valid')
    .waitFor({ state: 'visible', timeout: 8000 })
    .catch(() => fail(`${label}: the prototype did not render in the pane`))
}

/** Geometry of the pane, the stage it shares and the session canvas, for the layout gates. */
const layout = (page, owner = 'lumen-park:oc') =>
  page.evaluate(
    ({ pane, stage, canvas, owner }) => {
      const box = (el) => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) }
      }
      const paneEl = document.querySelector(pane)
      const onScreen = (el) => {
        if (!el || el.hidden) return false
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden'
      }
      const panes = [...document.querySelectorAll(`${canvas} [data-pane-slot]`)].map((el) => {
        const sw = el.querySelector('[data-testid="session-switcher"]')
        const send = [...el.querySelectorAll('button')].find((b) => {
          const text = (b.textContent || '').trim()
          const title = b.getAttribute('title') || ''
          return text === 'Send' || title.startsWith('Send (Enter)')
        })
        const sendBox = send ? box(send) : null
        return {
          slot: el.getAttribute('data-pane-slot'),
          session: sw?.getAttribute('data-session') ?? null,
          visible: onScreen(el),
          box: box(el),
          send: sendBox ? { ...sendBox, visible: onScreen(send), disabled: Boolean(send.disabled) } : null,
        }
      })
      const visiblePanes = panes.filter((p) => p.visible)
      const owning = visiblePanes.find((p) => p.session === owner) ?? null
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        stage: box(document.querySelector(stage)),
        canvas: box(document.querySelector(canvas)),
        pane: box(paneEl),
        paneTier: paneEl?.getAttribute('data-tier') ?? null,
        canvasVisible: (() => {
          // Shows = laid out with real width. A 0px column is not "beside" anything.
          const c = document.querySelector(canvas)
          return Boolean(c && !c.hidden && c.getBoundingClientRect().width > 1)
        })(),
        // The composer is the proof the session is live beside the pane, not just mounted.
        composer: box(document.querySelector(`${canvas} textarea`)),
        frame: box(document.querySelector(`${pane} iframe`)),
        visiblePaneCount: visiblePanes.length,
        owningPane: owning,
      }
    },
    { pane: PANE, stage: STAGE, canvas: CANVAS, owner },
  )

const approx = (a, b, tol) => Math.abs(a - b) <= tol

/** A box is whole on screen: inside the viewport, never clipped at an edge. */
function whole(label, name, b, viewport, { minWidth = 1 } = {}) {
  if (!b || b.width < minWidth || b.height < 1) {
    fail(`${label}: ${name} has no box (${JSON.stringify(b)})`)
    return
  }
  if (b.x < 0 || b.y < 0 || b.right > viewport.width + 1 || b.bottom > viewport.height + 1) {
    fail(`${label}: ${name} is clipped (${JSON.stringify(b)} in ${JSON.stringify(viewport)})`)
  }
}

function checkLayout(label, f, { share, tier, beside }) {
  if (f.paneTier !== tier) fail(`${label}: the pane is tier ${f.paneTier}, expected ${tier}`)
  if (!f.pane) return
  const expected = f.stage.width * share
  if (!approx(f.pane.width, expected, 2)) fail(`${label}: the pane is ${f.pane.width}px, expected about ${share * 100}% of the workspace (${Math.round(expected)}px)`)
  whole(label, 'the pane', f.pane, f.viewport)
  whole(label, 'the artifact frame', f.frame, f.viewport)
  if (beside) {
    // Beside the session: the canvas is visible, to the pane's left, on the same rows, and
    // they do not overlap.
    if (!f.canvasVisible) fail(`${label}: the owning session is not visible beside the pane`)
    if (f.canvas.right > f.pane.x + 1) fail(`${label}: the session overlaps the pane (canvas right ${f.canvas.right}, pane x ${f.pane.x})`)
    if (f.canvas.y !== f.pane.y || f.canvas.bottom !== f.pane.bottom) fail(`${label}: the session and the pane are not the same height (${JSON.stringify(f.canvas)} vs ${JSON.stringify(f.pane)})`)
    whole(label, 'the session composer', f.composer, f.viewport)
    // The owning session's Send button is whole on screen and inside its own pane: never
    // clipped by a pane squeezed into the width the Artifact pane leaves over.
    if (!f.owningPane) {
      fail(`${label}: the owning session pane is not on screen beside the pane`)
    } else {
      const p = f.owningPane
      const s = p.send
      if (!s || !s.visible) {
        fail(`${label}: the owning session Send button is not visible (${JSON.stringify(s)})`)
      } else {
        whole(label, 'the owning session Send button', s, f.viewport, { minWidth: 20 })
        if (s.x < p.box.x - 1 || s.right > p.box.right + 1 || s.y < p.box.y - 1 || s.bottom > p.box.bottom + 1) {
          fail(`${label}: the owning session Send button is clipped by its pane (${JSON.stringify(s)} outside ${JSON.stringify(p.box)})`)
        } else {
          log(`${label}: the owning session Send button fits inside its pane`)
        }
      }
    }
  } else {
    // The whole screen: nothing of the session shows beside it.
    if (f.canvasVisible) fail(`${label}: the session shows beside a full-screen pane`)
    if (f.pane.width < f.viewport.width - 1) fail(`${label}: the pane is ${f.pane.width}px wide on a ${f.viewport.width}px screen`)
  }
  if (f.pane) log(`${label}: tier ${tier}, pane ${f.pane.width}px of a ${f.stage.width}px workspace (${Math.round((f.pane.width / f.stage.width) * 100)}%)${beside ? ', beside a live session' : ', full screen'}`)
}

/**
 * Record every non-GET request from here on: opening a pane, queueing a draft or a Done
 * must not write anything of the artifact. Usage telemetry is not a write of the artifact:
 * the host buffers fixed-enum events and flushes them on its own 30s timer, so a beacon can
 * land at any moment whatever this spec does. It is left out here rather than raced.
 */
function recordWrites(page) {
  const writes = []
  page.on('request', (req) => {
    if (req.method() === 'GET') return
    const pathname = new URL(req.url()).pathname
    if (pathname === '/api/ui-events') return
    writes.push(`${req.method()} ${pathname}`)
  })
  return writes
}

// ---- 1 + 2 + 5: the Inbox row, the pane beside the session, at three viewports ----
const manifest = await resetAndSeed()
if (!manifest) {
  await browser.close()
  console.error('\ninboxArtifacts: FAILED (fixture)')
  process.exit(1)
}

for (const [name, vp] of Object.entries(VIEWPORTS)) {
  const label = name
  const { ctx, page } = await newPage({ width: vp.width, height: vp.height })
  const writes = recordWrites(page)
  await resetAndSeed()
  await openInbox(page)

  // 1. The row is in the Discussions & Artifacts section and the badge counts it.
  const inSection = await page.evaluate(
    ({ row, section }) => {
      const s = document.querySelector(section)
      return Boolean(s && s.querySelector(row))
    },
    { row: ROW, section: SECTION },
  )
  if (!inSection) fail(`${label}: the published artifact row is not inside Discussions & Artifacts`)
  else log(`${label}: the published artifact is listed under Discussions & Artifacts`)
  const count = await badgeCount(page)
  if (!(count >= 1)) fail(`${label}: the section badge reads ${count}, expected the artifact to be counted`)
  else log(`${label}: the section badge counts it (${count})`)
  const rowText = (await page.locator(ROW_FOR).first().textContent()) || ''
  if (!rowText.includes(TITLE)) fail(`${label}: the row does not name the artifact (${JSON.stringify(rowText.trim())})`)
  if (!(await page.locator(DONE).count())) fail(`${label}: the row has no Done action`)

  // 2. Selecting it opens the pane beside the owning session.
  const gridBefore = await page.evaluate(() => {
    const shell = document.querySelector('.oc-session')
    return shell ? Number(shell.getAttribute('data-slots') ?? 0) : 0
  })
  await openPaneFromInbox(page, label)
  await page.waitForTimeout(300)
  const f = await layout(page)
  checkLayout(label, f, { share: vp.share, tier: vp.tier, beside: name !== 'phone' })
  if (f.pane && !(await noHorizontalOverflow(page))) fail(`${label}: the page overflows horizontally`)
  if (name === 'laptop') {
    // The laptop Artifact pane leaves room for one session pane, never a squeezed grid.
    if (f.visiblePaneCount !== 1) fail(`${label}: the laptop shows ${f.visiblePaneCount} session panes beside the Artifact pane, expected only the focused one`)
    else log(`${label}: only the focused owning session pane shows beside the Artifact pane`)
  }
  if (name === 'phone') {
    if (await page.locator('[data-testid="artifact-pane-back"]').count() === 0) fail(`${label}: the phone sheet has no Back bar`)
    else log(`${label}: the phone sheet has a Back bar`)
    // Thumb-sized phone controls: Back and Done are at least 36px tall.
    for (const [what, sel] of [
      ['Back', '[data-testid="artifact-pane-back"] button[aria-label="Back"]'],
      ['Done', '[data-testid="artifact-pane-done"]'],
    ]) {
      const b = await page.locator(sel).first().boundingBox().catch(() => null)
      if (!b) fail(`${label}: the phone sheet has no ${what} button`)
      else if (b.height < 35.5) fail(`${label}: the phone ${what} button is ${Math.round(b.height)}px tall, expected at least 36px`)
      else log(`${label}: the phone ${what} button is ${Math.round(b.height)}px tall`)
    }
  } else {
    const session = (await page.locator('[data-testid="artifact-pane-session"]').textContent().catch(() => '')) || ''
    if (!session.includes('lumen-park:oc')) fail(`${label}: the pane does not name the owning session (${JSON.stringify(session)})`)
    if (await page.locator('[data-testid="artifact-pane-back"]').count()) fail(`${label}: a desktop shows the phone Back bar`)
  }
  // The compact toggle: 1/3 - 1/2 - Full on ultra, 1/2 - Full on laptop, none on phone.
  const third = await page.locator('[data-testid="artifact-pane-choice-third"]').count()
  const half = await page.locator('[data-testid="artifact-pane-choice-half"]').count()
  const full = await page.locator('[data-testid="artifact-pane-choice-full"]').count()
  if (name === 'ultra' && !(third && half && full)) fail(`${label}: the ultra toggle is not 1/3 - 1/2 - Full`)
  if (name === 'laptop' && !(half && full && !third)) fail(`${label}: the laptop toggle is not 1/2 - Full`)
  if (name === 'phone' && (third || half || full)) fail(`${label}: the phone sheet shows a width toggle`)
  if (name === 'ultra') {
    // The toggle works: 1/3 narrows, Full takes the workspace, and both stay unclipped.
    await page.locator('[data-testid="artifact-pane-choice-third"]').click()
    await page.waitForTimeout(200)
    const t = await layout(page)
    if (t.pane && !approx(t.pane.width, t.stage.width / 3, 2)) fail(`${label}: 1/3 is ${t.pane.width}px, expected about ${Math.round(t.stage.width / 3)}px`)
    if (t.canvas && t.canvas.right > t.pane.x + 1) fail(`${label}: 1/3 overlaps the session`)
    await page.locator('[data-testid="artifact-pane-choice-full"]').click()
    await page.waitForTimeout(200)
    const u = await layout(page)
    if (u.pane && !approx(u.pane.width, u.stage.width, 2)) fail(`${label}: Full is ${u.pane.width}px, expected the ${u.stage.width}px workspace`)
    await page.locator('[data-testid="artifact-pane-choice-half"]').click()
    await page.waitForTimeout(200)
    log(`${label}: the 1/3 - 1/2 - Full toggle resizes the pane beside the session`)
  }
  await shot(page, `${name}-open`)

  // Close: the pane goes, and the session grid it shared returns. Then back to the Inbox,
  // where the row is where it was: closing a pane is not reviewing the artifact.
  await page.locator('[data-testid="artifact-pane-close"], [data-testid="artifact-pane-back"] button').first().click()
  await page.locator(PANE).waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: the pane did not close`))
  await page.waitForTimeout(250)
  const restored = await layout(page)
  if (restored.visiblePaneCount !== gridBefore) fail(`${label}: closing the Artifact pane left ${restored.visiblePaneCount} session panes, expected the ${gridBefore}-pane layout restored`)
  else log(`${label}: closing the Artifact pane restores the ${restored.visiblePaneCount}-pane layout`)
  await openInbox(page)
  if (!(await page.locator(ROW_FOR).count())) fail(`${label}: closing the pane lost the Inbox row`)
  if (name === 'phone') {
    // The owned artifact opened onto its session; leaving the session by the tab bar
    // still closes the full-screen sheet.
    await page.locator(ROW_FOR).first().click()
    await page.locator(PANE).waitFor({ state: 'visible', timeout: 8000 })
    await page.locator('nav[aria-label="Primary"] button', { hasText: 'Home' }).click()
    await page.locator(PANE).waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: leaving the session did not close the phone sheet`))
    await page.waitForTimeout(200)
    if (await page.locator(PANE).count()) fail(`${label}: the phone sheet stayed open after leaving the session`)
    else log(`${label}: leaving the session from the tab bar closes the phone sheet`)
  }

  if (writes.length) fail(`${label}: opening the pane wrote to the server (${writes.slice(0, 3).join(', ')})`)
  else log(`${label}: opening and closing the pane wrote nothing`)
  await ctx.close()
}

// ---- 3: sendDraft from the pane reviews the artifact; the phone gets the banner ----
for (const [name, vp] of Object.entries(VIEWPORTS)) {
  const label = `${name} sendDraft`
  const { ctx, page } = await newPage({ width: vp.width, height: vp.height })
  const writes = recordWrites(page)
  await resetAndSeed()
  await openInbox(page)
  await openPaneFromInbox(page, label)
  await page.frameLocator(`${PANE} ${FRAME}`).locator('#draft-valid').click()
  await page.waitForTimeout(400)

  if (name === 'phone') {
    // On a phone the pane is the whole screen, so the composer is off it by design: the draft
    // is read from the session's composer without asking for it to be visible, and the pane
    // says the draft is waiting. Calm: a status, never an alert.
    const hidden = page.locator(`${CANVAS} textarea`).first()
    await page.waitForFunction((sel) => Boolean(document.querySelector(sel)?.value?.includes('Artifact draft')), `${CANVAS} textarea`, { timeout: 8000 }).catch(() => {})
    const value = await hidden.inputValue().catch(() => '')
    if (!value.includes('Artifact draft')) fail(`${label}: the owning composer does not hold the artifact draft (${JSON.stringify(value.slice(0, 60))})`)
    else log(`${label}: the draft is in the owning session's composer, off screen behind the sheet`)
    const banner = page.locator('[data-testid="artifact-pane-draft-banner"]')
    await banner.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the phone pane shows no draft banner`))
    if (await banner.count()) {
      const role = await banner.getAttribute('role')
      if (role !== 'status') fail(`${label}: the draft banner is role=${role}, expected status (calm, not an alert)`)
      const text = (await banner.textContent()) || ''
      if (!/Nothing has been sent/.test(text)) fail(`${label}: the banner does not say nothing was sent (${JSON.stringify(text.trim())})`)
      const open = page.locator('[data-testid="artifact-pane-open-session"]')
      if (!(await open.count())) fail(`${label}: the banner has no Open session`)
      else {
        const ob = await open.boundingBox().catch(() => null)
        if (!ob || ob.height < 35.5) fail(`${label}: Open session is ${ob ? Math.round(ob.height) : 0}px tall, expected at least 36px`)
        else log(`${label}: the phone Open session button is ${Math.round(ob.height)}px tall`)
        await shot(page, 'phone-draft-banner')
        await open.click()
        await page.locator(PANE).waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: Open session did not dismiss the artifact sheet`))
        // One tap reaches the composer holding the draft, whole on screen.
        const shown = page.locator(`${CANVAS} textarea`).first()
        await shown.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: Open session did not reach the composer`))
        const cv = await shown.inputValue().catch(() => '')
        if (!cv.includes('Artifact draft')) fail(`${label}: the composer Open session reached does not hold the draft`)
        else log(`${label}: one tap on Open session reaches the composer holding the draft`)
      }
    }
  } else {
    const composer = page.locator(`${CANVAS} textarea`).first()
    await composer.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: no owning composer on screen`))
    const value = await composer.inputValue().catch(() => '')
    if (!value.includes('Artifact draft')) fail(`${label}: the composer does not hold the artifact draft (${JSON.stringify(value.slice(0, 60))})`)
    else log(`${label}: the draft is in the owning session's composer`)
    // Beside the session the composer is already on screen, so no banner is needed.
    if (await page.locator('[data-testid="artifact-pane-draft-banner"]').count()) fail(`${label}: a desktop shows the phone draft banner`)
  }

  // Reviewed: this artifact's Inbox row is gone, without a reload. The seeded gallery's own
  // ready artifacts are still waiting, as they should be: only the one drafted from leaves.
  await page.goto(`${BASE}/#/home`)
  await page.locator(INBOX).waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(600)
  const rows = await page.locator(ROW_FOR).count()
  if (rows !== 0) fail(`${label}: the artifact is still in the Inbox after a draft was queued (${rows} row(s))`)
  else log(`${label}: a queued draft marked the artifact reviewed, so its row left the Inbox`)
  // The bridge never sends: queueing a draft makes no non-GET request at all (the same
  // gate artifactsDraft.e2e.mjs holds). Send stays the founder's to press.
  if (writes.length) fail(`${label}: queueing the draft wrote to the server (${writes.slice(0, 3).join(', ')})`)
  else log(`${label}: queueing the draft wrote nothing`)
  await ctx.close()
}

// ---- 3b: an artifact with no live owning session opens without navigating ----
// Its row cannot go to a session (no target is live), so opening it lands on the route
// the founder was reading. On a phone the sheet is the whole screen: it must stay open,
// not be closed by its own opening, with its Back bar as the way out.
{
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`fixture: reset answered ${reset.status}`)
  // harbor-lane is not one of the fixture's live repositories: pickDraftTarget resolves nothing.
  const unowned =
    (await publishArtifact({
      repo: 'harbor-lane',
      title: UNOWNED_TITLE,
      ownerTarget: 'harbor-lane:oc',
      ownerHarness: 'opencode',
      files: [ARTIFACT_DRAFT_HTML_PATH],
    })) ?? null
  if (!unowned) {
    fail('unowned: the fixture did not publish the unowned artifact')
  } else {
    for (const [name, vp] of Object.entries(VIEWPORTS)) {
      const label = `${name} unowned`
      const { ctx, page } = await newPage({ width: vp.width, height: vp.height })
      const writes = recordWrites(page)
      await openInbox(page, UNOWNED_TITLE)
      const routeBefore = await page.evaluate(() => location.hash)
      await page.locator(rowFor(UNOWNED_TITLE)).first().click()
      await page.locator(PANE).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the Artifact pane did not open`))
      await page
        .frameLocator(`${PANE} ${FRAME}`)
        .locator('#draft-valid')
        .waitFor({ state: 'visible', timeout: 8000 })
        .catch(() => fail(`${label}: the prototype did not render in the pane`))
      // Long enough for any effect that closes the sheet on its own opening to have run.
      await page.waitForTimeout(700)
      if (!(await page.locator(PANE).count())) {
        fail(`${label}: the pane closed itself (no owning session to navigate to)`)
      } else {
        const routeAfter = await page.evaluate(() => location.hash)
        if (routeAfter !== routeBefore) fail(`${label}: opening moved the route (${routeBefore} -> ${routeAfter}) with no owning session`)
        else log(`${label}: the pane stays open on the route it was opened from (${routeAfter})`)
        if (name === 'phone') {
          const back = page.locator('[data-testid="artifact-pane-back"] button[aria-label="Back"]')
          if (!(await back.count())) fail(`${label}: the phone sheet has no Back bar`)
          else {
            const b = await back.boundingBox().catch(() => null)
            if (!b || b.height < 35.5) fail(`${label}: Back is ${b ? Math.round(b.height) : 0}px tall, expected at least 36px`)
            else log(`${label}: the unowned sheet keeps its Back bar (${Math.round(b.height)}px tall)`)
            await shot(page, 'phone-unowned-open')
            // Back is the way out.
            await back.click()
            await page.locator(PANE).waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: Back did not dismiss the sheet`))
            if (routeAfter && (await page.evaluate(() => location.hash)) !== routeAfter) fail(`${label}: Back moved the route`)
            else log(`${label}: Back closes the sheet and stays on ${routeAfter}`)
            // A later navigation still closes the full-screen sheet.
            await page.locator(rowFor(UNOWNED_TITLE)).first().click()
            await page.locator(PANE).waitFor({ state: 'visible', timeout: 8000 })
            await page.locator('nav[aria-label="Primary"] button', { hasText: 'Issues' }).click()
            await page.locator(PANE).waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: navigating away did not close the phone sheet`))
            await page.waitForTimeout(200)
            if (await page.locator(PANE).count()) fail(`${label}: the phone sheet stayed open after the route changed`)
            else log(`${label}: a later navigation closes the phone sheet (now ${await page.evaluate(() => location.hash)})`)
          }
        } else {
          // A desktop pane is a column of the workspace: no phone Back bar on it.
          if (await page.locator('[data-testid="artifact-pane-back"]').count()) fail(`${label}: a desktop shows the phone Back bar`)
          else log(`${label}: the pane stays open beside the Home view, no Back bar`)
        }
      }
      if (writes.length) fail(`${label}: opening an unowned artifact wrote to the server (${writes.slice(0, 3).join(', ')})`)
      else log(`${label}: opening the unowned artifact wrote nothing`)
      await ctx.close()
    }
  }
}

// ---- 4a: Done in the pane's header is never a silent no-op ----
// It marks the artifact reviewed (the row leaves the Inbox, nothing is written) and
// closes the pane.
{
  const label = 'pane done'
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  const writes = recordWrites(page)
  await resetAndSeed()
  await openInbox(page)
  await openPaneFromInbox(page, label)
  const paneDone = page.locator('[data-testid="artifact-pane-done"]')
  if (!(await paneDone.count())) fail(`${label}: the pane header has no Done`)
  else {
    await paneDone.click()
    await page.locator(PANE).waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: Done in the pane header did not close the pane`))
    await page.goto(`${BASE}/#/home`)
    await page.locator(INBOX).waitFor({ state: 'visible', timeout: 15000 })
    await page.waitForTimeout(600)
    const left = await page.locator(ROW_FOR).count()
    if (left) fail(`${label}: Done in the pane header left the row in the Inbox`)
    else log(`${label}: Done in the pane header closes the pane and removes the row`)
  }
  if (writes.length) fail(`${label}: Done in the pane header wrote to the server (${writes.slice(0, 3).join(', ')})`)
  else log(`${label}: Done in the pane header wrote nothing to the server`)
  await ctx.close()
}

// ---- 4: Done leaves the row out, survives a reload, and deletes nothing ----
{
  const label = 'done'
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  const writes = recordWrites(page)
  await resetAndSeed()
  await openInbox(page)
  const before = await badgeCount(page)
  if (!(await page.locator(ROW_FOR).count())) fail(`${label}: the published row is missing before Done`)
  await page.locator(ROW_FOR).getByTestId('inbox-artifact-done').first().click()
  await page.locator(ROW_FOR).waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: Done did not remove the row`))
  // The badge drops by exactly one: the other ready artifacts are still waiting.
  const after = await badgeCount(page)
  if (after !== before - 1) fail(`${label}: the section badge went ${before} -> ${after}, expected exactly one fewer`)
  await page.reload()
  await page.locator(INBOX).waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(800)
  if (await page.locator(ROW_FOR).count()) fail(`${label}: Done did not survive a reload`)
  else log(`${label}: Done removes the row (${before} -> ${after} in the badge) and survives a reload`)
  if (writes.length) fail(`${label}: Done wrote to the server (${writes.slice(0, 3).join(', ')})`)
  else log(`${label}: Done wrote nothing to the server`)
  // Still in #/artifacts: nothing was deleted.
  await page.goto(`${BASE}/#/artifacts`)
  await page.locator('[data-testid="artifacts-gallery"]').waitFor({ state: 'visible', timeout: 15000 })
  const stillListed = await page.locator('[data-testid="gallery-row"]', { hasText: TITLE }).count()
  if (!stillListed) fail(`${label}: the artifact left #/artifacts after Done`)
  else log(`${label}: the artifact is still in #/artifacts after Done`)
  const listed = await (await fetch(`${BASE}/api/artifacts`)).json()
  const stillOnServer = JSON.stringify(listed).includes(manifest.id)
  if (!stillOnServer) fail(`${label}: the artifact left the listing (deleted server-side)`)
  else log(`${label}: the listing still holds the artifact`)
  await shot(page, 'done-still-in-artifacts')
  await ctx.close()
}

await browser.close()

const relevantErrors = hostErrors.filter((e) => !/favicon|ERR_ABORTED/.test(e))
if (relevantErrors.length) fail(`the host logged errors (${relevantErrors.slice(0, 4).join(' | ')})`)

if (failures.length) {
  console.error(`\ninboxArtifacts: ${failures.length} FAILED`)
  process.exit(1)
}
console.log('\ninboxArtifacts: all gates passed')
