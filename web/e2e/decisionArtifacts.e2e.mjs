/**
 * Binding gate for the read-only Decision Artifact v1 surface on a human gate.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos, leads, artifacts and live snapshots only, no real session or host.
 *
 *   node e2e/decisionArtifacts.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. 3440x1440 Home + docked rail (~460px): selecting a gate in the rail renders
 *      its validated artifacts there, every 2-column GridRow stacks to one column,
 *      live refs show `Live · <as_of>` or explicit `Unavailable`, inline artifacts
 *      carry `per <owner> · <age>` provenance, and the page has zero horizontal
 *      overflow;
 *   2. 1440x900 main reading pane: GridRow keeps its declared columns and 2:1 ratio,
 *      inline WidgetView controls work client-side (compare diff highlight, table
 *      sort, gallery before/after scrub) without writing to `/api/answer`, and the
 *      kpi_strip inline artifact renders typed headline metrics on a responsive grid,
 *      plus bar (multi-series + dashed reference line + null gap) and line (null gap,
 *      long multi-word labels) chart artifacts render offline SVG with no overlapping
 *      axis labels, SVG width <= 560px and a card-halo reference label, and unified,
 *      before/after, long-line and collapsed diff artifacts render with markers, line
 *      numbers, calm tones, literal line text, a Show all disclosure, no gate controls
 *      and a 960px width cap, and checklist artifacts render all five statuses with
 *      icon + visible text status, a counts summary and accessible group label, wrap
 *      long labels inside a 760px width cap, render 30 items and expose no gate
 *      controls;
 *   3. 390x844 phone deep link: the full-screen card stacks every GridRow to one
 *      column, charts keep their axis labels apart, stay within the SVG width cap
 *      and halo their reference label, diffs cap at 960px with before/after stacked
 *      and long lines scrolling inside the block, checklists still wrap and cap at
 *      760px, with zero horizontal overflow;
 *   4. legal legacy card untouched: a gate without decision_view renders the v1.1
 *      card and no decision-artifacts region;
 *   5. invalid layout falls back to one column in artifact order with a warning;
 *   6. review PNGs across 3440x1440 (Home + docked rail), 1440x900 and 390x844:
 *      decision-artifacts-3440x1440.png, decision-artifacts-1440x900.png,
 *      decision-artifacts-390x844.png, the live_quota notice card at
 *      decision-artifacts-live-quota-1440x900.png / -390x844.png, dedicated
 *      chart element PNGs decision-artifacts-chart-bar-<vp>.png /
 *      decision-artifacts-chart-line-<vp>.png, dedicated diff element PNGs
 *      decision-artifacts-diff-<state>-<vp>.png and dedicated checklist element
 *      PNGs decision-artifacts-checklist-<state>-<vp>.png (locator scrolled into view).
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

// Tiny inline PNG so gallery items load without touching the network.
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
    const issues = []
    if (root.scrollWidth > window.innerWidth + 1) {
      issues.push(`document ${root.scrollWidth} > ${window.innerWidth}`)
    }
    for (const el of document.querySelectorAll('[data-testid="decision-artifacts"]')) {
      const box = el.getBoundingClientRect()
      if (box.right > window.innerWidth + 1 || box.left < -1) {
        issues.push(`artifacts box [${box.left.toFixed(0)},${box.right.toFixed(0)}] outside ${window.innerWidth}`)
      }
    }
    return issues.join('; ')
  })

const gridRowFacts = (root) =>
  root.locator('[data-testid="decision-grid-row"]').evaluateAll((rows) =>
    rows.map((row) => {
      const tracks = getComputedStyle(row).gridTemplateColumns.trim().split(/\s+/).filter(Boolean)
      const children = [...row.querySelectorAll('[data-testid="decision-artifact"]')].map((el) => {
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x), y: Math.round(r.y), height: Math.round(r.height) }
      })
      return { declared: row.getAttribute('data-columns'), ratio: row.getAttribute('data-ratio'), tracks, children }
    }),
  )

/** Axis label pairs whose rendered boxes intersect. */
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

/** Dedicated chart element PNGs (locator scrolled into view; never a full-page crop). */
async function captureChartShots(root, page, vpName) {
  if (!SHOTS) return
  for (const [type, id] of [['bar', 'fx-chart-bar'], ['line', 'fx-chart-line']]) {
    const chart = root.locator(`[data-testid="decision-artifact"][data-artifact-id="${id}"] [data-testid="widget-chart"]`)
    if ((await chart.count()) !== 1) continue
    await chart.scrollIntoViewIfNeeded()
    await settle(page)
    await chart.screenshot({ path: path.join(SHOTS, `decision-artifacts-chart-${type}-${vpName}.png`) })
  }
}

/** Dedicated diff element PNGs (locator scrolled into view; never a full-page crop). */
async function captureDiffShots(root, page, vpName) {
  if (!SHOTS) return
  for (const [name, id] of [
    ['unified', 'fx-diff-unified'],
    ['before-after', 'fx-diff-before-after'],
    ['long-lines', 'fx-diff-long'],
    ['collapsed', 'fx-diff-collapsed'],
  ]) {
    const diff = root.locator(`[data-testid="decision-artifact"][data-artifact-id="${id}"] [data-testid="widget-diff"]`)
    if ((await diff.count()) !== 1) continue
    await diff.scrollIntoViewIfNeeded()
    await settle(page)
    await diff.screenshot({ path: path.join(SHOTS, `decision-artifacts-diff-${name}-${vpName}.png`) })
  }
}

/** Dedicated checklist element PNGs (locator scrolled into view; never a full-page crop). */
async function captureChecklistShots(root, page, vpName) {
  if (!SHOTS) return
  for (const [name, id] of [
    ['statuses', 'fx-checklist-statuses'],
    ['long-labels', 'fx-checklist-long'],
    ['thirty-items', 'fx-checklist-thirty'],
  ]) {
    const checklist = root.locator(
      `[data-testid="decision-artifact"][data-artifact-id="${id}"] [data-testid="widget-checklist"]`,
    )
    if ((await checklist.count()) !== 1) continue
    await checklist.scrollIntoViewIfNeeded()
    await settle(page)
    await checklist.screenshot({ path: path.join(SHOTS, `decision-artifacts-checklist-${name}-${vpName}.png`) })
  }
}

/**
 * Shared diff artifact checks: unified markers/line numbers/tones/literal text,
 * before/after responsive side-by-side vs stacked, long-line inner scroll,
 * collapsed default state, 960px width cap and no gate controls.
 */
