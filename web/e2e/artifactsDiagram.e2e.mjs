/**
 * Binding behavioural gate for the editable `.diagram.json` artifact viewer.
 *
 *   node e2e/artifactsDiagram.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. hostile and oversized `.diagram.json` artifacts show a readable error
 *      and render no SVG at all;
 *   2. a valid diagram renders as an SVG (React elements only) with its nodes
 *      and edges, and the view zooms (buttons + wheel), pans and resets;
 *   3. dragging a node moves it by the exact world coordinates, renaming a
 *      node's label updates the SVG text, and edges can be added and removed;
 *   4. Export changes queues the exact canonical Markdown draft into the
 *      owning session's composer, opens lumen-park:oc, focuses the composer,
 *      and makes zero non-GET requests: nothing is sent;
 *   5. review PNGs at 3440x1440 (dpr 1), 1440x900 (dpr 2) and 390x844 into
 *      SHOTS_DIR (`artifacts-diagram-*.png`), with no overflow and a viewer
 *      header that holds one row on the phone.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs).
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import {
  ARTIFACT_DIAGRAM_FIXTURE_PATH,
  ARTIFACT_DIAGRAM_HOSTILE_PATH,
  ARTIFACT_DIAGRAM_OVERSIZED_PATH,
} from './artifactFixture.mjs'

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

const GALLERY = '[data-testid="artifacts-gallery"]'
const ROW = '[data-testid="gallery-row"]'
const VIEWER = '[data-testid="artifact-viewer"]'
const DIAGRAM = '[data-testid="diagram-json-viewer"]'
const SVG = '[data-testid="diagram-json-svg"]'
const ERROR = '[data-testid="diagram-json-error"]'
const NODE = '[data-testid="diagram-node"]'
const NODE_TEXT = '[data-testid="diagram-node-text"]'
const EDGE = '[data-testid="diagram-edge"]'
const EXPORT = '[data-testid="diagram-export-changes"]'
const DIAGRAM_TITLE = 'Checkout diagram'
const HOSTILE_TITLE = 'Hostile diagram'
const OVERSIZED_TITLE = 'Oversized diagram'

async function newPage(viewport, deviceScaleFactor = 1) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `artifacts-diagram-${name}.png`) }) : Promise.resolve())

/** Every request the page makes from here on, with its method. */
function recordRequests(page) {
  const seen = []
  const onRequest = (req) => seen.push({ method: req.method(), url: req.url() })
  page.on('request', onRequest)
  return { seen, stop: () => page.off('request', onRequest) }
}

/** Reset the fixture store to its seeded gallery, then ingest the diagram fixtures. */
async function resetAndSeed() {
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`fixture: reset answered ${reset.status}`)
  const ingest = async (title, file) => {
    const res = await fetch(`${BASE}/api/artifacts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: 'lumen-park',
        title,
        ownerTarget: 'lumen-park:oc',
        ownerHarness: 'opencode',
        files: [file],
      }),
    })
    if (!res.ok) {
      fail(`fixture: ${title} ingest answered ${res.status} (${await res.text()})`)
      return null
    }
    return res.json()
  }
  const diagram = await ingest(DIAGRAM_TITLE, ARTIFACT_DIAGRAM_FIXTURE_PATH)
  const hostile = await ingest(HOSTILE_TITLE, ARTIFACT_DIAGRAM_HOSTILE_PATH)
  const oversized = await ingest(OVERSIZED_TITLE, ARTIFACT_DIAGRAM_OVERSIZED_PATH)
  if (!diagram?.id || !hostile?.id || !oversized?.id) {
    fail('fixture: diagram manifests are missing')
    return null
  }
  return { diagram, hostile, oversized }
}

async function openGallery(page) {
  await page.goto(`${BASE}/#/artifacts`)
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(250)
}

async function openArtifact(page, title) {
  await page.locator(ROW, { hasText: title }).click()
  await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 })
}

