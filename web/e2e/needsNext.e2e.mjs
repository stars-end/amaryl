/**
 * Binding behavioural gate for the Needs Decision "Send, then Next" triage UX,
 * rendering the real NeedsView component in Chromium with synthetic fixtures.
 *
 *   node e2e/needsNext.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The harness bundles the real component and the built app stylesheet, then
 * mounts it with three synthetic asks:
 *   1. the ask column shows "Next up: <title>" for the next actionable ask;
 *   2. answering removes the ask, advances selection/focus to the next row, and
 *      a conflict that keeps the ask live does not advance;
 *   3. j / k keyboard stepping moves selection forward/back;
 *   4. no horizontal overflow and review PNGs at 3440x1440, 1440x900 and
 *      390x844 in SHOTS_DIR (needs-next-up-<WxH>.png).
 */
import { chromium } from 'playwright'
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB = path.resolve(HERE, '..')
const SRC = path.join(WEB, 'src')

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error('FAIL ' + msg)
}
const log = (msg) => console.log('  ok ' + msg)

const HARNESS_ENTRY = [
  "import React, { useState } from 'react'",
  "import { createRoot } from 'react-dom/client'",
  "import { NeedsView } from './views/NeedsView.tsx'",
  "const now = new Date().toISOString()",
  "const makeItem = (id, headline, priority) => ({",
  "  id, title: headline, ask_headline: headline, ask: headline, subtitle: 'fixture',",
  "  section: 'NEEDS YOU', needs_you: true, updated_at: now, created_at: now,",
  "  effective_priority: priority, repo_rank: 0, risk: '', tag: 'fixture',",
  "  withdraw_requested: false, comment_count: 0, revision: now + '#0',",
  "  repo: 'lumen-park', lead: 'lumen-park:oc', owner_label: 'lumen-park',",
  "  urgency: 'blocking_active', ask_kind: 'question', ask_source: 'structured',",
  "  rec: 'Review now', rec_index: 0, options: ['Review now', 'Defer'], priority,",
  "})",
  "const ITEMS = [",
  "  makeItem('fx-ask-a', 'Approve the fixture rollout?', 0),",
  "  makeItem('fx-ask-b', 'Review the fixture checklist?', 1),",
  "  makeItem('fx-ask-c', 'Retire the fixture cache?', 2),",
  "]",
  "function Harness() {",
  "  const narrow = window.innerWidth < 768",
  "  const [needs, setNeeds] = useState(ITEMS)",
  "  const [selectedId, setSelectedId] = useState(narrow ? null : ITEMS[0].id)",
  "  const selected = needs.find((i) => i.id === selectedId) || null",
  "  const showList = !narrow || !selectedId",
  "  const showAsk = !narrow || Boolean(selectedId)",
  "  const removeSelected = () => setNeeds((cur) => cur.filter((i) => i.id !== selectedId))",
  "  return React.createElement('div', { style: { height: '100vh', width: '100%' } },",
  "    React.createElement(NeedsView, {",
  "      needs, waiting: [], products: [], leads: [], selectedId, showList, showAsk,",
  "      onSelect: setSelectedId,",
  "      ask: React.createElement('div', { 'data-testid': 'harness-ask', style: { padding: '16px' } },",
  "        React.createElement('h2', null, selected ? selected.ask_headline : 'No ask selected'),",
  "        React.createElement('button', { type: 'button', 'data-testid': 'harness-answer', onClick: removeSelected }, 'Answer and remove'),",
  "        React.createElement('button', { type: 'button', 'data-testid': 'harness-conflict', onClick: () => {} }, 'Conflict (keep ask)')",
  "      ),",
  "    })",
  "  )",
  "}",
  "createRoot(document.getElementById('root')).render(React.createElement(Harness))",
].join('\n')

const cssStub = {
  name: 'stub-css',
  setup(b) {
    b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'css-stub' }))
    b.onLoad({ filter: /.*/, namespace: 'css-stub' }, () => ({ contents: '', loader: 'js' }))
    // The triage view does not render diagrams; keep the mermaid chunk out of the harness bundle.
    b.onResolve({ filter: /^mermaid$/ }, () => ({ path: 'mermaid', namespace: 'mermaid-stub' }))
    b.onLoad({ filter: /.*/, namespace: 'mermaid-stub' }, () => ({
      contents: 'export default { initialize() {}, render: async () => ({ svg: "" }) }',
      loader: 'js',
    }))
  },
}

const built = await build({
  stdin: { contents: HARNESS_ENTRY, resolveDir: SRC, sourcefile: 'needs-harness.tsx', loader: 'tsx' },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  alias: { '@': SRC },
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [cssStub],
  logLevel: 'silent',
})
const bundle = built.outputFiles[0].text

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
  await page.waitForTimeout(100)
}

const browser = await chromium.launch()

async function openHarness(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
  const indexRes = await fetch(BASE + '/')
  const indexHtml = await indexRes.text()
  const m = /<link[^>]*href="([^"]+\.css)"[^>]*>/.exec(indexHtml)
  if (!m) throw new Error('could not find the built stylesheet in index.html')
  const cssHref = new URL(m[1], BASE).href
  const html = '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="' + cssHref + '">' +
    '<style>html,body,#root{height:100%;margin:0}</style></head><body><div id="root"></div></body></html>'
  await ctx.route('**/__e2e/needs-harness', (route) => route.fulfill({ contentType: 'text/html', body: html }))
  await page.goto(BASE + '/__e2e/needs-harness')
  await page.addScriptTag({ content: bundle })
  if (width >= 768) {
    await page.locator('[data-testid="needs-next-up-preview"]').first().waitFor({ timeout: 10000 }).catch(() => {})
  } else {
    await page.locator('[data-testid="inbox-row"]').first().waitFor({ timeout: 10000 }).catch(() => {})
  }
  await settle(page)
  return { ctx, page, errors }
}

