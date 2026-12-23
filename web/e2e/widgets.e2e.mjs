/**
 * Binding gate for session widgets in the inbox reading pane (widget protocol v1).
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs) with the
 * lead tail substituted per page through a route (widgetFixtures.mjs): made-up
 * repos, payloads and image hosts only, no real session, path or host.
 *
 *   node e2e/widgets.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. 1440x900: the reading pane renders every widget kind of one message,
 *      choices first: a pick (with a note) sends exactly one prompt to the
 *      owning session and never touches /api/answer; "Reply again" re-opens
 *      the choices without sending anything and without the first reply's
 *      note, and a second pick sends one follow-up (the first reply stays
 *      sent); a failed send restores the choices, keeps the typed note and
 *      shows the error;
 *   2. table: a column header sorts ascending, again descending, and the body
 *      scrolls inside its own container without widening the page;
 *   3. gallery: an item opens the lightbox and Escape closes it;
 *   4. diagram: renders a sanitized Mermaid SVG (or its inert source fallback);
 *   4b. kpi_strip: renders 1-6 headline metrics with typed units, tones,
 *      tabular-nums numeric values, a responsive 2-4 column grid and no gate
 *      controls, and an oversized strip falls back inertly;
 *   4c. chart: renders responsive offline SVG bars (multi-series, dashed
 *      reference line, null gaps, legend + hidden data table) and a line chart
 *      with null gaps and long multi-word labels, no overlap at 390x844, SVG
 *      width <= 560px, a card-halo reference label, and no gate controls;
 *      dedicated element PNGs widget-shots-chart-<type>-<vp>.png;
 *   4d. diff: unified diffs with markers, line numbers, calm add/del tones and
 *      literal line text (including an escaped <script> line), before/after
 *      panes side-by-side on desktop and stacked on phone, long lines that
 *      scroll inside the block only, collapsed long diffs behind a Show all
 *      disclosure, a 960px width cap and no gate controls; dedicated element
 *      PNGs widget-shots-diff-<state>-<vp>.png;
 *   4e. checklist: all five statuses render as a status icon plus a visible text
 *      status label (never colour alone), a counts summary line and accessible
 *      group label, long labels wrap inside a 760px width cap, the 30-item
 *      fixture renders every item, and there are no gate controls; dedicated
 *      element PNGs widget-shots-checklist-<state>-<vp>.png;
 *   5. hostile payloads (markup in cells, oversized tables, scriptable diagram
 *      source, non-https image sources, too-wide compare, oversized kpi_strip,
 *      malformed chart, malformed diff, malformed checklist) fall back to inert
 *      content: nothing is injected as markup or executed;
 *   6. zero horizontal overflow at 3440x1440, 1440x900 and 390x844, and the
 *      review PNGs widget-shots-<width>x<height>.png plus the dedicated chart,
 *      diff and checklist element PNGs.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { ALL_KINDS_TAIL, HOSTILE_TAIL } from './widgetFixtures.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const SESSION = ALL_KINDS_TAIL.session_id
const TAIL_PATH = `/api/opencode/sessions/${SESSION}/messages`
const PROMPT_PATH = `/api/opencode/sessions/${SESSION}/prompt`
const VIEWPORTS = [
  { name: '3440x1440', width: 3440, height: 1440 },
  { name: '1440x900', width: 1440, height: 900 },
  { name: '390x844', width: 390, height: 844 },
]

// A real PNG, so the gallery <img> decodes and the lightbox shows an image.
const PLACEHOLDER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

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

const overflowReport = (page) =>
  page.evaluate(() => {
    const root = document.documentElement
    if (root.scrollWidth > window.innerWidth + 1) return `document scrollWidth ${root.scrollWidth} > ${window.innerWidth}`
    const pane = document.querySelector('[data-testid="inbox-reading-pane"]')
    if (!pane) return 'no reading pane'
    const box = pane.getBoundingClientRect()
    if (box.right > window.innerWidth + 1 || box.left < -1) {
      return `reading pane [${box.left.toFixed(0)},${box.right.toFixed(0)}] outside ${window.innerWidth}`
    }
    return ''
  })

/** Axis label pairs whose rendered (rotated) boxes intersect. */
const axisOverlapReport = (chart) =>
  chart.locator('[data-testid="chart-axis-label"]').evaluateAll((labels) => {
    const boxes = labels.map((el) => ({ text: el.textContent || '', r: el.getBoundingClientRect() }))
    const issues = []
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i].r
        const b = boxes[j].r
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
        if (overlapX > 0.5 && overlapY > 0.5) {
          issues.push(`${boxes[i].text} overlaps ${boxes[j].text} (${overlapX.toFixed(1)}x${overlapY.toFixed(1)})`)
        }
      }
    }
    return issues.join('; ')
  })

const CHART_SVG_MAX_WIDTH = 560

/** The rendered SVG must stay at or below the desktop width cap. */
const chartSvgWidthReport = (chart) =>
  chart.locator('[data-testid="chart-svg"]').evaluateAll((svgs, max) => {
    if (svgs.length !== 1) return `expected 1 chart-svg, got ${svgs.length}`
    const width = svgs[0].getBoundingClientRect().width
    return width > max + 0.5 ? `svg is ${width.toFixed(1)}px wide (cap ${max}px)` : ''
  }, CHART_SVG_MAX_WIDTH)

/** The reference label must carry a card-colored halo so it reads over bars/lines. */
const chartReferenceHaloReport = (chart) =>
  chart.locator('[data-testid="chart-reference-label"]').evaluateAll((labels) => {
    if (labels.length !== 1) return `expected 1 chart-reference-label, got ${labels.length}`
    const label = labels[0]
    const attr = (name) => (label.getAttribute(name) || '').trim()
    const issues = []
    if (attr('paint-order') !== 'stroke') issues.push(`paint-order=${JSON.stringify(attr('paint-order'))}`)
    if (attr('stroke') !== 'var(--card)') issues.push(`stroke=${JSON.stringify(attr('stroke'))}`)
    if (Number(attr('stroke-width')) !== 3) issues.push(`stroke-width=${JSON.stringify(attr('stroke-width'))}`)
    if (attr('stroke-linejoin') !== 'round') issues.push(`stroke-linejoin=${JSON.stringify(attr('stroke-linejoin'))}`)
    return issues.join('; ')
  })

const browser = await chromium.launch()

