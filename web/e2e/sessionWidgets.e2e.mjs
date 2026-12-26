/**
 * Raw `amaryl-widget` JSON never clutters a chat transcript, and the Artifact
 * pane beside Sessions can follow the focused session on its own.
 *
 *   node e2e/sessionWidgets.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Against the synthetic fixture backend (e2e/fixture-server.mjs) with the
 * lumen-park sessions decorated through `/__fixture/session-insights?widgets=1`
 * (widgetFixtures.mjs): an assistant reply whose text still carries three raw
 * widget fences, two validated (`widgets[]`) and one the server rejected
 * (`widget_rejections[]`). Made-up repos, payloads and hosts only.
 *
 * Gates, for both chat panes (the agy pane for `lumen-park:agy` and the
 * OpenCode pane for `lumen-park:oc`), at 3440x1440, 1440x900 and 390x844:
 *   1. the transcript never renders the JSON of a validated block: no fence
 *      language, no `"kind"`/`"prompt"` keys, the prose above and below the
 *      blocks intact, and the two widgets drawn as widgets after the prose;
 *   2. the block the server rejected stays an ordinary code block, exactly as
 *      written (SPEC.md: "On rejection, nothing breaks");
 *   3. a user message is never promoted (a raw fence on the user turn stays a
 *      code block) — covered by the unit gate; here the user turn has none;
 *   4. the side pane's auto-follow (lib/feedDock.ts) shows the focused
 *      session's newest published artifact, or else its latest widgets:
 *        - the agy session owns no artifact, so on an ultrawide (the pin is on
 *          by default there) the pane opens by itself `data-content="widgets"`,
 *          drawing the session's widgets, and the transcript then shows them
 *          once (not inline as well);
 *        - the OpenCode session owns the gallery's newest ready artifact
 *          ("Pricing spec"), so its followed pane is `data-content="artifact"`
 *          showing that artifact, and the transcript keeps the widgets inline;
 *      on a laptop and a phone the pane is off by default (no pane, widgets
 *      inline), pinning it on a laptop persists across a reload and follows the
 *      same branch, and unpinning or pressing X turns the follow off for good;
 *   5. zero horizontal overflow, and review PNGs in SHOTS_DIR:
 *      session-widgets-<pane>-<width>x<height>.png (the transcript after the
 *      pane closes) and session-widgets-<pane>-<width>x<height>-follow.png
 *      (the auto-follow column beside the session, on ultrawide and pinned
 *      laptop);
 *   6. (ultrawide) the column belongs to the focused pane, so the first click into
 *      an inactive pane changes what is beside the grid: the pane activates on
 *      pointerdown, and the follow column is held still until the click has landed,
 *      so a slow press on a header toggle lands, even when the press itself would
 *      open the column and narrow every grid column under the pointer; keyboard
 *      focus activates and follows at once; and X on an artifact opened by hand
 *      from the rail closes the column and turns the follow off rather than
 *      refilling it.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { RAW_FENCE_KPI, RAW_FENCE_SESSION } from './widgetFixtures.mjs'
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

const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440, tier: 'ultra' },
  { tag: '1440x900', width: 1440, height: 900, tier: 'laptop' },
  { tag: '390x844', width: 390, height: 844, tier: 'phone' },
]

// `follow`: what the pane's auto-follow resolves to for that session — its newest
// ready owned artifact ("Pricing spec" from the seeded gallery), or its widgets.
const PANES = [
  { name: 'agy', target: 'lumen-park:agy', url: 'agy-acp://lumen-park%3Aagy', kind: 'agy', paneTestid: 'agy-native-pane', follow: 'widgets' },
  {
    name: 'opencode',
    target: 'lumen-park:oc',
    url: `/session/${RAW_FENCE_SESSION}`,
    kind: 'opencode',
    paneTestid: 'opencode-native-pane',
    follow: 'artifact',
    followTitle: 'Pricing spec',
  },
]

const PIN_KEY = 'amaryl.artifact.follow.v1'
const SIDE_PANE = '[data-testid="artifact-side-pane"]'
const PIN = '[data-testid="artifact-pane-follow"]'
const FOLLOW_TOGGLE = '[data-testid="session-follow-toggle"]'
const TEXT = 'Here is the cut-over decision and its pulse.'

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
  await page.waitForTimeout(150)
}

const overflow = (page) =>
  page.evaluate(() => {
    const root = document.documentElement
    return root.scrollWidth > window.innerWidth + 1 ? `document scrollWidth ${root.scrollWidth} > ${window.innerWidth}` : ''
  })

/** What the visible chat pane shows for the raw-fence turn. */
const transcriptFacts = (page, paneSelector) =>
  page.evaluate(
    ({ paneSelector }) => {
      const pane = [...document.querySelectorAll(paneSelector)].find((el) => el.getClientRects().length > 0)
      if (!pane) return null
      const text = pane.textContent || ''
      const codes = [...pane.querySelectorAll('pre code')].map((c) => (c.textContent || '').trim())
      return {
        hasFenceLang: text.includes('amaryl-widget'),
        rawKeys: (text.match(/"(kind|prompt|options|items|unit)"\s*:/g) || []).length,
        proseAbove: text.includes('Here is the cut-over decision and its pulse.'),
        proseBelow: text.includes('Tell me if you want a different cut-over date.'),
        inlineWidgets: pane.querySelectorAll('[data-testid="session-inline-widgets"] [data-testid="widget-list"]').length,
        inlineChoices: pane.querySelectorAll('[data-testid="session-inline-widgets"] [data-testid="widget-choices"]').length,
        inlineKpi: pane.querySelectorAll('[data-testid="session-inline-widgets"] [data-testid="widget-kpi-strip"]').length,
        // Exactly one code block: the rejected one, verbatim.
        codes,
        rejectedKept: codes.some((c) => c.includes('"extra":true') && c.includes('This one has a field no kind declares')),
      }
    },
    { paneSelector },
  )

