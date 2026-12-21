/**
 * Legibility gate for the sidebar "Model quality (24h)" micro-card against the
 * synthetic fixture backend (e2e/fixture-server.mjs). Made-up vendors and
 * models only.
 *
 *   node e2e/modelQuality.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The card is tall-sidebar only (the existing 950px height breakpoint) and
 * about 220px wide. At 3440x1440 and at the laptop width with a tall window
 * (1440x1200) every row must show, on two lines, the concise model name and
 * the exact vendor name, both whole (no ellipsis, nothing clipped), with the
 * vendor clear of the metric pill. At 1440x900 the window is too short for the
 * tall sidebar: the card must be absent, not half-rendered.
 *
 * Writes PNGs of the card's sidebar to SHOTS_DIR for lead review (CI artifact,
 * never committed) once animations have settled.
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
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

/** vendor, model as sent upstream, concise name, metric pill */
const EXPECT = [
  ['commandcode', 'deepseek/deepseek-v4.1-flash', 'deepseek-v4.1-flash', '54% 1st-pass'],
  ['sail', 'deepseek-ai/DeepSeek-V4.1-Flash-1214', 'DeepSeek-V4.1-Flash', '81% 1st-pass'],
  ['opencode-go', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', '76% 1st-pass'],
  ['zcode', 'GLM-5.4', 'GLM-5.4', '88% 1st-pass'],
]

const browser = await chromium.launch()

const VIEWPORTS = [
  { width: 3440, height: 1440, tall: true },
  { width: 1440, height: 1200, tall: true },
  { width: 1440, height: 900, tall: false },
]

for (const vp of VIEWPORTS) {
  const tag = `${vp.width}x${vp.height}`
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  try {
    await page.goto(`${BASE}/#/s`)
    await page.locator('.am-sidebar[data-variant="side"]').waitFor({ timeout: 15000 })
    const card = page.locator('[data-testid="sidebar-model-quality"]')
    await page.waitForTimeout(1200) // let the layout and entry animations settle
    const count = await card.count()
    if (!vp.tall) {
      if (count) fail(`${tag}: the Model quality card renders below the tall-sidebar height breakpoint`)
      else log(`${tag}: no Model quality card below the tall-sidebar height breakpoint (as designed)`)
      if (errors.length) fail(`${tag}: page errors ${errors.join(' | ')}`)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `model-quality-${tag}.png`) })
      continue
    }
    if (!count) {
      fail(`${tag}: no Model quality card in the tall sidebar`)
      continue
    }
    await card.scrollIntoViewIfNeeded()
    const facts = await card.evaluate((el) => {
      const box = (n) => n.getBoundingClientRect()
      const rows = [...el.querySelectorAll('[data-testid="model-quality-row"]')].map((row) => {
        const name = row.querySelector('[data-testid="model-quality-name"]')
        const vendor = row.querySelector('[data-testid="model-quality-vendor"]')
        const pill = row.querySelector('.tabular-nums')
        const whole = (n) => (n ? n.scrollWidth <= n.clientWidth + 0.5 && getComputedStyle(n).textOverflow !== 'clip' : false)
        return {
          vendor: vendor?.textContent?.trim() ?? '',
          name: name?.textContent?.trim() ?? '',
          pill: pill?.textContent?.trim() ?? '',
          title: row.getAttribute('title') ?? '',
          vendorWhole: whole(vendor),
          nameWhole: whole(name),
          vendorBeforePill: Boolean(vendor && pill) && box(vendor).right <= box(pill).left,
          nameBeforePill: Boolean(name && pill) && box(name).right <= box(pill).left,
          stacked: Boolean(vendor && name) && box(vendor).top >= box(name).bottom - 1,
          vendorSize: vendor ? parseFloat(getComputedStyle(vendor).fontSize) : 0,
          nameSize: name ? parseFloat(getComputedStyle(name).fontSize) : 0,
          vendorMono: vendor ? getComputedStyle(vendor).fontFamily.toLowerCase().includes('mono') : false,
          tone: row.getAttribute('data-model-tone') ?? '',
          width: box(row).width,
        }
      })
      return { width: box(el).width, rows }
    })

    log(`${tag}: card ${facts.width.toFixed(0)}px wide, ${facts.rows.length} rows`)
    if (facts.rows.length !== EXPECT.length) fail(`${tag}: expected ${EXPECT.length} rows, got ${facts.rows.length}`)
    facts.rows.forEach((row, i) => {
      const [vendor, model, name, pill] = EXPECT[i] ?? []
      const who = `${tag} row ${i + 1}`
      if (row.vendor !== vendor) fail(`${who}: vendor "${row.vendor}" != "${vendor}"`)
      if (row.name !== name) fail(`${who}: model name "${row.name}" != "${name}"`)
      if (row.pill !== pill) fail(`${who}: metric "${row.pill}" != "${pill}"`)
      if (!row.title.startsWith(`${vendor}/${model} ·`)) fail(`${who}: hover title "${row.title}" lacks ${vendor}/${model}`)
      if (!row.vendorWhole) fail(`${who}: vendor "${row.vendor}" is clipped or truncated (scrollWidth > clientWidth)`)
      if (!row.nameWhole) fail(`${who}: model name "${row.name}" is clipped or truncated`)
      if (!row.stacked) fail(`${who}: vendor is not on its own line under the model name`)
      if (!row.vendorBeforePill || !row.nameBeforePill) fail(`${who}: text collides with the metric pill`)
      if (!(row.vendorSize >= 9.5 && row.vendorSize <= 10)) fail(`${who}: vendor font ${row.vendorSize}px, want 9.5-10px`)
      if (row.nameSize !== 11) fail(`${who}: model name font ${row.nameSize}px, want 11px`)
      if (!row.vendorMono) fail(`${who}: vendor is not monospace`)
    })
    const vendors = facts.rows.map((r) => r.vendor)
    if (new Set(vendors).size !== vendors.length) fail(`${tag}: vendors not distinguishable: ${vendors.join(', ')}`)
    if (errors.length) fail(`${tag}: page errors ${errors.join(' | ')}`)

    if (SHOTS) {
      await page.waitForTimeout(600)
      await page.screenshot({ path: path.join(SHOTS, `model-quality-${tag}.png`) })
      await card.screenshot({ path: path.join(SHOTS, `model-quality-card-${tag}.png`) })
      writeFileSync(path.join(SHOTS, `model-quality-facts-${tag}.json`), JSON.stringify(facts, null, 2))
    }
  } finally {
    await ctx.close()
  }
}

await browser.close()
if (failures.length) {
  console.error(`model-quality: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('model-quality: all rows legible (concise model, exact vendor, metric pill)')