/** Wait for the valid diagram's SVG and both of its fixture edges. */
async function waitForDiagram(page) {
  await page.locator(DIAGRAM).waitFor({ state: 'visible', timeout: 8000 })
  await page.locator(SVG).waitFor({ state: 'visible', timeout: 8000 })
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="diagram-node"]').length === 3 &&
      document.querySelectorAll('[data-testid="diagram-edge"]').length === 2,
    null,
    { timeout: 8000 },
  )
}

const nodePosition = (page, id) =>
  page.locator(`${NODE}[data-node-id="${id}"]`).evaluate((el) => ({
    x: Number(el.getAttribute('data-x')),
    y: Number(el.getAttribute('data-y')),
  }))

const viewTransform = (page) => page.locator(`${SVG} > g`).getAttribute('transform')

/** Assert the viewer header fits one row, controls inside and not overlapping. */
async function headerFits(page, label) {
  const fit = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="artifact-viewer"] header')
    if (!bar) return null
    const r = bar.getBoundingClientRect()
    const boxes = [...bar.querySelectorAll('button, h2')]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => {
        const b = el.getBoundingClientRect()
        return { id: el.getAttribute('data-testid') || el.tagName.toLowerCase(), x: b.x, right: b.right, top: b.top, bottom: b.bottom }
      })
    const overlaps = []
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i]
        const b = boxes[j]
        if (a.x < b.right - 0.5 && b.x < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) overlaps.push(`${a.id}/${b.id}`)
      }
    }
    return {
      inside: boxes.every((b) => b.x >= r.x - 0.5 && b.right <= r.right + 0.5),
      overlaps,
      oneRow: r.height <= Math.max(...boxes.map((b) => b.bottom - b.top)) + 5,
      titleWidth: (() => {
        const h = boxes.find((b) => b.id === 'h2')
        return h ? h.right - h.x : 0
      })(),
    }
  })
  if (!fit || !fit.inside || fit.overlaps.length || !fit.oneRow || fit.titleWidth < 40) {
    fail(`${label}: viewer header does not fit one row: ${JSON.stringify(fit)}`)
  } else {
    log(`${label}: the viewer header holds one row, controls inside and clear of each other`)
  }
}