async function diffArtifactIssues(root) {
  const issues = []
  const diffs = root.locator('[data-testid="widget-diff"]')
  if ((await diffs.count()) !== 4) return [`expected 4 diff artifacts, got ${await diffs.count()}`]
  const unified = root.locator('[data-testid="decision-artifact"][data-artifact-id="fx-diff-unified"] [data-testid="widget-diff"]')
  const beforeAfter = root.locator(
    '[data-testid="decision-artifact"][data-artifact-id="fx-diff-before-after"] [data-testid="widget-diff"]',
  )
  const longDiff = root.locator('[data-testid="decision-artifact"][data-artifact-id="fx-diff-long"] [data-testid="widget-diff"]')
  const collapsed = root.locator(
    '[data-testid="decision-artifact"][data-artifact-id="fx-diff-collapsed"] [data-testid="widget-diff"]',
  )
  for (const [name, diff] of [
    ['unified', unified],
    ['before/after', beforeAfter],
    ['long', longDiff],
    ['collapsed', collapsed],
  ]) {
    if ((await diff.count()) !== 1) {
      issues.push(`${name} diff artifact did not render via WidgetView`)
      continue
    }
    const box = await diff.evaluate((el) => ({
      width: el.getBoundingClientRect().width,
      client: el.clientWidth,
      scroll: el.scrollWidth,
    }))
    if (box.width > 960 + 1) issues.push(`${name} diff is ${box.width.toFixed(1)}px wide (cap 960px)`)
    if (box.scroll > box.client + 1) issues.push(`${name} diff overflows its own box (${box.scroll} > ${box.client})`)
    if ((await diff.locator('[data-testid="ask-approve"]').count()) !== 0) issues.push(`${name} diff rendered gate controls`)
  }
  if (issues.length) return issues

  if ((await unified.getAttribute('data-diff-mode')) !== 'unified') issues.push('unified diff mode attr is wrong')
  const unifiedText = await unified.innerText()
  const unifiedPath = (await unified.locator('[data-testid="diff-path"]').innerText()).trim()
  const unifiedLanguage = await unified.locator('[data-testid="diff-language"]').getAttribute('data-language')
  if (unifiedPath !== 'src/retry.py' || unifiedLanguage !== 'python' || !/python/i.test(unifiedText)) {
    issues.push('unified diff path/language label missing')
  }
  if (!unifiedText.includes('<script>alert(1)</script>')) issues.push('unified diff lost its literal script line text')
  if ((await root.locator('script').count()) !== 0) issues.push('literal script line text became a script element')
  const unifiedSummary = (await unified.locator('[data-testid="diff-summary"]').innerText()).trim()
  if (unifiedSummary !== '2 added · 1 removed') issues.push(`unified diff summary is ${JSON.stringify(unifiedSummary)}`)
  const lineOps = await unified
    .locator('[data-testid="diff-line"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-op')))
  if (JSON.stringify(lineOps) !== JSON.stringify(['ctx', 'del', 'add', 'add'])) {
    issues.push(`unified diff ops are ${JSON.stringify(lineOps)}`)
  }
  const markers = await unified
    .locator('[data-testid="diff-marker"]')
    .evaluateAll((els) => els.map((el) => el.textContent))
  if (JSON.stringify(markers) !== JSON.stringify([' ', '-', '+', '+'])) {
    issues.push(`unified diff markers are ${JSON.stringify(markers)}`)
  }
  const oldNumbers = await unified
    .locator('[data-testid="diff-old-line"]')
    .evaluateAll((els) => els.map((el) => el.textContent))
  const newNumbers = await unified
    .locator('[data-testid="diff-new-line"]')
    .evaluateAll((els) => els.map((el) => el.textContent))
  if (JSON.stringify(oldNumbers) !== JSON.stringify(['1', '2', '', ''])) {
    issues.push(`unified diff old line numbers are ${JSON.stringify(oldNumbers)}`)
  }
  if (JSON.stringify(newNumbers) !== JSON.stringify(['1', '', '2', '3'])) {
    issues.push(`unified diff new line numbers are ${JSON.stringify(newNumbers)}`)
  }
  const toneRows = await unified.locator('[data-testid="diff-line"]').evaluateAll((els) =>
    els.map((el) => ({
      op: el.getAttribute('data-op'),
      bg: getComputedStyle(el).backgroundColor,
      cls: el.getAttribute('class') || '',
    })),
  )
  const addTone = toneRows.find((row) => row.op === 'add')
  const delTone = toneRows.find((row) => row.op === 'del')
  if (
    !addTone ||
    !delTone ||
    !addTone.cls.includes('bg-[var(--live-bg)]') ||
    !delTone.cls.includes('bg-[var(--risk-bg)]')
  ) {
    issues.push('unified diff add/del tones do not use the diff tokens')
  } else if (!addTone.bg || !delTone.bg || addTone.bg === delTone.bg) {
    issues.push(`unified diff add/del backgrounds are not distinct (${addTone.bg} vs ${delTone.bg})`)
  }
  const groupLabel = (await unified.getAttribute('aria-label')) || ''
  if (
    (await unified.getAttribute('role')) !== 'group' ||
    !groupLabel.includes('2 added') ||
    !groupLabel.includes('1 removed')
  ) {
    issues.push('unified diff accessible summary is missing')
  }
  if ((await unified.locator('button, a, input, select, textarea').count()) !== 0) {
    issues.push('unified diff rendered interactive controls')
  }

  if ((await beforeAfter.getAttribute('data-diff-mode')) !== 'before_after') {
    issues.push('before/after diff mode attr is wrong')
  }
  const beforeText = await beforeAfter.locator('[data-testid="diff-before"]').innerText()
  const afterText = await beforeAfter.locator('[data-testid="diff-after"]').innerText()
  if (!beforeText.includes('"attempts": 1') || !afterText.includes('"exponential"')) {
    issues.push('before/after diff panes lost their content')
  }
  const baSummary = (await beforeAfter.locator('[data-testid="diff-summary"]').innerText()).trim()
  if (baSummary !== '2 added · 2 removed') issues.push(`before/after diff summary is ${JSON.stringify(baSummary)}`)
  const ba = await beforeAfter.evaluate((el) => {
    const grid = el.querySelector('[data-testid="diff-before-after-grid"]')
    const before = el.querySelector('[data-testid="diff-before"]')
    const after = el.querySelector('[data-testid="diff-after"]')
    if (!grid || !before || !after) return null
    const br = before.getBoundingClientRect()
    const ar = after.getBoundingClientRect()
    const gr = grid.getBoundingClientRect()
    return {
      tracks: getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length,
      width: gr.width,
      beforeX: br.x,
      afterX: ar.x,
      beforeY: br.y,
      afterY: ar.y,
    }
  })
  if (!ba) {
    issues.push('before/after diff grid or panes missing')
  } else {
    const expectedTracks = ba.width >= 560 ? 2 : 1
    if (ba.tracks !== expectedTracks) {
      issues.push(`before/after diff rendered ${ba.tracks} column(s) at ${ba.width.toFixed(0)}px, expected ${expectedTracks}`)
    }
    if (expectedTracks === 2 && (Math.abs(ba.beforeY - ba.afterY) > 1 || ba.afterX <= ba.beforeX)) {
      issues.push('before/after panes are not side-by-side on desktop')
    }
    if (expectedTracks === 1 && (Math.abs(ba.beforeX - ba.afterX) > 1 || ba.afterY <= ba.beforeY)) {
      issues.push('before/after panes are not stacked at narrow width')
    }
  }
  if ((await beforeAfter.locator('button, a, input, select, textarea').count()) !== 0) {
    issues.push('before/after diff rendered interactive controls')
  }

  const longScroll = await longDiff.locator('[data-testid="diff-scroll"]').evaluate((el) => ({
    clientWidth: el.clientWidth,
    scrollWidth: el.scrollWidth,
    overflowX: getComputedStyle(el).overflowX,
  }))
  if (longScroll.scrollWidth <= longScroll.clientWidth) issues.push('long-line diff did not scroll inside its block')
  if (longScroll.overflowX !== 'auto' && longScroll.overflowX !== 'scroll') {
    issues.push(`long-line diff overflow-x is ${longScroll.overflowX}`)
  }

  const showAll = collapsed.locator('[data-testid="diff-show-all"]')
  if ((await showAll.count()) !== 1) {
    issues.push('collapsed diff has no Show all disclosure')
  } else {
    if ((await showAll.getAttribute('aria-expanded')) !== 'false') issues.push('Show all does not start collapsed')
    if ((await showAll.innerText()).trim() !== 'Show all') issues.push('Show all disclosure label is wrong')
    const collapsedLines = await collapsed.locator('[data-testid="diff-line"]').count()
    if (collapsedLines !== 20) issues.push(`collapsed diff shows ${collapsedLines} lines, expected 20`)
    const collapsedText = await collapsed.innerText()
    if (!collapsedText.includes('line 20:') || collapsedText.includes('line 21:')) {
      issues.push('collapsed diff shows the wrong line window')
    }
  }
  return issues
}