/** One context per viewport with the inbox open and the artifact pane selected. */
async function openArtifactPane(viewport, tail) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  const failedUrls = new Set()
  // A console "Failed to load resource" line names no URL; remember which request
  // failed so a gate that asks for a failing status can drop exactly that line.
  page.on('response', (res) => {
    if (res.status() >= 400) failedUrls.add(res.url())
  })
  page.on('requestfailed', (req) => failedUrls.add(req.url()))
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    const failed = m.location()?.url
    errors.push(failed && failedUrls.has(failed) ? `console(${failed}): ${m.text()}` : `console: ${m.text()}`)
  })
  await ctx.route('https://example.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PLACEHOLDER_PNG }),
  )
  await ctx.route(`**${TAIL_PATH}**`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(tail) }),
  )
  // The prompt POST is signed like the session pane's own prompt; the fixture has
  // no signer, so demo mode stands in (the same bypass the inbox gate uses).
  await ctx.route('**/api/auth/challenge', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ challenge_id: 'fixture-challenge', demo_bypass: true }),
    }),
  )
  await page.goto(`${BASE}/#/home`)
  await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
  const row = page.locator('[data-testid="inbox-artifact-row"]').first()
  await row.waitFor({ state: 'visible', timeout: 10000 })
  await row.locator('button').click()
  const pane = page.locator('main.am-main [data-testid="artifact-pane"]')
  await pane.waitFor({ state: 'visible', timeout: 5000 })
  await settle(page)
  return { ctx, page, pane, errors }
}

const reportErrors = (label, errors) => {
  for (const e of errors) fail(`${label}: ${e}`)
}

/** Run one gate: a step that throws (a wait that times out) is a failure, not a crash. */
async function gate(label, run) {
  try {
    await run()
  } catch (e) {
    fail(`${label}: ${String(e.message).split('\n')[0]}`)
  }
}

/** The prompt write, intercepted: `sent` collects the bodies, `write` decides the reply. */
function interceptPrompts(ctx) {
  const sent = []
  const write = (respond = {}) =>
    ctx.route(`**${PROMPT_PATH}`, (route) => {
      sent.push(JSON.parse(route.request().postData() || '{}'))
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }), ...respond })
    })
  return { sent, write }
}

// ---- 1. choices: one prompt per pick, Reply again, failed send restores ------------
{
  const { ctx, page, pane, errors } = await openArtifactPane(VIEWPORTS[1], ALL_KINDS_TAIL)
  let answerWrites = 0
  page.on('request', (req) => {
    if (req.method() !== 'GET' && req.url().includes('/api/answer')) answerWrites += 1
  })
  try {
    await gate('kinds', async () => {
      const kinds = await pane.locator('[data-widget-kind]').evaluateAll((els) => els.map((el) => el.getAttribute('data-widget-kind')))
      const expectedKinds = ['choices', 'compare', 'table', 'diagram', 'gallery', 'kpi_strip', 'chart', 'chart', 'diff', 'diff', 'diff', 'diff', 'checklist', 'checklist', 'checklist']
      if (JSON.stringify(kinds) !== JSON.stringify(expectedKinds)) {
        fail(`kinds: expected choices, compare, table, diagram, gallery, kpi_strip, chart, chart, diff, diff, diff, diff, checklist, checklist, checklist in order, got ${JSON.stringify(kinds)}`)
      } else {
        log('reading pane: every widget kind renders, choices first')
      }
      if ((await pane.locator('[data-testid="ask-approve"]').count()) !== 0) fail('choices: a widget rendered gate approval controls')
    })

    const choices = pane.locator('[data-testid="widget-choices"]')
    const pick = choices.locator('[data-testid="widget-choice-option"]')
    const answered = choices.locator('[data-testid="widget-choice-answered"]')
    const { sent, write } = interceptPrompts(ctx)
    write()

    await gate('pick', async () => {
      // A pick with a note: exactly one prompt write, to the owning session, never /api/answer.
      await choices.locator('[data-testid="widget-choice-note"]').fill('fixture lag is fine')
      await pick.nth(1).click()
      await answered.waitFor({ state: 'visible', timeout: 5000 })
      await settle(page)
      if (sent.length !== 1) fail(`choices: a pick sent ${sent.length} prompt(s), expected exactly one`)
      else if (sent[0].text !== 'Wait for primary: fixture lag is fine') fail(`choices: prompt text was ${JSON.stringify(sent[0].text)}`)
      else log('choices: pick+note sends exactly one prompt to the owning session')
      const answeredText = await answered.innerText()
      if (!answeredText.includes('Wait for primary') || !answeredText.includes('fixture lag is fine')) {
        fail(`choices: answered state missing the pick or note: ${JSON.stringify(answeredText)}`)
      }
      if ((await pick.count()) !== 0) fail('choices: the answered widget still offers pick controls')
    })

    await gate('reply again', async () => {
      // "Reply again" re-opens the choices and sends nothing: the first reply stays sent.
      const again = answered.locator('[data-testid="widget-choice-reply"]')
      const label = (await again.count()) === 1 ? (await again.innerText()).trim() : ''
      if (label !== 'Reply again') {
        fail(`choices: the post-send control is ${JSON.stringify(label || (await answered.innerText()))}, expected a "Reply again" button`)
      } else {
        log('choices: the post-send control reads "Reply again", not Undo')
      }
      await again.click({ timeout: 5000 })
      await choices.locator('[data-testid="widget-choice-list"]').waitFor({ state: 'visible', timeout: 5000 })
      if ((await answered.count()) !== 0) fail('choices: Reply again left the answered state open')
      if ((await pick.count()) !== 2) fail('choices: Reply again did not re-open both options')
      if (sent.length !== 1) fail(`choices: Reply again sent ${sent.length - 1} extra prompt(s)`)
      else log('choices: Reply again re-opens the choices without sending anything')
    })

    await gate('follow-up', async () => {
      // A second pick is a follow-up message; it never retracts the first.
      await pick.nth(0).click({ timeout: 5000 })
      await answered.waitFor({ state: 'visible', timeout: 5000 })
      await settle(page)
      if (sent.length !== 2) fail(`choices: the second pick sent ${sent.length - 1} prompt(s), expected exactly one`)
      else if (sent[1].text !== 'Cut over to the replica') fail(`choices: follow-up text was ${JSON.stringify(sent[1].text)}`)
      else log('choices: a second pick sends one follow-up; the first reply stays sent')
      const followUpText = await answered.innerText()
      if (!followUpText.includes('Cut over to the replica') || followUpText.includes('fixture lag is fine')) {
        fail(`choices: follow-up answered state kept the old note: ${JSON.stringify(followUpText)}`)
      }
    })

    if (answerWrites !== 0) fail(`choices: ${answerWrites} /api/answer write(s)`)
    else log('choices: nothing is written to /api/answer')
  } finally {
    reportErrors('choices', errors)
    await ctx.close()
  }
}