// ---- 1–4. Hostile/oversized errors, editing, exact draft, no POST (1440x900, dpr 2) ----
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, 2)
  const seeded = await resetAndSeed()
  if (seeded) {
    await openGallery(page)

    // Hostile JSON: readable error, no SVG or node elements at all.
    await openArtifact(page, HOSTILE_TITLE)
    await page.locator(ERROR).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('hostile: no readable error was shown'))
    const hostileText = await page.locator(ERROR).innerText().catch(() => '')
    if (!/__proto__|forbidden/i.test(hostileText)) fail(`hostile: error is not readable about __proto__: ${JSON.stringify(hostileText)}`)
    else log('hostile: an own __proto__ key shows a readable error')
    if ((await page.locator(SVG).count()) !== 0 || (await page.locator(NODE).count()) !== 0) {
      fail('hostile: the hostile diagram still rendered SVG or nodes')
    } else {
      log('hostile: no SVG and no nodes rendered')
    }
    if (await page.evaluate(() => ({}).polluted === undefined)) log('hostile: prototype was not polluted')
    else fail('hostile: Object.prototype was polluted')

    // Oversized JSON: readable error before parsing, no SVG.
    await openArtifact(page, OVERSIZED_TITLE)
    await page.locator(ERROR).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('oversized: no readable error was shown'))
    const oversizedText = await page.locator(ERROR).innerText().catch(() => '')
    if (!/too large|too long|max/i.test(oversizedText)) fail(`oversized: error does not mention the size cap: ${JSON.stringify(oversizedText)}`)
    else log('oversized: the 300 KiB diagram is refused as too large')
    if ((await page.locator(SVG).count()) !== 0 || (await page.locator(NODE).count()) !== 0) {
      fail('oversized: the oversized diagram still rendered SVG or nodes')
    } else {
      log('oversized: no SVG and no nodes rendered')
    }

    // Valid diagram.
    await openArtifact(page, DIAGRAM_TITLE)
    await waitForDiagram(page)
    await page.waitForTimeout(200)
    if ((await page.locator(EDGE).count()) === 2) log('diagram: renders 3 nodes and 2 edges as SVG')
    const cartStart = await nodePosition(page, 'cart')
    if (cartStart.x !== 70 || cartStart.y !== 110) fail(`diagram: cart starts at ${JSON.stringify(cartStart)}, expected (70, 110)`)
    else log('diagram: fixture coordinates are preserved')

    // Zoom buttons, wheel zoom, pan and reset.
    const zoomLevel = () => page.locator('[data-testid="diagram-zoom-level"]').innerText()
    if ((await zoomLevel()) !== '100%') fail(`zoom: initial level is ${await zoomLevel()}, expected 100%`)
    await page.locator('[data-testid="diagram-zoom-in"]').click()
    if ((await zoomLevel()) !== '125%') fail(`zoom: zoom-in gave ${await zoomLevel()}, expected 125%`)
    else log('zoom: the zoom-in button raises the view to 125%')
    const canvasBox = await page.locator('[data-testid="diagram-canvas"]').boundingBox()
    if (canvasBox) {
      await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2)
      await page.mouse.wheel(0, -120)
      await page.waitForFunction(() => document.querySelector('[data-testid="diagram-zoom-level"]')?.textContent !== '125%', null, { timeout: 3000 }).catch(() => fail('zoom: the mouse wheel did not zoom'))
      if ((await zoomLevel()) !== '144%') fail(`zoom: wheel zoom gave ${await zoomLevel()}, expected 144%`)
      else log('zoom: the mouse wheel zooms around the pointer')
    } else {
      fail('zoom: could not measure the diagram canvas')
    }
    await page.locator('[data-testid="diagram-zoom-reset"]').click()
    if ((await zoomLevel()) !== '100%' || (await viewTransform(page)) !== 'translate(0 0) scale(1)') {
      fail(`zoom: reset left ${await zoomLevel()} / ${await viewTransform(page)}`)
    } else {
      log('zoom: Reset restores 100% and the identity transform')
    }

    // Pan by dragging empty canvas.
    if (canvasBox) {
      const panX = canvasBox.x + canvasBox.width * 0.5
      const panY = canvasBox.y + canvasBox.height - 28
      const before = await viewTransform(page)
      await page.mouse.move(panX, panY)
      await page.mouse.down()
      await page.mouse.move(panX + 36, panY - 22, { steps: 8 })
      await page.mouse.up()
      const after = await viewTransform(page)
      if (after === before || !/translate\((?!0 0)/.test(after)) fail(`pan: dragging the canvas did not pan (${before} -> ${after})`)
      else log(`pan: dragging the canvas pans the view (${after})`)
      await page.locator('[data-testid="diagram-zoom-reset"]').click()
    }

    // Drag the cart node by +45/+65 world units. Measure the SVG's screen scale so the
    // pointer delta is expressed in exact world units (allowing for sub-pixel pointer rounding).
    const scale = await page.evaluate(() => {
      const svg = document.querySelector('[data-testid="diagram-json-svg"]')
      const ctm = svg?.getScreenCTM()
      return ctm ? { a: ctm.a, d: ctm.d } : null
    })
    const nodeBox = await page.locator(`${NODE}[data-node-id="cart"]`).boundingBox()
    if (!scale || !nodeBox) {
      fail('drag: could not measure the SVG scale or the cart node')
    } else {
      const startX = nodeBox.x + nodeBox.width / 2
      const startY = nodeBox.y + nodeBox.height / 2
      await page.mouse.move(startX, startY)
      await page.mouse.down()
      await page.mouse.move(startX + 45 * scale.a, startY + 65 * scale.d, { steps: 10 })
      await page.mouse.up()
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="diagram-node"][data-node-id="cart"]')
          return el && Number(el.getAttribute('data-x')) > 100
        },
        null,
        { timeout: 3000 },
      ).catch(() => fail('drag: dragging the cart node did not move it'))
      const moved = await nodePosition(page, 'cart')
      if (Math.abs(moved.x - 115) > 1.5 || Math.abs(moved.y - 175) > 1.5) {
        fail(`drag: cart moved to ${JSON.stringify(moved)}, expected about (115, 175)`)
      } else {
        log(`drag: dragging the cart node moved it to (${moved.x}, ${moved.y})`)
      }
    }

    // Rename a node label; the SVG text updates and special characters stay text.
    await page.locator('[data-testid="diagram-node-label"][data-node-id="address"]').fill('Delivery & tax')
    const addressText = await page.locator(`${NODE}[data-node-id="address"] ${NODE_TEXT}`).textContent()
    if (addressText !== 'Delivery & tax') fail(`rename: SVG text is ${JSON.stringify(addressText)}, expected "Delivery & tax"`)
    else log('rename: editing a label updates the SVG text, escaped as text')

    // Add an edge (pay -> cart, label refund), then remove the address -> pay edge.
    await page.locator('[data-testid="diagram-edge-from"]').selectOption('pay')
    await page.locator('[data-testid="diagram-edge-to"]').selectOption('cart')
    await page.locator('[data-testid="diagram-edge-new-label"]').fill('refund')
    await page.locator('[data-testid="diagram-add-edge-button"]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="diagram-edge"]').length === 3, null, { timeout: 3000 }).catch(() => fail('edges: adding an edge did not add it'))
    const addedEdge = await page.locator('[data-testid="diagram-edge"][data-edge-id="e3"]').evaluate((el) => ({
      from: el.getAttribute('data-from'),
      to: el.getAttribute('data-to'),
      text: el.querySelector('[data-testid="diagram-edge-text"]')?.textContent ?? '',
    })).catch(() => null)
    if (!addedEdge || addedEdge.from !== 'pay' || addedEdge.to !== 'cart' || addedEdge.text !== 'refund') {
      fail(`edges: the added edge is wrong: ${JSON.stringify(addedEdge)}`)
    } else {
      log('edges: Add edge draws a new labelled edge (e3: pay -> cart "refund")')
    }
    await page.locator('[data-testid="diagram-edge-remove"][data-edge-id="e2"]').click()
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="diagram-edge"]').length === 2 && !document.querySelector('[data-testid="diagram-edge"][data-edge-id="e2"]'),
      null,
      { timeout: 3000 },
    ).catch(() => fail('edges: removing e2 did not remove it from the SVG'))
    if ((await page.locator('[data-testid="diagram-edge-remove"][data-edge-id="e2"]').count()) === 0) {
      log('edges: Remove deletes the edge from the SVG and the editor list')
    } else {
      fail('edges: e2 is still listed after Remove')
    }

    if (!(await noHorizontalOverflow(page))) fail('diagram-1440: horizontal overflow')
    else log('diagram-1440: no horizontal overflow')
    await shot(page, '1440x900')

    // Exact Export draft into the owning session composer; zero non-GET requests.
    const finalCart = await nodePosition(page, 'cart')
    const expectedDiagram = {
      version: 1,
      nodes: [
        { id: 'cart', label: 'Cart', x: finalCart.x, y: finalCart.y, w: 150, h: 60 },
        { id: 'address', label: 'Delivery & tax', x: 320, y: 110, w: 160, h: 60 },
        { id: 'pay', label: 'Payment', x: 580, y: 110, w: 140, h: 60 },
      ],
      edges: [
        { id: 'e1', from: 'cart', to: 'address', label: 'continue' },
        { id: 'e3', from: 'pay', to: 'cart', label: 'refund' },
      ],
    }
    const expectedDraft = [
      `## Diagram changes · ${DIAGRAM_TITLE}`,
      '```amaryl-diagram',
      JSON.stringify(expectedDiagram),
      '```',
    ].join('\n')

    const requests = recordRequests(page)
    await page.locator(EXPORT).click()
    await page.locator('[data-route="session"]').waitFor({ state: 'attached', timeout: 5000 }).catch(() => fail('export: Export changes did not open the owning session'))
    const composer = page.locator('textarea').first()
    await composer.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('export: no composer on screen after Export changes'))
    await page
      .waitForFunction((el) => el.value.trim() !== '', await composer.elementHandle(), { timeout: 5000 })
      .catch(() => fail('export: the composer stayed empty after Export changes'))
    const draft = await composer.inputValue().catch(() => '')
    await page.waitForTimeout(700)
    requests.stop()
    const writes = requests.seen.filter((r) => r.method !== 'GET')
    if (writes.length) {
      fail(`export: Export changes made ${writes.length} non-GET request(s); it must only draft:\n    ${writes.map((r) => `${r.method} ${r.url}`).join('\n    ')}`)
    } else {
      log('export: Export changes made no POST — everything stayed a draft')
    }
    if (draft !== expectedDraft) {
      fail(`export: composer draft differs from the exact expected Markdown\n--- expected ---\n${expectedDraft}\n--- actual ---\n${draft}`)
    } else {
      log(`export: the composer holds the exact canonical diagram draft (${draft.length} chars)`)
    }
    const owned = await page.locator('[data-session="lumen-park:oc"]').count()
    if (owned === 0) fail('export: the draft did not open the owning session lumen-park:oc')
    else log('export: the draft went to the owning session (lumen-park:oc)')
    const focused = await page.evaluate(() => document.activeElement?.tagName ?? null)
    if (focused !== 'TEXTAREA') fail(`export: focus is on ${focused}, expected the composer`)
    else log('export: the composer has focus, Send is the founder\'s next key')
  }
  await ctx.close()
}