/**
 * Shared checklist artifact checks: all five statuses render as a status icon
 * plus a visible text label (never colour alone), counts summary and accessible
 * group label, long labels wrap inside a 760px width cap, 30 items render and
 * there are no gate controls.
 */
async function checklistArtifactIssues(root) {
  const issues = []
  const checklists = root.locator('[data-testid="widget-checklist"]')
  if ((await checklists.count()) !== 3) {
    return [`expected 3 checklist artifacts, got ${await checklists.count()}`]
  }
  const statuses = root.locator(
    '[data-testid="decision-artifact"][data-artifact-id="fx-checklist-statuses"] [data-testid="widget-checklist"]',
  )
  const longChecklist = root.locator(
    '[data-testid="decision-artifact"][data-artifact-id="fx-checklist-long"] [data-testid="widget-checklist"]',
  )
  const thirty = root.locator(
    '[data-testid="decision-artifact"][data-artifact-id="fx-checklist-thirty"] [data-testid="widget-checklist"]',
  )
  for (const [name, checklist] of [
    ['statuses', statuses],
    ['long-labels', longChecklist],
    ['thirty-items', thirty],
  ]) {
    if ((await checklist.count()) !== 1) {
      issues.push(`${name} checklist artifact did not render via WidgetView`)
      continue
    }
    const box = await checklist.evaluate((el) => ({
      width: el.getBoundingClientRect().width,
      client: el.clientWidth,
      scroll: el.scrollWidth,
    }))
    if (box.width > 760 + 1) issues.push(`${name} checklist is ${box.width.toFixed(1)}px wide (cap 760px)`)
    if (box.scroll > box.client + 1) {
      issues.push(`${name} checklist overflows its own box (${box.scroll} > ${box.client})`)
    }
    if (
      (await checklist.locator('button, input, select, textarea, [role="checkbox"], [data-testid="ask-approve"]').count()) !== 0
    ) {
      issues.push(`${name} checklist rendered interactive controls`)
    }
  }
  if (issues.length) return issues

  const itemStatuses = await statuses
    .locator('[data-testid="checklist-item"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-status')))
  if (JSON.stringify(itemStatuses) !== JSON.stringify(['done', 'pending', 'blocked', 'failed', 'skipped'])) {
    issues.push(`checklist statuses are ${JSON.stringify(itemStatuses)}`)
  }
  const pillTexts = await statuses
    .locator('[data-testid="checklist-status"]')
    .evaluateAll((els) => els.map((el) => (el.textContent || '').trim()))
  if (JSON.stringify(pillTexts) !== JSON.stringify(['Done', 'Pending', 'Blocked', 'Failed', 'Skipped'])) {
    issues.push(`checklist status labels are ${JSON.stringify(pillTexts)}`)
  }
  const icons = await statuses
    .locator('[data-testid="checklist-status-icon"]')
    .evaluateAll((els) => els.map((el) => ({ hidden: el.getAttribute('aria-hidden'), tag: el.tagName.toLowerCase() })))
  if (icons.length !== 5 || !icons.every((icon) => icon.hidden === 'true' && icon.tag === 'svg')) {
    issues.push(`checklist status icons are wrong (${JSON.stringify(icons)})`)
  }
  const summary = (await statuses.locator('[data-testid="checklist-summary"]').innerText()).trim()
  if (summary !== '5 items · 1 done · 1 pending · 1 blocked · 1 failed · 1 skipped') {
    issues.push(`checklist summary is ${JSON.stringify(summary)}`)
  }
  const groupLabel = (await statuses.getAttribute('aria-label')) || ''
  if (
    (await statuses.getAttribute('role')) !== 'group' ||
    !groupLabel.includes('Checklist: Release checks. 5 items: 1 done, 1 pending, 1 blocked, 1 failed, 1 skipped.')
  ) {
    issues.push('checklist accessible summary is missing')
  }
  const toneClasses = await statuses
    .locator('[data-testid="checklist-status"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('class') || ''))
  if (
    !toneClasses[0].includes('live-bg') ||
    !toneClasses[0].includes('text-[var(--color-live)]') ||
    !toneClasses[2].includes('attn-bg') ||
    !toneClasses[2].includes('text-[var(--color-attn)]') ||
    !toneClasses[3].includes('risk-bg') ||
    !toneClasses[3].includes('text-[var(--color-risk)]')
  ) {
    issues.push(`checklist status tones do not use the calm tokens (${JSON.stringify(toneClasses)})`)
  }
  const statusesText = await statuses.innerText()
  for (const expected of ['Unit tests pass', '412 passed in 3.1s', 'Owner review pending', 'Docs refresh']) {
    if (!statusesText.includes(expected)) issues.push(`checklist status fixture lost ${JSON.stringify(expected)}`)
  }

  const longText = await longChecklist.innerText()
  if (
    !longText.includes('Verify the fixture replica cut-over drains every queued write') ||
    !longText.includes('Confirm long-token-') ||
    !longText.includes('wraps') ||
    !longText.includes('Note text that also runs long enough to wrap cleanly')
  ) {
    issues.push('checklist long-label fixture text is missing')
  }
  const wrap = await longChecklist.locator('[data-testid="checklist-label"]').first().evaluate((el) => ({
    whiteSpace: getComputedStyle(el).whiteSpace,
    scroll: el.scrollWidth,
    client: el.clientWidth,
    cls: el.getAttribute('class') || '',
  }))
  if (wrap.whiteSpace !== 'pre-wrap' || !wrap.cls.includes('break-words') || wrap.scroll > wrap.client + 1) {
    issues.push(`checklist long label does not wrap inside its box (${JSON.stringify(wrap)})`)
  }

  const thirtyCount = await thirty.locator('[data-testid="checklist-item"]').count()
  const thirtySummary = (await thirty.locator('[data-testid="checklist-summary"]').innerText()).trim()
  if (
    thirtyCount !== 30 ||
    thirtySummary !== '30 items · 6 done · 6 pending · 6 blocked · 6 failed · 6 skipped'
  ) {
    issues.push(`checklist 30-item fixture mismatch (count=${thirtyCount}, summary=${JSON.stringify(thirtySummary)})`)
  }
  if (!(await thirty.innerText()).includes('Pre-flight check 30')) {
    issues.push('checklist 30-item fixture lost its last item')
  }
  return issues
}

const browser = await chromium.launch()

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  await ctx.route('https://example.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PLACEHOLDER_PNG }),
  )
  return { ctx, page, errors }
}

const reportErrors = (label, errors) => {
  for (const e of errors) fail(`${label}: ${e}`)
}