// ---- 1b. a failed send restores the choices and shows the error ----------------------
{
  const { ctx, page, pane, errors } = await openArtifactPane(VIEWPORTS[1], ALL_KINDS_TAIL)
  try {
    await gate('failed send', async () => {
      const { sent, write } = interceptPrompts(ctx)
      write({ status: 500, body: JSON.stringify({ detail: 'Fixture session refused the prompt.' }) })
      const choices = pane.locator('[data-testid="widget-choices"]')
      const pick = choices.locator('[data-testid="widget-choice-option"]')
      const note = choices.locator('[data-testid="widget-choice-note"]')
      await note.fill('fixture lag is fine')
      await pick.nth(0).click()
      const error = choices.locator('[data-testid="widget-choice-error"]')
      await error.waitFor({ state: 'visible', timeout: 5000 })
      await settle(page)
      if (sent.length !== 1) fail(`failed send: ${sent.length} prompt(s) sent, expected one attempt`)
      if ((await pick.count()) !== 2) fail('failed send: the choices were not restored')
      if ((await choices.locator('[data-testid="widget-choice-answered"]').count()) !== 0) fail('failed send: the answered state stayed up')
      if ((await choices.getAttribute('data-answered')) !== null) fail('failed send: the widget still reads as answered')
      // The reply was not sent, so what the founder typed is kept for the retry.
      if ((await note.inputValue()) !== 'fixture lag is fine') fail(`failed send: the typed note was lost (${JSON.stringify(await note.inputValue())})`)
      const errorText = (await error.innerText()).trim()
      if (errorText !== 'Fixture session refused the prompt.') fail(`failed send: error text was ${JSON.stringify(errorText)}`)
      else log('failed send: restores the choices, keeps the note and shows the error')
      const role = await error.getAttribute('role')
      if (role !== 'alert') fail(`failed send: the error role is ${role}, expected alert`)
    })
  } finally {
    // The 500 this gate asks for is the browser's own console line for that one
    // request, not a page fault; every other console error still fails the gate.
    reportErrors('failed send', errors.filter((e) => !e.startsWith(`console(${BASE}${PROMPT_PATH}):`)))
    await ctx.close()
  }
}

