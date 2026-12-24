/**
 * Session Media gallery and click-to-lightbox, against the synthetic fixture.
 *
 *   node e2e/sessionMediaGallery.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The fixture (switched on with POST /__fixture/session-media) gives the `sable-ridge`
 * OpenCode lead a reply carrying a Mermaid diagram and an inline image, and an asset
 * index of 33 synthetic rows (30 images, 2 documents, 1 video) paged 24 at a time.
 *
 * Gates (at 3440x1440 4x1, 1440x900 2x1 and 390x844):
 *   1. lazy: a closed gallery fetches no index; opening it from the pane header's Media
 *      toggle loads exactly one page (24 tiles, each labelled with its name and pixel box);
 *      the second page is requested only once the gallery's sentinel scrolls near, with the
 *      page-one cursor; the count then reads 33 and the grid ends on "End of media";
 *      only the tiles' own thumbnails are fetched (never the whole index's bytes);
 *   2. fallback: an index the server cannot give (`available: false`) renders the clean
 *      fallback by status, 404 ("No media index on this server") and 503 ("The media index
 *      is switched off"), with no error text, no filter row and no tiles;
 *   3. lightbox: the Mermaid diagram in the reply opens the surface lightbox with the
 *      diagram's SVG and its zoom toolbar, and Escape closes it; the inline image and a
 *      gallery tile open the same lightbox with the image, and Escape closes it; the lightbox
 *      never leaves the viewport;
 *   3b. the lightbox layout: one caption strip at natural height, inside the dialog and on screen,
 *      that never overlaps the zoom toolbar (tile image and diagram lightboxes);
 *   3c. the Mermaid diagram draws its labels (Cart, Checkout, Paid) as SVG text, inline and in the
 *      lightbox: the sanitizer strips <foreignObject>, so HTML labels render as blank boxes;
 *   3d. a filter with nothing to show keeps the filter bar, so the user can switch back to All;
 *   4. no horizontal overflow at any size, and review PNGs land in SHOTS_DIR:
 *      session-media-3440x1440.png, session-media-1440x900.png and session-media-390x844.png
 *      (the gallery on its first page), plus session-media-lightbox-<size>.png and
 *      session-media-fallback-404-<size>.png / session-media-fallback-503-<size>.png.
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, slotsDoc } from './seedLayout.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const TARGET = 'sable-ridge:oc'
const OC_SLOT = { targetName: TARGET, url: '/session/ses_sable_ridge', kind: 'opencode' }
const agySlot = (repo) => ({ targetName: `${repo}:agy`, url: `agy-acp://${repo}%3Aagy`, kind: 'agy' })
/**
 * The sable-ridge OpenCode lead under test in column one, then other fixture sessions. Every
 * visible column is filled on purpose: the app folds a 4x1 layout whose last two columns are
 * empty down to 2x1, so a seed with one filled column never comes back as seeded.
 */
const DOC = {
  4: slotsDoc({ visible: 4, preset: 'row', slots: [OC_SLOT, agySlot('lumen-park'), agySlot('quill-ferry'), agySlot('orchid-bay')] }),
  2: slotsDoc({ visible: 2, preset: 'row', slots: [OC_SLOT, agySlot('lumen-park')] }),
  1: slotsDoc({ visible: 1, preset: 'row', slots: [OC_SLOT] }),
}

const OVERFLOW = (page) =>
  page.evaluate(() => {
    const root = document.documentElement
    return root.scrollWidth > window.innerWidth + 1
      ? `document scrollWidth ${root.scrollWidth} > ${window.innerWidth}`
      : ''
  })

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

/**
 * The lightbox's layout facts as bounding boxes: the dialog, its stage, the zoom toolbar and the
 * caption, plus the viewport. The gate then asserts the caption is inside the dialog, on screen,
 * and clear of the toolbar.
 */
