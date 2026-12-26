/**
 * Raw `amaryl-widget` JSON never clutters a chat transcript, and the Right Rail's
 * Stage tab follows the focused pane on its own.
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
 *      language, no `"kind"`/`"prompt"` keys outside code, the prose above and
 *      below the blocks intact, and the rejected block stays an ordinary code
 *      block, exactly as written (SPEC.md: "On rejection, nothing breaks");
 *   2. the Right Rail Stage (Inbox | Stage | Feed) shows the focused session's
 *      newest published artifact, or else its latest widget turn:
 *        - the agy session owns no artifact, so the Stage shows its widget turn
 *          (`data-content="widgets"`) with both widgets;
 *        - the OpenCode session owns the gallery's newest ready artifact
 *          ("Pricing spec"), so the Stage shows that artifact
 *          (`data-content="artifact"`) and offers the quick switcher;
 *      while the rail is open on a desktop the focused transcript replaces its
 *      widgets with a one-line chip (kind icon, title, count, "Open in Stage"),
 *      and clicking the chip selects that message on the Stage; while the rail
 *      is closed, or on a phone, the widgets stay inline;
 *   3. on an ultrawide the Stage's compact header expands the rail 460px <-> 720px
 *      with one click and restores it; a live dot marks the Stage tab while the
 *      focused session has content;
 *   4. across a four-pane grid the Stage follows the focused pane: a slow press
 *      on another pane's header toggle holds the Stage still until the click
 *      lands, keyboard focus follows at once, and an empty Stage offers quick
 *      jumps to the other open panes that have widgets or an owned artifact;
 *   5. a pick in a Stage choices widget goes to the displayed session and its
 *      real OpenCode session id (never to an agy prompt), and the manual
 *      Artifact pane (opened by hand from the Inbox) still opens and closes
 *      cleanly with no auto-follow pin or automatic refill;
 *   6. zero horizontal overflow, and review PNGs in SHOTS_DIR:
 *      session-widgets-<pane>-<width>x<height>.png (default transcript/Stage),
 *      session-widgets-<pane>-<width>x<height>-stage.png (laptop/phone rail),
 *      session-widgets-stage-follow-3440x1440.png, and
 *      session-widgets-manual-artifact-3440x1440.png.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { RAW_FENCE_CHOICES, RAW_FENCE_KPI, RAW_FENCE_SESSION } from './widgetFixtures.mjs'
import { openSeededSessions, seedSlots, slotsDoc } from './seedLayout.mjs'
import { assertRailTabs } from './railTabs.mjs'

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

// `stageKind`: what the Stage resolves to by default for that session — its
// newest ready owned artifact ("Pricing spec" from the seeded gallery), or its
// latest widget turn. The fixture prefixes the raw-fence turn ids per session.
const PANES = [
  {
    name: 'agy',
    target: 'lumen-park:agy',
    url: 'agy-acp://lumen-park%3Aagy',
    kind: 'agy',
    paneTestid: 'agy-native-pane',
    stageKind: 'widgets',
    messageId: 'agy-raw-fence-m1',
  },
  {
    name: 'opencode',
    target: 'lumen-park:oc',
    url: `/session/${RAW_FENCE_SESSION}`,
    kind: 'opencode',
    paneTestid: 'opencode-native-pane',
    stageKind: 'artifact',
    stageTitle: 'Pricing spec',
    messageId: 'oc-raw-fence-m1',
  },
]

const RAIL = '[data-testid="inbox-rail"]'
const STAGE = '[data-testid="stage-panel"]'
const SIDE_PANE = '[data-testid="artifact-side-pane"]'
const FOLLOW_TOGGLE = '[data-testid="session-follow-toggle"]'
const PIN = '[data-testid="artifact-pane-follow"]'
const CHIP = '[data-testid="session-widget-chip"]'
const TEXT = 'Here is the cut-over decision and its pulse.'
const CHIP_TITLE = RAW_FENCE_CHOICES.title
const KPI_TITLE = RAW_FENCE_KPI.title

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
      const clone = pane.cloneNode(true)
      clone.querySelectorAll('pre').forEach((el) => el.remove())
      const plain = clone.textContent || ''
      const codes = [...pane.querySelectorAll('pre code')].map((c) => (c.textContent || '').trim())
      const chip = pane.querySelector('[data-testid="session-widget-chip"]')
      return {
        hasFenceLang: plain.includes('amaryl-widget'),
        rawLeak: /"(kind|prompt|options|items|unit)"\s*:/.test(plain),
        proseAbove: plain.includes('Here is the cut-over decision and its pulse.'),
        proseBelow: plain.includes('Tell me if you want a different cut-over date.'),
        inlineWidgets: pane.querySelectorAll('[data-testid="session-inline-widgets"] [data-testid="widget-list"]').length,
        inlineChoices: pane.querySelectorAll('[data-testid="session-inline-widgets"] [data-testid="widget-choices"]').length,
        inlineKpi: pane.querySelectorAll('[data-testid="session-inline-widgets"] [data-testid="widget-kpi-strip"]').length,
        chipCount: pane.querySelectorAll('[data-testid="session-widget-chip"]').length,
        chipMessageId: chip?.getAttribute('data-message-id') ?? null,
        chipWidgetCount: chip?.getAttribute('data-widget-count') ?? null,
        chipText: (chip?.textContent || '').trim(),
        // Exactly one code block: the rejected one, verbatim.
        codes,
        rejectedKept: codes.some((c) => c.includes('"extra":true') && c.includes('This one has a field no kind declares')),
      }
    },
    { paneSelector },
  )

const waitForTurn = (page, selector) =>
  page.waitForFunction(
    ({ selector, text }) => {
      const pane = [...document.querySelectorAll(selector)].find((el) => el.getClientRects().length > 0)
      return (pane?.textContent || '').includes(text)
    },
    { selector, text: TEXT },
    { timeout: 15000 },
  )

/** The transcript shows the validated widgets inline (the rail is closed, or a phone). */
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