// ---- 1. 3440x1440 Home + docked rail: artifacts stack in the ~460px rail ----
{
  const { ctx, page, errors } = await newPage({ width: 3440, height: 1440 })
  try {
    await page.goto(`${BASE}/#/home`)
    await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)

    // The legacy default gate on Home stays a v1.1 card: no decision artifacts there.
    const mainPane = page.locator('main.am-main [data-testid="inbox-reading-pane"]')
    await mainPane.waitFor({ state: 'visible', timeout: 8000 })
    if ((await mainPane.locator('[data-testid="decision-artifacts"]').count()) !== 0) {
      fail('3440x1440: legacy default gate rendered decision artifacts')
    } else if (!(await mainPane.innerText()).includes('Cut over the read replica?')) {
      fail('3440x1440: legacy default gate card did not render')
    } else {
      log('3440x1440: legacy default gate stays the v1.1 card (no decision artifacts)')
    }

    const rail = page.locator('[data-testid="inbox-rail"]')
    await rail.waitFor({ state: 'visible', timeout: 5000 })
    if ((await rail.getAttribute('data-docked')) !== 'true') {
      fail(`3440x1440: expected the docked rail, got data-docked=${await rail.getAttribute('data-docked')}`)
    }
    const railBox = await rail.boundingBox()
    if (!railBox || railBox.width < 440 || railBox.width > 480) {
      fail(`3440x1440: expected the ~460px rail, got width ${railBox?.width}`)
    } else {
      log(`3440x1440: docked rail is ${Math.round(railBox.width)}px wide`)
    }

    await rail.locator('[data-testid="inbox-list"] [data-testid="inbox-row"][data-id="fx-gate-other"] button').click()
    const root = rail.locator('[data-testid="decision-artifacts"]')
    await root.waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="inbox-rail"] [data-testid="inbox-reading-pane"]')?.textContent || '').includes('Rename the feature flag?'),
      null,
      { timeout: 5000 },
    )
    if (page.url() !== `${BASE}/#/home`) fail(`3440x1440: selecting a rail row changed the route (${page.url()})`)
    await settle(page)

    const count = await root.locator('[data-testid="decision-artifact"]').count()
    if (count !== 19) fail(`3440x1440 rail: expected 19 artifacts, got ${count}`)
    else log('3440x1440 rail: all 19 artifacts render')

    const rows = await gridRowFacts(root)
    if (rows.length !== 4) fail(`3440x1440 rail: expected 4 GridRows, got ${rows.length}`)
    for (const [i, row] of rows.entries()) {
      if (row.declared === '2') {
        if (row.tracks.length !== 1) {
          fail(`3440x1440 rail: GridRow ${i} did not stack to one column (tracks=${JSON.stringify(row.tracks)})`)
        } else if (row.children.length > 1 && row.children.some((child) => child.x !== row.children[0].x)) {
          fail(`3440x1440 rail: GridRow ${i} children are not stacked (${JSON.stringify(row.children)})`)
        }
      }
    }
    if (rows.length === 4 && rows.every((r) => r.declared !== '2' || r.tracks.length === 1)) {
      log('3440x1440 rail: every 2-column GridRow stacks to one column in the 460px rail')
    }
    const railKpi = root.locator('[data-testid="widget-kpi-strip"]')
    if ((await railKpi.count()) !== 1) {
      fail('3440x1440 rail: kpi_strip artifact did not render')
    } else {
      const railTracks = await railKpi
        .locator('[data-testid="kpi-strip-grid"]')
        .evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length)
      if (railTracks < 2 || railTracks > 4) fail(`3440x1440 rail: kpi_strip rendered ${railTracks} columns`)
      else log(`3440x1440 rail: kpi_strip renders ${railTracks} columns in the ~460px rail`)
    }
    const railCharts = root.locator('[data-testid="widget-chart"]')
    if ((await railCharts.count()) !== 2) {
      fail(`3440x1440 rail: expected 2 chart artifacts, got ${await railCharts.count()}`)
    } else {
      const railTypes = await railCharts.evaluateAll((els) => els.map((el) => el.getAttribute('data-chart-type')))
      if (JSON.stringify(railTypes) !== JSON.stringify(['bar', 'line'])) {
        fail(`3440x1440 rail: chart types are ${JSON.stringify(railTypes)}`)
      }
      for (const [type, id] of [['bar', 'fx-chart-bar'], ['line', 'fx-chart-line']]) {
        const chart = root.locator(`[data-testid="decision-artifact"][data-artifact-id="${id}"] [data-testid="widget-chart"]`)
        const overlap = await axisOverlapReport(chart)
        if (overlap) fail(`3440x1440 rail: ${type} chart axis labels overlap (${overlap})`)
        const box = await chart.evaluate((el) => ({ width: el.clientWidth, scroll: el.scrollWidth }))
        if (box.scroll > box.width + 1) fail(`3440x1440 rail: ${type} chart overflows its own box (${box.scroll} > ${box.width})`)
        const svgWidth = await chartSvgWidthReport(chart)
        if (svgWidth) fail(`3440x1440 rail: ${type} chart ${svgWidth}`)
        const halo = await chartReferenceHaloReport(chart)
        if (halo) fail(`3440x1440 rail: ${type} chart reference label halo is wrong (${halo})`)
      }
      log(`3440x1440 rail: bar and line chart artifacts render with no label overlap or overflow, SVG width <= ${CHART_SVG_MAX_WIDTH}px and labelled reference halo`)
    }

    const railDiffIssues = await diffArtifactIssues(root)
    if (railDiffIssues.length) {
      for (const issue of railDiffIssues) fail(`3440x1440 rail: ${issue}`)
    } else {
      log('3440x1440 rail: unified, before/after, long-line and collapsed diff artifacts render with capped width, inner scroll and no gate controls')
    }
    const railChecklistIssues = await checklistArtifactIssues(root)
    if (railChecklistIssues.length) {
      for (const issue of railChecklistIssues) fail(`3440x1440 rail: ${issue}`)
    } else {
      log('3440x1440 rail: checklist artifacts show icon + text status, counts summary, wrapped labels and 30 items within 760px with no gate controls')
    }

    const liveTexts = await root.locator('[data-testid="decision-live-live"]').allInnerTexts()
    const unavailableTexts = await root.locator('[data-testid="decision-live-unavailable"]').allInnerTexts()
    if (liveTexts.length !== 4 || !liveTexts.every((t) => t.includes('Live · 2026-12-19T12:00:00Z'))) {
      fail(`3440x1440 rail: Live chrome mismatch: ${JSON.stringify(liveTexts)}`)
    }
    if (unavailableTexts.length !== 1 || !unavailableTexts[0].includes('Unavailable') || !unavailableTexts[0].includes('quota reader is offline')) {
      fail(`3440x1440 rail: Unavailable chrome mismatch: ${JSON.stringify(unavailableTexts)}`)
    } else {
      log('3440x1440 rail: distinct Live · as_of and Unavailable chrome render')
    }
    const provenance = await root.locator('[data-testid="decision-artifact-provenance"]').allInnerTexts()
    if (provenance.length !== 14 || !provenance.every((t) => /^per .+ · .+$/.test(t.trim()))) {
      fail(`3440x1440 rail: inline provenance mismatch: ${JSON.stringify(provenance)}`)
    } else if (!provenance.every((t) => t.trim() === 'per orchid-bay owner · 40m')) {
      fail(`3440x1440 rail: provenance is not the fixture owner/age: ${JSON.stringify(provenance)}`)
    } else {
      log('3440x1440 rail: 14 inline artifacts carry per <owner> · <age> provenance')
    }
    const overflow = await overflowReport(page)
    if (overflow) fail(`3440x1440: horizontal overflow (${overflow})`)
    else log('3440x1440: zero horizontal overflow with Home + docked rail')

    await root.scrollIntoViewIfNeeded()
    await settle(page)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'decision-artifacts-3440x1440.png') })
    await captureChartShots(root, page, '3440x1440')
    await captureDiffShots(root, page, '3440x1440')
    await captureChecklistShots(root, page, '3440x1440')
  } finally {
    reportErrors('3440x1440', errors)
    await ctx.close()
  }
}