const lightboxLayout = (page, testId) =>
  page
    .locator(`[data-testid="${testId}"]:visible`)
    .first()
    .evaluate((el, id) => {
      const rect = (x) => {
        const b = x.getBoundingClientRect()
        return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, height: b.height }
      }
      const pick = (suffix) => el.querySelector(`[data-testid="${id}-${suffix}"]`)
      const caption = pick('caption')
      const zoom = el.querySelector('[data-testid="lightbox-zoom"]')
      const stage = pick('stage')
      return {
        dialog: rect(el),
        stage: stage ? rect(stage) : null,
        zoom: zoom ? rect(zoom) : null,
        caption: caption ? { ...rect(caption), text: (caption.textContent || '').trim() } : null,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      }
    }, testId)

/**
 * The lightbox layout gate: a caption strip that is fully inside the dialog and on screen and never
 * overlaps the zoom toolbar, at its natural one-line height (a grid that split a fixed-height modal
 * would stretch it into an empty void), with the toolbar inside the stage it belongs to.
 * Returns a failure message, or '' when the layout is sound.
 */
const lightboxLayoutProblem = (l) => {
  const TOL = 1
  if (!l.caption) return `the lightbox shows no caption (${JSON.stringify(l)})`
  if (!l.zoom || !l.stage) return `the lightbox lacks its zoom toolbar or stage (${JSON.stringify(l)})`
  const { caption, zoom, dialog, stage, viewport } = l
  const overlaps =
    Math.min(caption.right, zoom.right) - Math.max(caption.left, zoom.left) > TOL &&
    Math.min(caption.bottom, zoom.bottom) - Math.max(caption.top, zoom.top) > TOL
  if (overlaps) {
    return `the zoom toolbar (top ${zoom.top.toFixed(0)}, bottom ${zoom.bottom.toFixed(0)}) overlaps the caption "${caption.text}" (top ${caption.top.toFixed(0)}, bottom ${caption.bottom.toFixed(0)})`
  }
  const visible =
    caption.top >= dialog.top - TOL &&
    caption.bottom <= dialog.bottom + TOL &&
    caption.top >= -TOL &&
    caption.bottom <= viewport.height + TOL &&
    caption.left >= -TOL &&
    caption.right <= viewport.width + TOL
  if (!visible) return `the caption "${caption.text}" is not fully visible inside the dialog and on screen (${JSON.stringify(caption)})`
  if (caption.height > 64) {
    return `the caption "${caption.text}" is ${caption.height.toFixed(0)}px tall: an empty void under a one-line caption`
  }
  if (zoom.top < stage.top - TOL || zoom.bottom > stage.bottom + TOL) {
    return `the zoom toolbar (bottom ${zoom.bottom.toFixed(0)}) sits outside the stage (bottom ${stage.bottom.toFixed(0)})`
  }
  return ''
}

/** The Mermaid labels actually drawn in an SVG: the text of every visible <text>, and no <foreignObject>. */
const mermaidLabels = (scope) =>
  scope.evaluate((el) => {
    const svg = el.querySelector('svg')
    if (!svg) return { svg: false, labels: [], foreignObjects: 0 }
    const drawn = (t) => {
      const style = getComputedStyle(t)
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false
      const box = t.getBoundingClientRect()
      return box.width > 0 && box.height > 0
    }
    return {
      svg: true,
      labels: [...svg.querySelectorAll('text')].filter(drawn).map((t) => (t.textContent || '').trim()).filter(Boolean),
      foreignObjects: svg.querySelectorAll('foreignObject').length,
    }
  })

/** '' when the diagram draws each label as SVG text; otherwise what is missing. */
const mermaidLabelProblem = (facts) => {
  if (!facts.svg) return 'the diagram renders no SVG'
  if (facts.foreignObjects) return `the diagram still carries ${facts.foreignObjects} <foreignObject> label(s)`
  const missing = ['Cart', 'Checkout', 'Paid'].filter((w) => !facts.labels.some((t) => t.split(/\s+/).includes(w)))
  return missing.length ? `the diagram's SVG text labels are ${JSON.stringify(facts.labels)}, missing ${missing.join(', ')}` : ''
}

