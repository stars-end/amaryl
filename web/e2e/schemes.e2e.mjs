/**
 * Binding behavioural gate for colour schemes (spec section 4).
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos and leads only, no real session, path or host.
 *
 *   node e2e/schemes.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. four adjacent 4x1 headers have distinct backgrounds (OKLCH delta on the
 *      rendered pixels, above the threshold in src/lib/schemes.ts);
 *   2. the active pane's frame is visible: a ring brighter than every neighbour;
 *   3. Appearance: the scheme and pane-tint choices set data-scheme / data-pane-tint
 *      on the root, change what is painted, and persist across a reload (per device);
 *   4. a filled accent control (the primary Button) paints >= 4.5:1 between its computed text
 *      colour and the colour behind the text, in every scheme, at rest and on hover;
 *   5. active states that paint `bg-accent` (transcript text size S/M/L, the Feed rail's active
 *      tab, the phone session switcher's current row) and the composer's Send button are >= 4.5:1
 *      in every scheme;
 *   6. with SHOTS_DIR: three PNGs per scheme (3440x1440, 1440x900, 390x844), named by scheme.
 */
import { chromium } from 'playwright'
import { mkdirSync, readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import path from 'node:path'
import { waitForLiveSlots, waitForSessionModel } from './slotsDocument.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

/** The scheme list and threshold, read from the source so this gate cannot drift from the app. */
const schemesSrc = readFileSync(new URL('../src/lib/schemes.ts', import.meta.url), 'utf8')
const between = (re) => re.exec(schemesSrc)?.[1]
const SCHEMES = /\[([^\]]+)\] as const/.exec(schemesSrc)[1].replace(/['\s]/g, '').split(',')
const DEFAULT_SCHEME = /DEFAULT_SCHEME: SchemeName = '([\w-]+)'/.exec(schemesSrc)[1]
const HEADER_DELTA = Number(/\bHEADER_DELTA = ([\d.]+)/.exec(schemesSrc)[1])
const PANES = [
  { targetName: 'lumen-park:agy', url: 'agy-acp://lumen-park%3Aagy', kind: 'agy' },
  { targetName: 'lumen-park:oc', url: '/session/ses_lumen_park', kind: 'opencode' },
  { targetName: 'quill-ferry:agy', url: 'agy-acp://quill-ferry%3Aagy', kind: 'agy' },
  { targetName: 'orchid-bay:agy', url: 'agy-acp://orchid-bay%3Aagy', kind: 'agy' },
]

const browser = await chromium.launch()
const errors = []
const openContexts = new Set()

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  openContexts.add(ctx)
  ctx.on('close', () => openContexts.delete(ctx))
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  return { ctx, page }
}

async function gate(name, fn) {
  console.log(`\n== ${name} ==`)
  try {
    await fn()
  } catch (e) {
    fail(`${name.split(' ')[0]}: ${String(e.message).split('\n')[0].slice(0, 220)}`)
  }
  for (const ctx of openContexts) await ctx.close().catch(() => {})
}

/** Open Sessions on a fresh origin seeded before the app boots, with the four sample repos in one row. */
const window_width = (page) => page.evaluate(() => window.innerWidth)

async function openQuad(page, appearance, { visible = 4, slots = PANES } = {}) {
  // Seed on a same-origin response that does not boot the app: seeding after an app boot can
  // race the first page's own storage write, which then wins on reload.
  await page.goto(`${BASE}/api/health`)
  await page.evaluate(
    ({ slots, appearance, visible }) => {
      // One layout per viewport tier: the four-in-a-row layout is written to the profile of the
      // tier this window is in, since the app restores that profile (and defaults the others).
      const tier = window.innerWidth >= 2200 ? 'ultrawide' : window.innerWidth >= 1024 ? 'laptop' : 'phone'
      window.localStorage.removeItem('amaryl.cockpit.slots.v3')
      const doc = { version: 1, profiles: { [tier]: { version: 3, visible, preset: 'row', slots } } }
      window.localStorage.setItem('amaryl.cockpit.profiles.v1', JSON.stringify(doc))
      // Only set the preference when asked, so the "persisted across reload" gate starts clean.
      if (appearance) window.localStorage.setItem('amaryl:appearance', JSON.stringify(appearance))
      else window.localStorage.removeItem('amaryl:appearance')
    },
    { slots, appearance, visible },
  )
  await page.goto(`${BASE}/#/s`)
  const phone = (await window_width(page)) < 1024
  if (!phone) {
    if (visible === 4) await page.locator('[data-testid="quad-grid"][data-arrangement="row"]').waitFor({ timeout: 15000 })
    else await page.locator('[data-pane-slot] .am-pane-hd').first().waitFor({ timeout: 15000 })
    await waitForSessionModel(page)
    // The live document keeps all four slots (the unused ones empty), so compare against all of them.
    const laid = [...slots, {}, {}, {}].slice(0, 4).map((s) => s.targetName ?? '')
    await waitForLiveSlots(page, laid)
    await page.waitForFunction((n) => document.querySelectorAll('[data-pane-slot] .am-pane-hd').length >= n, laid.filter(Boolean).length, { timeout: 15000 })
  } else {
    // The phone tier keeps one pane on screen, with the session switcher for it in the top bar; the
    // sidebar's worker list (which proves the session model above) is a sheet here, so the switcher
    // trigger, which names the session, is the signal.
    await page.locator('.oc-phone-bar [data-testid="session-switcher"]').first().waitFor({ timeout: 15000 })
  }
}

/**
 * The header's painted colour, read from the rendered pixels (a 6x6 patch clear of text and badges,
 * just under the 3px top bar), not from computed styles: a color-mix() resolves to color(srgb ...)
 * and a translucent oklch() to a half-transparent value, and neither is what the eye sees.
 */
async function headerColors(page) {
  const boxes = await page.locator('[data-pane-slot] .am-pane-hd').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.right - 14), y: Math.round(r.top + 12), active: el.closest('[data-pane-slot]')?.dataset.active === 'true' }
    }),
  )
  const out = []
  for (const box of boxes) {
    const png = await page.screenshot({ clip: { x: box.x, y: box.y, width: 4, height: 4 } })
    const { data, channels } = pngDecode(png)
    // Average the patch: an even 4x4 of one flat colour has no seams.
    let r = 0
    let g = 0
    let b = 0
    let n = 0
    for (let i = 0; i < data.length; i += channels) {
      r += data[i]
      g += data[i + 1]
      b += data[i + 2]
      n += 1
    }
    out.push({ r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n), active: box.active })
  }
  return out
}