// ---- 2-4. table sort/scroll, gallery lightbox, diagram render -----------------------
{
  const { ctx, page, pane, errors } = await openArtifactPane(VIEWPORTS[1], ALL_KINDS_TAIL)
  try {
    await gate('table', async () => {
      // Sort by Duration asc, then desc; the body scrolls inside the widget.
      const table = pane.locator('[data-testid="widget-table"]')
      const rows = () => table.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => (td.textContent || '').trim())))
      const first = await rows()
      if (first.length !== 24 || first[0][0] !== 'run-01') fail(`table: initial order starts with ${JSON.stringify(first.slice(0, 2))}`)
      const durations = (list) => list.map((r) => Number(r[1]))
      const asc = durations(first).slice().sort((a, b) => a - b)
      await table.getByRole('button', { name: 'Sort by Duration' }).click()
      const sorted = await rows()
      if (JSON.stringify(durations(sorted)) !== JSON.stringify(asc)) fail(`table: ascending sort gave ${JSON.stringify(durations(sorted))}`)
      else log('table: a column header sorts ascending')
      await table.getByRole('button', { name: 'Sort by Duration' }).click()
      const reversed = await rows()
      if (JSON.stringify(durations(reversed)) !== JSON.stringify(asc.slice().reverse())) {
        fail(`table: second click did not sort descending (${JSON.stringify(durations(reversed))})`)
      } else {
        log('table: the same header sorts descending on the second click')
      }
      const scrollable = await table.locator('[data-testid="widget-table-scroll"]').evaluate((el) => {
        el.scrollTop = el.scrollHeight
        return { scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight }
      })
      if (scrollable.scrollHeight <= scrollable.clientHeight || scrollable.scrollTop === 0) {
        fail(`table: the body does not scroll inside the widget (${JSON.stringify(scrollable)})`)
      } else {
        log(`table: the body scrolls inside the widget (${scrollable.clientHeight}px of ${scrollable.scrollHeight}px)`)
      }
    })

    await gate('gallery', async () => {
      // Open the lightbox from the second item, Escape closes it. The lightbox is a
      // dialog portalled to the document body, so it is located on the page, not the pane.
      const gallery = pane.locator('[data-testid="widget-gallery"]')
      const lightbox = page.locator('[data-testid="widget-gallery-lightbox"]')
      const opener = gallery.locator('[data-testid="widget-gallery-open"]').nth(1)
      await opener.scrollIntoViewIfNeeded()
      await opener.click()
      await lightbox.waitFor({ state: 'visible', timeout: 5000 })
      const openedText = await lightbox.innerText()
      if (!openedText.includes('After: split panels')) {
        fail(`gallery: the lightbox did not show the clicked item's caption (${JSON.stringify(openedText)})`)
      } else {
        log('gallery: an item opens the lightbox with its caption')
      }
      await page.keyboard.press('Escape')
      await lightbox.waitFor({ state: 'hidden', timeout: 5000 })
      log('gallery: Escape closes the lightbox')
    })

    await gate('diagram', async () => {
      // A sanitized SVG rendered, or the inert source fallback, never raw markup.
      const diagram = pane.locator('[data-testid="widget-diagram"]')
      const svg = diagram.locator('[data-testid="widget-diagram-svg"]')
      await svg.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
      if ((await svg.count()) !== 1) {
        const source = diagram.locator('[data-testid="widget-diagram-fallback"]')
        if ((await source.count()) !== 1) fail('diagram: neither a rendered SVG nor the source fallback rendered')
        else log('diagram: rendered the inert source fallback')
      } else {
        const facts = await svg.evaluate((el) => ({
          svg: el.querySelectorAll('svg').length,
          unsafe: el.querySelectorAll('script, foreignObject, [onload], [onclick], a[href^="javascript:"]').length,
          nodes: el.querySelectorAll('svg *').length,
        }))
        if (facts.svg !== 1 || facts.unsafe !== 0 || facts.nodes < 3) fail(`diagram: rendered SVG is wrong (${JSON.stringify(facts)})`)
        else log(`diagram: renders a sanitized Mermaid SVG (${facts.nodes} nodes, no script or handler)`)
      }
    })

    await gate('kpi_strip', async () => {
      // Headline metrics render as muted cards with typed values, subtler tone
      // badges on deltas, tabular-nums numbers and a responsive container grid.
      const strip = pane.locator('[data-testid="widget-kpi-strip"]')
      if ((await strip.count()) !== 1) {
        fail('kpi_strip: widget did not render')
        return
      }
      const items = strip.locator('[data-testid="kpi-strip-item"]')
      if ((await items.count()) !== 6) fail(`kpi_strip: expected 6 items, got ${await items.count()}`)
      const text = (await strip.innerText()).toLowerCase()
      for (const expected of ['$1,234.50', '0.7%', '1.5 s', '-8.1% vs last', 'status', 'green']) {
        if (!text.includes(expected)) fail(`kpi_strip: rendered text is missing ${JSON.stringify(expected)}`)
      }
      const tones = await items.evaluateAll((els) => els.map((el) => el.getAttribute('data-tone')))
      if (JSON.stringify(tones) !== JSON.stringify(['live', 'attn', 'neutral', 'risk', 'neutral', 'live'])) {
        fail(`kpi_strip: tones are ${JSON.stringify(tones)}`)
      }
      const numericals = await strip
        .locator('[data-testid="kpi-strip-value"]')
        .evaluateAll((els) => els.map((el) => el.classList.contains('tabular-nums')))
      if (JSON.stringify(numericals) !== JSON.stringify([true, true, true, true, false, true])) {
        fail(`kpi_strip: tabular-nums values are ${JSON.stringify(numericals)}`)
      }
      if ((await strip.locator('[data-testid="ask-approve"]').count()) !== 0) {
        fail('kpi_strip: rendered gate approval controls')
      }
      const grid = strip.locator('[data-testid="kpi-strip-grid"]')
      const tracks = await grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length)
      if (tracks < 2 || tracks > 4) fail(`kpi_strip: 1440 reading pane rendered ${tracks} grid columns, expected 2-4`)
      else log(`kpi_strip: 6 metrics render with units, tones and ${tracks} responsive columns, no gate controls`)
    })

    await gate('chart', async () => {
      // Offline SVG charts: bar with 2 series + dashed reference line + null gap,
      // and a line chart with a null gap and long multi-word labels.
      const bar = pane.locator('[data-testid="widget-chart"][data-chart-type="bar"]')
      const line = pane.locator('[data-testid="widget-chart"][data-chart-type="line"]')
      if ((await bar.count()) !== 1) {
        fail('chart: bar widget did not render')
      } else {
        const svg = bar.locator('[data-testid="chart-svg"]')
        if ((await svg.getAttribute('role')) !== 'img') fail('chart: bar svg lacks role=img')
        const aria = (await svg.getAttribute('aria-label')) || ''
        for (const expected of ['Plan', 'Actual', '$365.00', '$470.00']) {
          if (!aria.includes(expected)) fail(`chart: bar aria-label is missing ${JSON.stringify(expected)} (${aria})`)
        }
        const legend = bar.locator('[data-testid="chart-legend-item"]')
        if ((await legend.count()) !== 2) fail(`chart: bar legend has ${await legend.count()} item(s), expected 2`)
        const tones = await legend.evaluateAll((els) => els.map((el) => el.getAttribute('data-tone')))
        if (JSON.stringify(tones) !== JSON.stringify(['muted', 'live'])) fail(`chart: bar legend tones are ${JSON.stringify(tones)}`)
        const liveClass = (await legend.nth(1).getAttribute('class')) || ''
        if (!liveClass.includes('border-[var(--color-live)]/30')) {
          fail(`chart: live legend border does not match badge.tsx (${liveClass})`)
        }
        if ((await bar.locator('[data-testid="chart-bar"]').count()) !== 7) {
          fail(`chart: expected 7 bars (null skipped), got ${await bar.locator('[data-testid="chart-bar"]').count()}`)
        }
        const ref = bar.locator('[data-testid="chart-reference-line"]')
        if ((await ref.count()) !== 1 || !(await ref.getAttribute('stroke-dasharray'))) fail('chart: dashed reference line missing')
        if (!(await bar.textContent()).includes('Budget')) fail('chart: reference line label missing')
        const barHalo = await chartReferenceHaloReport(bar)
        if (barHalo) fail(`chart: bar reference label halo is wrong (${barHalo})`)
        const barSvgWidth = await chartSvgWidthReport(bar)
        if (barSvgWidth) fail(`chart: bar ${barSvgWidth}`)
        const table = bar.locator('[data-testid="chart-data-table"]')
        if ((await table.count()) !== 1) {
          fail('chart: hidden data table missing')
        } else {
          const hidden = (await table.getAttribute('class')) || ''
          if (!hidden.includes('sr-only')) fail(`chart: data table is not sr-only (${hidden})`)
          const tableText = (await table.textContent()) || ''
          for (const expected of ['Plan', 'Actual', 'Week 3', '$420.00', '$450.00', '$365.00', '$470.00']) {
            if (!tableText.includes(expected)) fail(`chart: hidden table is missing ${JSON.stringify(expected)}`)
          }
          const numeric = await table
            .locator('[data-testid="chart-data-value"]')
            .evaluateAll((els) => els.map((el) => el.classList.contains('tabular-nums')))
          if (!numeric.some(Boolean)) fail('chart: hidden numeric values lack tabular-nums')
        }
        if ((await bar.locator('button, a, input, select, textarea').count()) !== 0) fail('chart: bar widget rendered interactive controls')
        const overlap = await axisOverlapReport(bar)
        if (overlap) fail(`chart: bar axis labels overlap (${overlap})`)
        const box = await bar.evaluate((el) => ({ width: el.clientWidth, scroll: el.scrollWidth }))
        if (box.scroll > box.width + 1) fail(`chart: bar overflows its own box (${box.scroll} > ${box.width})`)
      }
      if ((await line.count()) !== 1) {
        fail('chart: line widget did not render')
      } else {
        if ((await line.locator('[data-testid="chart-legend"]').count()) !== 0) fail('chart: single-series line rendered a legend')
        const path = line.locator('[data-testid="chart-line"]')
        const d = (await path.count()) === 1 ? (await path.getAttribute('d')) || '' : ''
        if ((d.match(/M/g) || []).length !== 2) fail(`chart: line with a null gap should have 2 segments, got ${JSON.stringify(d)}`)
        if ((await line.locator('[data-testid="chart-line-point"]').count()) !== 4) fail('chart: line should render 4 points around the null gap')
        const svg = line.locator('[data-testid="chart-svg"]')
        if ((await svg.getAttribute('role')) !== 'img') fail('chart: line svg lacks role=img')
        const aria = (await svg.getAttribute('aria-label')) || ''
        if (!aria.includes('Queue depth') || !aria.includes('9') || !aria.includes('18')) {
          fail(`chart: line aria-label is wrong (${aria})`)
        }
        const labels = line.locator('[data-testid="chart-axis-label"]')
        const rotated = await labels.evaluateAll((els) => els.some((el) => (el.getAttribute('transform') || '').includes('rotate')))
        if ((await labels.count()) < 2 || !rotated) {
          fail(`chart: long multi-word labels were not thinned and rotated (count=${await labels.count()}, rotated=${rotated})`)
        }
        const overlap = await axisOverlapReport(line)
        if (overlap) fail(`chart: line axis labels overlap (${overlap})`)
        const lineText = (await line.textContent()) || ''
        if (!lineText.includes('Alert threshold')) fail('chart: line reference line label missing')
        if ((await line.locator('[data-testid="chart-reference-line"]').count()) !== 1) fail('chart: line dashed reference line missing')
        const lineHalo = await chartReferenceHaloReport(line)
        if (lineHalo) fail(`chart: line reference label halo is wrong (${lineHalo})`)
        const lineSvgWidth = await chartSvgWidthReport(line)
        if (lineSvgWidth) fail(`chart: line ${lineSvgWidth}`)
        if ((await line.locator('button, a, input, select, textarea').count()) !== 0) fail('chart: line widget rendered interactive controls')
        const tableText = (await line.locator('[data-testid="chart-data-table"]').textContent()) || ''
        if (!tableText.includes('Monday morning') || !tableText.includes('Wednesday morning')) {
          fail('chart: line hidden table lost a long label')
        }
        const box = await line.evaluate((el) => ({ width: el.clientWidth, scroll: el.scrollWidth }))
        if (box.scroll > box.width + 1) fail(`chart: line overflows its own box (${box.scroll} > ${box.width})`)
      }
      log('chart: bar (2 series, ref line, null gap) and line (null gap, long labels) render offline SVG with legend, hidden table and no controls')
    })

    await gate('diff', async () => {
      const diffs = pane.locator('[data-testid="widget-diff"]')
      if ((await diffs.count()) !== 4) {
        fail(`diff: expected 4 diff widgets, got ${await diffs.count()}`)
        return
      }
      const unified = diffs.nth(0)
      const beforeAfter = diffs.nth(1)
      const longDiff = diffs.nth(2)
      const collapsed = diffs.nth(3)

      // Unified: markers, line numbers, calm tones, summary and literal line text.
      if ((await unified.getAttribute('data-diff-mode')) !== 'unified') {
        fail(`diff: unified mode attr is ${await unified.getAttribute('data-diff-mode')}`)
      }
      const unifiedText = await unified.innerText()
      const unifiedPath = (await unified.locator('[data-testid="diff-path"]').innerText()).trim()
      const unifiedLanguage = await unified.locator('[data-testid="diff-language"]').getAttribute('data-language')
      if (unifiedPath !== 'src/retry.py' || unifiedLanguage !== 'python' || !/python/i.test(unifiedText)) {
        fail('diff: unified path/language label missing')
      }
      if (!unifiedText.includes('<script>alert(1)</script>')) {
        fail('diff: literal script line text missing from unified diff')
      }
      if ((await pane.locator('script').count()) !== 0) {
        fail('diff: literal script line text became a script element')
      }
      const summary = (await unified.locator('[data-testid="diff-summary"]').innerText()).trim()
      if (summary !== '2 added · 1 removed') fail(`diff: unified summary is ${JSON.stringify(summary)}`)
      const lineOps = await unified
        .locator('[data-testid="diff-line"]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-op')))
      if (JSON.stringify(lineOps) !== JSON.stringify(['ctx', 'del', 'add', 'add'])) {
        fail(`diff: unified ops are ${JSON.stringify(lineOps)}`)
      }
      const markers = await unified
        .locator('[data-testid="diff-marker"]')
        .evaluateAll((els) => els.map((el) => el.textContent))
      if (JSON.stringify(markers) !== JSON.stringify([' ', '-', '+', '+'])) {
        fail(`diff: unified markers are ${JSON.stringify(markers)}`)
      }
      const oldNumbers = await unified
        .locator('[data-testid="diff-old-line"]')
        .evaluateAll((els) => els.map((el) => el.textContent))
      const newNumbers = await unified
        .locator('[data-testid="diff-new-line"]')
        .evaluateAll((els) => els.map((el) => el.textContent))
      if (JSON.stringify(oldNumbers) !== JSON.stringify(['1', '2', '', ''])) {
        fail(`diff: old line numbers are ${JSON.stringify(oldNumbers)}`)
      }
      if (JSON.stringify(newNumbers) !== JSON.stringify(['1', '', '2', '3'])) {
        fail(`diff: new line numbers are ${JSON.stringify(newNumbers)}`)
      }
      const toneRows = await unified
        .locator('[data-testid="diff-line"]')
        .evaluateAll((els) =>
          els.map((el) => ({ op: el.getAttribute('data-op'), bg: getComputedStyle(el).backgroundColor, cls: el.getAttribute('class') || '' })),
        )
      const addTone = toneRows.find((row) => row.op === 'add')
      const delTone = toneRows.find((row) => row.op === 'del')
      if (
        !addTone ||
        !delTone ||
        !addTone.cls.includes('bg-[var(--live-bg)]') ||
        !delTone.cls.includes('bg-[var(--risk-bg)]')
      ) {
        fail(`diff: add/del tones do not use the diff tokens (${JSON.stringify(toneRows)})`)
      } else if (!addTone.bg || !delTone.bg || addTone.bg === delTone.bg) {
        fail(`diff: add and del backgrounds are not distinct (${addTone.bg} vs ${delTone.bg})`)
      }
      const groupLabel = (await unified.getAttribute('aria-label')) || ''
      if (
        (await unified.getAttribute('role')) !== 'group' ||
        !groupLabel.includes('2 added') ||
        !groupLabel.includes('1 removed')
      ) {
        fail(`diff: accessible summary is missing (role=${await unified.getAttribute('role')}, label=${JSON.stringify(groupLabel)})`)
      }
      if ((await unified.locator('button, a, input, select, textarea').count()) !== 0) {
        fail('diff: unified diff rendered interactive controls')
      }

      // Before/after: labelled panes side-by-side on desktop.
      if ((await beforeAfter.getAttribute('data-diff-mode')) !== 'before_after') {
        fail(`diff: before_after mode attr is ${await beforeAfter.getAttribute('data-diff-mode')}`)
      }
      const beforeText = await beforeAfter.locator('[data-testid="diff-before"]').innerText()
      const afterText = await beforeAfter.locator('[data-testid="diff-after"]').innerText()
      if (!beforeText.includes('"attempts": 1') || !afterText.includes('"exponential"')) {
        fail('diff: before/after panes lost their content')
      }
      const beforeAfterSummary = (await beforeAfter.locator('[data-testid="diff-summary"]').innerText()).trim()
      if (beforeAfterSummary !== '2 added · 2 removed') {
        fail(`diff: before/after summary is ${JSON.stringify(beforeAfterSummary)}`)
      }
      const baFacts = await beforeAfter.locator('[data-testid="diff-before-after-grid"]').evaluate((el) => ({
        tracks: getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length,
        width: el.getBoundingClientRect().width,
      }))
      if (baFacts.tracks !== 2) {
        fail(`diff: 1440 before/after rendered ${baFacts.tracks} column(s), expected 2 side-by-side`)
      }
      if ((await beforeAfter.locator('button, a, input, select, textarea').count()) !== 0) {
        fail('diff: before/after diff rendered interactive controls')
      }

      // Long lines: horizontal scroll stays inside the block.
      const longScroll = await longDiff.locator('[data-testid="diff-scroll"]').evaluate((el) => ({
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        overflowX: getComputedStyle(el).overflowX,
      }))
      if (longScroll.scrollWidth <= longScroll.clientWidth) {
        fail(`diff: long line did not scroll inside its block (${JSON.stringify(longScroll)})`)
      }
      const longBox = await longDiff.evaluate((el) => ({ width: el.clientWidth, scroll: el.scrollWidth }))
      if (longBox.scroll > longBox.width + 1) {
        fail(`diff: long-line diff overflows its own box (${longBox.scroll} > ${longBox.width})`)
      }

      // Collapsed: disclosure toggles the hidden tail; not a gate action.
      const showAll = collapsed.locator('[data-testid="diff-show-all"]')
      if ((await showAll.count()) !== 1) {
        fail('diff: collapsed diff has no Show all disclosure')
      } else {
        if ((await showAll.getAttribute('aria-expanded')) !== 'false') {
          fail(`diff: Show all starts with aria-expanded=${await showAll.getAttribute('aria-expanded')}`)
        }
        if ((await showAll.innerText()).trim() !== 'Show all') {
          fail(`diff: disclosure label is ${JSON.stringify((await showAll.innerText()).trim())}`)
        }
        const collapsedCount = await collapsed.locator('[data-testid="diff-line"]').count()
        if (collapsedCount !== 20) fail(`diff: collapsed diff shows ${collapsedCount} lines, expected 20`)
        const collapsedText = await collapsed.innerText()
        if (!collapsedText.includes('line 20:') || collapsedText.includes('line 21:')) {
          fail('diff: collapsed diff shows the wrong line window')
        }
        await showAll.click()
        await settle(page)
        const expandedCount = await collapsed.locator('[data-testid="diff-line"]').count()
        if (expandedCount !== 30) fail(`diff: Show all expanded to ${expandedCount} lines, expected 30`)
        if ((await showAll.getAttribute('aria-expanded')) !== 'true') {
          fail('diff: Show all did not set aria-expanded=true')
        }
        if (!(await collapsed.innerText()).includes('line 30:')) fail('diff: expanded diff lost the final line')
        else {
          log(
            `diff: unified (+/- markers, line numbers, tones, escaped text), before/after side-by-side, long-line scroll and collapsed Show all (20 -> ${expandedCount} lines) work with no gate controls`,
          )
        }
      }
    })

    await gate('checklist', async () => {
      const checklists = pane.locator('[data-testid="widget-checklist"]')
      if ((await checklists.count()) !== 3) {
        fail(`checklist: expected 3 checklist widgets, got ${await checklists.count()}`)
        return
      }
      const allStatuses = checklists.nth(0)
      const longLabels = checklists.nth(1)
      const thirty = checklists.nth(2)
      const expectedStatuses = ['done', 'pending', 'blocked', 'failed', 'skipped']
      const expectedLabels = ['Done', 'Pending', 'Blocked', 'Failed', 'Skipped']
      const statuses = await allStatuses
        .locator('[data-testid="checklist-item"]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-status')))
      if (JSON.stringify(statuses) !== JSON.stringify(expectedStatuses)) {
        fail(`checklist: statuses are ${JSON.stringify(statuses)}`)
      }
      const pillTexts = await allStatuses
        .locator('[data-testid="checklist-status"]')
        .evaluateAll((els) => els.map((el) => (el.textContent || '').trim()))
      if (JSON.stringify(pillTexts) !== JSON.stringify(expectedLabels)) {
        fail(`checklist: status labels are ${JSON.stringify(pillTexts)}`)
      }
      const icons = await allStatuses
        .locator('[data-testid="checklist-status-icon"]')
        .evaluateAll((els) =>
          els.map((el) => ({ hidden: el.getAttribute('aria-hidden'), tag: el.tagName.toLowerCase() })),
        )
      if (icons.length !== 5 || !icons.every((icon) => icon.hidden === 'true' && icon.tag === 'svg')) {
        fail(`checklist: status icons are wrong (${JSON.stringify(icons)})`)
      }
      const summary = (await allStatuses.locator('[data-testid="checklist-summary"]').innerText()).trim()
      if (summary !== '5 items · 1 done · 1 pending · 1 blocked · 1 failed · 1 skipped') {
        fail(`checklist: summary is ${JSON.stringify(summary)}`)
      }
      const groupLabel = (await allStatuses.getAttribute('aria-label')) || ''
      if (
        (await allStatuses.getAttribute('role')) !== 'group' ||
        !groupLabel.includes('5 items: 1 done, 1 pending, 1 blocked, 1 failed, 1 skipped')
      ) {
        fail(
          `checklist: accessible summary is missing (role=${await allStatuses.getAttribute('role')}, label=${JSON.stringify(groupLabel)})`,
        )
      }
      const toneClasses = await allStatuses
        .locator('[data-testid="checklist-status"]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('class') || ''))
      if (
        !toneClasses[0].includes('live-bg') ||
        !toneClasses[2].includes('attn-bg') ||
        !toneClasses[3].includes('risk-bg')
      ) {
        fail(`checklist: status tones do not use the calm tokens (${JSON.stringify(toneClasses)})`)
      }
      const allText = await allStatuses.innerText()
      if (
        !allText.includes('Unit tests pass') ||
        !allText.includes('Owner review pending') ||
        !allText.includes('Docs refresh')
      ) {
        fail('checklist: status fixture text missing')
      }
      const controls = pane.locator(
        '[data-testid="widget-checklist"] button, [data-testid="widget-checklist"] input, [data-testid="widget-checklist"] select, [data-testid="widget-checklist"] textarea, [data-testid="widget-checklist"] [role="checkbox"]',
      )
      if ((await controls.count()) !== 0) fail('checklist: rendered interactive controls')
      const longBox = await longLabels.evaluate((el) => ({
        width: el.getBoundingClientRect().width,
        client: el.clientWidth,
        scroll: el.scrollWidth,
      }))
      if (longBox.width > 760 + 1) fail(`checklist: long-label checklist is ${longBox.width.toFixed(1)}px wide (cap 760px)`)
      if (longBox.scroll > longBox.client + 1) {
        fail(`checklist: long-label checklist overflows its own box (${longBox.scroll} > ${longBox.client})`)
      }
      const wrap = await longLabels
        .locator('[data-testid="checklist-label"]')
        .first()
        .evaluate((el) => ({
          whiteSpace: getComputedStyle(el).whiteSpace,
          overflowWrap: getComputedStyle(el).overflowWrap,
          client: el.clientWidth,
          scroll: el.scrollWidth,
          cls: el.getAttribute('class') || '',
        }))
      if (wrap.whiteSpace !== 'pre-wrap' || !wrap.cls.includes('break-words') || wrap.scroll > wrap.client + 1) {
        fail(`checklist: long label does not wrap inside its box (${JSON.stringify(wrap)})`)
      }
      const longText = await longLabels.innerText()
      if (!longText.includes('Confirm long-token-') || !longText.includes('wraps')) {
        fail('checklist: long label text missing')
      }
      const thirtyCount = await thirty.locator('[data-testid="checklist-item"]').count()
      const thirtySummary = (await thirty.locator('[data-testid="checklist-summary"]').innerText()).trim()
      if (
        thirtyCount !== 30 ||
        thirtySummary !== '30 items · 6 done · 6 pending · 6 blocked · 6 failed · 6 skipped'
      ) {
        fail(`checklist: 30-item fixture mismatch (count=${thirtyCount}, summary=${JSON.stringify(thirtySummary)})`)
      }
      if (!(await thirty.innerText()).includes('Pre-flight check 30')) fail('checklist: 30-item fixture lost its last item')
      log(
        'checklist: all five statuses show icon + text label, counts summary and aria-label, long labels wrap inside a 760px cap and 30 items render with no controls',
      )
    })
  } finally {
    reportErrors('table/gallery/diagram/kpi_strip/chart/diff/checklist', errors)
    await ctx.close()
  }
}