// ---- 2. 1440x900 main card: columns, live chrome, client-side widget behavior ----
{
  const { ctx, page, errors } = await newPage({ width: 1440, height: 900 })
  let answerWrites = 0
  page.on('request', (req) => {
    if (req.method() !== 'GET' && /\/api\/(answer|question|beads\/)/.test(req.url())) answerWrites += 1
  })
  try {
    await page.goto(`${BASE}/#/needs/fx-gate-other`)
    await page.locator('.am-view [data-testid="unified-inbox"]').waitFor({ state: 'visible', timeout: 15000 })
    const pane = page.locator('main.am-main [data-testid="inbox-reading-pane"]')
    await pane.waitFor({ state: 'visible', timeout: 8000 })
    const root = pane.locator('[data-testid="decision-artifacts"]')
    await root.waitFor({ state: 'visible', timeout: 10000 })
    await settle(page)

    const count = await root.locator('[data-testid="decision-artifact"]').count()
    if (count !== 19) fail(`1440x900: expected 19 artifacts, got ${count}`)
    const rows = await gridRowFacts(root)
    const expectedTracks = rows.map((r) => (r.declared === '2' ? 2 : 1))
    const actualTracks = rows.map((r) => r.tracks.length)
    const ratioRow = rows.find((r) => r.declared === '2' && r.ratio === '2:1')
    if (JSON.stringify(actualTracks) !== JSON.stringify(expectedTracks)) {
      fail(`1440x900: GridRows do not keep their declared columns (expected ${JSON.stringify(expectedTracks)}, got ${JSON.stringify(actualTracks)})`)
    } else if (!ratioRow || !(parseFloat(ratioRow.tracks[0]) > parseFloat(ratioRow.tracks[1]) * 1.5)) {
      fail(`1440x900: the 2:1 GridRow did not honor its ratio (${JSON.stringify(ratioRow)})`)
    } else {
      log('1440x900: GridRows keep 2 columns with the declared 2:1 ratio in the 880px pane')
    }

    const liveTexts = await root.locator('[data-testid="decision-live-live"]').allInnerTexts()
    const unavailableTexts = await root.locator('[data-testid="decision-live-unavailable"]').allInnerTexts()
    if (liveTexts.length !== 4 || !liveTexts.every((t) => t.includes('Live · 2026-12-19T12:00:00Z'))) {
      fail(`1440x900: Live chrome mismatch: ${JSON.stringify(liveTexts)}`)
    }
    if (unavailableTexts.length !== 1 || !unavailableTexts[0].includes('quota reader is offline')) {
      fail(`1440x900: Unavailable chrome mismatch: ${JSON.stringify(unavailableTexts)}`)
    } else if (!(await root.innerText()).includes('910') || !(await root.innerText()).includes('provider-a/coder-flash-4')) {
      fail('1440x900: live_evals snapshot content (910 calls / arm model) missing')
    } else {
      log('1440x900: Live · as_of, Unavailable reason and live_evals payload render')
    }

    const quotaNotices = await root.locator('[data-testid="decision-live-quota-notice"]').allInnerTexts()
    if (
      quotaNotices.length !== 1 ||
      !quotaNotices[0].includes('openai') ||
      !quotaNotices[0].includes('quota lockout: 429 rate limit') ||
      !quotaNotices[0].includes('until 2026-12-19T15:00:00Z') ||
      /[{}"]/.test(quotaNotices[0])
    ) {
      fail(`1440x900: live_quota object notice mismatch: ${JSON.stringify(quotaNotices)}`)
    } else {
      log('1440x900: live_quota object notice renders readable provider/message/until text')
    }

    // The legacy card content is still present around the artifacts.
    const paneText = await pane.innerText()
    for (const expected of ['Rename the feature flag?', 'Your decision', 'Keep the current flag name', 'Rename it']) {
      if (!paneText.includes(expected)) fail(`1440x900: legacy question content "${expected}" missing beside artifacts`)
    }
    if ((await pane.locator('[data-testid="ask-stepper"]').count()) !== 1) {
      fail('1440x900: decision card stepper is missing')
    }

    // Compare: diff cells highlighted.
    const compare = root.locator('[data-testid="widget-compare"]')
    if ((await compare.getAttribute('data-diff')) !== 'true') {
      fail(`1440x900: compare widget does not advertise data-diff=true (got ${await compare.getAttribute('data-diff')})`)
    }
    const diffCells = await compare.locator('[data-diff-cell="true"]').count()
    if (diffCells < 2) fail(`1440x900: compare diff highlight found ${diffCells} differing cell(s)`)
    else log(`1440x900: compare diff highlight marks ${diffCells} differing cells`)

    // Table: client-side sort changes the row order and toggles direction.
    const table = root.locator('[data-testid="widget-table"]')
    const rowTexts = () => table.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => (tr.querySelector('td')?.textContent || '').trim()))
    if (JSON.stringify(await rowTexts()) !== JSON.stringify(['zebra', 'alpha', 'middle'])) {
      fail(`1440x900: table initial order is ${JSON.stringify(await rowTexts())}`)
    }
    await table.getByRole('button', { name: 'Sort by Duration' }).click()
    if (JSON.stringify(await rowTexts()) !== JSON.stringify(['alpha', 'middle', 'zebra'])) {
      fail(`1440x900: table ascending sort got ${JSON.stringify(await rowTexts())}`)
    }
    await table.getByRole('button', { name: 'Sort by Duration' }).click()
    if (JSON.stringify(await rowTexts()) !== JSON.stringify(['zebra', 'middle', 'alpha'])) {
      fail(`1440x900: table descending sort got ${JSON.stringify(await rowTexts())}`)
    } else {
      log('1440x900: table sort toggles ascending/descending client-side')
    }

    // Gallery: before/after scrub swaps the visible image and caption.
    const gallery = root.locator('[data-testid="widget-gallery"]')
    const scrub = gallery.locator('[data-testid="decision-gallery-scrub"]')
    if ((await scrub.count()) !== 1) fail('1440x900: gallery compare_slider scrub toggle is missing')
    const caption = () => gallery.locator('[data-testid="widget-gallery-item"]').innerText()
    if (!(await caption()).includes('Before: single request')) {
      fail(`1440x900: gallery initial before caption is wrong (${JSON.stringify(await caption())})`)
    }
    await gallery.locator('[data-testid="decision-gallery-scrub-after"]').click()
    if (!(await caption()).includes('After: flagged retry')) {
      fail(`1440x900: gallery after scrub did not swap the caption (${JSON.stringify(await caption())})`)
    }
    const afterSrc = await gallery.locator('[data-testid="widget-gallery-item"] img').getAttribute('src')
    if (afterSrc !== 'https://example.com/fixture/after.png') {
      fail(`1440x900: gallery after scrub image src is ${afterSrc}`)
    }
    const pressed = await gallery.locator('[data-testid="decision-gallery-scrub-after"]').getAttribute('aria-pressed')
    if (pressed !== 'true') fail(`1440x900: gallery after button aria-pressed=${pressed}`)
    else log('1440x900: gallery before/after scrub swaps image and caption')

    // Diagram renders a mermaid container (or its sanitized source fallback).
    if ((await root.locator('[data-testid="widget-diagram"]').count()) !== 1) {
      fail('1440x900: diagram widget missing')
    }

    // KPI strip: typed metrics, tone badges, tabular-nums values and responsive columns.
    const kpi = root.locator('[data-testid="widget-kpi-strip"]')
    if ((await kpi.count()) !== 1) {
      fail('1440x900: kpi_strip artifact did not render via WidgetView')
    } else {
      const kpiItems = kpi.locator('[data-testid="kpi-strip-item"]')
      if ((await kpiItems.count()) !== 6) fail(`1440x900: expected 6 kpi_strip items, got ${await kpiItems.count()}`)
      const kpiText = (await kpi.innerText()).toLowerCase()
      for (const expected of ['$1,840.50', '0.35%', '1.5 s', 'rollout', 'staged', '-4.2% vs last']) {
        if (!kpiText.includes(expected)) fail(`1440x900: kpi_strip text is missing ${JSON.stringify(expected)}`)
      }
      const kpiTones = await kpiItems.evaluateAll((els) => els.map((el) => el.getAttribute('data-tone')))
      if (JSON.stringify(kpiTones) !== JSON.stringify(['live', 'attn', 'neutral', 'risk', 'neutral', 'live'])) {
        fail(`1440x900: kpi_strip tones are ${JSON.stringify(kpiTones)}`)
      }
      const kpiNumericals = await kpi
        .locator('[data-testid="kpi-strip-value"]')
        .evaluateAll((els) => els.map((el) => el.classList.contains('tabular-nums')))
      if (JSON.stringify(kpiNumericals) !== JSON.stringify([true, true, true, true, false, true])) {
        fail(`1440x900: kpi_strip tabular-nums values are ${JSON.stringify(kpiNumericals)}`)
      }
      const kpiTracks = await kpi
        .locator('[data-testid="kpi-strip-grid"]')
        .evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length)
      if (kpiTracks < 3 || kpiTracks > 4) {
        fail(`1440x900: kpi_strip rendered ${kpiTracks} grid columns, expected 3-4`)
      } else {
        log(`1440x900: kpi_strip renders 6 typed metrics on ${kpiTracks} responsive columns`)
      }
      if ((await kpi.locator('[data-testid="ask-approve"]').count()) !== 0) {
        fail('1440x900: kpi_strip rendered gate controls')
      }
    }

    // Charts: bar (2 series, dashed reference line, null gap) and line (null gap,
    // long multi-word labels) render offline SVG via WidgetView, no gate controls.
    const barChart = root.locator('[data-testid="widget-chart"][data-chart-type="bar"]')
    const lineChart = root.locator('[data-testid="widget-chart"][data-chart-type="line"]')
    if ((await barChart.count()) !== 1) {
      fail('1440x900: bar chart artifact did not render via WidgetView')
    } else {
      const svg = barChart.locator('[data-testid="chart-svg"]')
      if ((await svg.getAttribute('role')) !== 'img') fail('1440x900: bar chart svg lacks role=img')
      const aria = (await svg.getAttribute('aria-label')) || ''
      for (const expected of ['Plan', 'Actual', '$365.00', '$470.00']) {
        if (!aria.includes(expected)) fail(`1440x900: bar chart aria-label is missing ${JSON.stringify(expected)} (${aria})`)
      }
      const legend = barChart.locator('[data-testid="chart-legend-item"]')
      if ((await legend.count()) !== 2) fail(`1440x900: bar chart legend has ${await legend.count()} item(s), expected 2`)
      const tones = await legend.evaluateAll((els) => els.map((el) => el.getAttribute('data-tone')))
      if (JSON.stringify(tones) !== JSON.stringify(['muted', 'live'])) fail(`1440x900: bar chart legend tones are ${JSON.stringify(tones)}`)
      const liveClass = (await legend.nth(1).getAttribute('class')) || ''
      if (!liveClass.includes('border-[var(--color-live)]/30')) {
        fail(`1440x900: live legend border does not match badge.tsx (${liveClass})`)
      }
      if ((await barChart.locator('[data-testid="chart-bar"]').count()) !== 7) {
        fail(`1440x900: expected 7 bars (null skipped), got ${await barChart.locator('[data-testid="chart-bar"]').count()}`)
      }
      const ref = barChart.locator('[data-testid="chart-reference-line"]')
      if ((await ref.count()) !== 1 || !(await ref.getAttribute('stroke-dasharray'))) fail('1440x900: bar chart dashed reference line missing')
      const barText = (await barChart.textContent()) || ''
      for (const expected of ['Budget', 'Plan', 'Actual', '$420.00', '$450.00', '$365.00', '$470.00']) {
        if (!barText.includes(expected)) fail(`1440x900: bar chart text is missing ${JSON.stringify(expected)}`)
      }
      const hidden = (await barChart.locator('[data-testid="chart-data-table"]').getAttribute('class')) || ''
      if (!hidden.includes('sr-only')) fail(`1440x900: bar chart data table is not sr-only (${hidden})`)
      const numerical = await barChart
        .locator('[data-testid="chart-data-value"]')
        .evaluateAll((els) => els.map((el) => el.classList.contains('tabular-nums')))
      if (!numerical.some(Boolean)) fail('1440x900: bar chart numeric values lack tabular-nums')
      if ((await barChart.locator('button, a, input, select, textarea, [data-testid="ask-approve"]').count()) !== 0) {
        fail('1440x900: bar chart rendered interactive controls')
      }
      const overlap = await axisOverlapReport(barChart)
      if (overlap) fail(`1440x900: bar chart axis labels overlap (${overlap})`)
      const barHalo = await chartReferenceHaloReport(barChart)
      if (barHalo) fail(`1440x900: bar chart reference label halo is wrong (${barHalo})`)
      const barSvgWidth = await chartSvgWidthReport(barChart)
      if (barSvgWidth) fail(`1440x900: bar chart ${barSvgWidth}`)
    }
    if ((await lineChart.count()) !== 1) {
      fail('1440x900: line chart artifact did not render via WidgetView')
    } else {
      if ((await lineChart.locator('[data-testid="chart-legend"]').count()) !== 0) fail('1440x900: single-series line chart rendered a legend')
      const pathEl = lineChart.locator('[data-testid="chart-line"]')
      const d = (await pathEl.count()) === 1 ? (await pathEl.getAttribute('d')) || '' : ''
      if ((d.match(/M/g) || []).length !== 2) fail(`1440x900: line chart with a null gap should have 2 segments, got ${JSON.stringify(d)}`)
      if ((await lineChart.locator('[data-testid="chart-line-point"]').count()) !== 4) fail('1440x900: line chart should render 4 points around the null gap')
      const svg = lineChart.locator('[data-testid="chart-svg"]')
      if ((await svg.getAttribute('role')) !== 'img') fail('1440x900: line chart svg lacks role=img')
      const aria = (await svg.getAttribute('aria-label')) || ''
      if (!aria.includes('Queue depth') || !aria.includes('9') || !aria.includes('18')) fail(`1440x900: line chart aria-label is wrong (${aria})`)
      const lineText = (await lineChart.textContent()) || ''
      if (!lineText.includes('Monday morning') || !lineText.includes('Wednesday morning')) {
        fail('1440x900: line chart lost a long multi-word label')
      }
      if (!lineText.includes('Alert threshold')) fail('1440x900: line chart reference line label missing')
      if ((await lineChart.locator('[data-testid="chart-reference-line"]').count()) !== 1) fail('1440x900: line chart dashed reference line missing')
      const labels = lineChart.locator('[data-testid="chart-axis-label"]')
      const rotated = await labels.evaluateAll((els) => els.some((el) => (el.getAttribute('transform') || '').includes('rotate')))
      if ((await labels.count()) < 2 || !rotated) {
        fail(`1440x900: long multi-word labels were not thinned and rotated (count=${await labels.count()}, rotated=${rotated})`)
      }
      if ((await lineChart.locator('button, a, input, select, textarea, [data-testid="ask-approve"]').count()) !== 0) {
        fail('1440x900: line chart rendered interactive controls')
      }
      const overlap = await axisOverlapReport(lineChart)
      if (overlap) fail(`1440x900: line chart axis labels overlap (${overlap})`)
      const lineHalo = await chartReferenceHaloReport(lineChart)
      if (lineHalo) fail(`1440x900: line chart reference label halo is wrong (${lineHalo})`)
      const lineSvgWidth = await chartSvgWidthReport(lineChart)
      if (lineSvgWidth) fail(`1440x900: line chart ${lineSvgWidth}`)
    }
    if ((await barChart.count()) === 1 && (await lineChart.count()) === 1) {
      log('1440x900: bar and line chart artifacts render offline SVG with legend, hidden table, dashed reference line and no controls')
    }

    const diffIssues = await diffArtifactIssues(root)
    if (diffIssues.length) {
      for (const issue of diffIssues) fail(`1440x900: ${issue}`)
    } else {
      log('1440x900: unified, before/after (side-by-side), long-line and collapsed diff artifacts render with no gate controls')
    }
    const checklistIssues = await checklistArtifactIssues(root)
    if (checklistIssues.length) {
      for (const issue of checklistIssues) fail(`1440x900: ${issue}`)
    } else {
      log('1440x900: checklist artifacts show icon + text status, counts summary, wrapped labels and 30 items within 760px with no gate controls')
    }
    const collapsedDiff = root.locator(
      '[data-testid="decision-artifact"][data-artifact-id="fx-diff-collapsed"] [data-testid="widget-diff"]',
    )
    const expandShowAll = collapsedDiff.locator('[data-testid="diff-show-all"]')
    if ((await expandShowAll.count()) === 1) {
      await expandShowAll.click()
      await settle(page)
      const expandedCount = await collapsedDiff.locator('[data-testid="diff-line"]').count()
      if (expandedCount !== 30 || (await expandShowAll.getAttribute('aria-expanded')) !== 'true') {
        fail(
          `1440x900: Show all expanded to ${expandedCount} lines (aria-expanded=${await expandShowAll.getAttribute('aria-expanded')})`,
        )
      } else if (!(await collapsedDiff.innerText()).includes('line 30:')) {
        fail('1440x900: expanded diff lost the final line')
      } else {
        log('1440x900: Show all expands the collapsed diff to all 30 lines')
      }
      await expandShowAll.click()
      await settle(page)
      if ((await expandShowAll.getAttribute('aria-expanded')) !== 'false') {
        fail('1440x900: Show less did not collapse the diff again')
      }
    }

    const overflow = await overflowReport(page)
    if (overflow) fail(`1440x900: horizontal overflow (${overflow})`)
    else log('1440x900: zero horizontal overflow')
    if (answerWrites !== 0) fail(`1440x900: ${answerWrites} write(s) happened from read-only artifact controls`)
    else log('1440x900: artifact interaction wrote nothing to the server')

    await root.scrollIntoViewIfNeeded()
    await settle(page)
    if (SHOTS) {
      await page.screenshot({ path: path.join(SHOTS, 'decision-artifacts-1440x900.png') })
      await root
        .locator('[data-testid="decision-artifact"][data-artifact-id="fx-quota-notices"]')
        .screenshot({ path: path.join(SHOTS, 'decision-artifacts-live-quota-1440x900.png') })
    }
    await captureChartShots(root, page, '1440x900')
    await captureDiffShots(root, page, '1440x900')
    await captureChecklistShots(root, page, '1440x900')
  } finally {
    reportErrors('1440x900', errors)
    await ctx.close()
  }
}