/** Decode an 8-bit RGB(A) PNG without filters beyond Sub/Up/Average/Paeth (all Chromium emits). */
function pngDecode(buf) {
  let off = 8
  let w = 0
  let h = 0
  let bpp = 4
  const idat = []
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    const body = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      w = body.readUInt32BE(0)
      h = body.readUInt32BE(4)
      // colour type 2 (RGB) or 6 (RGBA), 8-bit: what Chromium's screenshot encoder emits.
      bpp = body[9] === 6 ? 4 : 3
    } else if (type === 'IDAT') idat.push(body)
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = w * bpp
  const data = Buffer.alloc(w * h * bpp)
  for (let y = 0; y < h; y += 1) {
    const filter = raw[y * (stride + 1)]
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bpp ? data[y * stride + x - bpp] : 0
      const up = y > 0 ? data[(y - 1) * stride + x] : 0
      const ul = y > 0 && x >= bpp ? data[(y - 1) * stride + x - bpp] : 0
      let v = row[x]
      if (filter === 1) v += left
      else if (filter === 2) v += up
      else if (filter === 3) v += (left + up) >> 1
      else if (filter === 4) {
        const p = left + up - ul
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - ul)
        v += pa <= pb && pa <= pc ? left : pb <= pc ? up : ul
      }
      data[y * stride + x] = v & 255
    }
  }
  return { width: w, height: h, data, channels: bpp }
}