// ---- 5. hostile payloads fall back to inert content ----------------------------------
{
  const { ctx, page, pane, errors } = await openArtifactPane(VIEWPORTS[1], HOSTILE_TAIL)
  const dialogs = []
  page.on('dialog', (d) => {
    dialogs.push(d.message())
    d.dismiss()
  })
  try {
    await gate('hostile', async () => {
      const injected = await pane.evaluate((el) => ({
        anchors: el.querySelectorAll('a').length,
        bold: el.querySelectorAll('b').length,
        scripts: el.querySelectorAll('script').length,
        images: [...el.querySelectorAll('img')].map((i) => i.getAttribute('src')),
      }))
      const text = await pane.innerText()
      if (injected.anchors !== 0 || injected.scripts !== 0) fail(`hostile: markup was injected (${JSON.stringify(injected)})`)
      else if (!text.includes('<img src=x onerror=alert(1)>') || !text.includes('<script>alert(1)</script>')) {
        fail('hostile: the markup payloads are not shown as escaped text')
      } else {
        log('hostile: markup in table cells and titles renders as escaped text')
      }
      const fallbacks = await pane.locator('[data-testid="widget-fallback"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-widget-kind')))
      if (
        !fallbacks.includes('table') ||
        !fallbacks.includes('compare') ||
        !fallbacks.includes('kpi_strip') ||
        !fallbacks.includes('chart') ||
        !fallbacks.includes('diff') ||
        !fallbacks.includes('checklist')
      ) {
        fail(`hostile: the oversized table, too-wide compare, oversized kpi_strip, malformed chart, malformed diff or malformed checklist missed the safe fallback (got ${JSON.stringify(fallbacks)})`)
      } else {
        log('hostile: oversized table, too-wide compare, oversized kpi_strip, malformed chart, malformed diff and malformed checklist show the safe fallback')
      }
      if ((await pane.locator('[data-testid="widget-kpi-strip"]').count()) !== 0) {
        fail('hostile: the oversized kpi_strip rendered as a live widget')
      }
      if ((await pane.locator('[data-testid="widget-chart"]').count()) !== 0) {
        fail('hostile: the malformed chart rendered as a live widget')
      }
      if ((await pane.locator('[data-testid="widget-diff"]').count()) !== 0) {
        fail('hostile: the malformed diff rendered as a live widget')
      }
      if ((await pane.locator('[data-testid="widget-checklist"]').count()) !== 0) {
        fail('hostile: the malformed checklist rendered as a live widget')
      }
      const diagram = pane.locator('[data-testid="widget-diagram"]')
      if ((await diagram.locator('[data-testid="widget-diagram-svg"]').count()) !== 0) fail('hostile: the scriptable diagram was rendered')
      else if ((await diagram.locator('[data-testid="widget-diagram-fallback"]').innerText()).includes('javascript:alert(1)')) {
        log('hostile: the scriptable diagram falls back to inert source text')
      } else {
        fail('hostile: the scriptable diagram fallback does not show its source')
      }
      const sources = await pane.locator('[data-testid="widget-gallery"] img').evaluateAll((imgs) => imgs.map((i) => i.getAttribute('src')))
      if (sources.some((s) => !String(s).startsWith('https://'))) fail(`hostile: gallery kept unsafe sources (${JSON.stringify(sources)})`)
      else log('hostile: gallery drops the non-https image and keeps the safe one')
      if (dialogs.length !== 0) fail(`hostile: ${dialogs.length} dialog(s) opened`)
      else log('hostile: nothing executed')
    })
  } finally {
    reportErrors('hostile', errors)
    await ctx.close()
  }
}