/** The transcript collapses the validated widgets to their one-line chip. */
const waitForChip = (page, selector, messageId) =>
  page.waitForFunction(
    ({ selector, messageId }) => {
      const pane = [...document.querySelectorAll(selector)].find((el) => el.getClientRects().length > 0)
      const chip = pane?.querySelector('[data-testid="session-widget-chip"]')
      return Boolean(chip && chip.getAttribute('data-message-id') === messageId)
    },
    { selector, messageId },
    { timeout: 10000 },
  )

/** What the Stage panel is showing right now. */
const stageFacts = (page) =>
  page.evaluate(() => {
    const panel = document.querySelector('[data-testid="stage-panel"]')
    if (!panel) return null
    const widgets = panel.querySelector('[data-testid="stage-widgets"]')
    const artifact = panel.querySelector('[data-testid="stage-artifact"]')
    return {
      content: panel.getAttribute('data-content'),
      pane: (panel.querySelector('[data-testid="stage-pane"]')?.textContent || '').trim(),
      session: (panel.querySelector('[data-testid="stage-session"]')?.textContent || '').trim(),
      messageId: widgets?.getAttribute('data-message-id') ?? null,
      artifactTitle: artifact?.getAttribute('aria-label') ?? null,
      hasWidgets: Boolean(widgets),
      hasArtifact: Boolean(artifact),
      hasEmpty: Boolean(panel.querySelector('[data-testid="stage-empty"]')),
      hasSwitcher: Boolean(panel.querySelector('[data-testid="stage-switcher"]')),
      hasOpenArtifact: Boolean(panel.querySelector('[data-testid="stage-open-artifact"]')),
      choices: panel.querySelectorAll('[data-testid="stage-widgets"] [data-testid="widget-choices"]').length,
      kpi: panel.querySelectorAll('[data-testid="stage-widgets"] [data-testid="widget-kpi-strip"]').length,
      text: panel.textContent || '',
    }
  })

const waitForStage = (page, kind, messageId = null) =>
  page.waitForFunction(
    ({ kind, messageId }) => {
      const panel = document.querySelector('[data-testid="stage-panel"]')
      if (!panel || panel.getAttribute('data-content') !== kind) return false
      if (kind === 'widgets') {
        const widgets = panel.querySelector('[data-testid="stage-widgets"]')
        return Boolean(widgets) && (!messageId || widgets.getAttribute('data-message-id') === messageId)
      }
      if (kind === 'artifact') return Boolean(panel.querySelector('[data-testid="stage-artifact"]'))
      if (kind === 'empty') return Boolean(panel.querySelector('[data-testid="stage-empty"]'))
      return true
    },
    { kind, messageId },
    { timeout: 10000 },
  )