// sRGB -> OKLCH (same maths as web/src/lib/color.ts, in the page's own numbers).
function toOklch({ r, g, b }) {
  const lin = (v) => {
    const x = v / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  const [R, G, B] = [lin(r), lin(g), lin(b)]
  const l = 0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B
  const m = 0.2119034982 * R + 0.6806996451 * G + 0.1073969566 * B
  const s = 0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B
  const l_ = Math.cbrt(l)
  const m_ = Math.cbrt(m)
  const s_ = Math.cbrt(s)
  return {
    l: 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    c: Math.hypot(
      1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
      0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
    ),
    h: ((Math.atan2(0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_, 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_) * 180) / Math.PI + 360) % 360,
  }
}
function oklchDelta(A, B) {
  const dh = ((((A.h - B.h) % 360) + 540) % 360) - 180
  return Math.hypot(A.l - B.l, A.c - B.c, 2 * A.c * B.c * Math.sin((dh * Math.PI) / 360))
}

await gate('1. Four adjacent 4x1 headers are distinct in every scheme', async () => {
  for (const scheme of SCHEMES) {
    const { ctx, page } = await newPage({ width: 3440, height: 1440 })
    await openQuad(page, { scheme, paneTint: 'subtle' })
    const cols = await headerColors(page)
    const oks = cols.map(toOklch)
    const adj = oks.slice(0, 3).map((o, i) => oklchDelta(o, oks[i + 1]))
    if (cols.some((c) => Number.isNaN(c.r))) fail(`${scheme}: a header background did not resolve to a colour ${JSON.stringify(cols)}`)
    else if (adj.some((d) => d < HEADER_DELTA)) fail(`${scheme}: adjacent headers too close (OKLCH delta ${adj.map((d) => d.toFixed(4)).join(' / ')}, threshold ${HEADER_DELTA})`)
    else log(`${scheme}: adjacent header deltas ${adj.map((d) => d.toFixed(4)).join(' / ')} (threshold ${HEADER_DELTA})`)
    if (SHOTS) {
      await page.screenshot({ path: path.join(SHOTS, `scheme-${scheme}-3440x1440.png`) })
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.waitForTimeout(500)
      await page.screenshot({ path: path.join(SHOTS, `scheme-${scheme}-1440x900.png`) })
      await page.setViewportSize({ width: 390, height: 844 })
      await page.waitForTimeout(500)
      await page.screenshot({ path: path.join(SHOTS, `scheme-${scheme}-phone-390x844.png`) })
    }
    await ctx.close()
  }
})

await gate('2. The active pane frame is visible', async () => {
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openQuad(page, null)
  // Activate slot 2 (an even column) with a real pointer press, then read the frame's painted ring.
  await page.locator('[data-pane-slot="1"] .am-pane-hd').first().click({ position: { x: 24, y: 14 }, timeout: 5000 })
  await page.waitForFunction(() => document.querySelector('[data-pane-slot][data-active="true"]')?.getAttribute('data-pane-slot') === '1', null, { timeout: 5000 })
  // Read the frame edge from the rendered pixels: a 2x2 patch on the frame's left edge below the
  // header (the ring is inset, so the first pixel column inside the frame is the ring). Computed
  // box-shadow strings come back in oklab() with fractional spreads and tell us nothing about
  // what is painted.
  const edges = await page.locator('[data-pane-slot]').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect()
      return { slot: el.dataset.paneSlot, active: el.dataset.active === 'true', x: Math.round(r.left), y: Math.round(r.top + 120) }
    }),
  )
  const lum = ({ r, g, b }) => 0.2126 * r + 0.7152 * g + 0.0722 * b
  const painted = []
  for (const e of edges) {
    // The ring is painted inside the frame (inset 0 0 0 2px): the first pixel column inside the edge.
    const png = await page.screenshot({ clip: { x: e.x, y: e.y, width: 2, height: 2 } })
    const { data, channels } = pngDecode(png)
    painted.push({ ...e, px: { r: data[0], g: data[1], b: data[2] } })
  }
  const active = painted.find((p) => p.active)
  const inactive = painted.filter((p) => !p.active)
  if (!active) fail('active frame: no pane is active after clicking slot 2')
  else {
    const la = lum(active.px)
    const li = inactive.map((p) => lum(p.px))
    const brightestInactive = Math.max(...li)
    // The active frame's ring is the repo colour at full strength: brighter than any inactive
    // frame edge (which paints only the hairline over the pane surface) by a clear margin.
    if (la < brightestInactive + 24) fail(`active frame: the active edge rgb(${active.px.r},${active.px.g},${active.px.b}) is not clearly brighter than inactive edges ${inactive.map((p) => `rgb(${p.px.r},${p.px.g},${p.px.b})`).join(' ')}`)
    else log(`active frame: the active pane's edge rgb(${active.px.r},${active.px.g},${active.px.b}) stands out from inactive edges (luminance ${la.toFixed(0)} vs ${brightestInactive.toFixed(0)})`)
  }
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'scheme-catppuccin-active-3440x1440.png') })
  await ctx.close()
})