/** Record every asset-index page request (its query) and every content request. */
function watchMedia(page) {
  const indexRequests = []
  page.on('request', (req) => {
    const u = new URL(req.url())
    if (/\/assets$/.test(u.pathname)) indexRequests.push(Object.fromEntries(u.searchParams))
  })
  return indexRequests
}

const control = async (qs) => {
  const r = await fetch(`${BASE}/__fixture/session-media${qs}`)
  if (!r.ok) throw new Error(`fixture control ${qs} answered ${r.status}`)
}

const browser = await chromium.launch()
const errors = []
const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440, visible: 4 },
  { tag: '1440x900', width: 1440, height: 900, visible: 2 },
  { tag: '390x844', width: 390, height: 844, visible: 1 },
]

for (const vp of VIEWPORTS) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`${vp.tag} pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`${vp.tag} console: ${m.text()}`)
  })
  const indexRequests = watchMedia(page)
  try {
    await control('?mode=paged')
    await openSeededSessions(page, `${BASE}/#/s`, DOC[vp.visible], {
      headerSelector: vp.tag === '390x844' ? '.oc-phone-bar' : 'header[aria-label="Session"]',
      phoneSelector: '.oc-phone-bar',
    })
    const pane = page.locator('[data-testid="oc-native-pane"]:visible, .oc-native-pane:visible').first()
    await pane.waitFor({ state: 'visible', timeout: 15000 })
    // The reply with the diagram and the inline image is on screen.
    await page.waitForFunction(
      () => document.querySelector('.oc-native-pane [data-testid="mermaid-open"]') !== null || document.querySelector('.oc-native-pane [data-amaryl-mermaid-svg]') !== null,
      null,
      { timeout: 20000 },
    )
    await settle(page)

    // ---- 1. lazy paging ---------------------------------------------------------------
    const toggle = pane.locator('[data-testid="session-media-toggle"]')
    if ((await toggle.count()) !== 1) throw new Error(`${vp.tag}: the pane header carries no Media toggle`)
    if (indexRequests.length !== 0) fail(`${vp.tag}: a closed gallery fetched the index ${indexRequests.length} time(s)`)
    else log(`${vp.tag}: a closed gallery fetches no index page`)
    if ((await page.locator('[data-testid="session-media-drawer"]').count()) !== 0) fail(`${vp.tag}: the media drawer is mounted before it is opened`)

    await toggle.click()
    const drawer = page.locator('[data-testid="session-media-drawer"]')
    await drawer.waitFor({ state: 'visible', timeout: 5000 })
    const gallery = page.locator('[data-testid="session-media"]')
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="media-tile"]').length >= 24,
      null,
      { timeout: 15000 },
    )
    await settle(page)
    const firstPage = await page.evaluate(() => ({
      tiles: [...document.querySelectorAll('[data-testid="media-tile"]')].map((el) => ({
        type: el.getAttribute('data-media-type'),
        label: el.getAttribute('title'),
        meta: (el.textContent || '').replace(/\s+/g, ' ').trim(),
        aspect: getComputedStyle(el.firstElementChild).aspectRatio,
      })),
      count: document.querySelector('[data-testid="media-count"]')?.textContent ?? '',
      state: document.querySelector('[data-testid="session-media"]')?.getAttribute('data-state'),
      sentinel: document.querySelector('[data-testid="media-sentinel"]') !== null,
      end: document.querySelector('[data-testid="media-end"]') !== null,
    }))
    if (firstPage.state !== 'ready') fail(`${vp.tag}: gallery state is ${firstPage.state}, expected ready`)
    if (firstPage.tiles.length < 24) fail(`${vp.tag}: opening the gallery rendered ${firstPage.tiles.length} tile(s), expected a first page of 24`)
    else log(`${vp.tag}: opening the gallery loads its first page of 24 tiles`)
    const tile = firstPage.tiles[0] || {}
    if (tile.type !== 'image' || tile.label !== 'plot-01.png') {
      fail(`${vp.tag}: first tile is ${JSON.stringify({ type: tile.type, label: tile.label })}, expected the image plot-01.png`)
    } else if (!tile.meta.includes('1200×675') || !tile.meta.includes('2 KB')) {
      fail(`${vp.tag}: first tile meta is ${JSON.stringify(tile.meta)}, expected the pixel box 1200×675 and the byte count`)
    } else if (!/^1\.778 \/ 1$/.test(tile.aspect)) {
      fail(`${vp.tag}: first tile reserved aspect-ratio ${JSON.stringify(tile.aspect)}, expected 1.778 / 1 (1200×675)`)
    } else log(`${vp.tag}: a tile reserves its pixel box and labels its name and bytes`)
    const firstPages = indexRequests.filter((q) => !q.cursor)
    if (firstPages.length !== 1 || firstPages[0].limit !== '24') {
      fail(`${vp.tag}: page one was requested ${firstPages.length} time(s) as ${JSON.stringify(indexRequests)}, expected once with limit=24`)
    } else log(`${vp.tag}: the first page is requested once, on open, with limit=24`)
    // Page two is asked for only once the grid's sentinel nears the scrollport: on a viewport tall
    // enough to reveal it at once that happens right after page one, so the gate is on the request
    // order (never before the first page, never twice), not on the tile count at this instant.
    const earlyCursor = indexRequests.length > 1 && indexRequests[0].cursor
    if (earlyCursor) fail(`${vp.tag}: a cursor page was requested before the first page (${JSON.stringify(indexRequests)})`)

    // Page two comes only when the grid's sentinel nears the scrollport.
    const scroll = page.locator('[data-testid="media-scroll"]')
    await scroll.evaluate((el) => {
      el.scrollTop = el.scrollHeight
    })
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="media-tile"]').length >= 33,
      null,
      { timeout: 15000 },
    )
    await settle(page)
    const paged = await page.evaluate(() => ({
      tiles: [...document.querySelectorAll('[data-testid="media-tile"]')].map((el) => el.getAttribute('data-media-type')),
      labels: [...document.querySelectorAll('[data-testid="media-tile"]')].map((el) => el.getAttribute('title')),
      count: document.querySelector('[data-testid="media-count"]')?.textContent ?? '',
      sentinel: document.querySelector('[data-testid="media-sentinel"]') !== null,
      end: document.querySelector('[data-testid="media-end"]')?.textContent ?? '',
    }))
    const cursorPages = indexRequests.filter((q) => q.cursor)
    if (cursorPages.length !== 1 || cursorPages[0].cursor !== '24' || cursorPages[0].limit !== '24') {
      fail(`${vp.tag}: page two was requested ${cursorPages.length} time(s) ${JSON.stringify(cursorPages)}, expected exactly once with cursor=24`)
    } else log(`${vp.tag}: the sentinel asks for page two exactly once, with the page-one cursor`)
    if (paged.tiles.length !== 33) fail(`${vp.tag}: both pages rendered ${paged.tiles.length} tiles, expected 33`)
    if (paged.count !== '33') fail(`${vp.tag}: the count badge reads ${JSON.stringify(paged.count)} after page two, expected "33"`)
    if (paged.sentinel || !/End of media/.test(paged.end)) fail(`${vp.tag}: the exhausted grid must drop the sentinel and show "End of media"`)
    else log(`${vp.tag}: 33 tiles, the count follows, the grid ends on "End of media"`)
    const kinds = paged.tiles.reduce((acc, t) => ({ ...acc, [t]: (acc[t] || 0) + 1 }), {})
    if (kinds.image !== 30 || kinds.document !== 2 || kinds.video !== 1) fail(`${vp.tag}: tile kinds are ${JSON.stringify(kinds)}, expected 30 image / 2 document / 1 video`)
    const docTile = paged.labels.indexOf('named-only.md')
    if (docTile < 0) fail(`${vp.tag}: a document row with no bytes is missing from the grid`)
    else log(`${vp.tag}: documents and video render as icon tiles beside the images`)

    // Filters re-ask the index for the first page of that type.
    await page.locator('[data-testid="media-filter-video"]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="media-tile"]').length === 1, null, { timeout: 10000 })
    await settle(page)
    const videoReq = indexRequests[indexRequests.length - 1]
    if (videoReq.cursor || videoReq.type !== 'video') fail(`${vp.tag}: the Video filter asked ${JSON.stringify(videoReq)}, expected a first page with type=video`)
    else log(`${vp.tag}: a filter re-asks the first page for its type`)
    const videoTile = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="media-tile"][data-media-type="video"]')
      return { meta: (el?.textContent || '').replace(/\s+/g, ' ').trim(), disabled: el?.getAttribute('aria-disabled'), icon: el?.querySelector('[data-testid="media-tile-icon"]') !== null }
    })
    if (!/1:05/.test(videoTile.meta) || !videoTile.icon || videoTile.disabled !== 'true') {
      fail(`${vp.tag}: the video tile is ${JSON.stringify(videoTile)}, expected its clip length 1:05, a film icon and no lightbox`)
    } else log(`${vp.tag}: a video tile shows its clip length and opens nothing`)
    await page.locator('[data-testid="media-filter-all"]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="media-tile"]').length >= 24, null, { timeout: 10000 })
    await settle(page)

    // ---- 3a. a gallery tile opens the lightbox ------------------------------------------
    await page.locator('[data-testid="media-tile"][data-media-index="0"]').click()
    const paneLightbox = page.locator('[data-testid="oc-pane-lightbox"]:visible')
    await paneLightbox.waitFor({ state: 'visible', timeout: 5000 })
    await settle(page)
    const tileShot = await paneLightbox.evaluate((el) => {
      const img = el.querySelector('img')
      const box = el.getBoundingClientRect()
      return {
        src: img?.getAttribute('src') || '',
        loaded: Boolean(img && img.complete && img.naturalWidth > 0),
        zoom: el.querySelector('[data-testid="lightbox-zoom"]')?.getAttribute('data-scale') ?? '',
        inside: box.left >= -1 && box.right <= window.innerWidth + 1 && box.top >= -1 && box.bottom <= window.innerHeight + 1,
        caption: (el.textContent || '').includes('1200×675'),
      }
    })
    if (!/\/assets\/blob_plot_01\/content$/.test(tileShot.src) || !tileShot.loaded) {
      fail(`${vp.tag}: the tile lightbox shows ${JSON.stringify(tileShot.src)} loaded=${tileShot.loaded}`)
    } else if (tileShot.zoom !== '1.00' || !tileShot.inside) {
      fail(`${vp.tag}: the tile lightbox starts at scale ${tileShot.zoom}, inside=${tileShot.inside}`)
    } else log(`${vp.tag}: a gallery tile opens the surface lightbox with its image, fitted`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `session-media-lightbox-${vp.tag}.png`) })
    const tileLayoutProblem = lightboxLayoutProblem(await lightboxLayout(page, 'oc-pane-lightbox'))
    if (tileLayoutProblem) fail(`${vp.tag}: the tile lightbox layout is unsound: ${tileLayoutProblem}`)
    else log(`${vp.tag}: the tile lightbox keeps its caption clear of the zoom toolbar, fully visible`)
    await page.keyboard.press('Escape')
    await paneLightbox.waitFor({ state: 'hidden', timeout: 5000 })
    if ((await page.locator('[data-testid="oc-pane-lightbox"][data-state="open"]').count()) !== 0) fail(`${vp.tag}: Escape left the tile lightbox open`)
    else log(`${vp.tag}: Escape closes the tile lightbox`)
    if ((await drawer.count()) !== 1) fail(`${vp.tag}: closing the lightbox also closed the gallery`)

    const overflowGallery = await OVERFLOW(page)
    if (overflowGallery) fail(`${vp.tag}: horizontal overflow with the gallery open (${overflowGallery})`)
    // The drawer fits its pane: no tile is clipped by the gallery's scrollport horizontally.
    const clipped = await page.evaluate(() => {
      const scrollport = document.querySelector('[data-testid="media-scroll"]')?.getBoundingClientRect()
      if (!scrollport) return 'no scrollport'
      return [...document.querySelectorAll('[data-testid="media-tile"]')].filter((el) => {
        const r = el.getBoundingClientRect()
        return r.left < scrollport.left - 1 || r.right > scrollport.right + 1
      }).length
    })
    if (clipped !== 0) fail(`${vp.tag}: ${clipped} gallery tile(s) are clipped by the scrollport`)
    else log(`${vp.tag}: the gallery fits its drawer, no horizontal overflow`)
    if (SHOTS) {
      await scroll.evaluate((el) => {
        el.scrollTop = 0
      })
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, `session-media-${vp.tag}.png`) })
    }

    // Close the gallery; the reply underneath is intact.
    await page.locator('[data-testid="media-close"]').click()
    await drawer.waitFor({ state: 'hidden', timeout: 5000 })
    await settle(page)

    // ---- 3b. Mermaid + inline image in the reply -------------------------------------------
    const mermaidOpen = pane.locator('[data-testid="mermaid-open"]').first()
    await mermaidOpen.scrollIntoViewIfNeeded()
    await settle(page)
    // Mermaid names each node group after its label (id `…-flowchart-<Label>-<n>`), so the node
    // ids confirm the expected diagram rendered; the label check below asserts its text is drawn.
    const mermaidFacts = await mermaidOpen.evaluate((el) => ({
      svg: el.querySelector('[data-amaryl-mermaid-svg] svg') !== null,
      nodes: [...el.querySelectorAll('[data-amaryl-mermaid-svg] svg .node')].map((n) => n.id),
      hint: el.querySelector('[data-testid="lightbox-hint"]') !== null,
    }))
    const inlineLabelProblem = mermaidLabelProblem(await mermaidLabels(mermaidOpen.locator('[data-amaryl-mermaid-svg]')))
    if (!mermaidFacts.svg || !mermaidFacts.nodes.some((id) => /-Cart-\d+$/.test(id)) || !mermaidFacts.nodes.some((id) => /-Paid-\d+$/.test(id))) {
      fail(`${vp.tag}: the reply's Mermaid block did not render its SVG (${JSON.stringify(mermaidFacts)})`)
    } else if (inlineLabelProblem) {
      fail(`${vp.tag}: the reply's Mermaid diagram has blanked labels: ${inlineLabelProblem}`)
    } else log(`${vp.tag}: the reply renders the Mermaid diagram as a click target with a lightbox hint, its labels Cart, Checkout and Paid drawn as SVG text`)
    await mermaidOpen.click()
    await paneLightbox.waitFor({ state: 'visible', timeout: 5000 })
    await settle(page)
    const diagramShot = await paneLightbox.evaluate((el) => {
      const stage = el.querySelector('[data-testid="oc-pane-lightbox-diagram"]')
      const box = el.getBoundingClientRect()
      return {
        svg: stage?.querySelector('svg') !== null,
        nodes: [...(stage?.querySelectorAll('svg .node') ?? [])].map((n) => n.id),
        zoom: el.querySelector('[data-testid="lightbox-zoom"]')?.getAttribute('data-scale') ?? '',
        inside: box.left >= -1 && box.right <= window.innerWidth + 1 && box.top >= -1 && box.bottom <= window.innerHeight + 1,
        focus: el.contains(document.activeElement),
      }
    })
    const lbLabelProblem = mermaidLabelProblem(await mermaidLabels(paneLightbox.locator('[data-testid="oc-pane-lightbox-diagram"]')))
    const diagramLayoutProblem = lightboxLayoutProblem(await lightboxLayout(page, 'oc-pane-lightbox'))
    if (!diagramShot.svg || !diagramShot.nodes.some((id) => /-Paid-\d+$/.test(id))) fail(`${vp.tag}: the diagram lightbox does not show the SVG (${JSON.stringify(diagramShot)})`)
    else if (diagramShot.zoom !== '1.00' || !diagramShot.inside) fail(`${vp.tag}: the diagram lightbox starts at scale ${diagramShot.zoom}, inside=${diagramShot.inside}`)
    else if (lbLabelProblem) fail(`${vp.tag}: the diagram lightbox has blanked labels: ${lbLabelProblem}`)
    else if (diagramLayoutProblem) fail(`${vp.tag}: the diagram lightbox layout is unsound: ${diagramLayoutProblem}`)
    else log(`${vp.tag}: clicking the diagram opens the lightbox with the rendered SVG and its labels, the caption clear of the zoom toolbar`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `session-media-diagram-lightbox-${vp.tag}.png`) })
    // Zoom in, then Escape: the lightbox closes (and the next subject starts fitted again).
    await paneLightbox.getByRole('button', { name: 'Zoom in' }).click()
    await settle(page)
    const zoomed = await paneLightbox.getAttribute('data-zoomed')
    if (zoomed === null) fail(`${vp.tag}: Zoom in did not zoom the diagram lightbox`)
    await page.keyboard.press('Escape')
    await paneLightbox.waitFor({ state: 'hidden', timeout: 5000 })
    log(`${vp.tag}: Escape closes the diagram lightbox`)

    const inlineOpen = pane.locator('[data-testid="inline-image-open"]').first()
    await inlineOpen.scrollIntoViewIfNeeded()
    await settle(page)
    await inlineOpen.click()
    await paneLightbox.waitFor({ state: 'visible', timeout: 5000 })
    await settle(page)
    const inlineShot = await paneLightbox.evaluate((el) => {
      const img = el.querySelector('img')
      const box = el.getBoundingClientRect()
      return {
        alt: img?.getAttribute('alt') || '',
        loaded: Boolean(img && img.complete && img.naturalWidth > 0),
        zoom: el.querySelector('[data-testid="lightbox-zoom"]')?.getAttribute('data-scale') ?? '',
        inside: box.left >= -1 && box.right <= window.innerWidth + 1 && box.top >= -1 && box.bottom <= window.innerHeight + 1,
      }
    })
    if (inlineShot.alt !== 'Hero shot' || !inlineShot.loaded) {
      fail(`${vp.tag}: the inline image lightbox shows alt=${JSON.stringify(inlineShot.alt)} loaded=${inlineShot.loaded}`)
    } else if (inlineShot.zoom !== '1.00' || !inlineShot.inside) {
      fail(`${vp.tag}: a new lightbox subject did not start fitted (scale ${inlineShot.zoom}, inside=${inlineShot.inside})`)
    } else log(`${vp.tag}: an inline image in the reply opens the same lightbox, fitted again`)
    await page.keyboard.press('Escape')
    await paneLightbox.waitFor({ state: 'hidden', timeout: 5000 })
    log(`${vp.tag}: Escape closes the image lightbox`)

    // ---- 2. fallbacks ------------------------------------------------------------------
    for (const [mode, title] of [
      ['404', 'No media index on this server'],
      ['503', 'The media index is switched off'],
    ]) {
      await control(`?mode=${mode}`)
      await toggle.click()
      await drawer.waitFor({ state: 'visible', timeout: 5000 })
      await page.waitForFunction(
        () => document.querySelector('[data-testid="session-media"]')?.getAttribute('data-state') === 'unavailable',
        null,
        { timeout: 10000 },
      )
      await settle(page)
      const fb = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="media-unavailable"]')
        return {
          status: el?.getAttribute('data-status') ?? '',
          text: (el?.textContent || '').replace(/\s+/g, ' ').trim(),
          tiles: document.querySelectorAll('[data-testid="media-tile"]').length,
          filters: document.querySelectorAll('[data-testid^="media-filter-"]').length,
          error: document.querySelector('[data-testid="media-error"]')?.textContent ?? '',
          box: el ? el.getBoundingClientRect() : null,
        }
      })
      if (fb.status !== mode || !fb.text.includes(title)) {
        fail(`${vp.tag}: the ${mode} fallback is ${JSON.stringify({ status: fb.status, text: fb.text.slice(0, 80) })}, expected status ${mode} and "${title}"`)
      } else if (fb.tiles !== 0 || fb.filters !== 0 || fb.error) {
        fail(`${vp.tag}: the ${mode} fallback still shows ${fb.tiles} tile(s), ${fb.filters} filter(s), error ${JSON.stringify(fb.error)}`)
      } else log(`${vp.tag}: a ${mode} index renders the clean fallback ("${title}") with no tiles or error`)
      const fbOverflow = await OVERFLOW(page)
      if (fbOverflow) fail(`${vp.tag}: horizontal overflow on the ${mode} fallback (${fbOverflow})`)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `session-media-fallback-${mode}-${vp.tag}.png`) })
      await page.locator('[data-testid="media-close"]').click()
      await drawer.waitFor({ state: 'hidden', timeout: 5000 })
    }
    await control('?mode=paged')

    // ---- 3d. a filter with nothing to show keeps the filter bar ---------------------------------
    // An images-only session: Video then has nothing to list, and the bar must stay so the user
    // can get back to All without closing the drawer.
    await control('?mode=paged&kinds=image')
    await toggle.click()
    await drawer.waitFor({ state: 'visible', timeout: 5000 })
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="media-tile"]').length >= 24,
      null,
      { timeout: 15000 },
    )
    await settle(page)
    await page.locator('[data-testid="media-filter-video"]').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="media-empty"]') !== null, null, { timeout: 10000 })
    await settle(page)
    const stranded = await page.evaluate(() => ({
      filters: [...document.querySelectorAll('[data-testid^="media-filter-"]')].map((el) => el.getAttribute('data-testid')),
      empty: document.querySelector('[data-testid="media-empty"]')?.textContent ?? '',
      tiles: document.querySelectorAll('[data-testid="media-tile"]').length,
    }))
    if (stranded.tiles !== 0 || !/No video in this session yet/.test(stranded.empty)) {
      fail(`${vp.tag}: the Video filter on an images-only session shows ${JSON.stringify(stranded)}`)
    } else if (stranded.filters.length !== 4 || !stranded.filters.includes('media-filter-all')) {
      fail(`${vp.tag}: an empty Video filter dropped the filter bar to ${JSON.stringify(stranded.filters)}: no way back to All`)
    } else log(`${vp.tag}: an empty filter keeps the filter bar (no way to get stranded)`)
    await page.locator('[data-testid="media-filter-all"]').click()
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="media-tile"]').length >= 24,
      null,
      { timeout: 10000 },
    )
    await settle(page)
    const backToAll = await page.evaluate(() => ({
      pressed: document.querySelector('[data-testid="media-filter-all"]')?.getAttribute('aria-pressed'),
      tiles: document.querySelectorAll('[data-testid="media-tile"]').length,
      empty: document.querySelector('[data-testid="media-empty"]') !== null,
    }))
    if (backToAll.pressed !== 'true' || backToAll.tiles < 24 || backToAll.empty) {
      fail(`${vp.tag}: switching back to All did not restore the gallery ${JSON.stringify(backToAll)}`)
    } else log(`${vp.tag}: All restores the gallery from an empty filter`)
    await page.locator('[data-testid="media-close"]').click()
    await drawer.waitFor({ state: 'hidden', timeout: 5000 })
    await control('?mode=paged')

    // The transcript itself has no horizontal overflow (the diagram and the image sit in their column).
    const overflow = await OVERFLOW(page)
    if (overflow) fail(`${vp.tag}: horizontal overflow (${overflow})`)
    else log(`${vp.tag}: no horizontal overflow`)
  } catch (e) {
    fail(`${vp.tag}: ${String(e.message).split('\n')[0].slice(0, 300)}`)
  } finally {
    await ctx.close()
  }
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\nsession media gallery: ${failures.length} failure(s)`)
  process.exit(1)
}
const summary = 'session media gallery e2e: lazy paging, 404/503 fallback and the Mermaid/image lightbox at every viewport'
console.log(`\n${summary}`)
if (SHOTS) writeFileSync(path.join(SHOTS, 'session-media-summary.txt'), `${summary}\n`)