const waitForTurn = (page, selector) =>
  page.waitForFunction(
    ({ selector, text }) => (document.querySelector(selector)?.textContent || '').includes(text),
    { selector, text: TEXT },
    { timeout: 15000 },
  )

/** The transcript shows the validated widgets inline (the side pane is closed). */
const waitForInlineWidgets = (page, selector) =>
  page.waitForFunction(
    ({ selector }) => {
      const pane = [...document.querySelectorAll(selector)].find((el) => el.getClientRects().length > 0)
      if (!pane) return false
      return (
        pane.querySelectorAll('[data-testid="session-inline-widgets"] [data-testid="widget-choices"]').length === 1 &&
        pane.querySelectorAll('[data-testid="session-inline-widgets"] [data-testid="widget-kpi-strip"]').length === 1
      )
    },
    { selector },
    { timeout: 10000 },
  )

/** The slot mount counters (window.__amarylMounts): equal across a layout toggle means no remount. */
const mountCounts = (page) =>
  page.evaluate(() =>
    Object.fromEntries(
      Object.entries(window.__amarylMounts || {}).sort(([a], [b]) => Number(a) - Number(b)),
    ),
  )
const sameMounts = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** Every visible toolbar control stays inside the header and none overlaps a sibling. */
const toolbarOverlap = (page) =>
  page.evaluate(() => {
    const header = document.querySelector('[data-testid="session-toolbar"]')
    if (!header) return 'no session toolbar'
    const hr = header.getBoundingClientRect()
    const controls = [...header.querySelectorAll('button, [data-testid="layout-switcher"]')]
      .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
      .map((el) => ({
        el,
        r: el.getBoundingClientRect(),
        name: el.getAttribute('data-testid') || el.getAttribute('aria-label') || (el.textContent || '').trim().slice(0, 24) || el.tagName,
      }))
    const problems = []
    for (const c of controls) {
      if (c.r.left < hr.left - 0.5 || c.r.right > hr.right + 0.5) {
        problems.push(`${c.name} outside toolbar (${Math.round(c.r.left)}..${Math.round(c.r.right)} vs ${Math.round(hr.left)}..${Math.round(hr.right)})`)
      }
    }
    for (let i = 0; i < controls.length; i += 1) {
      for (let j = i + 1; j < controls.length; j += 1) {
        const a = controls[i]
        const b = controls[j]
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue
        const x = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left)
        const y = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top)
        if (x > 0.5 && y > 0.5) problems.push(`${a.name} overlaps ${b.name} by ${Math.round(x)}x${Math.round(y)}px`)
      }
    }
    return problems.join('; ')
  })