await gate('3. Appearance settings persist per device and change what is painted', async () => {
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openQuad(page, null)
  const root = () => page.evaluate(() => ({ ...document.documentElement.dataset }))
  let ds = await root()
  if (ds.scheme !== DEFAULT_SCHEME || ds.paneTint !== 'subtle') fail(`appearance: defaults are ${ds.scheme}/${ds.paneTint} (expected ${DEFAULT_SCHEME}/subtle)`)
  else log(`appearance: defaults are ${DEFAULT_SCHEME} / subtle`)

  // The Shortcuts dialog is where the Appearance section lives; open it with "?".
  await page.keyboard.press('Shift+?')
  const section = page.locator('[data-testid="appearance-section"]')
  await section.waitFor({ timeout: 5000 }).catch(() => {})
  if ((await section.count()) !== 1) {
    fail('appearance: the Appearance section is not reachable (Shortcuts dialog, key ?)')
    return
  }
  const headerBefore = (await headerColors(page))[0]
  await section.locator('[role="radio"][data-swatch="midnight"]').click()
  await section.locator('[role="radiogroup"][aria-label="Pane tint"] [role="radio"]:has-text("Off")').click()
  ds = await root()
  if (ds.scheme !== 'midnight' || ds.paneTint !== 'off') fail(`appearance: picking Midnight/Off gave ${ds.scheme}/${ds.paneTint}`)
  else log('appearance: picking Midnight / Off sets data-scheme and data-pane-tint on the root')
  const headerAfter = (await headerColors(page))[0]
  if (headerAfter.r === headerBefore.r && headerAfter.g === headerBefore.g && headerAfter.b === headerBefore.b) {
    fail(`appearance: the header still paints rgb(${headerAfter.r},${headerAfter.g},${headerAfter.b}) after switching scheme and tint`)
  } else log(`appearance: the header repaints (${headerBefore.r},${headerBefore.g},${headerBefore.b} -> ${headerAfter.r},${headerAfter.g},${headerAfter.b})`)
  await page.keyboard.press('Escape')

  await page.reload()
  await page.locator('[data-testid="quad-grid"]').waitFor({ timeout: 15000 })
  ds = await root()
  if (ds.scheme !== 'midnight' || ds.paneTint !== 'off') fail(`appearance: after a reload the choice is ${ds.scheme}/${ds.paneTint} (did not persist)`)
  else log('appearance: the choice survives a reload')


  // Pre-paint: the inline script in <head> applies the stored scheme before the bundle runs, so a
  // device on a non-default scheme never paints the default first. On its own page (same storage:
  // same context) block every app script to hold the document before hydration; the root must
  // already carry the stored choice, and only then let the scripts through to prove it still boots.
  const held = await ctx.newPage()
  await held.route(/\/assets\/.*\.js$/, (route) => route.abort())
  await held.goto(`${BASE}/#/s`, { waitUntil: 'domcontentloaded' })
  const pre = await held.evaluate(() => ({ ...document.documentElement.dataset }))
  const bodyBg = await held.evaluate(() => getComputedStyle(document.body).backgroundColor)
  await held.unroute(/\/assets\/.*\.js$/)
  await held.goto(`${BASE}/#/s`, { waitUntil: 'domcontentloaded' })
  await held.locator('.am-nav').waitFor({ timeout: 15000 })
  const afterBoot = await held.evaluate(() => ({ ...document.documentElement.dataset }))
  await held.close()
  if (pre.scheme !== 'midnight' || pre.paneTint !== 'off') fail(`pre-paint: before hydration the root is ${pre.scheme}/${pre.paneTint} (expected midnight/off)`)
  else if (afterBoot.scheme !== 'midnight' || bodyBg === 'rgba(0, 0, 0, 0)') fail(`pre-paint: body background ${bodyBg}, root after boot ${JSON.stringify(afterBoot)}`)
  else log(`pre-paint: the stored scheme is on the root before any app script runs (body paints ${bodyBg} from the first frame)`)

  // A different device (fresh storage) sees the default.
  const other = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  openContexts.add(other)
  other.on('close', () => openContexts.delete(other))
  const p2 = await other.newPage()
  await p2.goto(`${BASE}/#/s`)
  await p2.locator('.am-nav').waitFor({ timeout: 15000 })
  const ds2 = await p2.evaluate(() => ({ ...document.documentElement.dataset }))
  if (ds2.scheme !== DEFAULT_SCHEME || ds2.paneTint !== 'subtle') fail(`appearance: a fresh device starts at ${ds2.scheme}/${ds2.paneTint} (expected the default ${DEFAULT_SCHEME}/subtle)`)
  else log('appearance: a fresh device starts at the default')

  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'scheme-appearance-1440x900.png') })
})