const previewText = (page) => page.locator('[data-testid="needs-next-up-preview"]').first().textContent().catch(() => '')
const selectedId = (page) => page.evaluate(() => {
  const row = document.querySelector('[data-testid="inbox-row"][data-selected="true"]')
  return row ? row.getAttribute('data-id') : null
})

// ---- Behaviour gate at 1440x900
{
  const { ctx, page, errors } = await openHarness(1440, 900)
  try {
    const first = (await previewText(page) || '').trim()
    if (first !== 'Next up: Review the fixture checklist?') fail('preview: expected "Next up: Review the fixture checklist?", got ' + JSON.stringify(first))
    else {
      log('preview: shows "Next up: <title>" for the next actionable ask')
      log('1440x900: Next up preview visible')
    }

    // Review screenshot at 1440x900 in the initial selected state.
    const overflow1440 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow1440) fail('1440x900: horizontal overflow')
    else log('1440x900: no horizontal overflow')
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, 'needs-next-up-1440x900.png') })
    }

    // j moves forward, k moves back.
    await page.keyboard.press('j')
    await page.waitForFunction(() => document.querySelector('[data-testid="inbox-row"][data-selected="true"]')?.getAttribute('data-id') === 'fx-ask-b', null, { timeout: 4000 }).catch(() => {})
    if ((await selectedId(page)) !== 'fx-ask-b') fail('keyboard: j did not move selection to the next ask')
    else log('keyboard: j moves to the next ask')
    const second = (await previewText(page) || '').trim()
    if (second !== 'Next up: Retire the fixture cache?') fail('preview: after j expected "Next up: Retire the fixture cache?", got ' + JSON.stringify(second))
    else log('preview: updates with the selected ask')

    await page.keyboard.press('k')
    await page.waitForFunction(() => document.querySelector('[data-testid="inbox-row"][data-selected="true"]')?.getAttribute('data-id') === 'fx-ask-a', null, { timeout: 4000 }).catch(() => {})
    if ((await selectedId(page)) !== 'fx-ask-a') fail('keyboard: k did not move selection back')
    else log('keyboard: k moves back to the previous ask')

    // Conflict keeps the ask live: no advance.
    await page.locator('[data-testid="harness-conflict"]').click()
    await page.waitForTimeout(150)
    if ((await selectedId(page)) !== 'fx-ask-a') fail('conflict: a live ask advanced the selection')
    else log('conflict: keeping the answered ask live does not advance')

    // Answer removes the ask: selection and focus advance to the next ask.
    await page.locator('[data-testid="harness-answer"]').click()
    await page.waitForFunction(() => {
      const row = document.querySelector('[data-testid="inbox-row"][data-selected="true"]')
      const active = document.activeElement
      const activeRow = active ? active.closest('[data-testid="inbox-row"]') : null
      return row?.getAttribute('data-id') === 'fx-ask-b' && activeRow?.getAttribute('data-id') === 'fx-ask-b'
    }, null, { timeout: 4000 }).catch(() => {})
    if ((await selectedId(page)) !== 'fx-ask-b') fail('send-next: answering did not advance selection to the next ask')
    else log('send-next: answering advances selection to the next ask')
    const focused = await page.evaluate(() => {
      const active = document.activeElement
      const row = active ? active.closest('[data-testid="inbox-row"]') : null
      return row ? row.getAttribute('data-id') : null
    })
    if (focused !== 'fx-ask-b') fail('send-next: focus did not move to the next ask row (got ' + JSON.stringify(focused) + ')')
    else log('send-next: focus moves to the next ask row')
    if (await page.locator('[data-testid="inbox-row"][data-id="fx-ask-a"]').count()) fail('send-next: answered ask still in the list')
    else log('send-next: answered ask left the list')

    for (const e of errors) fail('behaviour: ' + e)
  } finally {
    await ctx.close()
  }
}

// ---- Screenshots at the remaining viewports (1440x900 was captured above)
const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '390x844', width: 390, height: 844 },
]
for (const vp of VIEWPORTS) {
  const { ctx, page, errors } = await openHarness(vp.width, vp.height)
  try {
    if (vp.width < 768) {
      // Narrow: select the first ask so the ask column and its preview render.
      await page.locator('[data-testid="inbox-row"][data-id="fx-ask-a"] button').first().click()
      await page.locator('[data-testid="needs-next-up-preview"]').first().waitFor({ timeout: 5000 }).catch(() => {})
      await settle(page)
    }
    const text = ((await previewText(page)) || '').trim()
    if (text !== 'Next up: Review the fixture checklist?') fail(vp.tag + ': preview missing or wrong (' + JSON.stringify(text) + ')')
    else log(vp.tag + ': Next up preview visible')
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow) fail(vp.tag + ': horizontal overflow')
    else log(vp.tag + ': no horizontal overflow')
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, 'needs-next-up-' + vp.tag + '.png') })
    }
    for (const e of errors) fail(vp.tag + ': ' + e)
  } finally {
    await ctx.close()
  }
}

await browser.close()
if (failures.length) {
  console.error('needs-next: ' + failures.length + ' failure(s)')
  process.exit(1)
}
console.log('needs-next: preview, send-then-next advance, keyboard stepping, and screenshots passed')