const assertNoAutoFollowChrome = async (page, label) => {
  if (await page.locator(FOLLOW_TOGGLE).count()) fail(`${label}: the old toolbar follow toggle is still rendered`)
  if (await page.locator(PIN).count()) fail(`${label}: the old auto-follow pin is still rendered`)
  if (await page.locator(SIDE_PANE).count()) fail(`${label}: an auto-follow Artifact side pane appeared without being opened by hand`)
}

const checkTranscriptBasics = (facts, label) => {
  if (!facts) {
    fail(`${label}: the transcript pane did not render`)
    return
  }
  if (facts.hasFenceLang || facts.rawLeak) fail(`${label}: raw widget fence or JSON reached the transcript`)
  if (!facts.proseAbove || !facts.proseBelow) fail(`${label}: the prose around the blocks did not survive`)
  if (!facts.rejectedKept || facts.codes.length !== 1) {
    fail(`${label}: the rejected block should stay as the one ordinary code block, got ${JSON.stringify(facts.codes)}`)
  }
}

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

const expectStageFor = async (page, label, pane) => {
  if (pane.stageKind === 'widgets') {
    await waitForStage(page, 'widgets', pane.messageId).catch(() => fail(`${label}: Stage did not show the widget turn ${pane.messageId}`))
    const sf = await stageFacts(page)
    if (!sf) {
      fail(`${label}: Stage panel missing`)
      return
    }
    if (sf.content !== 'widgets' || sf.messageId !== pane.messageId) fail(`${label}: Stage shows ${JSON.stringify(sf.content)}/${JSON.stringify(sf.messageId)}, expected widgets/${pane.messageId}`)
    if (sf.choices !== 1 || sf.kpi !== 1) fail(`${label}: Stage widget turn has choices=${sf.choices} kpi=${sf.kpi}`)
    if (!sf.text.includes(CHIP_TITLE) || !sf.text.includes(KPI_TITLE)) fail(`${label}: Stage widget turn is missing its widget titles`)
    if (sf.hasArtifact || sf.hasOpenArtifact) fail(`${label}: Stage offers artifact chrome while showing widgets`)
    if (sf.hasSwitcher) fail(`${label}: Stage switcher appeared with only one option`)
  } else {
    await waitForStage(page, 'artifact').catch(() => fail(`${label}: Stage did not show the owned artifact`))
    const sf = await stageFacts(page)
    if (!sf) {
      fail(`${label}: Stage panel missing`)
      return
    }
    if (sf.content !== 'artifact' || sf.artifactTitle !== pane.stageTitle) {
      fail(`${label}: Stage shows ${JSON.stringify(sf.content)}/${JSON.stringify(sf.artifactTitle)}, expected artifact/${JSON.stringify(pane.stageTitle)}`)
    }
    if (!sf.hasOpenArtifact) fail(`${label}: Stage artifact has no full-viewer jump`)
    if (!sf.hasSwitcher) fail(`${label}: Stage hides the switcher though the session has an artifact and a widget turn`)
    if (sf.hasWidgets) fail(`${label}: Stage drew widgets beside the artifact`)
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
      await assertNoAutoFollowChrome(page, label)

      if (vp.tier === 'ultra') {
        const rail = page.locator(RAIL)
        await rail.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the rail is not docked open on an ultrawide`))
        await assertRailTabs(rail, label, fail, log)
        await page
          .locator('[data-testid="inbox-rail-stage-live"]')
          .waitFor({ state: 'visible', timeout: 10000 })
          .catch(() => fail(`${label}: the Stage tab has no live dot while the session has content`))

        // The rail is open on a desktop: the focused transcript collapses the widgets
        // to its one-line chip, and the rejected block stays as written.
        const facts = await transcriptFacts(page, selector)
        checkTranscriptBasics(facts, label)
        if (facts) {
          if (facts.chipCount !== 1) fail(`${label}: expected one widget chip in the transcript, got ${facts.chipCount}`)
          else {
            if (facts.chipMessageId !== pane.messageId) fail(`${label}: chip names message ${JSON.stringify(facts.chipMessageId)}, expected ${pane.messageId}`)
            if (facts.chipWidgetCount !== '2') fail(`${label}: chip reports ${JSON.stringify(facts.chipWidgetCount)} widgets, expected 2`)
            if (!facts.chipText.includes(CHIP_TITLE) || !facts.chipText.includes('+1') || !facts.chipText.includes('Open in Stage')) {
              fail(`${label}: chip text is missing title/count/action (${JSON.stringify(facts.chipText)})`)
            }
          }
          if (facts.inlineWidgets !== 0 || facts.inlineChoices !== 0 || facts.inlineKpi !== 0) {
            fail(`${label}: widgets rendered inline while the rail Stage holds them`)
          }
        }

        await rail.locator('[data-testid="inbox-rail-tab-stage"]').click()
        await expectStageFor(page, label, pane)
        const sf = await stageFacts(page)
        if (sf) {
          if (sf.pane !== 'Slot 1') fail(`${label}: Stage pane label is ${JSON.stringify(sf.pane)}, expected Slot 1`)
          if (!sf.session) fail(`${label}: Stage header has no session label`)
        }
        if (SHOTS) {
          await settle(page)
          await page.screenshot({ path: path.join(SHOTS, `session-widgets-${pane.name}-${vp.tag}.png`) })
        }

        if (pane.stageKind === 'artifact') {
          // Quick switcher: artifact first, then the widget turn; picking either updates
          // the Stage, and clicking the transcript chip brings the widget turn back.
          await page.locator('[data-testid="stage-switcher"]').click()
          await page.locator('[data-testid="stage-switch-widget"]').first().waitFor({ state: 'visible', timeout: 5000 })
          await page.locator(`[data-testid="stage-switch-widget"][data-message-id="${pane.messageId}"]`).click()
          await waitForStage(page, 'widgets', pane.messageId).catch(() => fail(`${label}: the Stage switcher did not switch to the widget turn`))
          await page.locator('[data-testid="stage-switch-widget"]').first().waitFor({ state: 'hidden', timeout: 5000 })
          await page.locator('[data-testid="stage-switcher"]').click()
          await page.locator('[data-testid="stage-switch-artifact"]').first().waitFor({ state: 'visible', timeout: 5000 })
          await page.locator('[data-testid="stage-switch-artifact"]').first().click()
          await waitForStage(page, 'artifact').catch(() => fail(`${label}: the Stage switcher did not switch back to the artifact`))
          await page.locator(`${selector} [data-testid="session-widget-chip"]`).click()
          await waitForStage(page, 'widgets', pane.messageId).catch(() => fail(`${label}: clicking the transcript chip did not put its widget turn on the Stage`))
        }

        // One-click expand 460px <-> 720px from the Stage header.
        const railWidth = () => page.locator(RAIL).evaluate((el) => el.getBoundingClientRect().width)
        const before = await railWidth()
        const expand = page.locator('[data-testid="stage-expand"]')
        if ((await expand.count()) !== 1) fail(`${label}: the Stage header has no expand toggle on an ultrawide`)
        else {
          await expand.click()
          await page.waitForFunction((w) => (document.querySelector('[data-testid="inbox-rail"]')?.getBoundingClientRect().width ?? 0) > w + 100, before, { timeout: 5000 }).catch(() => fail(`${label}: the Stage expand did not widen the rail`))
          const expanded = await railWidth()
          if (Math.abs(expanded - 720) > 3) fail(`${label}: expanded rail is ${Math.round(expanded)}px, expected ~720px`)
          if ((await expand.getAttribute('aria-pressed')) !== 'true') fail(`${label}: the Stage expand does not report aria-pressed=true`)
          await expand.click()
          await page.waitForFunction((w) => (document.querySelector('[data-testid="inbox-rail"]')?.getBoundingClientRect().width ?? 0) <= w + 3, before, { timeout: 5000 }).catch(() => fail(`${label}: the Stage expand did not restore the rail width`))
          const restored = await railWidth()
          if (Math.abs(restored - before) > 3) fail(`${label}: restored rail is ${Math.round(restored)}px, expected ~${Math.round(before)}px`)
          else log(`${label}: Stage expand widens the rail 460px <-> 720px and restores it`)
        }
      } else if (vp.tier === 'laptop') {
        if (await page.locator(RAIL).count()) fail(`${label}: the rail is open on an untouched laptop`)
        const facts = await transcriptFacts(page, selector)
        checkTranscriptBasics(facts, label)
        if (facts) {
          if (facts.chipCount !== 0) fail(`${label}: the transcript showed a chip while the rail is closed`)
          if (facts.inlineChoices !== 1 || facts.inlineKpi !== 1) {
            fail(`${label}: expected the choices and kpi_strip widgets inline, got choices=${facts.inlineChoices} kpi=${facts.inlineKpi}`)
          }
        }
        if (SHOTS) {
          await settle(page)
          await page.screenshot({ path: path.join(SHOTS, `session-widgets-${pane.name}-${vp.tag}.png`) })
        }

        // Open the overlay rail: the focused transcript now shows its chip, and the
        // Stage tab shows the focused session's content.
        await page.keyboard.press('Control+i')
        const rail = page.locator(RAIL)
        await rail.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: Ctrl+I did not open the overlay rail`))
        await assertRailTabs(rail, label, fail, log)
        await waitForChip(page, selector, pane.messageId).catch(() => fail(`${label}: opening the rail did not collapse the widgets to a chip`))
        const facts2 = await transcriptFacts(page, selector)
        if (facts2 && (facts2.chipCount !== 1 || facts2.inlineChoices !== 0 || facts2.inlineKpi !== 0)) {
          fail(`${label}: opening the rail did not switch the transcript to its chip (chip=${facts2.chipCount}, inline=${facts2.inlineChoices}/${facts2.inlineKpi})`)
        }
        await rail.locator('[data-testid="inbox-rail-tab-stage"]').click()
        await expectStageFor(page, label, pane)
        if (await page.locator('[data-testid="stage-expand"]').count()) {
          fail(`${label}: the Stage offers an expand toggle inside the overlay rail`)
        }
        if (SHOTS) {
          await settle(page)
          await page.screenshot({ path: path.join(SHOTS, `session-widgets-${pane.name}-${vp.tag}-stage.png`) })
        }
        // Closing the overlay returns the transcript to inline widgets.
        await page.keyboard.press('Escape')
        await rail.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: Escape did not close the overlay rail`))
        await waitForInlineWidgets(page, selector).catch(() => fail(`${label}: closing the rail did not restore inline widgets`))
        const facts3 = await transcriptFacts(page, selector)
        if (facts3 && (facts3.chipCount !== 0 || facts3.inlineChoices !== 1 || facts3.inlineKpi !== 1)) {
          fail(`${label}: closing the rail left chip=${facts3.chipCount}, inline=${facts3.inlineChoices}/${facts3.inlineKpi}`)
        }
      } else {
        if (await page.locator(RAIL).count()) fail(`${label}: the rail is open on an untouched phone`)
        const facts = await transcriptFacts(page, selector)
        checkTranscriptBasics(facts, label)
        if (facts) {
          if (facts.chipCount !== 0) fail(`${label}: a phone showed the desktop chip`)
          if (facts.inlineChoices !== 1 || facts.inlineKpi !== 1) {
            fail(`${label}: expected the choices and kpi_strip widgets inline, got choices=${facts.inlineChoices} kpi=${facts.inlineKpi}`)
          }
        }
        if (SHOTS) {
          await settle(page)
          await page.screenshot({ path: path.join(SHOTS, `session-widgets-${pane.name}-${vp.tag}.png`) })
        }

        // Even with the rail open on a phone, the transcript keeps the widgets inline.
        await page.keyboard.press('Control+i')
        const rail = page.locator(RAIL)
        await rail.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: Ctrl+I did not open the phone rail`))
        await assertRailTabs(rail, label, fail, log)
        await rail.locator('[data-testid="inbox-rail-tab-stage"]').click()
        await expectStageFor(page, label, pane)
        const facts2 = await transcriptFacts(page, selector)
        if (facts2 && (facts2.chipCount !== 0 || facts2.inlineChoices !== 1 || facts2.inlineKpi !== 1)) {
          fail(`${label}: a phone dropped inline widgets with the rail open (chip=${facts2.chipCount}, inline=${facts2.inlineChoices}/${facts2.inlineKpi})`)
        }
        if (SHOTS) {
          await settle(page)
          await page.screenshot({ path: path.join(SHOTS, `session-widgets-${pane.name}-${vp.tag}-stage.png`) })
        }
      }

      const of = await overflow(page)
      if (of) fail(`${label}: horizontal overflow (${of})`)
      await waitForTurn(page, selector).catch(() => fail(`${label}: transcript turn missing before final capture`))
    } catch (e) {
      fail(`${label}: ${String(e.message).split('\n').slice(0, 20).map((s) => s.trim()).filter(Boolean).join(' | ')}`)
    } finally {
      for (const e of errors) fail(`${label}: ${e}`)
      await ctx.close()
    }
  }
}