/**
 * The contrast the eye gets on an element: its computed text colour against what is painted
 * behind the text, walking up the ancestors until the backdrop is opaque (the button's own
 * background, then the dialog's, then the page's).
 */
async function paintedContrast(page, locator) {
  return locator.evaluate((el) => {
    const cs = getComputedStyle(el)
    const parse = (str) => {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(str)
      return m ? { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) } : null
    }
    const lum = ({ r, g, b }) => {
      const lin = (v) => {
        const x = v / 255
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }
    const fg = parse(cs.color)
    if (!fg) return { error: `text colour "${cs.color}" is not rgb` }
    let bg = null
    let layers = 0
    for (let n = el; n && layers < 12; n = n.parentElement, layers += 1) {
      const c = parse(getComputedStyle(n).backgroundColor)
      if (!c || c.a === 0) continue
      if (!bg) bg = c
      else bg = { r: c.r * c.a + bg.r * (1 - c.a), g: c.g * c.a + bg.g * (1 - c.a), b: c.b * c.a + bg.b * (1 - c.a), a: c.a + bg.a * (1 - c.a) }
      if (bg.a === 1) break
    }
    const white = { r: 255, g: 255, b: 255, a: 1 }
    const flat = (c) => (c.a === 1 ? c : { r: c.r * c.a + 255 * (1 - c.a), g: c.g * c.a + 255 * (1 - c.a), b: c.b * c.a + 255 * (1 - c.a), a: 1 })
    const f = flat(fg)
    const b = flat(bg ?? white)
    const [hi, lo] = [lum(f), lum(b)].sort((x, y) => y - x)
    return { color: cs.color, background: getComputedStyle(el).backgroundColor, behind: bg ? `rgb(${Math.round(b.r)}, ${Math.round(b.g)}, ${Math.round(b.b)})` : 'unresolved', ratio: (hi + 0.05) / (lo + 0.05), opacity: Number(cs.opacity) }
  })
}

await gate('4. A filled accent Button is readable in every scheme', async () => {
  const MIN = 4.5
  for (const scheme of SCHEMES) {
    const { ctx, page } = await newPage({ width: 1440, height: 900 })
    await openQuad(page, { scheme, paneTint: 'subtle' })
    // The New intent dialog's submit is a primary Button; it is enabled once the request has text.
    await page.keyboard.press('i')
    const dialog = page.locator('[role="dialog"]', { hasText: 'New intent' })
    await dialog.waitFor({ timeout: 5000 })
    await dialog.locator('textarea').first().fill('Ship the colour scheme gate')
    const button = dialog.locator('button[type="submit"]')
    await button.waitFor({ timeout: 5000 })
    if (await button.isDisabled()) {
      fail(`${scheme}: the primary Button stays disabled after filling the form`)
      await ctx.close()
      continue
    }
    const rest = await paintedContrast(page, button)
    if (rest.error) fail(`${scheme}: ${rest.error}`)
    else if (rest.ratio < MIN) fail(`${scheme}: primary Button text ${rest.color} on ${rest.behind} is ${rest.ratio.toFixed(2)}:1 < ${MIN}`)
    else log(`${scheme}: primary Button text ${rest.color} on ${rest.behind} ${rest.ratio.toFixed(2)}:1 (rest)`)
    await button.hover()
    await page.waitForTimeout(350)
    const hover = await paintedContrast(page, button)
    if (!hover.error && hover.ratio < MIN) fail(`${scheme}: primary Button hovered: text ${hover.color} on ${hover.behind} is ${hover.ratio.toFixed(2)}:1 < ${MIN}`)
    else if (!hover.error) log(`${scheme}: primary Button text ${hover.color} on ${hover.behind} ${hover.ratio.toFixed(2)}:1 (hover)`)
    await ctx.close()
  }
})