// ---- 3. 390x844 phone deep link: every GridRow stacks, zero overflow ----
{
  const { ctx, page, errors } = await newPage({ width: 390, height: 844 })
  try {
    await page.goto(`${BASE}/#/needs/fx-gate-other`)
    const pane = page.locator('main.am-main [data-testid="inbox-reading-pane"]')
    await pane.waitFor({ state: 'visible', timeout: 10000 })
    const root = pane.locator('[data-testid="decision-artifacts"]')
    await root.waitFor({ state: 'visible', timeout: 10000 })
    await settle(page)

    const count = await root.locator('[data-testid="decision-artifact"]').count()
    if (count !== 19) fail(`390x844: expected 19 artifacts, got ${count}`)
    const rows = await gridRowFacts(root)
    if (rows.length !== 4) fail(`390x844: expected 4 GridRows, got ${rows.length}`)
    for (const [i, row] of rows.entries()) {
      if (row.declared === '2') {
        if (row.tracks.length !== 1) {
          fail(`390x844: GridRow ${i} did not stack to one column (tracks=${JSON.stringify(row.tracks)})`)
        } else if (row.children.length > 1 && row.children.some((child) => child.x !== row.children[0].x)) {
          fail(`390x844: GridRow ${i} children are not stacked (${JSON.stringify(row.children)})`)
        }
      }
    }
    if (rows.length === 4 && rows.every((r) => r.declared !== '2' || r.tracks.length === 1)) {
      log('390x844: every 2-column GridRow stacks to one column on the phone')
    }
    const phoneKpi = root.locator('[data-testid="widget-kpi-strip"]')
    if ((await phoneKpi.count()) !== 1) {
      fail('390x844: kpi_strip artifact did not render on the phone card')
    } else {
      const phoneTracks = await phoneKpi
        .locator('[data-testid="kpi-strip-grid"]')
        .evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length)
      if (phoneTracks !== 2) fail(`390x844: kpi_strip rendered ${phoneTracks} grid columns, expected 2 on the phone`)
      else log('390x844: kpi_strip renders 2 responsive columns on the phone')
      const kpiOverflow = await phoneKpi.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
      if (kpiOverflow) fail('390x844: kpi_strip overflows its own box')
    }
    const phoneCharts = root.locator('[data-testid="widget-chart"]')
    if ((await phoneCharts.count()) !== 2) {
      fail(`390x844: expected 2 chart artifacts on the phone card, got ${await phoneCharts.count()}`)
    } else {
      for (const [type, id] of [['bar', 'fx-chart-bar'], ['line', 'fx-chart-line']]) {
        const chart = root.locator(`[data-testid="decision-artifact"][data-artifact-id="${id}"] [data-testid="widget-chart"]`)
        const overlap = await axisOverlapReport(chart)
        if (overlap) fail(`390x844: ${type} chart axis labels overlap (${overlap})`)
        const box = await chart.evaluate((el) => ({ width: el.clientWidth, scroll: el.scrollWidth }))
        if (box.scroll > box.width + 1) fail(`390x844: ${type} chart overflows its own box (${box.scroll} > ${box.width})`)
        const svgWidth = await chartSvgWidthReport(chart)
        if (svgWidth) fail(`390x844: ${type} chart ${svgWidth}`)
        const halo = await chartReferenceHaloReport(chart)
        if (halo) fail(`390x844: ${type} chart reference label halo is wrong (${halo})`)
      }
      log(`390x844: bar and line charts keep axis labels apart with no overflow, SVG width <= ${CHART_SVG_MAX_WIDTH}px and labelled reference halo on the phone`)
    }
    const phoneDiffIssues = await diffArtifactIssues(root)
    if (phoneDiffIssues.length) {
      for (const issue of phoneDiffIssues) fail(`390x844: ${issue}`)
    } else {
      log('390x844: diffs cap at 960px, stack before/after, scroll long lines inside the block and stay collapsed with no overflow')
    }
    const phoneChecklistIssues = await checklistArtifactIssues(root)
    if (phoneChecklistIssues.length) {
      for (const issue of phoneChecklistIssues) fail(`390x844: ${issue}`)
    } else {
      log('390x844: checklist artifacts keep icon + text status, wrap labels and cap at 760px with no overflow or gate controls')
    }
    if ((await root.locator('[data-testid="decision-live-live"]').count()) !== 4) {
      fail('390x844: live chrome missing on the phone card')
    }
    if ((await root.locator('[data-testid="decision-live-unavailable"]').count()) !== 1) {
      fail('390x844: Unavailable chrome missing on the phone card')
    }
    const quotaNotices = await root.locator('[data-testid="decision-live-quota-notice"]').allInnerTexts()
    if (
      quotaNotices.length !== 1 ||
      !quotaNotices[0].includes('openai') ||
      !quotaNotices[0].includes('quota lockout: 429 rate limit') ||
      /[{}"]/.test(quotaNotices[0])
    ) {
      fail(`390x844: live_quota object notice mismatch: ${JSON.stringify(quotaNotices)}`)
    } else {
      log('390x844: live_quota object notice renders readable text on the phone')
    }
    if ((await root.locator('[data-testid="decision-artifact-provenance"]').count()) !== 14) {
      fail('390x844: inline provenance missing on the phone card')
    }
    const overflow = await overflowReport(page)
    if (overflow) fail(`390x844: horizontal overflow (${overflow})`)
    else log('390x844: zero horizontal overflow')

    await root.scrollIntoViewIfNeeded()
    await settle(page)
    if (SHOTS) {
      await page.screenshot({ path: path.join(SHOTS, 'decision-artifacts-390x844.png') })
      await root
        .locator('[data-testid="decision-artifact"][data-artifact-id="fx-quota-notices"]')
        .screenshot({ path: path.join(SHOTS, 'decision-artifacts-live-quota-390x844.png') })
    }
    await captureChartShots(root, page, '390x844')
    await captureDiffShots(root, page, '390x844')
    await captureChecklistShots(root, page, '390x844')
  } finally {
    reportErrors('390x844', errors)
    await ctx.close()
  }
}