// ---- 6. zero horizontal overflow + review PNGs at three viewports --------------------
for (const vp of VIEWPORTS) {
  const { ctx, page, pane, errors } = await openArtifactPane(vp, ALL_KINDS_TAIL)
  try {
    await gate(vp.name, async () => {
      await pane.locator('[data-testid="widget-diagram-svg"], [data-testid="widget-diagram-fallback"]').first().waitFor({ state: 'visible', timeout: 15000 })
      await settle(page)
      const strip = pane.locator('[data-testid="widget-kpi-strip"]')
      if ((await strip.count()) !== 1) {
        fail(`${vp.name}: kpi_strip did not render`)
      } else {
        const tracks = await strip
          .locator('[data-testid="kpi-strip-grid"]')
          .evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length)
        const expected = vp.width <= 430 ? 2 : vp.width >= 1440 ? [3, 4] : [2, 3, 4]
        const ok = Array.isArray(expected) ? expected.includes(tracks) : tracks === expected
        if (!ok) fail(`${vp.name}: kpi_strip rendered ${tracks} grid column(s), expected ${JSON.stringify(expected)}`)
        else log(`${vp.name}: kpi_strip renders ${tracks} responsive grid column(s)`)
        const box = await strip.evaluate((el) => {
          const r = el.getBoundingClientRect()
          return { right: r.right, width: r.width, scroll: el.scrollWidth }
        })
        if (box.scroll > box.width + 1) fail(`${vp.name}: kpi_strip overflows its own box (${box.scroll} > ${box.width})`)
      }
      const barChart = pane.locator('[data-testid="widget-chart"][data-chart-type="bar"]')
      const lineChart = pane.locator('[data-testid="widget-chart"][data-chart-type="line"]')
      if ((await barChart.count()) !== 1 || (await lineChart.count()) !== 1) {
        fail(`${vp.name}: charts did not render (bar=${await barChart.count()}, line=${await lineChart.count()})`)
      } else {
        for (const [type, chart] of [['bar', barChart], ['line', lineChart]]) {
          const overlap = await axisOverlapReport(chart)
          if (overlap) fail(`${vp.name}: ${type} chart axis labels overlap (${overlap})`)
          const box = await chart.evaluate((el) => ({ width: el.clientWidth, scroll: el.scrollWidth }))
          if (box.scroll > box.width + 1) fail(`${vp.name}: ${type} chart overflows its own box (${box.scroll} > ${box.width})`)
          const svgWidth = await chartSvgWidthReport(chart)
          if (svgWidth) fail(`${vp.name}: ${type} chart ${svgWidth}`)
          const halo = await chartReferenceHaloReport(chart)
          if (halo) fail(`${vp.name}: ${type} chart reference label halo is wrong (${halo})`)
        }
        log(`${vp.name}: bar and line charts render with no axis label overlap or box overflow, SVG width <= ${CHART_SVG_MAX_WIDTH}px and labelled reference halo`)
      }
      const diffs = pane.locator('[data-testid="widget-diff"]')
      if ((await diffs.count()) !== 4) {
        fail(`${vp.name}: expected 4 diff widgets, got ${await diffs.count()}`)
      } else {
        const diffStates = [
          ['unified', diffs.nth(0)],
          ['before-after', diffs.nth(1)],
          ['long-lines', diffs.nth(2)],
          ['collapsed', diffs.nth(3)],
        ]
        for (const [name, diff] of diffStates) {
          const box = await diff.evaluate((el) => ({
            width: el.getBoundingClientRect().width,
            client: el.clientWidth,
            scroll: el.scrollWidth,
          }))
          if (box.width > 960 + 1) fail(`${vp.name}: ${name} diff is ${box.width.toFixed(1)}px wide (cap 960px)`)
          if (box.scroll > box.client + 1) {
            fail(`${vp.name}: ${name} diff overflows its own box (${box.scroll} > ${box.client})`)
          }
        }
        const baFacts = await diffs.nth(1).locator('[data-testid="diff-before-after-grid"]').evaluate((el) => ({
          tracks: getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length,
          width: el.getBoundingClientRect().width,
        }))
        const expectedTracks = baFacts.width >= 560 ? 2 : 1
        if (baFacts.tracks !== expectedTracks) {
          fail(
            `${vp.name}: before/after rendered ${baFacts.tracks} column(s) at ${baFacts.width.toFixed(0)}px, expected ${expectedTracks}`,
          )
        }
        const longScroll = await diffs.nth(2).locator('[data-testid="diff-scroll"]').evaluate((el) => ({
          clientWidth: el.clientWidth,
          scrollWidth: el.scrollWidth,
        }))
        if (longScroll.scrollWidth <= longScroll.clientWidth) {
          fail(`${vp.name}: long-line diff did not scroll inside its block`)
        }
        const collapsed = diffs.nth(3)
        const collapsedCount = await collapsed.locator('[data-testid="diff-line"]').count()
        const showAll = collapsed.locator('[data-testid="diff-show-all"]')
        if (collapsedCount !== 20 || (await showAll.getAttribute('aria-expanded')) !== 'false') {
          fail(`${vp.name}: collapsed diff is not in its default 20-line state (lines=${collapsedCount})`)
        } else {
          log(
            `${vp.name}: diffs cap at 960px, scroll long lines inside the block, stack before/after at narrow widths and stay collapsed`,
          )
        }
      }
      const checklists = pane.locator('[data-testid="widget-checklist"]')
      if ((await checklists.count()) !== 3) {
        fail(`${vp.name}: expected 3 checklist widgets, got ${await checklists.count()}`)
      } else {
        const checklistStates = [
          ['statuses', checklists.nth(0)],
          ['long-labels', checklists.nth(1)],
          ['thirty-items', checklists.nth(2)],
        ]
        for (const [name, checklist] of checklistStates) {
          const box = await checklist.evaluate((el) => ({
            width: el.getBoundingClientRect().width,
            client: el.clientWidth,
            scroll: el.scrollWidth,
          }))
          if (box.width > 760 + 1) fail(`${vp.name}: ${name} checklist is ${box.width.toFixed(1)}px wide (cap 760px)`)
          if (box.scroll > box.client + 1) {
            fail(`${vp.name}: ${name} checklist overflows its own box (${box.scroll} > ${box.client})`)
          }
        }
        const items = await checklists.nth(0).locator('[data-testid="checklist-item"]').count()
        const summary = (await checklists.nth(0).locator('[data-testid="checklist-summary"]').innerText()).trim()
        if (items !== 5 || summary !== '5 items · 1 done · 1 pending · 1 blocked · 1 failed · 1 skipped') {
          fail(`${vp.name}: checklist status fixture did not render all five statuses`)
        } else {
          log(`${vp.name}: checklists cap at 760px, wrap long labels and render all five statuses without overflow`)
        }
      }
      const overflow = await overflowReport(page)
      if (overflow) fail(`${vp.name}: horizontal overflow (${overflow})`)
      else log(`${vp.name}: zero horizontal overflow with every widget kind`)
      if (SHOTS) {
        await page.screenshot({ path: path.join(SHOTS, `widget-shots-${vp.name}.png`) })
        for (const [type, chart] of [['bar', barChart], ['line', lineChart]]) {
          await chart.scrollIntoViewIfNeeded()
          await settle(page)
          await chart.screenshot({ path: path.join(SHOTS, `widget-shots-chart-${type}-${vp.name}.png`) })
        }
        if ((await diffs.count()) === 4) {
          for (const [name, diff] of [
            ['unified', diffs.nth(0)],
            ['before-after', diffs.nth(1)],
            ['long-lines', diffs.nth(2)],
            ['collapsed', diffs.nth(3)],
          ]) {
            await diff.scrollIntoViewIfNeeded()
            await settle(page)
            await diff.screenshot({ path: path.join(SHOTS, `widget-shots-diff-${name}-${vp.name}.png`) })
          }
        }
        if ((await checklists.count()) === 3) {
          for (const [name, checklist] of [
            ['statuses', checklists.nth(0)],
            ['long-labels', checklists.nth(1)],
            ['thirty-items', checklists.nth(2)],
          ]) {
            await checklist.scrollIntoViewIfNeeded()
            await settle(page)
            await checklist.screenshot({ path: path.join(SHOTS, `widget-shots-checklist-${name}-${vp.name}.png`) })
          }
        }
      }
    })
  } finally {
    reportErrors(vp.name, errors)
    await ctx.close()
  }
}

await browser.close()

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('widgets e2e: all gates green')