/**
 * Gate 5 targets: each resolves to the one element in its ACTIVE state, on the viewport and
 * layout where that control is shown. The contrast is the element's computed text colour
 * against what is painted behind it.
 *   transcript text size S/M/L (the active segment)  1440x900, two panes (one wide enough to keep its header meta)
 *   composer Send (primary Button)                    1440x900
 *   Feed rail's active tab                            3440x1440 (the rail is docked only on the ultrawide tier)
 *   session switcher's current row (phone)            390x844, a repo with both harnesses
 */
const PAIR = [
  { targetName: 'lumen-park:oc', url: '/session/ses_lumen_park', kind: 'opencode' },
  { targetName: 'lumen-park:agy', url: 'agy-acp://lumen-park%3Aagy', kind: 'agy' },
]
const GATE5_VIEWPORTS = [
  { width: 1440, height: 900, visible: 2, slots: PAIR },
  { width: 3440, height: 1440, visible: 4, slots: PANES },
  { width: 390, height: 844, visible: 2, slots: PAIR },
]
const ACTIVE_TARGETS = [
  {
    id: 'transcript-size',
    at: 1440,
    label: 'transcript text size (active segment)',
    async ready(page) {
      const t = page.locator('[data-testid="transcript-size-toggle"] button[aria-pressed="true"]').first()
      await t.waitFor({ timeout: 15000 })
      return t
    },
  },
  {
    id: 'send',
    at: 1440,
    label: 'composer Send',
    async ready(page) {
      // The composer's primary Button; enabled once the draft has text. It is in the active pane.
      const field = page.locator('textarea:visible').first()
      await field.waitFor({ timeout: 15000 })
      await field.fill('ship the colour scheme gate')
      const btn = page.locator('button:visible').filter({ hasText: /^(Send|Queue|Hold)$/ }).first()
      await btn.waitFor({ timeout: 15000 })
      if (await btn.isDisabled()) throw new Error('Send stayed disabled after typing a draft')
      return btn
    },
  },
  {
    id: 'rail-tab',
    at: 3440,
    label: 'Feed rail active tab',
    async ready(page) {
      if ((await page.locator('[data-testid="inbox-rail"]').count()) === 0) {
        await page.keyboard.press('Control+i')
      }
      const tab = page.locator('[data-testid="inbox-rail"] [data-testid^="inbox-rail-tab-"][aria-selected="true"]').first()
      await tab.waitFor({ timeout: 15000 })
      return tab
    },
  },
  {
    id: 'switcher-current-row',
    at: 390,
    label: 'phone session switcher (current session row)',
    async ready(page) {
      // On the phone the top bar's title is the session switcher; open it and measure the row of the
      // session on screen, the one row painted with the accent wash.
      await page.locator('.oc-phone-bar [data-testid="session-switcher"]').first().click({ timeout: 15000 })
      const r = page.locator('[data-testid="session-switcher-list"] [role="option"][aria-selected="true"]').first()
      await r.waitFor({ timeout: 15000 })
      return r
    },
  },
]

await gate('5. Active accent states are readable in every scheme', async () => {
  const MIN = 4.5
  for (const scheme of SCHEMES) {
    for (const vp of GATE5_VIEWPORTS) {
      const { ctx, page } = await newPage({ width: vp.width, height: vp.height })
      try {
        await openQuad(page, { scheme, paneTint: 'subtle' }, { visible: vp.visible, slots: vp.slots })
      } catch (e) {
        fail(`${scheme} ${vp.width}: layout did not settle: ${String(e.message).split('\n')[0].slice(0, 160)}`)
        await ctx.close()
        continue
      }
      for (const target of ACTIVE_TARGETS.filter((t) => t.at === vp.width)) {
        try {
          const c = await paintedContrast(page, await target.ready(page))
          if (c.error) fail(`${scheme} ${vp.width}: ${target.label}: ${c.error}`)
          else if (c.ratio < MIN) fail(`${scheme} ${vp.width}: ${target.label}: text ${c.color} on ${c.behind} is ${c.ratio.toFixed(2)}:1 < ${MIN}`)
          else log(`${scheme} ${vp.width}: ${target.label}: text ${c.color} on ${c.behind} ${c.ratio.toFixed(2)}:1`)
        } catch (e) {
          fail(`${scheme} ${vp.width}: ${target.label}: ${String(e.message).split('\n')[0].slice(0, 200)}`)
        }
      }
      await ctx.close()
    }
  }
})

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test())
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nschemes e2e: all gates passed')