// ---- 4. Legacy v1.1 card: no decision_view means no decision-artifacts region ----
{
  const { ctx, page, errors } = await newPage({ width: 1440, height: 900 })
  try {
    const detail = await (await fetch(`${BASE}/api/detail/fx-gate-p0`)).json()
    if (detail.decision_view !== undefined) fail('legacy: fixture fx-gate-p0 unexpectedly carries decision_view')
    await page.goto(`${BASE}/#/needs/fx-gate-p0`)
    const pane = page.locator('main.am-main [data-testid="inbox-reading-pane"]')
    await pane.waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForFunction(
      () => (document.querySelector('main.am-main [data-testid="inbox-reading-pane"]')?.textContent || '').includes('Cut over the read replica?'),
      null,
      { timeout: 5000 },
    )
    await settle(page)
    const paneText = await pane.innerText()
    if ((await pane.locator('[data-testid="decision-artifacts"]').count()) !== 0) {
      fail('legacy: gate without decision_view rendered a decision-artifacts region')
    }
    if (!paneText.includes('Your decision') || !paneText.includes('Cut over to the replica') || !paneText.includes('Wait for primary')) {
      fail('legacy: v1.1 question options are missing')
    }
    if ((await pane.locator('[data-testid="ask-stepper"]').count()) !== 1) {
      fail('legacy: v1.1 stepper is missing')
    }
    const overflow = await overflowReport(page)
    if (overflow) fail(`legacy: horizontal overflow (${overflow})`)
    log('legacy: gate without decision_view stays the v1.1 card')
  } finally {
    reportErrors('legacy', errors)
    await ctx.close()
  }
}