// ---- Stage follows the focused pane across a four-pane grid, with click-landing protection ----
{
  const vp = VIEWPORTS[0]
  const label = `${vp.tag}/stage-follow`
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  try {
    await fetch(`${BASE}/__fixture/reset`)
    const ins = await fetch(`${BASE}/__fixture/session-insights?widgets=1&xray=1`)
    if (!ins.ok) fail(`${label}: the fixture refused the widgets/xray decoration`)
    const AGY = (repo) => ({ targetName: `${repo}:agy`, url: `agy-acp://${repo}%3Aagy`, kind: 'agy' })
    const OC = (repo) => ({ targetName: `${repo}:oc`, url: `/session/ses_${repo.replace(/-/g, '_')}`, kind: 'opencode' })
    const quad = slotsDoc({ visible: 4, preset: 'row', slots: [AGY('lumen-park'), OC('lumen-park'), AGY('quill-ferry'), AGY('orchid-bay')] })
    await openSeededSessions(page, `${BASE}/#/s`, quad)
    const slot = (i) => page.locator(`[data-pane-slot="${i}"]`)
    const activeSlot = () =>
      page.evaluate(() => {
        const el = document.querySelector('[data-pane-slot][data-active="true"]')
        return el ? Number(el.getAttribute('data-pane-slot')) : null
      })
    const waitActive = (n) =>
      page.waitForFunction((n) => document.querySelector('[data-pane-slot][data-active="true"]')?.getAttribute('data-pane-slot') === String(n), n, { timeout: 5000 })
    const waitSlotTurn = (i) =>
      page.waitForFunction(
        ({ i, text }) => (document.querySelector(`[data-pane-slot="${i}"]`)?.textContent || '').includes(text),
        { i, text: TEXT },
        { timeout: 15000 },
      )
    await waitSlotTurn(0)
    await waitSlotTurn(1)
    await waitActive(0).catch(() => fail(`${label}: slot 0 is not focused on open`))
    await assertNoAutoFollowChrome(page, label)

    const rail = page.locator(RAIL)
    await rail.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: the rail is not docked open on an ultrawide`))
    await assertRailTabs(rail, label, fail, log)
    await rail.locator('[data-testid="inbox-rail-tab-stage"]').click()
    await waitForStage(page, 'widgets', 'agy-raw-fence-m1').catch(() => fail(`${label}: the Stage did not show the focused agy pane's widgets`))
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, 'session-widgets-stage-follow-3440x1440.png') })
    }

    // A slow press on slot 1's header toggle: the pane activates on pointerdown, but the
    // Stage stays held until the click lands, then follows to slot 1's artifact.
    const toggle1 = slot(1).locator('[data-testid="context-xray-toggle"]')
    await toggle1.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail(`${label}: slot 1 has no header toggle`))
    const box1 = await toggle1.boundingBox().catch(() => null)
    if (!box1) fail(`${label}: slot 1's header toggle has no box`)
    else {
      await page.mouse.move(box1.x + box1.width / 2, box1.y + box1.height / 2)
      await page.mouse.down()
      await page.waitForTimeout(400)
      if ((await toggle1.getAttribute('aria-expanded')) !== 'false') fail(`${label}: slot 1's toggle reacted before the pointer was released`)
      const held = await stageFacts(page)
      if (!held || held.content !== 'widgets' || held.messageId !== 'agy-raw-fence-m1') {
        fail(`${label}: the Stage changed mid-press (${JSON.stringify(held && { content: held.content, messageId: held.messageId })})`)
      }
      await page.mouse.up()
    }
    await slot(1).locator('[data-testid="context-xray-drawer"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the click that focused slot 1 was lost`))
    await waitActive(1).catch(() => fail(`${label}: slot 1 did not become the focused pane`))
    await waitForStage(page, 'artifact').catch(() => fail(`${label}: the Stage did not follow slot 1 to its artifact`))
    const art = await stageFacts(page)
    if (!art || art.content !== 'artifact' || art.artifactTitle !== 'Pricing spec') {
      fail(`${label}: after the slow press the Stage shows ${JSON.stringify(art && { content: art.content, title: art.artifactTitle })}, expected the Pricing spec artifact`)
    } else {
      log(`${label}: a slow press on slot 1's toggle lands and the Stage follows it to the artifact`)
    }
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, 'session-widgets-stage-opencode-3440x1440.png') })
    }

    // Keyboard focus activates at once: slot 2 owns nothing and has no widgets, so the
    // Stage empties, the live dot goes away, and it offers jumps to the panes that do.
    await page.evaluate(() => document.querySelector('[data-pane-slot="2"] button')?.focus())
    await waitActive(2).catch(() => fail(`${label}: keyboard focus did not activate slot 2`))
    await waitForStage(page, 'empty').catch(() => fail(`${label}: the Stage did not empty for a session with nothing to show`))
    if (await page.locator('[data-testid="inbox-rail-stage-live"]').count()) {
      fail(`${label}: the Stage live dot stayed while the focused session has nothing`)
    }
    const jumps = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="stage-jump"]')].map((el) => ({
        slot: Number(el.getAttribute('data-slot')),
        kind: el.getAttribute('data-kind'),
        label: (el.textContent || '').trim(),
      })),
    )
    if (jumps.length !== 2) fail(`${label}: expected 2 Stage jumps to the panes with content, got ${JSON.stringify(jumps)}`)
    else {
      const bySlot = Object.fromEntries(jumps.map((j) => [j.slot, j]))
      if (bySlot[0]?.kind !== 'widgets') fail(`${label}: the jump for slot 0 should be widgets, got ${JSON.stringify(bySlot[0])}`)
      if (bySlot[1]?.kind !== 'artifact') fail(`${label}: the jump for slot 1 should be artifact, got ${JSON.stringify(bySlot[1])}`)
      if (!bySlot[0]?.label || !bySlot[1]?.label) fail(`${label}: a Stage jump has no label`)
    }

    // Clicking the jump focuses that pane and brings its content onto the Stage.
    await page.locator('[data-testid="stage-jump"][data-slot="0"]').click()
    await waitActive(0).catch(() => fail(`${label}: the Stage jump did not focus slot 0`))
    await waitForStage(page, 'widgets', 'agy-raw-fence-m1').catch(() => fail(`${label}: the Stage jump did not bring slot 0's widgets back`))
    await page
      .locator('[data-testid="inbox-rail-stage-live"]')
      .waitFor({ state: 'visible', timeout: 5000 })
      .catch(() => fail(`${label}: the Stage live dot did not return with content`))
    log(`${label}: keyboard focus follows at once, the empty Stage jumps to open panes, and the live dot tracks content`)

    // Focus slot 1 again, switch the rail to Inbox, then click the transcript chip: it
    // selects that message on the Stage and brings the Stage tab up.
    await slot(1).locator('[data-testid="opencode-native-pane"]').click({ position: { x: 120, y: 180 } })
    await waitActive(1).catch(() => fail(`${label}: clicking slot 1's header did not focus it`))
    await waitForStage(page, 'artifact').catch(() => fail(`${label}: slot 1's artifact did not return to the Stage`))
    await waitForChip(page, `[data-pane-slot="1"] [data-testid="opencode-native-pane"]`, 'oc-raw-fence-m1').catch(() =>
      fail(`${label}: slot 1's transcript did not show its widget chip`),
    )
    // Close the X-Ray drawer the slow-press gate opened; it overlays the transcript's right side.
    await slot(1).locator('[data-testid="context-xray-close"]').click()
    await slot(1)
      .locator('[data-testid="context-xray-drawer"]')
      .waitFor({ state: 'hidden', timeout: 5000 })
      .catch(() => fail(`${label}: slot 1's X-Ray drawer did not close`))
    await rail.locator('[data-testid="inbox-rail-tab-inbox"]').click()
    await rail.locator('#inbox-rail-panel-inbox').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the Inbox tab did not show`))
    await slot(1).locator('[data-testid="session-widget-chip"]').click()
    await page
      .waitForFunction(() => document.querySelector('[data-testid="inbox-rail-tab-stage"]')?.getAttribute('aria-selected') === 'true', null, { timeout: 5000 })
      .catch(() => fail(`${label}: clicking the chip did not select the Stage tab`))
    await waitForStage(page, 'widgets', 'oc-raw-fence-m1').catch(() => fail(`${label}: clicking the chip did not put its OpenCode widget turn on the Stage`))
    log(`${label}: clicking a transcript chip selects that message and brings up the Stage tab`)

    // A pick in the Stage choices widget goes to the displayed OpenCode session id, never
    // to an agy prompt.
    const promptCalls = []
    const agyPrompts = []
    await ctx.route('**/api/auth/challenge', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
      }),
    )
    await ctx.route('**/api/opencode/sessions/ses_lumen_park/prompt', (route) => {
      promptCalls.push({ url: route.request().url(), body: JSON.parse(route.request().postData() || '{}') })
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) })
    })
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/agy\/sessions\/.+\/prompt/.test(req.url())) agyPrompts.push(req.url())
    })
    const stageChoices = page.locator('[data-testid="stage-widgets"] [data-testid="widget-choices"]')
    await stageChoices.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${label}: the Stage widget turn has no choices widget`))
    const pick = stageChoices.locator('[data-testid="widget-choice-option"]').filter({ hasText: 'Wait for primary' }).first()
    if (!(await pick.count())) fail(`${label}: the Stage choices widget has no "Wait for primary" option`)
    else {
      await pick.click()
      await stageChoices
        .locator('[data-testid="widget-choice-answered"]')
        .waitFor({ state: 'visible', timeout: 5000 })
        .catch(() => fail(`${label}: the Stage pick did not show the answered state`))
      await settle(page)
      if (promptCalls.length !== 1) fail(`${label}: a Stage pick sent ${promptCalls.length} OpenCode prompt(s), expected one`)
      else if (promptCalls[0].body.text !== 'Wait for primary') fail(`${label}: the Stage prompt text was ${JSON.stringify(promptCalls[0].body.text)}`)
      else if (!promptCalls[0].url.includes('/api/opencode/sessions/ses_lumen_park/prompt')) fail(`${label}: the Stage prompt went to ${promptCalls[0].url}`)
      else log(`${label}: a Stage pick routes to the displayed OpenCode session id`)
      if (agyPrompts.length !== 0) fail(`${label}: a Stage OpenCode pick fell through to ${agyPrompts.length} agy prompt(s)`)
    }

    // The manual Artifact pane still opens by hand from the Inbox and closes cleanly, with
    // no auto-follow pin and no automatic refill.
    await rail.locator('[data-testid="inbox-rail-tab-inbox"]').click()
    const inboxPanel = rail.locator('#inbox-rail-panel-inbox')
    await inboxPanel.waitFor({ state: 'visible', timeout: 5000 })
    const row = inboxPanel.locator('[data-testid="inbox-published-artifact-row"]', { hasText: 'Order confirmation screen' }).first()
    await row.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail(`${label}: the rail has no published artifact row to open by hand`))
    if (await row.count()) {
      await row.click()
      const sidePane = page.locator(SIDE_PANE)
      await sidePane.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: clicking the rail row did not open the manual Artifact pane`))
      if (await sidePane.count()) {
        if ((await sidePane.getAttribute('data-content')) !== 'artifact') fail(`${label}: the manual Artifact pane does not read data-content="artifact"`)
        if ((await sidePane.getAttribute('data-follow')) !== null) fail(`${label}: the manual Artifact pane still carries data-follow`)
        if (await page.locator(PIN).count()) fail(`${label}: the manual Artifact pane still carries the follow pin`)
        if (await page.locator(FOLLOW_TOGGLE).count()) fail(`${label}: the toolbar still carries the follow toggle beside the manual pane`)
        const title = (await sidePane.locator('[data-testid="artifact-pane-title"]').innerText().catch(() => '')).trim()
        if (!title.includes('Order confirmation screen')) fail(`${label}: the manual Artifact pane shows ${JSON.stringify(title)}`)
        if ((await page.locator('.am-stage').getAttribute('data-artifact-pane')) !== 'true') fail(`${label}: the workspace does not mark the manual Artifact pane`)
        if (SHOTS) {
          await settle(page)
          await page.screenshot({ path: path.join(SHOTS, 'session-widgets-manual-artifact-3440x1440.png') })
        }
        await page.locator('[data-testid="artifact-pane-close"]').click()
        await sidePane.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${label}: X did not close the manual Artifact pane`))
        await page.waitForTimeout(500)
        if (await page.locator(SIDE_PANE).count()) fail(`${label}: the manual Artifact pane came back on its own after closing`)
        else log(`${label}: the manual Artifact pane opens by hand and stays closed, with no auto-follow`)
      }
    }

    const of = await overflow(page)
    if (of) fail(`${label}: horizontal overflow (${of})`)
  } catch (e) {
    fail(`${label}: ${String(e.message).split('\n').slice(0, 20).map((s) => s.trim()).filter(Boolean).join(' | ')}`)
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