/** The side pane's followed content, checked against the pane's expected branch. */
async function checkFollowedPane(page, label, pane, vp) {
  const sidePane = page.locator(SIDE_PANE)
  await sidePane.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  await page
    .waitForFunction(
      ({ sel, follow }) => document.querySelector(sel)?.getAttribute('data-content') === follow,
      { sel: SIDE_PANE, follow: pane.follow },
      { timeout: 8000 },
    )
    .catch(() => {})
  const content = await sidePane.getAttribute('data-content')
  if (content !== pane.follow) fail(`${label}: the side pane shows ${JSON.stringify(content)}, expected ${pane.follow}`)
  const pinPressed = await page.locator(PIN).getAttribute('aria-pressed')
  if (pinPressed !== 'true') fail(`${label}: the pin reads ${JSON.stringify(pinPressed)} while following`)
  if (await page.locator(FOLLOW_TOGGLE).count()) {
    fail(`${label}: the toolbar follow toggle is still shown while the side pane is open`)
  }
  const session = (await sidePane.locator('[data-testid="artifact-pane-session"]').innerText()).trim()
  if (session !== pane.target) fail(`${label}: the side pane names session ${JSON.stringify(session)}, expected ${pane.target}`)
  if (pane.follow === 'widgets') {
    const sideWidgets = await sidePane.locator('[data-testid="artifact-side-pane-widgets"] [data-testid="widget-list"]').count()
    const sideKpi = await sidePane.locator(`[data-testid="widget-kpi-strip"]:has-text("${RAW_FENCE_KPI.title}")`).count()
    if (sideWidgets !== 1 || sideKpi !== 1) fail(`${label}: the side pane draws ${sideWidgets} widget list(s), ${sideKpi} kpi strip(s)`)
  } else {
    const title = (await sidePane.locator('[data-testid="artifact-pane-title"]').innerText()).trim()
    if (title !== pane.followTitle) fail(`${label}: the followed artifact is ${JSON.stringify(title)}, expected ${JSON.stringify(pane.followTitle)}`)
  }
  if (vp.tier !== 'phone') {
    const box = await sidePane.boundingBox()
    if (!box || box.width < 600 || box.width > vp.width * 0.6) fail(`${label}: the side pane is ${box?.width}px wide on ${vp.width}`)
    const choices = await sidePane.locator('[data-testid="artifact-pane-choices"]').count()
    if (choices !== 1) fail(`${label}: the side pane is missing its width toggle while showing ${pane.follow}`)
  }
}

const browser = await chromium.launch()

