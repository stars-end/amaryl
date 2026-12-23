/**
 * Binding behavioural gate for the bounded offline session snapshot cache.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs) at
 * 3440x1440 (4x1), 1440x900 (2x1) and 390x844 (phone).
 *
 *   1. a first visit stores the viewed OpenCode session snapshot in IndexedDB
 *      (bounded <= 24, credential-shaped fields stripped);
 *   2. a cold reload with the session's REST + SSE endpoints held (offline /
 *      cellular blackhole) paints the cached conversation immediately and shows
 *      the subtle "Reconnecting..." pill, proving the paint does not wait for
 *      the live snapshot;
 *   3. releasing the endpoints delivers the live SSE snapshot, seamlessly
 *      reconciles it over the cached transcript (stale text replaced) and
 *      removes the pill;
 *   4. no horizontal overflow or pill clipping at any of the three viewports.
 *
 * Writes offline-cache-cold-*.png and offline-cache-reconnected-*.png to
 * SHOTS_DIR for lead review.
 *
 *   node e2e/offlineCache.e2e.mjs  (env: FIXTURE_URL, SHOTS_DIR)
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, seedSlots, slotsDoc } from './seedLayout.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const OC = { targetName: 'lumen-park:oc', url: '/session/ses_lumen_park', kind: 'opencode' }
const AGY = (repo) => ({ targetName: `${repo}:agy`, url: `agy-acp://${repo}%3Aagy`, kind: 'agy' })
const PAIR_DOC = slotsDoc({ visible: 2, preset: 'row', slots: [OC, AGY('lumen-park')] })
const QUAD_DOC = slotsDoc({
  visible: 4,
  preset: 'row',
  slots: [OC, AGY('lumen-park'), AGY('quill-ferry'), AGY('orchid-bay')],
})

const CACHED_TEXT = 'Fixture lead conversation.'
const LIVE_TEXT = 'Reconnected live snapshot.'
const PANE = '[data-testid="opencode-native-pane"][data-session-id="ses_lumen_park"]'
const PILL = '[data-testid="opencode-reconnecting-pill"]'

const VIEWPORTS = [
  { name: 'ultrawide', width: 3440, height: 1440, doc: QUAD_DOC },
  { name: 'laptop', width: 1440, height: 900, doc: PAIR_DOC },
  { name: 'phone', width: 390, height: 844, doc: PAIR_DOC },
]

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => process.stdout.write(`  ok ${msg}\n`)

const browser = await chromium.launch()
const errors = []

async function readCache(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('amaryl-session-cache', 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('snapshots')) {
          req.result.createObjectStore('snapshots', { keyPath: 'key' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      const tx = db.transaction('snapshots', 'readonly')
      const store = tx.objectStore('snapshots')
      const rows = await new Promise((resolve, reject) => {
        const req = store.getAll()
        req.onsuccess = () => resolve(req.result || [])
        req.onerror = () => reject(req.error)
      })
      const secretRe =
        /^(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|credential|credentials|bearer|passphrase|private[_-]?key|web[_-]?session[_-]?password|password[_-]?ref)$/i
      const secretKeys = []
      const walk = (value, depth = 0) => {
        if (!value || typeof value !== 'object' || depth > 20) return
        if (Array.isArray(value)) {
          for (const item of value) walk(item, depth + 1)
          return
        }
        for (const [k, v] of Object.entries(value)) {
          if (secretRe.test(k)) secretKeys.push(k)
          walk(v, depth + 1)
        }
      }
      walk(rows)
      return {
        count: rows.length,
        keys: rows.map((r) => r.key),
        secretKeys,
        samples: rows.map((r) => ({
          key: r.key,
          session_id: r.snapshot?.session_id,
          messageCount: Array.isArray(r.snapshot?.messages) ? r.snapshot.messages.length : -1,
        })),
      }
    } finally {
      db.close()
    }
  })
}

async function waitForCachedRecord(page, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await readCache(page)
    const hit = last.keys.includes('ses_lumen_park:local')
    if (hit && (last.samples.find((s) => s.key === 'ses_lumen_park:local')?.messageCount || 0) >= 2) {
      return last
    }
    await page.waitForTimeout(100)
  }
  return last
}

const paneFacts = (page) =>
  page.evaluate((sel) => {
    const pane = document.querySelector(sel)
    if (!pane) return null
    const pill = pane.querySelector('[data-testid="opencode-reconnecting-pill"]')
    const rect = pill ? pill.getBoundingClientRect() : null
    return {
      text: pane.innerText,
      pill: pill
        ? {
            text: (pill.textContent || '').trim(),
            x: rect.x,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
            clipped: pill.scrollWidth > pill.clientWidth + 1 || pill.scrollHeight > pill.clientHeight + 1,
          }
        : null,
      vw: window.innerWidth,
      vh: window.innerHeight,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    }
  }, PANE)

for (const viewport of VIEWPORTS) {
  const tag = `${viewport.name}-${viewport.width}x${viewport.height}`
  const ctx = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })

  // 1. Prime the cache with a normal live visit.
  await fetch(`${BASE}/__fixture/opencode-snapshot?text=${encodeURIComponent('Fixture lead conversation. ')}`, { method: 'POST' })
  if (viewport.name === 'phone') {
    await seedSlots(page, viewport.doc)
    await page.goto(`${BASE}/#/s`)
    await page.locator('.oc-phone-bar').waitFor({ timeout: 15000 })
    await page.waitForFunction(
      (name) =>
        document.querySelector('.oc-phone-bar [data-testid="session-switcher"]')?.getAttribute('data-session') === name,
      'lumen-park:oc',
      { timeout: 15000 },
    )
  } else {
    await openSeededSessions(page, `${BASE}/#/s`, viewport.doc, {
      headerSelector: 'header[aria-label="Session"]',
      phoneSelector: '.oc-phone-bar',
    })
  }
  await page.locator(PANE).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(PANE).first().getByText(CACHED_TEXT).first().waitFor({ state: 'visible', timeout: 15000 })
  const cache = await waitForCachedRecord(page)
  if (!cache || !cache.keys.includes('ses_lumen_park:local')) {
    fail(`${tag}: viewed session snapshot was not cached (keys: ${cache ? cache.keys.join(', ') : 'none'})`)
  } else {
    const sample = cache.samples.find((s) => s.key === 'ses_lumen_park:local')
    if ((sample?.messageCount || 0) < 2) fail(`${tag}: cached snapshot has ${sample?.messageCount} messages`)
    if (cache.count > 24) fail(`${tag}: cache holds ${cache.count} records, over the 24-session bound`)
    if (cache.secretKeys.length) fail(`${tag}: cache contains credential-shaped keys: ${cache.secretKeys.join(', ')}`)
    if (!cache.secretKeys.length && sample?.messageCount >= 2) {
      log(`${tag}: cached snapshot stored in IndexedDB (keys ${cache.keys.join(', ')}, ${sample.messageCount} messages, no secrets)`)
    }
  }

  // 2. Cold reload with the OpenCode session endpoints blackholed.
  let holdOpencode = true
  const held = []
  const hold = async (route) => {
    if (holdOpencode) {
      held.push(route)
      return
    }
    await route.continue()
  }
  await page.route('**/api/opencode/sessions/ses_lumen_park/events*', hold)
  await page.route('**/api/opencode/sessions/ses_lumen_park/messages*', hold)
  await fetch(`${BASE}/__fixture/opencode-snapshot?text=${encodeURIComponent(LIVE_TEXT)}`, { method: 'POST' })

  const coldStart = Date.now()
  await page.reload()
  await page.locator(PANE).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(PANE).first().getByText(CACHED_TEXT).first().waitFor({ state: 'visible', timeout: 15000 })
  const coldFacts = await paneFacts(page)
  const elapsed = Date.now() - coldStart
  if (!coldFacts) {
    fail(`${tag}: pane missing after cold reload`)
  } else {
    if (elapsed > 6000) fail(`${tag}: cached paint took ${elapsed}ms while live SSE was held`)
    if (!coldFacts.text.includes(CACHED_TEXT)) fail(`${tag}: cached transcript not painted while offline`)
    if (!coldFacts.pill || coldFacts.pill.text !== 'Reconnecting...') {
      fail(`${tag}: Reconnecting... pill missing in cold cached state (got ${JSON.stringify(coldFacts.pill)})`)
    } else {
      const p = coldFacts.pill
      if (p.width <= 0 || p.height <= 0 || p.clipped) fail(`${tag}: Reconnecting pill is clipped (${JSON.stringify(p)})`)
      if (p.x < -1 || p.right > coldFacts.vw + 1 || p.top < -1 || p.bottom > coldFacts.vh + 1) {
        fail(`${tag}: Reconnecting pill leaves the viewport (${JSON.stringify(p)} of ${coldFacts.vw}x${coldFacts.vh})`)
      }
    }
    if (coldFacts.overflow) fail(`${tag}: horizontal overflow in offline cold-start state`)
    if (held.length === 0) fail(`${tag}: session SSE/REST was not held during the cold-start gate`)
    if (coldFacts.text.includes(CACHED_TEXT) && coldFacts.pill?.text === 'Reconnecting...' && !coldFacts.overflow && held.length > 0) {
      log(`${tag}: cold reload painted cached transcript in ${elapsed}ms while ${held.length} live request(s) held; pill visible`)
    }
  }
  if (SHOTS) {
    await page.waitForTimeout(250)
    await page.screenshot({
      path: path.join(SHOTS, `offline-cache-cold-${tag}.png`),
      animations: 'disabled',
    })
  }

  // 3. Reconnect: release the held endpoints; the live snapshot merges over cache.
  holdOpencode = false
  const pending = held.splice(0)
  for (const route of pending) {
    await route.continue().catch(() => {})
  }
  const pane = page.locator(PANE).first()
  await pane.getByText(LIVE_TEXT).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {
    fail(`${tag}: live snapshot text did not merge after reconnect`)
  })
  await page.locator(PILL).waitFor({ state: 'detached', timeout: 10000 }).catch(() => {
    fail(`${tag}: Reconnecting pill stayed after the live snapshot arrived`)
  })
  const liveFacts = await paneFacts(page)
  if (liveFacts) {
    if (!liveFacts.text.includes(LIVE_TEXT)) fail(`${tag}: live transcript missing after reconnect`)
    if (liveFacts.text.includes(CACHED_TEXT)) fail(`${tag}: stale cached text survived the live merge`)
    if (liveFacts.pill) fail(`${tag}: Reconnecting pill still present after live merge`)
    if (liveFacts.overflow) fail(`${tag}: horizontal overflow after reconnect`)
    if (liveFacts.text.includes(LIVE_TEXT) && !liveFacts.text.includes(CACHED_TEXT) && !liveFacts.pill && !liveFacts.overflow) {
      log(`${tag}: live snapshot merged seamlessly over the cached transcript; pill removed`)
    }
  }
  if (SHOTS) {
    await page.waitForTimeout(250)
    await page.screenshot({
      path: path.join(SHOTS, `offline-cache-reconnected-${tag}.png`),
      animations: 'disabled',
    })
  }
  await ctx.close()
}

await fetch(`${BASE}/__fixture/opencode-snapshot?text=${encodeURIComponent('Fixture lead conversation. ')}`, { method: 'POST' })
await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\noffline cache e2e: all gates passed')