// ---- 5a. 3440x1440 dpr 1 review PNG ----
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 }, 1)
  await resetAndSeed()
  await openGallery(page)
  await openArtifact(page, DIAGRAM_TITLE)
  await waitForDiagram(page)
  await page.waitForTimeout(500)
  if (!(await noHorizontalOverflow(page))) fail('diagram-3440: horizontal overflow')
  else log('diagram-3440: no horizontal overflow')
  await shot(page, '3440x1440')
  await ctx.close()
}

// ---- 5b. Phone 390x844: header one row, controls usable, no overflow, PNG ----
{
  const { ctx, page } = await newPage({ width: 390, height: 844 }, 1)
  await resetAndSeed()
  await openGallery(page)
  await openArtifact(page, DIAGRAM_TITLE)
  await waitForDiagram(page)
  await page.waitForTimeout(400)
  await headerFits(page, 'diagram-390')
  await page.locator('[data-testid="diagram-zoom-in"]').click()
  if ((await page.locator('[data-testid="diagram-zoom-level"]').innerText()) !== '125%') {
    fail('diagram-390: the phone zoom-in control did not reach 125%')
  } else {
    log('diagram-390: the phone zoom control is usable')
  }
  await page.locator('[data-testid="diagram-zoom-reset"]').click()
  if (!(await noHorizontalOverflow(page))) fail('diagram-390: horizontal overflow')
  else log('diagram-390: the phone diagram viewer has no horizontal overflow')
  const svgBox = await page.locator(SVG).boundingBox()
  if (!svgBox || svgBox.width < 200 || svgBox.height < 150) fail(`diagram-390: the SVG canvas is too small (${JSON.stringify(svgBox)})`)
  else log(`diagram-390: the SVG canvas is visible (${Math.round(svgBox.width)}x${Math.round(svgBox.height)})`)
  await shot(page, '390x844')
  await ctx.close()
}

await browser.close()

// Leave the shared fixture server as the other gallery specs expect it.
await fetch(`${BASE}/__fixture/reset`, { method: 'POST' }).catch(() => {})

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nartifacts diagram e2e: all gates passed')