for (const vp of VIEWPORTS) {
  for (const pane of PANES) {
    const label = `${vp.tag}/${pane.name}`
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`)
    })
    try {
      // A clean fixture per context: the seeded gallery (so the OpenCode session owns
      // "Pricing spec" and nothing newer), plus the raw-fence widget turn.
      await fetch(`${BASE}/__fixture/reset`)
      const reset = await fetch(`${BASE}/__fixture/session-insights?widgets=1`)
      if (!reset.ok) fail(`${label}: the fixture refused the widgets decoration`)
      const DOC = slotsDoc({ visible: 1, preset: 'row', slots: [{ targetName: pane.target, url: pane.url, kind: pane.kind }] })
      if (vp.tier === 'phone') {
        await seedSlots(page, DOC)
        await page.goto(`${BASE}/#/s`)
      } else {
        await openSeededSessions(page, `${BASE}/#/s`, DOC, { headerSelector: 'header[aria-label="Session"]', phoneSelector: '.am-nav' })
      }
      const selector = `[data-testid="${pane.paneTestid}"]`
      await page.locator(`${selector}:visible`).first().waitFor({ state: 'visible', timeout: 15000 })
      await waitForTurn(page, selector)
      await settle(page)
      if (vp.tier !== 'phone') {
        const overlap = await toolbarOverlap(page)
        if (overlap) fail(`${label}: toolbar controls overlap (${overlap})`)
      }

      // 1 + 2: the validated blocks are hidden and drawn as widgets; the rejected one stays.
      const facts = await transcriptFacts(page, selector)
      if (!facts) {
        fail(`${label}: the ${pane.name} transcript pane did not render`)
      } else {
        const sidePaneCount = await page.locator(SIDE_PANE).count()
        const sideContent = sidePaneCount ? await page.locator(SIDE_PANE).getAttribute('data-content') : null
        const widgetsAside = sideContent === 'widgets'
        if (facts.hasFenceLang && !facts.rejectedKept) fail(`${label}: the fence language reached the transcript`)
        if (facts.rawKeys > 0 && !facts.rejectedKept) fail(`${label}: raw widget JSON reached the transcript (${facts.rawKeys} key(s))`)
        if (!facts.proseAbove || !facts.proseBelow) fail(`${label}: the prose around the blocks did not survive (${JSON.stringify(facts)})`)
        if (!facts.rejectedKept || facts.codes.length !== 1) {
          fail(`${label}: the rejected block should stay as the one ordinary code block, got ${JSON.stringify(facts.codes)}`)
        }
        if (widgetsAside) {
          // The side pane has the widgets, so the transcript must not repeat them.
          if (facts.inlineWidgets !== 0) fail(`${label}: widgets shown inline while the side pane has them`)
          else log(`${label}: validated blocks hidden, rejected block kept, widgets shown in the side pane only`)
        } else {
          if (facts.inlineChoices !== 1 || facts.inlineKpi !== 1) {
            fail(`${label}: expected the choices and kpi_strip widgets inline, got choices=${facts.inlineChoices} kpi=${facts.inlineKpi}`)
          } else {
            log(`${label}: validated blocks hidden, rejected block kept, widgets drawn inline`)
          }
        }
      }

      // 4: auto-follow defaults per tier, and the pin persists.
      const sidePane = page.locator(SIDE_PANE)
      const toggle = page.locator(FOLLOW_TOGGLE)
      if (vp.tier === 'ultra') {
        await sidePane.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the side pane did not follow on an ultrawide by default`))
        if (await sidePane.count()) {
          await checkFollowedPane(page, label, pane, vp)
          const box = await sidePane.boundingBox()
          log(`${label}: side pane follows by default at ${Math.round(box?.width ?? 0)}px (${pane.follow}), pin pressed, widgets drawn once`)
          if (SHOTS) {
            await settle(page)
            await page.screenshot({ path: path.join(SHOTS, `session-widgets-${pane.name}-${vp.tag}-follow.png`) })
          }
          if (pane.follow === 'widgets') {
            // The width toggle is offered for widgets too: 1/3 narrows the column.
            const before = (await sidePane.boundingBox())?.width ?? 0
            await sidePane.locator('[data-testid="artifact-pane-choice-third"]').click()
            await page
              .waitForFunction(({ sel }) => document.querySelector(sel)?.getAttribute('data-choice') === 'third', { sel: SIDE_PANE }, { timeout: 5000 })
              .catch(() => fail(`${label}: the widgets width toggle did not switch to 1/3`))
            const after = (await sidePane.boundingBox())?.width ?? 0
            if (!(after < before - 100)) fail(`${label}: 1/3 did not narrow the widgets pane (${Math.round(before)} -> ${Math.round(after)}px)`)
            else log(`${label}: widgets pane width toggle narrows the column (${Math.round(before)} -> ${Math.round(after)}px)`)
            await sidePane.locator('[data-testid="artifact-pane-choice-half"]').click()
            await page
              .waitForFunction(({ sel }) => document.querySelector(sel)?.getAttribute('data-choice') === 'half', { sel: SIDE_PANE }, { timeout: 5000 })
              .catch(() => fail(`${label}: the widgets width toggle did not return to 1/2`))
          }
          // Unpin: the pane leaves, the transcript gets the widgets back inline, and it stays off.
          await page.locator(PIN).click()
          await sidePane.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: unpinning did not close the side pane`))
          await waitForTurn(page, selector)
          await waitForInlineWidgets(page, selector).catch(() => fail(`${label}: the transcript did not show the widgets inline after unpinning`))
          await settle(page)
          const stored = await page.evaluate((k) => window.localStorage.getItem(k), PIN_KEY)
          if (stored !== '0') fail(`${label}: unpinning stored ${JSON.stringify(stored)}, expected "0"`)
          await page.reload()
          await waitForTurn(page, selector)
          await waitForInlineWidgets(page, selector).catch(() => fail(`${label}: inline widgets missing after reload with the pin off`))
          await settle(page)
          if (await page.locator(SIDE_PANE).count()) fail(`${label}: the side pane came back after a reload with the pin off`)
          else log(`${label}: unpin closes the pane, the transcript shows the widgets inline, and the pin stays off across a reload`)
          // The pane is closed, so the toolbar toggle is the way back on.
          await toggle.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: no toolbar Always on toggle after unpinning`))
          if (await toggle.count()) {
            const pressed = await toggle.getAttribute('aria-pressed')
            if (pressed !== 'false') fail(`${label}: toolbar Always on toggle reads ${JSON.stringify(pressed)}, expected "false"`)
            await toggle.click()
            await sidePane.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the toolbar Always on toggle did not reopen the side pane`))
            if (await sidePane.count()) {
              await checkFollowedPane(page, label, pane, vp)
              const storedOn = await page.evaluate((k) => window.localStorage.getItem(k), PIN_KEY)
              if (storedOn !== '1') fail(`${label}: the toolbar Always on toggle stored ${JSON.stringify(storedOn)}, expected "1"`)
              else log(`${label}: the toolbar Always on toggle re-enables follow after unpin`)
              await page.locator('[data-testid="artifact-pane-close"]').click()
              await sidePane.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: X did not close the re-enabled followed pane`))
              await waitForInlineWidgets(page, selector).catch(() => fail(`${label}: inline widgets missing after closing the re-enabled pane`))
              await toggle.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the toolbar Always on toggle did not return after X`))
            }
          }
        }
      } else {
        if (await sidePane.count()) fail(`${label}: the side pane followed on a ${vp.tier} by default`)
        else log(`${label}: no side pane by default on a ${vp.tier}; the transcript shows the widgets inline`)
        if (vp.tier === 'laptop') {
          await waitForInlineWidgets(page, selector).catch(() => fail(`${label}: widgets are not inline by default on a laptop`))
          // The pane is closed (its own pin unmounted), so the Sessions toolbar carries the toggle.
          await toggle.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: no toolbar Always on toggle while the pane is closed`))
          if (await toggle.count()) {
            const pressed = await toggle.getAttribute('aria-pressed')
            if (pressed !== 'false') fail(`${label}: toolbar Always on toggle reads ${JSON.stringify(pressed)}, expected "false" on an untouched laptop`)
            const mountsBefore = await mountCounts(page)
            await toggle.click()
            await sidePane.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: clicking the toolbar Always on toggle did not show the side pane`))
            if (await sidePane.count()) {
              await waitForTurn(page, selector)
              await checkFollowedPane(page, label, pane, vp)
              const overlapFollow = await toolbarOverlap(page)
              if (overlapFollow) fail(`${label}: toolbar controls overlap beside the Artifact pane (${overlapFollow})`)
              if (await page.locator('[data-testid="layout-switcher"]').isVisible().catch(() => false)) {
                fail(`${label}: the layout switcher stayed visible in the narrow single-pane toolbar`)
              }
              const mountsOpen = await mountCounts(page)
              if (!sameMounts(mountsBefore, mountsOpen)) fail(`${label}: opening the side pane remounted a session (${JSON.stringify(mountsBefore)} -> ${JSON.stringify(mountsOpen)})`)
              else log(`${label}: opening the pane beside the session keeps it mounted`)
              const facts2 = await transcriptFacts(page, selector)
              if (!facts2) fail(`${label}: the ${pane.name} transcript pane vanished after pinning on`)
              else if (pane.follow === 'widgets') {
                if (facts2.inlineWidgets !== 0) fail(`${label}: widgets shown inline while the pinned side pane has them`)
              } else if (facts2.inlineChoices !== 1 || facts2.inlineKpi !== 1) {
                fail(`${label}: the transcript lost its inline widgets while the pane shows the artifact`)
              }
              const storedOn = await page.evaluate((k) => window.localStorage.getItem(k), PIN_KEY)
              if (storedOn !== '1') fail(`${label}: the toolbar Always on toggle stored ${JSON.stringify(storedOn)}, expected "1"`)
              else log(`${label}: the toolbar Always on toggle opens the pane (${pane.follow}) and persists across a reload`)
              if (SHOTS) {
                await settle(page)
                await page.screenshot({ path: path.join(SHOTS, `session-widgets-${pane.name}-${vp.tag}-follow.png`) })
              }
              // Pin on survives a reload: the pane comes back on its own, mounted once.
              await page.reload()
              await waitForTurn(page, selector)
              await sidePane.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: a pinned-on laptop did not show the side pane after a reload`))
              if (await sidePane.count()) {
                await checkFollowedPane(page, label, pane, vp)
                const mountsReload = await mountCounts(page)
                if (!sameMounts(mountsBefore, mountsReload)) fail(`${label}: the pinned-on reload mounted a session more than once (${JSON.stringify(mountsBefore)} -> ${JSON.stringify(mountsReload)})`)
              }
              // Close (X) on a followed pane turns the follow off rather than refilling the column.
              await page.locator('[data-testid="artifact-pane-close"]').click()
              await sidePane.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: X did not close the followed pane`))
              await waitForTurn(page, selector)
              await waitForInlineWidgets(page, selector).catch(() => fail(`${label}: widgets did not return inline after closing the pane`))
              const mountsClosed = await mountCounts(page)
              if (!sameMounts(mountsBefore, mountsClosed)) fail(`${label}: closing the side pane remounted a session (${JSON.stringify(mountsBefore)} -> ${JSON.stringify(mountsClosed)})`)
              else log(`${label}: closing the pane keeps the session mounted`)
              const stored = await page.evaluate((k) => window.localStorage.getItem(k), PIN_KEY)
              if (stored !== '0') fail(`${label}: X on a followed pane stored ${JSON.stringify(stored)}, expected "0"`)
              else log(`${label}: X on a followed pane turns the follow off`)
              await toggle.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the toolbar Always on toggle did not return after X`))
            }
          }
        } else if (await toggle.count()) {
          fail(`${label}: the toolbar Always on toggle showed on a phone`)
        }
      }

      if (vp.tier !== 'phone') {
        const overlap = await toolbarOverlap(page)
        if (overlap) fail(`${label}: toolbar controls overlap (${overlap})`)
      }
      const of = await overflow(page)
      if (of) fail(`${label}: horizontal overflow (${of})`)
      await waitForTurn(page, selector).catch(() => fail(`${label}: transcript turn missing before final capture`))
      await waitForInlineWidgets(page, selector).catch(() => fail(`${label}: inline widgets missing before final capture`))
      await settle(page)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `session-widgets-${pane.name}-${vp.tag}.png`) })
    } catch (e) {
      fail(`${label}: ${String(e.message).split('\n')[0]}`)
    } finally {
      for (const e of errors) fail(`${label}: ${e}`)
      await ctx.close()
    }
  }
}

// ---- 6: the first click into a pane lands, though the follow column changes beside it ----
// Beside a grid the followed column belongs to the focused session. A press activates its
// pane on pointerdown, and the follow column is held still until the click has landed
// (lib/pointerHold.ts): opening, closing or switching the column mid-press would reflow the
// grid under the pointer and the click would miss the control it was aimed at. So a slow
// press on a header toggle both activates its pane and opens the toggle, and the column
// follows right after; keyboard focus activates and follows at once. (Ultrawide, where the
// follow is on by default; slot 0 is the agy session, whose column shows widgets, slot 1 the
// OpenCode session, whose column shows its artifact, slot 2 owns nothing and has no widgets.)
{
  const vp = VIEWPORTS[0]
  const label = `${vp.tag}/focus-click`
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  try {
    await fetch(`${BASE}/__fixture/reset`)
    await fetch(`${BASE}/__fixture/session-insights?widgets=1&xray=1`)
    const AGY = (repo) => ({ targetName: `${repo}:agy`, url: `agy-acp://${repo}%3Aagy`, kind: 'agy' })
    const OC = (repo) => ({ targetName: `${repo}:oc`, url: `/session/ses_${repo.replace(/-/g, '_')}`, kind: 'opencode' })
    const quad = slotsDoc({ visible: 4, preset: 'row', slots: [AGY('lumen-park'), OC('lumen-park'), AGY('quill-ferry'), AGY('orchid-bay')] })
    await openSeededSessions(page, `${BASE}/#/s`, quad)
    const slot = (i) => page.locator(`[data-pane-slot="${i}"]`)
    const sidePane = page.locator(SIDE_PANE)
    const slotWidth = (i) => page.evaluate((n) => document.querySelector(`[data-pane-slot="${n}"]`)?.getBoundingClientRect().width ?? 0, i)
    const sideContent = async () => ((await sidePane.count()) ? await sidePane.getAttribute('data-content') : null)
    // Slot 0 (agy) is active: its column follows with the session's widgets.
    await sidePane.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the side pane did not follow the active pane`))
    if ((await sideContent()) !== 'widgets') fail(`${label}: the column shows ${JSON.stringify(await sideContent())} for the agy pane, expected "widgets"`)
    // A slow press on slot 1's header toggle: held long enough for any reflow to land before
    // the release, as a person's click would. The column must not switch content mid-press.
    const toggle = slot(1).locator('[data-testid="context-xray-toggle"]')
    await toggle.waitFor({ state: 'visible', timeout: 10000 })
    const box = await toggle.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(400)
    if ((await toggle.getAttribute('aria-expanded')) !== 'false') fail(`${label}: the toggle reacted before the pointer was released`)
    if ((await sideContent()) !== 'widgets') fail(`${label}: the column changed mid-press (${JSON.stringify(await sideContent())}), which would move the grid under the pointer`)
    await page.mouse.up()
    await slot(1).locator('[data-testid="context-xray-drawer"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the click that focused the pane was lost (its toggle did not open)`))
    await page.waitForFunction(() => document.querySelector('[data-pane-slot][data-active="true"]')?.getAttribute('data-pane-slot') === '1', null, { timeout: 5000 }).catch(() => fail(`${label}: the clicked pane did not become active`))
    await page.waitForFunction(() => document.querySelector('[data-testid="artifact-side-pane"]')?.getAttribute('data-content') === 'artifact', null, { timeout: 5000 }).catch(() => fail(`${label}: the column did not follow the clicked pane to its artifact`))
    if ((await sideContent()) !== 'artifact') fail(`${label}: the column shows ${JSON.stringify(await sideContent())} for the OpenCode pane, expected "artifact"`)
    else log(`${label}: a slow press on an inactive pane's toggle activates the pane, opens the toggle, and the column follows after the click`)
    // Keyboard focus (no press around it) activates at once: slot 2's session owns nothing and
    // has no widgets, so its column is simply not there.
    await page.evaluate(() => document.querySelector('[data-pane-slot="2"] button')?.focus())
    await page.waitForFunction(() => document.querySelector('[data-pane-slot][data-active="true"]')?.getAttribute('data-pane-slot') === '2', null, { timeout: 5000 }).catch(() => fail(`${label}: keyboard focus did not activate the pane`))
    await sidePane.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: the column stayed for a session with nothing to show`))
    log(`${label}: keyboard focus activates at once, and a session with nothing to show has no column`)
    // The reflow case: slot 2 has no column, slot 0 does. A slow press on slot 0's toggle opens
    // the column as the pane activates, which narrows every grid column. Held until the click
    // lands, the grid stays put for the press and the toggle opens; the column then opens.
    const gridBefore = await slotWidth(0)
    const toggle0 = slot(0).locator('[data-testid="context-xray-toggle"]')
    await toggle0.waitFor({ state: 'visible', timeout: 10000 })
    const box0 = await toggle0.boundingBox()
    await page.mouse.move(box0.x + box0.width / 2, box0.y + box0.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(400)
    if ((await toggle0.getAttribute('aria-expanded')) !== 'false') fail(`${label}: slot 0's toggle reacted before the pointer was released`)
    const gridHeld = await slotWidth(0)
    if (Math.abs(gridHeld - gridBefore) >= 2) fail(`${label}: the grid reflowed mid-press (${Math.round(gridBefore)} -> ${Math.round(gridHeld)}px)`)
    if (await sidePane.count()) fail(`${label}: the column opened mid-press, which would move the grid under the pointer`)
    await page.mouse.up()
    await slot(0).locator('[data-testid="context-xray-drawer"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the click was lost when the column opened under the pointer (slot 0's toggle did not open)`))
    await page.waitForFunction(() => document.querySelector('[data-testid="artifact-side-pane"]')?.getAttribute('data-content') === 'widgets', null, { timeout: 5000 }).catch(() => fail(`${label}: the column did not come back for the agy pane after the click`))
    if ((await sideContent()) !== 'widgets') fail(`${label}: the column did not come back for the agy pane, shows ${JSON.stringify(await sideContent())}`)
    await page.waitForFunction((before) => (document.querySelector('[data-pane-slot="0"]')?.getBoundingClientRect().width ?? 0) < before - 100, gridBefore, { timeout: 5000 }).catch(() => {})
    const gridAfter = await slotWidth(0)
    if (!(gridAfter < gridBefore - 100)) fail(`${label}: the grid did not narrow when the column opened (${Math.round(gridBefore)} -> ${Math.round(gridAfter)})`)
    else log(`${label}: a slow press that opens the column still lands, with no mid-press reflow (slot width ${Math.round(gridBefore)} -> ${Math.round(gridAfter)}px)`)
    // A published artifact opened by hand from the rail while the follow is on: X closes the
    // column and turns the follow off rather than refilling it with the session's own content.
    const railRow = page.locator('#inbox-rail-panel-inbox [data-testid="inbox-published-artifact-row"]', { hasText: 'Order confirmation screen' }).first()
    await railRow.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail(`${label}: the rail has no published artifact row to open by hand`))
    if (await railRow.count()) {
      await railRow.click()
      await page.waitForFunction(() => {
        const p = document.querySelector('[data-testid="artifact-side-pane"]')
        return p?.getAttribute('data-content') === 'artifact' && (p.querySelector('[data-testid="artifact-pane-title"]')?.textContent || '').includes('Order confirmation screen')
      }, null, { timeout: 8000 }).catch(() => fail(`${label}: clicking the rail's published row did not open its artifact in the side pane`))
      const openedTitle = await sidePane.locator('[data-testid="artifact-pane-title"]').innerText().catch(() => '')
      if ((await page.locator(PIN).getAttribute('aria-pressed')) !== 'true') fail(`${label}: the follow pin dropped while an artifact was open by hand`)
      await page.locator('[data-testid="artifact-pane-close"]').click()
      await sidePane.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: X on a hand-opened artifact refilled the column (the follow stayed on)`))
      const storedAfterClose = await page.evaluate((k) => window.localStorage.getItem(k), PIN_KEY)
      if (storedAfterClose !== '0') fail(`${label}: X on a hand-opened artifact stored ${JSON.stringify(storedAfterClose)}, expected "0"`)
      else log(`${label}: X on a hand-opened artifact (${openedTitle.trim()}) closes the column and turns the follow off`)
    }
  } catch (e) {
    fail(`${label}: ${String(e.message).split('\n')[0]}`)
  } finally {
    for (const e of errors) fail(`${label}: ${e}`)
    await ctx.close()
  }
}
await fetch(`${BASE}/__fixture/reset`).catch(() => {})
await browser.close()

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('session widgets e2e: all gates green')