// ---- 5. Invalid layout: client-side 1-column fallback + warning, all artifacts kept ----
{
  const { ctx, page, errors } = await newPage({ width: 1440, height: 900 })
  try {
    await page.route('**/api/detail/fx-gate-other', async (route) => {
      const res = await route.fetch()
      const body = await res.json()
      if (body.decision_view) {
        body.decision_view.layout = {
          catalog_version: 'decision-card-layout.v1',
          root: 'root',
          elements: {
            root: { type: 'Canvas', children: ['missing-node'] },
          },
        }
      }
      await route.fulfill({ response: res, json: body })
    })
    await page.goto(`${BASE}/#/needs/fx-gate-other`)
    const pane = page.locator('main.am-main [data-testid="inbox-reading-pane"]')
    await pane.waitFor({ state: 'visible', timeout: 10000 })
    const root = pane.locator('[data-testid="decision-artifacts"]')
    await root.waitFor({ state: 'visible', timeout: 10000 })
    await settle(page)
    const warning = root.locator('[data-testid="decision-artifact-warnings"]')
    await warning.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    const warnText = (await warning.count()) === 1 ? await warning.innerText() : ''
    if (!/1-column fallback/i.test(warnText)) {
      fail(`invalid-layout: missing 1-column fallback warning (got ${JSON.stringify(warnText.slice(0, 160))})`)
    }
    const count = await root.locator('[data-testid="decision-artifact"]').count()
    if (count !== 19) fail(`invalid-layout: expected all 19 artifacts in fallback, got ${count}`)
    const rows = await gridRowFacts(root)
    if (rows.some((r) => r.tracks.length !== 1)) {
      fail(`invalid-layout: fallback is not one column (tracks=${JSON.stringify(rows.map((r) => r.tracks.length))})`)
    } else {
      log('invalid-layout: warning + all 19 artifacts render in a one-column fallback')
    }
    const overflow = await overflowReport(page)
    if (overflow) fail(`invalid-layout: horizontal overflow (${overflow})`)
  } finally {
    reportErrors('invalid-layout', errors)
    await ctx.close()
  }
}

await browser.close()
if (failures.length) {
  console.error(`\n${failures.length} decision artifacts gate failure(s)`)
  process.exit(1)
}
console.log('\ndecision artifacts gate passed')
