// Smoke test: open every screen of the demo app at desktop and phone width.
// Fails on a page error, a console error, a blank screen, or any mounted iframe.
// Usage: node smoke/smoke.mjs   (env: AMARYL_BIN, SMOKE_PORT, SHOTS_DIR, SHARD, SMOKE_ONLY)
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { READ_SLOTS_EXPR, expandWorkers, seedFlatExpr } from '../e2e/slotsDocument.mjs'
import { accountFixture } from '../e2e/agyAccountFixture.mjs'
import { assertRailArtifactsLink, assertRailTabs } from '../e2e/railTabs.mjs'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ensureBundle } from '../ensure-bundle.mjs'
import { shard } from '../shard.mjs'

const PORT = Number(process.env.SMOKE_PORT || 8793)
const BASE = `http://127.0.0.1:${PORT}`
const STUB = 'http://127.0.0.1:4096'
const SHOTS = process.env.SHOTS_DIR || ''
const BIN = process.env.AMARYL_BIN || 'amaryl'

// The bundle is generated, not committed: build it (needs Node) unless a custom AMARYL_BIN serves its own.
if (BIN === 'amaryl') ensureBundle()

const dir = mkdtempSync(path.join(tmpdir(), 'amaryl-smoke-'))
const cfg = path.join(dir, 'demo.toml')
writeFileSync(cfg, `[web]\nsession_web_url = "${STUB}"\n`)
const server = spawn(BIN, ['web', '--config', cfg, '--demo', '--unsafe-demo-auth', '--host', '127.0.0.1', '--port', String(PORT)], {
  stdio: ['ignore', 'inherit', 'inherit'],
})

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(BASE)
      if (r.ok) return
      if (r.status === 503) {
        // The server is up but has no web bundle: fail with its instruction, not a timeout.
        console.error(`server has no web bundle (503): ${(await r.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}`)
        break
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('server did not start')
}

const hash = (h) => async (p) => {
  await p.keyboard.press('Escape')
  await p.evaluate((v) => { window.location.hash = v }, h)
}
/**
 * Both-mode on the new chrome (spec section 3): the OpenCode lead is in slot 1 and its agy buddy joins
 * through the lead pane's overflow menu ("Open peer"), which lands in the first empty slot (slot 2).
 * The toolbar lead switch is gone, so this is the one desktop path to the side-by-side pair.
 */
async function ensureBoth(page) {
  const menu = page.locator('[data-pane-slot="0"] [data-testid="pane-menu"]')
  await menu.waitFor({ state: 'visible', timeout: 8000 })
  // Already side by side? (a re-click of the same lead leaves the pair untouched)
  const rightAgy = await page.locator('[data-pane-slot="1"] [data-testid="agy-native-pane"]').count()
  if (rightAgy > 0 && (await page.locator('.oc-session').getAttribute('data-pane-count')) === '2') return
  await menu.click()
  await page.locator('[data-testid="pane-menu-content"]:visible [data-testid="pane-menu-open-peer"]').click()
  await page
    .locator('[data-pane-slot="1"] [data-testid="agy-native-pane"], [data-pane-slot="1"] .agy-feed')
    .first()
    .waitFor({ state: 'visible', timeout: 8000 })
    .catch(async (e) => {
      const slots = await page.evaluate(`(${READ_SLOTS_EXPR}).slots?.map((x) => x.targetName)`)
      const picker = await page.locator('[data-testid="peer-picker"]').count()
      throw new Error(`${e.message.split('\n')[0]} (slots=${JSON.stringify(slots)} peer-picker=${picker})`)
    })
  await page.waitForTimeout(200)
}

/** Pane overflow menu: "Maximize pane" (also Cmd+Shift+M) for the pane in slot `slot`. */
async function paneMenuAction(page, slot, row) {
  await page.locator(`[data-pane-slot="${slot}"] [data-testid="pane-menu"]`).click()
  await page.locator('[data-testid="pane-menu-content"]:visible [data-testid="pane-menu-' + row + '"]').click()
}

const screens = [
  ['home', hash('#/')],
  ['needs', hash('#/needs')],
  ['ask-comment', hash('#/needs/demo-111')],
  ['ask-gate', hash('#/needs/demo-g1')],
  ['palette', async (p) => {
    await hash('#/')(p)
    await p.keyboard.press('Control+k')
  }],
  ['intent', async (p) => {
    await hash('#/')(p)
    await p.keyboard.press('i')
  }],
  ['issues', hash('#/issues')],
  ['issues-focus', hash('#/issues?filter=focus')],
  ['work', hash('#/work')],
  ['triage', hash('#/triage')],
  ['fleet', hash('#/fleet')],
  ['fleet-usage', hash('#/fleet?tab=usage')],
  ['fleet-evals', hash('#/fleet?tab=evals')],
  ['fleet-speed', hash('#/fleet?tab=speed')],
  ['all', hash('#/all')],
  ['sessions', hash('#/s')],
  ['split', async (p) => {
    await hash('#/s')(p)
    await p.keyboard.press('Control+.')
  }],
]

async function run(browser, width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  const loads = new Map()
  await ctx.route(`${STUB}/**`, (route) => {
    const url = route.request().url()
    if (route.request().resourceType() === 'document') { loads.set(url, (loads.get(url) || 0) + 1); if (process.env.SMOKE_DEBUG) console.log('load', current, url) }
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa;font:13px sans-serif">OpenCode stub</body>' })
  })
  let current = 'load'
  page.on('pageerror', (e) => fail(`${width}px ${current}: page error ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') fail(`${width}px ${current}: console error ${m.text()}`)
  })
  await page.goto(BASE)
  await page.waitForLoadState('networkidle')
  for (const [name, go] of screens) {
    current = name
    try {
      await go(page)
      await page.waitForTimeout(400)
      const text = (await page.locator('body').innerText()).trim()
      const frames = await page.locator('iframe').count()
      if (frames !== 0) fail(`${width}px ${name}: expected 0 iframes, found ${frames}`)
      if (text.length < 40) fail(`${width}px ${name}: blank screen`)
      if (width >= 1200 && !(await page.locator('.am-sidebar').isVisible())) fail(`${width}px ${name}: sidebar missing`)
      if (!['palette', 'intent'].includes(name)) {
        const visibleRefresh = page.locator('button[aria-label="Refresh"]:visible')
        const refreshCount = await visibleRefresh.count()
        if (refreshCount !== 1) {
          fail(`${width}px ${name}: expected 1 visible top-right Refresh button, got ${refreshCount}`)
        } else {
          const box = await visibleRefresh.first().boundingBox()
          if (!box || box.y < 0 || box.y > 90 || box.x + box.width < width * 0.65) {
            fail(`${width}px ${name}: Refresh button not in top-right: ${JSON.stringify(box)}`)
          }
          const overlap = await visibleRefresh.first().evaluate((btn) => {
            const r = btn.getBoundingClientRect()
            const header = btn.closest('header') || btn.parentElement
            if (!header) return null
            for (const el of header.querySelectorAll('button, a, input')) {
              if (el === btn) continue
              const s = getComputedStyle(el)
              if (s.display === 'none' || s.visibility === 'hidden') continue
              const pr = el.getBoundingClientRect()
              if (pr.width === 0 || pr.height === 0) continue
              if (r.left < pr.right && r.right > pr.left && r.top < pr.bottom && r.bottom > pr.top) {
                return el.getAttribute('aria-label') || el.textContent?.trim() || el.tagName
              }
            }
            return null
          })
          if (overlap) fail(`${width}px ${name}: Refresh button overlaps ${overlap}`)
        }
      }
    } catch (e) {
      fail(`${width}px ${name}: ${e.message.split('\n')[0]}`)
    }
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`) })
  }
  // After Split showed agy, leaving Sessions must stop terminal polling.
  await hash('#/')(page)
  await page.waitForTimeout(500)
  let polls = 0
  const countPoll = (r) => { if (r.url().includes('/api/pane-screen/')) polls++ }
  page.on('request', countPoll)
  await page.waitForTimeout(3000)
  page.off('request', countPoll)
  if (polls > 0) fail(`${width}px: hidden agy pane polled ${polls}x`)
  if (width >= 1200) await checkNativeOpenCodeKept(page, loads)
  // An empty pane must not boot a bare OpenCode app.
  if (loads.has(`${STUB}/`)) fail(`${width}px: OpenCode root loaded ${loads.get(`${STUB}/`)}x without a session`)
  await ctx.close()
}

// Verify the 220px sidebar: Active Workers + stats replace the leads tree, solid/dotted slot badges
// come from the layout, no hover ghost, amber appears only for needs-you. Desktop & phone.
/**
 * Open a session into the layout the way the app's own reducer does: write the persisted v3 slots
 * document (the previous build's flat key, migrated on boot) and reload. The leads tree (the old click path for lead rows) is gone from the sidebar;
 * lead sessions are switched from the per-column header picker, and this helper keeps the smoke
 * checks about *pane behaviour* independent of which control opened the pane.
 * `slots` is an array (length 4) of { targetName, url, kind } or null.
 */
async function seedSlots(page, slots, { visible = 1, preset = 'row' } = {}) {
  // Seed the old flat key as a device coming from the previous build would have it (no
  // per-tier profiles yet), so the reload boots on a true migration into the current tier.
  const doc = { version: 3, visible, preset, slots: slots.map((s) => (s ? { targetName: s.targetName, url: s.url ?? null, kind: s.kind ?? 'opencode' } : null)) }
  await page.evaluate(seedFlatExpr(doc))
  await page.reload()
  await page.waitForLoadState('networkidle')
  await page.locator('.oc-session, [data-testid="quad-grid"]').first().waitFor({ state: 'visible', timeout: 10000 })
}

const demoLead = (name, sid) => ({ targetName: `${name}:oc`, url: `/session/${sid}`, kind: 'opencode' })

/**
 * Open a session (lead, agy buddy or `worker:<id>`) through the command palette, in page, with no reload:
 * the palette's Sessions group runs the same `openSession` reducer a sidebar row click ran, so every
 * pane-behaviour check below keeps exercising a real open. `key` is the target name (`session-a:oc`).
 */
async function openLead(page, key) {
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+k')
  const input = page.locator('[cmdk-input]')
  await input.waitFor({ state: 'visible', timeout: 5000 })
  const query = `s:${key}`
  // The palette re-freezes its rows and clears the query whenever the sessions list refreshes
  // (an account switch, a turn-complete event or the 15s poll); an unfiltered palette omits the
  // currently focused idle session. Wait on the rendered row itself, re-applying the filter if
  // a refresh clears it, and select the row in the frame it is present so a late refresh cannot
  // pull it out from under the click. The row's `data-value` ends with its id (`s:session-a:oc`).
  const maxAttempts = 5
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await input.fill(query)
    const outcome = await page.waitForFunction(
      (q) => {
        const el = document.querySelector('[cmdk-input]')
        if (!el) return 'closed'
        const row = [...document.querySelectorAll('[cmdk-item]')].find((item) =>
          (item.getAttribute('data-value') || '').endsWith(q),
        )
        if (row && row.getClientRects().length > 0) {
          row.click()
          return 'clicked'
        }
        return el.value === q ? false : 'reset'
      },
      query,
      { timeout: 10000 },
    )
    const result = await outcome.jsonValue()
    if (result === 'clicked') break
    if (result === 'closed') throw new Error(`palette closed before opening s:${key}`)
    if (attempt === maxAttempts) {
      throw new Error(`palette kept resetting s:${key} after ${attempt} attempts`)
    }
  }
  await input.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(150)
}

/**
 * Phone: open the sessions sheet from the session title and pick the session of `harness`
 * (the open session's lead or its agy buddy in the same repo).
 */
async function pickPhoneSession(page, harness) {
  await page.locator('[data-testid="session-switcher"]:visible').first().click()
  const sheet = page.locator('[data-testid="phone-repo-sheet"]')
  await sheet.waitFor({ state: 'visible', timeout: 5000 })
  await sheet.locator(`[data-testid="phone-repo-sheet-row"][data-harness="${harness}"]`).first().click()
  await page.waitForTimeout(300)
}

async function checkCompactSidebarRail(browser) {
  const stubRoute = (ctx) =>
    ctx.route(`${STUB}/**`, (route) => {
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa">OpenCode stub</body>' })
    })
  // 1. Desktop demo default: no leads tree, Active Workers lists the demo worker, width 220.
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`repo-rail-desktop: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`repo-rail-desktop: console error ${m.text()}`)
    })
    await stubRoute(ctx)
    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await page.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 10000 })

    const width = await page.locator('.am-sidebar').evaluate((el) => el.getBoundingClientRect().width)
    if (Math.round(width) !== 220) fail(`repo-rail-desktop: sidebar should be 220px, got ${width}`)
    // The leads tree is gone: no repo group, leaf or session row, no legacy fold controls.
    const legacy = await page.locator('[data-repo-group], [data-leaf-kind], [data-testid="repo-tree"], .am-sidebar [data-session-row], [data-testid="sidebar-more-toggle"], [data-testid="worker-expand-chip"], [data-testid="lead-agy-pill"]').count()
    if (legacy !== 0) fail(`repo-rail-desktop: leads tree / legacy controls should be gone (${legacy} found)`)
    // The demo worker (needs permission) is the one Active Workers row, amber, with a solid/absent badge per the layout.
    const worker = page.locator('[data-testid="active-workers"] [data-worker-row="worker:ses_demo_w1"]')
    await worker.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('repo-rail-desktop: the demo worker should be listed in Active Workers'))
    if ((await worker.getAttribute('data-needs-you')) !== 'true') fail('repo-rail-desktop: the demo worker row should be needs-you')
    const pill = (await worker.locator('[data-worker-pill]').innerText().catch(() => '')).trim()
    if (pill !== 'OC') fail(`repo-rail-desktop: worker pill should read OC, got "${pill}"`)
    const amber = await page.evaluate(() => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--color-attn)'
      document.body.appendChild(probe)
      const c = getComputedStyle(probe).color
      probe.remove()
      return c
    })
    const attnColor = await worker.evaluate((el) => getComputedStyle(el).color)
    if (attnColor !== amber) fail(`repo-rail-desktop: needs-you worker should be amber (${amber}), got ${attnColor}`)
    // Nothing else in the sidebar is amber without needs-you.
    const stray = await page.locator('.am-sidebar [data-worker-row]:not([data-needs-you])').evaluateAll((els, amber) => els.filter((el) => getComputedStyle(el).color === amber).length, amber)
    if (stray !== 0) fail('repo-rail-desktop: a worker row without needs-you is amber')
    // Inbox count badge is amber because something needs the founder.
    const inbox = page.locator('[data-testid="inbox-count"]')
    if ((await inbox.count()) === 1) {
      const c = await inbox.evaluate((el) => getComputedStyle(el).color)
      if (c !== amber && (await inbox.getAttribute('data-needs-you')) == null) fail(`repo-rail-desktop: inbox badge should be amber, got ${c}`)
    }

    // Clicking the worker row is one reducer open: it lands in slot 1 and the row carries a solid slot badge there.
    await worker.click()
    await page.waitForTimeout(300)
    const solid = page.locator('[data-testid="active-workers"] [data-worker-row="worker:ses_demo_w1"] [data-testid="slot-badge"][data-on-screen]')
    await solid.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('repo-rail-desktop: clicked worker row should show a solid slot badge'))
    if ((await solid.getAttribute('data-slot')) !== '0') fail(`repo-rail-desktop: worker should land in slot 1, got ${await solid.getAttribute('data-slot')}`)
    const doc = await page.evaluate(READ_SLOTS_EXPR)
    if (doc.slots?.[0]?.targetName !== 'worker:ses_demo_w1') fail(`repo-rail-desktop: slot 1 should hold the worker, got ${JSON.stringify(doc.slots?.[0])}`)
    // Clicking it again focuses the same slot: nothing moves.
    await page.locator('[data-testid="quad-open"]').click().catch(() => {})
    await page.waitForTimeout(200)
    const before = await page.evaluate(`JSON.stringify((${READ_SLOTS_EXPR}).slots)`)
    await page.locator('[data-testid="active-workers"] [data-worker-row="worker:ses_demo_w1"]').click()
    await page.waitForTimeout(300)
    const after = await page.evaluate(`JSON.stringify((${READ_SLOTS_EXPR}).slots)`)
    if (before !== after) fail('repo-rail-desktop: clicking an already-open worker should change no slot')
    // No hover ghost and no slot chrome prediction on a worker row: hover shows nothing, a plain click focuses.
    await page.locator('[data-testid="active-workers"] [data-worker-row="worker:ses_demo_w1"]').hover()
    await page.waitForTimeout(200)
    if ((await page.locator('[data-testid="slot-preview"]').count()) !== 0) fail('repo-rail-desktop: the hover ghost should be gone')

    // Collapsed rail: unchanged icon rail, repo dots only, no worker rows.
    await page.getByRole('button', { name: 'Collapse sidebar' }).click()
    const rail = page.locator('.am-sidebar[data-open="false"]')
    await rail.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('repo-rail-desktop: collapsed rail should render'))
    if ((await rail.locator('[data-worker-row], [data-testid="active-workers"]').count()) !== 0) fail('repo-rail-desktop: collapsed rail should carry no worker rows')
    if ((await rail.locator('.sb-repo__swatch').count()) < 1) fail('repo-rail-desktop: collapsed rail should keep its repo dots')
    await ctx.close()
  }

  // 2. Configured repos: config order wins, repos.<name>.color overrides the palette hue (fixed palette by order,
  //    never a name hash). A worker click is one reducer open into slot 1; nothing else moves. At this width a
  //    fresh start is the laptop tier's 2x1 with the lead pair already on screen: the worker takes slot 1 over
  //    the lead's OpenCode pane and slot 2 keeps the lead's agy buddy, so the click fills no extra slot.
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`repo-rail-configured: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`repo-rail-configured: console error ${m.text()}`)
    })
    await stubRoute(ctx)
    const sidebarCfg = {
      primary_leads: ['lumen-park', 'alpha-app', 'beta-app'],
      agy_only_leads: ['lumen-park'],
      collapse_secondary_sections: true,
      repos: { 'alpha-app': { color: '#ff0000' }, 'lumen-park': {}, 'beta-app': {} },
    }
    await ctx.route('**/api/health', async (route) => {
      const res = await route.fetch()
      const data = await res.json()
      await route.fulfill({ status: res.status(), contentType: 'application/json', body: JSON.stringify({ ...data, sidebar: sidebarCfg }) })
    })
    const ocRow = (name, extra = {}) => ({ target_name: `${name}:oc`, window_label: name, block_id: `oc-${name}`, app: 'opencode', state: 'idle', delivery_mode: 'opencode-http', session_id: `ses_${name}`, session_url: `${STUB}/session/ses_${name}`, ...extra })
    const agyRowOf = (name) => ({ target_name: `${name}:agy`, window_label: name, block_id: `acp-${name}`, app: 'antigravity', state: 'idle', delivery_mode: 'agy-acp' })
    const customTargets = [
      ocRow('gamma-platform'),
      ocRow('beta-app'),
      ocRow('alpha-app', { workers: [{ session_id: 'ses_aw1', bead: 'bd-11', title: 'worker bd-11', active: true, session_url: `${STUB}/session/ses_aw1`, updated_at: new Date().toISOString() }] }),
      agyRowOf('alpha-app'),
      ocRow('lumen-park'),
      agyRowOf('lumen-park'),
      { target_name: 'lumen-park-cf', window_label: 'lumen-park-cf', block_id: 'cf-lumen-park', app: 'cf-harness', state: 'idle', delivery_mode: 'cf-harness', session_title: 'lumen-park · CF' },
    ]
    const leads = ['lumen-park', 'alpha-app', 'beta-app', 'gamma-platform'].map((slug, i) => ({ lead: slug, slug, state: 'idle', receipt_age: '', active_workers_estimate: false, stale_workers: 0, is_stale: false, repo: slug === 'gamma-platform' ? 'gamma' : slug, order: i }))
    const patch = async (route) => {
      const res = await route.fetch()
      const data = await res.json()
      await route.fulfill({ status: res.status(), contentType: 'application/json', body: JSON.stringify({ ...data, sidebar: sidebarCfg, targets: customTargets, leads }) })
    }
    await ctx.route('**/api/sessions', patch)
    await ctx.route('**/api/review-targets', patch)
    const boardPatch = async (route) => {
      const res = await route.fetch()
      const data = await res.json()
      await route.fulfill({ status: res.status(), contentType: 'application/json', body: JSON.stringify({ ...data, leads: [...(data.leads || []).filter((l) => !['alpha-app', 'beta-app', 'lumen-park', 'gamma-platform', 'lumen-park-cf'].includes(l.slug ?? l.lead)), ...leads] }) })
    }
    await ctx.route('**/api/board', boardPatch)
    await ctx.route('**/api/agy/sessions/**', (route) => {
      const url = new URL(route.request().url())
      const snap = buildLongAgySnapshot('lumen-park:agy', 'sid-lumen-park', 'lumen-park · agy')
      if (url.pathname.endsWith('/events')) {
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n` })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(snap) })
    })

    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await page.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 10000 })

    // Config order alpha-app, lumen-park, beta-app, then gamma in first-seen order still decides the palette: the
    // collapsed rail draws one repo dot per repo in that order, no two share a hue, and alpha-app's red
    // override (hue 0) lands on its worker's dot.
    await page.getByRole('button', { name: 'Collapse sidebar' }).click()
    const rail = page.locator('.am-sidebar[data-open="false"]')
    await rail.waitFor({ state: 'visible', timeout: 5000 })
    const railHues = await rail.locator('.sb-repo__swatch').evaluateAll((els) => els.map((el) => Number(getComputedStyle(el).getPropertyValue('--repo-h'))))
    if (railHues.length !== 4) fail(`repo-rail-configured: expected 4 repo dots on the rail (alpha-app, lumen-park, beta-app, gamma), got ${JSON.stringify(railHues)}`)
    if (railHues[0] !== 0) fail(`repo-rail-configured: alpha-app (first configured) hue override not applied (${JSON.stringify(railHues)})`)
    if (new Set(railHues).size !== railHues.length) fail(`repo-rail-configured: hue collision ${JSON.stringify(railHues)}`)
    if ((await page.locator('[data-repo-h]').count()) !== 0) fail('repo-rail-configured: data-repo-h attribute should be gone (--repo-h is inline)')
   await page.getByRole('button', { name: 'Expand sidebar' }).click()
   await page.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 5000 })
   // The rail is exception-first: the alpha-app worker is healthy, so its row sits behind the summary.
   await expandWorkers(page)
   // The alpha-app worker's dot carries its repo's override hue.
   const dotHue = await page.locator('[data-testid="active-workers"] [data-worker-row="worker:ses_aw1"] [data-worker-dot]').evaluate((el) => Number(getComputedStyle(el).getPropertyValue('--repo-h')))
   if (dotHue !== 0) fail(`repo-rail-configured: the alpha-app worker dot should carry the override hue 0, got ${dotHue}`)
   // Per-repo stats: one running worker in alpha-app, none elsewhere (the stats line unfolds to the rows).
   await page.locator('[data-testid="worker-stats"] [data-testid="section-toggle"]').click()
   await page.waitForTimeout(200)
   const stats = await page.locator('[data-testid="worker-stats"] [data-stat="repo-count"]').evaluateAll((els) => els.map((el) => `${el.getAttribute('data-repo')} ${el.textContent.trim()}`))
   if (stats.length !== 1 || !stats[0].startsWith('alpha-app')) fail(`repo-rail-configured: per-repo stats should list only alpha-app, got ${JSON.stringify(stats)}`)

   // Clicking the alpha-app worker is one reducer open: it lands in slot 1, nothing else moves.
   const aw = page.locator('[data-testid="active-workers"] [data-worker-row="worker:ses_aw1"]')
   const names = (doc) => (doc.slots ?? []).map((x) => x?.targetName ?? '')
   const before = names(await page.evaluate(READ_SLOTS_EXPR))
   await aw.click()
   await page.waitForTimeout(300)
   const badge = page.locator('[data-testid="active-workers"] [data-worker-row="worker:ses_aw1"] [data-testid="slot-badge"][data-on-screen]')
   await badge.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('repo-rail-configured: the worker should carry a solid slot badge after the click'))
   if ((await badge.getAttribute('data-slot')) !== '0') fail(`repo-rail-configured: the worker should land in slot 1, got ${await badge.getAttribute('data-slot')}`)
   const doc = await page.evaluate(READ_SLOTS_EXPR)
   const after = names(doc)
  if (after[0] !== 'worker:ses_aw1') fail(`repo-rail-configured: the worker must land in slot 1: ${JSON.stringify(doc.slots)}`)
  // Nothing else moved: the click replaced slot 1 only. Whether the fresh start put the lead's
  // pair in slot 2 before the click depends on which board the boot happened to see, so the
  // check is that slots 2..4 read exactly as they did before it.
  if (JSON.stringify(after.slice(1)) !== JSON.stringify(before.slice(1))) fail(`repo-rail-configured: one click must touch slot 1 only: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`)
    await ctx.close()
  }

  // 3. Phone sheet: the same Active Workers rows; no hover ghost on a touch layout.
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`repo-rail-phone: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`repo-rail-phone: console error ${m.text()}`)
    })
    await stubRoute(ctx)
    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await page.locator('[data-testid="phone-sessions"]').click()
    const sheet = page.locator('.am-sheet')
    await sheet.waitFor({ state: 'visible', timeout: 5000 })
    await sheet.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await sheet.locator('[data-repo-group], [data-session-row]').count()) !== 0) fail('repo-rail-phone: the sheet should carry no leads tree')
    const n = await sheet.locator('[data-testid="active-workers"] [data-worker-row]').count()
    if (n < 1) fail(`repo-rail-phone: expected the demo worker in Active Workers, got ${n}`)
    await ctx.close()
  }
}

// Switch between two OpenCode sessions and back natively: zero iframes mounted and 0 stub loads.
async function checkNativeOpenCodeKept(page, loads) {
  // The two OpenCode leads of the demo (session-a, session-c), opened into slot 1 in turn.
  const leads = [['session-a:oc', '/session/ses_demo_a'], ['session-c:oc', '/session/ses_demo_b']]
  const before = new Map(loads)
  for (const i of [0, 1, 0, 1]) {
    await openLead(page, leads[i][0], leads[i][1])
    await page.locator('.oc-panel--left .deck-panel:not([hidden]) [data-testid="opencode-native-pane"]').waitFor({
      state: 'visible',
      timeout: 5000,
    })
  }
  const iframeCount = await page.locator('.oc-panel--left .deck-panel iframe').count()
  if (iframeCount !== 0) {
    fail(`sessions: expected 0 iframes in default native OpenCode mode, found ${iframeCount}`)
  }
  const sessionDocLoads = [...loads.entries()].filter(([u, n]) => u.includes('/session/') && n > (before.get(u) || 0))
  if (sessionDocLoads.length > 0) {
    fail(`sessions: unexpected OpenCode iframe loads in default native mode: ${JSON.stringify(sessionDocLoads)}`)
  }
}

function buildLongAgySnapshot(targetName, sessionId, label, count = 28) {
  const messages = []
  const now = '2026-12-08T18:00:00Z'
  // Long turns spanning TAIL_UNVIRTUALIZED_TURNS = 5 content-visibility boundary:
  // earlier turns have long markdown/lists/tables (>96px intrinsic height), last 5 are shorter.
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0
    if (isUser) {
      messages.push({
        id: `${sessionId}-m-${i}`,
        role: 'user',
        text: i < 23
          ? `Review turn ${i}: verify layout stability, list rendering, and scroll retention across tab switches for ${label}.`
          : `Recent check ${i}`,
        at: now,
      })
    } else if (i < 23) {
      messages.push({
        id: `${sessionId}-m-${i}`,
        role: 'assistant',
        text: [
          `### Analysis step ${i} for ${label}`,
          '',
          `- Checked container flex sizing and \`content-visibility: auto\` preservation.`,
          `- Verified \`useLayoutEffect\` pre-paint snap for active pane transitions.`,
          `- Confirmed \`example.com\` synthetic fixture isolation with zero leaks.`,
          '',
          '| Metric | Before | After | Status |',
          '| --- | --- | --- | --- |',
          `| Turn ${i} offset | 0px | preserved | ok |`,
          `| Distance to bottom | >400px | 0px | ok |`,
          '',
          'Additional diagnostic details: keeping `<MessageItem>` mounted inside hidden `.deck-panel` prevents Blink from discarding cached turn measurements while inactive.',
        ].join('\n'),
        at: now,
      })
    } else {
      messages.push({
        id: `${sessionId}-m-${i}`,
        role: 'assistant',
        text: `Recent reply ${i} for ${label}.`,
        at: now,
      })
    }
  }
  return {
    target_name: targetName,
    label,
    session_id: sessionId,
    cwd: '/tmp',
    title: `${label} long history`,
    adhoc: false,
    state: 'idle',
    loaded: true,
    loading: false,
    messages,
    config_options: [
      {
        id: 'model',
        name: 'Model',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Neon' }],
      },
    ],
    usage: { used: 18400, size: 1048576 },
  }
}

// Regression test: switching target A -> target B -> target A in Both split mode preserves
// bottom-pinned scroll and manual reading scrollTop across content-visibility: auto turns.
async function checkAgyScrollSwitch(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => fail(`agy-scroll-switch: page error ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') fail(`agy-scroll-switch: console error ${m.text()}`)
  })

  const snaps = new Map([
    ['session-a:agy', buildLongAgySnapshot('session-a:agy', 'sid-a-long', 'session-a · agy')],
    ['session-c:agy', buildLongAgySnapshot('session-c:agy', 'sid-c-long', 'session-c · agy')],
  ])

  await ctx.route(`${STUB}/**`, (route) => {
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa;font:13px sans-serif">OpenCode stub</body>',
    })
  })

  const patchTargets = async (route) => {
    const res = await route.fetch()
    const data = await res.json()
    const targets = Array.isArray(data.targets) ? [...data.targets] : []
    if (!targets.some((t) => t.target_name === 'session-c:agy')) {
      targets.push({
        target_name: 'session-c:agy',
        window_label: 'session-c',
        block_id: 'demo-agy-c',
        app: 'antigravity',
        state: 'idle',
        delivery_mode: 'agy-acp',
      })
    }
    await route.fulfill({
      status: res.status(),
      contentType: 'application/json',
      body: JSON.stringify({ ...data, targets }),
    })
  }
  await ctx.route('**/api/sessions', patchTargets)
  await ctx.route('**/api/review-targets', patchTargets)

  await ctx.route('**/api/agy/sessions/**', (route) => {
    const url = new URL(route.request().url())
    const parts = url.pathname.split('/')
    const idx = parts.indexOf('sessions')
    const rawTarget = idx >= 0 ? decodeURIComponent(parts[idx + 1] || '') : ''
    const snap = snaps.get(rawTarget)
    if (!snap) return route.continue()
    if (url.pathname.endsWith('/events')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        headers: { 'Cache-Control': 'no-cache' },
        body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify(snap)}\n\n`,
      })
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(snap),
    })
  })

  await page.goto(`${BASE}/#/s`)
  await page.waitForLoadState('networkidle')
  // The sidebar carries no leads tree, so every open below goes through the command palette, which runs
  // the same one reducer open a row click did. Target A's pair goes side by side first (lead in slot 1,
  // its agy buddy through "Open peer" into slot 2); the A -> B -> A switches then replace slot 2.
  const openLeadRow = () => openLead(page, 'session-a:oc')
  const openAgyA = () => openLead(page, 'session-a:agy')
  const openAgyB = () => openLead(page, 'session-c:agy')

  const ensureBothMode = async () => {
    await ensureBoth(page)
  }

  const activeFeed = () => page.locator('.oc-panel--right .deck-panel:not([hidden]) .agy-feed')
  const activeJumpLatest = () => page.locator('.oc-panel--right .deck-panel:not([hidden]) .agy-jump-latest')
  const activeTitle = () => page.locator('.oc-panel--right .deck-panel:not([hidden]) .agy-bar__title')

  const waitTargetTurns = async (labelPrefix) => {
    await page.waitForFunction(
      (prefix) => {
        const panel = document.querySelector('.oc-panel--right .deck-panel:not([hidden])')
        if (!panel) return false
        const title = panel.querySelector('.agy-bar__title')?.textContent || ''
        const turns = panel.querySelectorAll('.agy-turn').length
        return title.includes(prefix) && turns >= 28
      },
      labelPrefix,
      { timeout: 10000 },
    )
  }

  const measureFeed = async () =>
    activeFeed().evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      dist: Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight),
    }))

  // 1. Open target A in Both split mode and verify pinned at bottom
  await page.goto(`${BASE}/#/s`)
  await page.waitForLoadState('networkidle')
  await openLeadRow()
  await ensureBothMode()
  await waitTargetTurns('session-a')
  await page.waitForTimeout(250)

  const initialA = await measureFeed()
  if (initialA.scrollHeight <= initialA.clientHeight + 200) {
    fail(`agy-scroll-switch: expected overflowing feed, got sh=${initialA.scrollHeight} ch=${initialA.clientHeight}`)
  }
  if (initialA.dist >= 8) {
    fail(`agy-scroll-switch: initial target A not at bottom (dist=${initialA.dist})`)
  }
  if ((await activeJumpLatest().count()) > 0) {
    fail('agy-scroll-switch: unexpected ↓ Latest visible on initial target A')
  }

  // 2. Switch target A -> target B -> target A while pinned at bottom. The agy targets are what this check
  //    measures (the right-hand agy feed); make slot 2 the active slot first, so each open replaces it.
  await page.locator('[data-pane-slot="1"] .am-pane-hd').first().click({ position: { x: 24, y: 14 } })
  await page.waitForTimeout(200)
  await openAgyB()
  await page.waitForTimeout(500)
  await waitTargetTurns('session-c')
  await page.waitForTimeout(250)

  const atB = await measureFeed()
  if (atB.dist >= 8) {
    fail(`agy-scroll-switch: target B not at bottom (dist=${atB.dist})`)
  }

  await openAgyA()
  await waitTargetTurns('session-a')
  await page.waitForTimeout(350)

  const returnedPinnedA = await measureFeed()
  const returnedTitle = (await activeTitle().innerText()).trim()
  if (!returnedTitle.includes('session-a')) {
    fail(`agy-scroll-switch: expected session-a active, got ${returnedTitle}`)
  }
  if (returnedPinnedA.dist >= 8) {
    fail(`agy-scroll-switch: target A drifted mid-history after A->B->A (dist=${returnedPinnedA.dist}, st=${returnedPinnedA.scrollTop}, sh=${returnedPinnedA.scrollHeight}, ch=${returnedPinnedA.clientHeight})`)
  }
  if ((await activeJumpLatest().count()) > 0 && (await activeJumpLatest().isVisible())) {
    fail('agy-scroll-switch: ↓ Latest unexpectedly visible after pinned A->B->A switch')
  }

  // 3. Scroll up manually (scrollTop = 400, ↓ Latest visible), switch A -> B -> A,
  //    verify scrollTop remains near 400 and ↓ Latest stays visible.
  await activeFeed().hover()
  await page.mouse.wheel(0, -300)
  await page.waitForTimeout(150)
  await activeFeed().evaluate((el) => {
    el.scrollTop = 400
  })
  await activeJumpLatest().waitFor({ state: 'visible', timeout: 5000 })
  await page.waitForTimeout(100)
  const scrolledUpA = await measureFeed()
  if (Math.abs(scrolledUpA.scrollTop - 400) > 15) {
    fail(`agy-scroll-switch: expected manual scrollTop near 400, got ${scrolledUpA.scrollTop}`)
  }

  await openAgyB()
  await waitTargetTurns('session-c')
  await page.waitForTimeout(250)

  await openAgyA()
  await waitTargetTurns('session-a')
  await page.waitForTimeout(350)

  const returnedUnpinnedA = await measureFeed()
  if (Math.abs(returnedUnpinnedA.scrollTop - 400) > 25) {
    fail(`agy-scroll-switch: manual reading position lost after A->B->A (scrollTop=${returnedUnpinnedA.scrollTop}, expected ~400)`)
  }
  if (!(await activeJumpLatest().isVisible())) {
    fail('agy-scroll-switch: ↓ Latest disappeared after unpinned A->B->A switch')
  }

  // 4. Clicking ↓ Latest snaps back to bottom and hides the pill; immediate wheel-up is not fought
  await activeJumpLatest().click()
  await page.waitForTimeout(150)
  const snappedBack = await measureFeed()
  if (snappedBack.dist >= 8) {
    fail(`agy-scroll-switch: ↓ Latest click failed to snap to bottom (dist=${snappedBack.dist})`)
  }
  if ((await activeJumpLatest().count()) > 0 && (await activeJumpLatest().isVisible())) {
    fail('agy-scroll-switch: ↓ Latest remained visible after clicking it')
  }

  await activeFeed().hover()
  await page.mouse.wheel(0, -900)
  await page.waitForTimeout(200)
  const afterWheel = await measureFeed()
  if (afterWheel.dist < 64) {
    fail(`agy-scroll-switch: wheel scroll-up was fought by programmatic lock (dist=${afterWheel.dist})`)
  }

  await ctx.close()
}

async function checkAgyLongTranscriptStreamStability(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => fail(`agy-stream-stability: page error ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') fail(`agy-stream-stability: console error ${m.text()}`)
  })

  const snap = buildLongAgySnapshot('session-a:agy', 'sid-a-stream', 'session-a · agy', 40)
  await ctx.route(`${STUB}/**`, (route) => {
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa;font:13px sans-serif">OpenCode stub</body>',
    })
  })
  await ctx.route('**/api/agy/sessions/**', (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/events')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        headers: { 'Cache-Control': 'no-cache' },
        body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify(snap)}\n\n`,
      })
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(snap),
    })
  })

  await page.goto(`${BASE}/#/s`)
  await page.waitForLoadState('networkidle')
  await page.locator('.am-nav').waitFor({ state: 'visible', timeout: 10000 })
  await openLead(page, 'session-a:oc')
await ensureBoth(page)

  const feed = page.locator('.oc-panel--right .deck-panel:not([hidden]) .agy-feed')
  await feed.locator('.agy-turn').first().waitFor({ state: 'visible', timeout: 10000 })
  const expand = page.getByRole('button', { name: /Show \d+ earlier messages/ })
  await expand.waitFor({ state: 'visible', timeout: 5000 })
  // The button sits at the top of the transcript, above the pinned tail. A pointer click would
  // make Playwright scroll the feed to the top first, which legitimately unpins it and races the
  // expansion's re-pin (the scroll event can land before the click under load). Click the handler
  // in place so the test keeps its pinned-at-bottom premise, then wait for the expansion to
  // commit and settle at the bottom.
  await expand.evaluate((el) => el.click())
  await expand.waitFor({ state: 'detached', timeout: 5000 })
  await feed.locator('[data-index="39"]').waitFor({ state: 'attached', timeout: 5000 })

  const waitLayoutSettled = async () => {
    await page
      .waitForFunction(
        () =>
          new Promise((resolve) => {
            const el = document.querySelector('.oc-panel--right .deck-panel:not([hidden]) .agy-feed')
            if (!el) return resolve(false)
            const metric = () => `${el.scrollHeight}:${el.scrollTop}:${el.clientHeight}`
            let last = metric()
            let stable = 0
            const tick = () => {
              const now = metric()
              if (now === last) {
                if (++stable >= 2) return resolve(true)
              } else {
                last = now
                stable = 0
              }
              requestAnimationFrame(tick)
            }
            requestAnimationFrame(tick)
          }),
        null,
        { timeout: 10000 },
      )
      .catch(() => {})
  }
  await page.waitForFunction(
    () => {
      const el = document.querySelector('.oc-panel--right .deck-panel:not([hidden]) .agy-feed')
      if (!el || el.scrollHeight <= el.clientHeight) return false
      return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight) < 1
    },
    null,
    { timeout: 5000 },
  ).catch(() => {})
  await waitLayoutSettled()

  const mountedCount = await feed.locator('[data-index]').count()
  if (mountedCount === 0 || mountedCount >= 40) {
    fail(`agy-stream-stability: expected a >32-row transcript to unmount off-screen rows, mounted=${mountedCount}`)
  }

  const measureFeed = async () =>
    feed.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      dist: Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight),
    }))

  const growTail = async () => {
    await feed.locator('[data-index="39"]').evaluate((el) => {
      const extra = document.createElement('div')
      extra.style.height = '220px'
      extra.textContent = 'streamed text '.repeat(120)
      el.appendChild(extra)
    })
    await waitLayoutSettled()
  }

  // Pinned at the bottom: streamed growth keeps the feed pinned.
  const beforePinned = await measureFeed()
  if (beforePinned.dist >= 8) {
    fail(`agy-stream-stability: expected pinned feed before growth, dist=${beforePinned.dist}`)
  }
  await growTail()
  const afterPinned = await measureFeed()
  if (afterPinned.dist >= 8) {
    fail(`agy-stream-stability: pinned feed drifted after streamed text, dist=${afterPinned.dist}`)
  }

  // Scrolled up: growing rows below the fold must not move the first visible row.
  // Use a real wheel gesture (it also cancels any pending programmatic snap) and wait
  // until the feed has actually moved well away from the bottom and layout settled.
  await feed.hover()
  await page.mouse.wheel(0, -900)
  await page.waitForFunction(
    () => {
      const el = document.querySelector('.oc-panel--right .deck-panel:not([hidden]) .agy-feed')
      if (!el) return false
      const dist = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)
      return dist >= 400 && el.scrollTop > 0
    },
    null,
    { timeout: 5000 },
  )
  await waitLayoutSettled()
  const firstVisible = async () =>
    feed.evaluate((el) => {
      const feedRect = el.getBoundingClientRect()
      const rowsNow = [...el.querySelectorAll('[data-index]')]
        .map((row) => {
          const rect = row.getBoundingClientRect()
          return {
            index: Number(row.getAttribute('data-index')),
            top: rect.top - feedRect.top,
            bottom: rect.bottom - feedRect.top,
          }
        })
        .filter((row) => row.bottom > 0 && row.top < feedRect.height)
        .sort((a, b) => a.index - b.index)
      return { first: rowsNow[0] || null, scrollTop: el.scrollTop, scrollHeight: el.scrollHeight }
    })

  const beforeScroll = await firstVisible()
  if (!beforeScroll.first || beforeScroll.first.index < 0) {
    fail('agy-stream-stability: no visible row after scrolling up')
    await ctx.close()
    return
  }
  await feed.evaluate((el) => {
    const mounted = [...el.querySelectorAll('[data-index]')]
    const max = mounted.reduce((best, row) => {
      const idx = Number(row.getAttribute('data-index'))
      return idx > best.idx ? { idx, row } : best
    }, { idx: -1, row: null })
    if (max.row) {
      const extra = document.createElement('div')
      extra.style.height = '220px'
      extra.textContent = 'streamed text '.repeat(120)
      max.row.appendChild(extra)
    }
  })
  await waitLayoutSettled()
  const afterScroll = await firstVisible()
  if (!afterScroll.first || afterScroll.first.index !== beforeScroll.first.index) {
    fail(`agy-stream-stability: first visible row changed from ${beforeScroll.first.index} to ${afterScroll.first?.index}`)
  }
  if (afterScroll.first && Math.abs(afterScroll.first.top - beforeScroll.first.top) > 1.5) {
    fail(
      `agy-stream-stability: first visible row moved while streaming (before=${beforeScroll.first.top}, after=${afterScroll.first.top})`,
    )
  }
  if (Math.abs(afterScroll.scrollTop - beforeScroll.scrollTop) > 1.5) {
    fail(`agy-stream-stability: scrollTop moved while streaming (before=${beforeScroll.scrollTop}, after=${afterScroll.scrollTop})`)
  }
  if (afterScroll.scrollHeight < beforeScroll.scrollHeight + 100) {
    fail(
      `agy-stream-stability: transcript height collapsed while streaming (before=${beforeScroll.scrollHeight}, after=${afterScroll.scrollHeight})`,
    )
  }
  await ctx.close()
}

async function checkSoftAlertsFlow(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => fail(`soft-alerts: page error ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') fail(`soft-alerts: console error ${m.text()}`)
  })

  await page.goto(`${BASE}/#/`)
  await page.waitForLoadState('networkidle')

  // Routine ops alerts stay out of the founder escalation banner; they land in the
  // inbox Updates section and the top-right Feed button carries the amber count.
  if ((await page.locator('[data-testid="home-alerts-strip"]').count()) !== 0) {
    fail('soft-alerts: ops-only demo alerts should not render the founder escalation banner on Home')
  }
  const updates = page.locator('[data-testid="inbox-section-updates"]')
  await updates.waitFor({ state: 'visible', timeout: 8000 })
  await updates.locator('[data-testid="inbox-update-row"][data-id^="alert:"]').first().waitFor({ state: 'visible', timeout: 8000 })
  const updatesText = await updates.innerText()
  if (!updatesText.includes('Worker stalled 18m') || !updatesText.includes('memory pressure')) {
    fail(`soft-alerts: missing demo alerts in inbox Updates: ${updatesText}`)
  }

  const feedBtn = page.locator('.oc-feed-btn:visible').first()
  await feedBtn.waitFor({ state: 'visible', timeout: 8000 })
  const badge = page.locator('[data-testid="feed-alerts-badge"]:visible').first()
  await badge.waitFor({ state: 'visible', timeout: 5000 })
  if ((await badge.innerText()).trim() !== '2') {
    fail(`soft-alerts: expected amber badge count 2, got ${(await badge.innerText()).trim()}`)
  }

  // The Feed button opens the right rail as the unified inbox (an overlay below 1600px): the
  // same two alerts sit in its Updates section under the Inbox | Feed strip with its Artifacts
  // link (opened on Inbox), and the old FeedDrawer card list is gone from the Inbox tab.
  await feedBtn.click()
  const rail = page.locator(INBOX_RAIL)
  await rail.waitFor({ state: 'visible', timeout: 5000 })
  if ((await rail.count()) !== 1) fail(`soft-alerts: expected exactly one inbox rail, got ${await rail.count()}`)
  if ((await rail.getAttribute('data-overlay')) !== 'true') fail('soft-alerts: the rail should be the overlay at 1440px')
  if ((await rail.getAttribute('data-docked')) !== null) fail('soft-alerts: an overlay rail must not be marked docked')
  await assertRailTabs(rail, 'soft-alerts', fail)
  await assertRailArtifactsLink(rail, 'soft-alerts', false, fail)
  if ((await page.locator('[data-testid="feed-blockers-section"]').count()) !== 0) fail('soft-alerts: the legacy FeedDrawer blockers section still renders')
  const railUpdates = rail.locator('[data-testid="inbox-section-updates"]')
  await railUpdates.waitFor({ state: 'visible', timeout: 5000 })
  for (const id of ['alert:stall:demo-105', 'alert:pool:helios-builder-1']) {
    await railUpdates.locator(`[data-testid="inbox-update-row"][data-id="${id}"]`).waitFor({ state: 'visible', timeout: 5000 })
  }
  const railUpdatesText = await railUpdates.innerText()
  if (!railUpdatesText.includes('Worker stalled 18m') || !railUpdatesText.includes('memory pressure')) {
    fail(`soft-alerts: missing demo alerts in the rail Updates section: ${railUpdatesText}`)
  }

  // Selecting an alert row reads it in the pane below the list. A beaded alert keeps its
  // "Open bead" jump (the old Bead chip), which opens IssueDetailModal for demo-105.
  const stallRow = rail.locator('[data-testid="inbox-update-row"][data-id="alert:stall:demo-105"]')
  await stallRow.locator('button').first().click()
  const receipt = rail.locator('[data-testid="inbox-reading-pane"] [data-testid="update-receipt"]')
  await receipt.waitFor({ state: 'visible', timeout: 5000 })
  const list = await rail.locator('[data-testid="inbox-list"]').boundingBox()
  const pane = await rail.locator('[data-testid="inbox-reading-pane"]').boundingBox()
  if (!list || !pane || pane.y < list.y + list.height - 2) fail('soft-alerts: the alert receipt did not open below the rail list')
  const receiptText = await receipt.innerText()
  if (!receiptText.includes('Worker stalled 18m') || !receiptText.includes('Soft alert')) {
    fail(`soft-alerts: the alert receipt is missing its copy: ${receiptText}`)
  }
  const jump = receipt.locator('[data-testid="update-jump"]')
  if ((await jump.count()) !== 1) fail(`soft-alerts: a beaded alert should offer exactly one Open bead jump, got ${await jump.count()}`)
  else {
    if ((await jump.getAttribute('data-jump-kind')) !== 'detail' || (await jump.getAttribute('data-jump-target')) !== 'demo-105') {
      fail(`soft-alerts: the alert jump should target bead demo-105, got ${await jump.evaluate((el) => el.outerHTML.slice(0, 200))}`)
    }
    await jump.click()
  }
  const modal = page.locator('dialog[open]')
  await modal.waitFor({ state: 'visible', timeout: 5000 })
  if (!(await modal.innerText()).includes('demo-105')) {
    fail('soft-alerts: IssueDetailModal did not open for demo-105')
  }
  await page.keyboard.press('Escape')
  await modal.waitFor({ state: 'hidden', timeout: 5000 })

  // Reopen the overlay rail if closing the dialog closed it too.
  const openRail = async () => {
    if (!(await rail.isVisible().catch(() => false))) {
      await feedBtn.click()
      await rail.waitFor({ state: 'visible', timeout: 5000 })
    }
  }
  await openRail()

  // Resolve flow: the beadless alert must still offer a control that clears it for good
  // (amber badge 2 -> 1, survives a reload, leaves Updates). The unified inbox receipt is
  // the alert's one surface now, so that is where the founder resolves it from.
  const poolRow = rail.locator('[data-testid="inbox-update-row"][data-id="alert:pool:helios-builder-1"]')
  await poolRow.locator('button').first().click()
  const poolReceipt = rail.locator('[data-testid="inbox-reading-pane"] [data-testid="update-receipt"]')
  await poolReceipt.waitFor({ state: 'visible', timeout: 5000 })
  if (!(await poolReceipt.innerText()).includes('memory pressure')) fail('soft-alerts: the beadless alert receipt is missing its copy')
  if ((await poolReceipt.locator('[data-testid="update-jump"]').count()) !== 0) fail('soft-alerts: a beadless alert should not offer a jump')
  const resolveBtn = poolReceipt.getByRole('button', { name: /^Resolve$/ })
  if ((await resolveBtn.count()) !== 1) {
    fail(`soft-alerts: the beadless alert has no Resolve control in the rail receipt (got ${await resolveBtn.count()}); a soft alert can no longer be resolved from the UI`)
  } else {
    await resolveBtn.click()
    await poolRow.waitFor({ state: 'detached', timeout: 5000 })
    await page.waitForTimeout(250)
    if ((await badge.innerText()).trim() !== '1') {
      fail(`soft-alerts: expected amber badge count 1 after resolve, got ${(await badge.innerText()).trim()}`)
    }
    // Reload and confirm the resolved alert remains cleared in demo state.
    await page.reload({ waitUntil: 'networkidle' })
    await feedBtn.waitFor({ state: 'visible', timeout: 5000 })
    await badge.waitFor({ state: 'visible', timeout: 5000 })
    if ((await badge.innerText()).trim() !== '1') {
      fail(`soft-alerts: expected amber badge count 1 after reload, got ${(await badge.innerText()).trim()}`)
    }
    if ((await page.locator('[data-testid="inbox-update-row"][data-id="alert:pool:helios-builder-1"]').count()) !== 0) {
      fail('soft-alerts: resolved demo alert reappeared in inbox Updates after reload')
    }
    if ((await page.locator('[data-testid="inbox-update-row"][data-id="alert:stall:demo-105"]').count()) !== 1) {
      fail('soft-alerts: resolving one alert disturbed the other demo alert')
    }
  }

  await ctx.close()
}

// Verify zero-iframe native OpenCode tab caching:
// - Opening 6 desktop OpenCode sessions mounts 0 iframes and keeps all native ConversationDeck panels hot
// - Switching A -> B -> D -> A preserves exact native DOM node + unsent composer draft in 0ms
// - No legacy "Iframe" / "Open" fallback toggles exist anywhere
// - Visiting exited ProblemPane or transient pin_state='missing' preserves hot native pane A cleanly
async function checkOpenCodeInstantTabSwitch(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => fail(`opencode-tab-switch: page error ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') fail(`opencode-tab-switch: console error ${m.text()}`)
  })

  const loads = new Map()
  await ctx.route(`${STUB}/**`, (route) => {
    const url = route.request().url()
    if (route.request().resourceType() === 'document') {
      loads.set(url, (loads.get(url) || 0) + 1)
    }
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><body style="background:#0b0c0e;color:#a0a3aa;font:13px sans-serif">OpenCode stub ${url}</body>`,
    })
  })

  const extraLeads = [
    { target_name: 'session-d:oc', window_label: 'session-d', block_id: 'demo-oc-d', session_id: 'ses_demo_d' },
    { target_name: 'session-e:oc', window_label: 'session-e', block_id: 'demo-oc-e', session_id: 'ses_demo_e' },
    { target_name: 'session-f:oc', window_label: 'session-f', block_id: 'demo-oc-f', session_id: 'ses_demo_f' },
    { target_name: 'session-g:oc', window_label: 'session-g', block_id: 'demo-oc-g', session_id: 'ses_demo_g' },
  ]
  let transientProblem = false

  const patchTargets = async (route) => {
    const res = await route.fetch()
    const data = await res.json()
    const baseTargets = Array.isArray(data.targets) ? [...data.targets] : []
    const targets = baseTargets.map((t) =>
      transientProblem && t.target_name === 'session-a:oc'
        ? { ...t, pin_state: 'missing' }
        : t,
    )
    for (const extra of extraLeads) {
      if (!targets.some((t) => t.target_name === extra.target_name)) {
        targets.push({
          target_name: extra.target_name,
          window_label: extra.window_label,
          block_id: extra.block_id,
          app: 'opencode',
          state: 'idle',
          delivery_mode: 'opencode-http',
          session_id: extra.session_id,
          session_url: `${STUB}/session/${extra.session_id}`,
        })
      }
    }
    if (!targets.some((t) => t.target_name === 'session-z:agy')) {
      targets.push({
        target_name: 'session-z:agy',
        window_label: 'session-z',
        block_id: 'demo-z-exited',
        app: 'antigravity',
        state: 'exited',
        delivery_mode: 'rex-send-idle',
      })
    }
    await route.fulfill({
      status: res.status(),
      contentType: 'application/json',
      body: JSON.stringify({ ...data, targets }),
    })
  }
  await ctx.route('**/api/sessions', patchTargets)
  await ctx.route('**/api/review-targets', patchTargets)

  const activeNativePane = () =>
    page.locator('.oc-panel--left .deck-panel:not([hidden]) [data-testid="opencode-native-pane"]')

  const waitVisibleNative = async (sessionId) => {
    await page.waitForFunction(
      (sid) => {
        const pane = document.querySelector('.oc-panel--left .deck-panel:not([hidden]) [data-testid="opencode-native-pane"]')
        return Boolean(pane && pane.getAttribute('data-session-id') === sid)
      },
      sessionId,
      { timeout: 10000 },
    )
  }

  await page.goto(`${BASE}/#/s`)
  await page.waitForLoadState('networkidle')
  // OpenCode leads are addressed by target name and opened through the command palette (one reducer open each).
  const ocKeys = ['session-a:oc', 'session-c:oc', 'session-d:oc', 'session-e:oc', 'session-f:oc', 'session-g:oc']

  // 1. Open A -> renders native pane with 0 iframes and preserves composer draft
  await openLead(page, ocKeys[0])
  await waitVisibleNative('ses_demo_a')
  await activeNativePane().locator('textarea[data-composer="opencode"]').fill('Draft stays safe on switch')

  const initialIframeCount = await page.locator('.oc-panel--left .deck-panel iframe').count()
  if (initialIframeCount !== 0) {
    fail(`opencode-tab-switch: expected 0 iframes in default native mode, got ${initialIframeCount}`)
  }

  // 2. Open B through G. Under the one-active-slot model an unopened session with no empty
  //    visible slot replaces the active slot (the old session goes to that slot's back stack),
  //    so exactly one native pane is mounted per slot, never a keep-alive pile.
  const expectedIds = ['ses_demo_a', 'ses_demo_b', 'ses_demo_d', 'ses_demo_e', 'ses_demo_f', 'ses_demo_g']
  for (let i = 1; i < expectedIds.length; i++) {
    await openLead(page, ocKeys[i])
    await waitVisibleNative(expectedIds[i])
  }

  if ((await page.locator('.oc-panel--left .deck-panel iframe').count()) !== 0) {
    fail('opencode-tab-switch: unexpected iframe mounted across 6 native OpenCode tabs')
  }
  const mountedNativeCount = await page.locator('.oc-panel--left .deck-panel [data-testid="opencode-native-pane"]').count()
  if (mountedNativeCount !== 1) {
    fail(`opencode-tab-switch: expected exactly 1 mounted native OpenCode pane (one active slot), got ${mountedNativeCount}`)
  }

  // 3. Switch A -> B -> D -> A: the composer draft is session state and survives every replace
  for (const [idx, sid] of [
    [0, 'ses_demo_a'],
    [1, 'ses_demo_b'],
    [2, 'ses_demo_d'],
    [0, 'ses_demo_a'],
  ]) {
    await openLead(page, ocKeys[idx])
    await waitVisibleNative(sid)
  }
  const keptDraft = await activeNativePane().locator('textarea[data-composer="opencode"]').inputValue()
  if (keptDraft !== 'Draft stays safe on switch') {
    fail(`opencode-tab-switch: lost unsent draft on tab A switch back: ${keptDraft}`)
  }

  // 4. Visit the exited target (ProblemPane) and return to A: deck hides, A comes back with its draft
  await openLead(page, 'session-z:agy')
  await page.locator('.oc-panel--left .am-problem').waitFor({ state: 'visible', timeout: 5000 })
  if (await page.locator('.oc-panel--left .oc-pane__deck').isVisible()) {
    fail('opencode-tab-switch: expected .oc-pane__deck hidden while ProblemPane is shown')
  }
  await openLead(page, ocKeys[0])
  await waitVisibleNative('ses_demo_a')
  const afterExitedDraft = await activeNativePane().locator('textarea[data-composer="opencode"]').inputValue()
  if (afterExitedDraft !== 'Draft stays safe on switch') {
    fail(`opencode-tab-switch: draft lost after ProblemPane: ${afterExitedDraft}`)
  }

  // 5. Transient problem on active lead A -> recovery: A comes back with its draft
  transientProblem = true
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.locator('.oc-panel--left .am-problem').waitFor({ state: 'visible', timeout: 5000 })
  transientProblem = false
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.locator('.oc-panel--left .am-problem').waitFor({ state: 'detached', timeout: 5000 })
  await waitVisibleNative('ses_demo_a')
  const afterTransientDraft = await activeNativePane().locator('textarea[data-composer="opencode"]').inputValue()
  if (afterTransientDraft !== 'Draft stays safe on switch') {
    fail(`opencode-tab-switch: draft lost after transient recovery: ${afterTransientDraft}`)
  }

  // 6. Verify legacy Iframe fallback toggles and Open links are retired with 0 iframes anywhere
  if ((await page.locator('iframe').count()) !== 0) {
    fail('opencode-tab-switch: expected 0 iframes anywhere in retired-proxy build')
  }
  if ((await page.locator('[data-testid="oc-toggle-iframe"], [data-testid="oc-toggle-native"]').count()) !== 0) {
    fail('opencode-tab-switch: legacy iframe fallback toggle still present')
  }
  if ((await activeNativePane().locator('a[title="Open in OpenCode"]').count()) !== 0) {
    fail('opencode-tab-switch: legacy Open in OpenCode fallback link still present')
  }

  await ctx.close()
}

// Verify OpenCode Native Pane interactions: grouped tools + diff, prompt + SSE reply,
// permission approval banner on worker ses_demo_w1, turn abort on ses_demo_b, and phone layout.
async function checkOpenCodeNativePane(browser) {
  // 1. Desktop (1440px): native tools/diff, prompt -> SSE response, worker permission reply, abort
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`opencode-native-desktop: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`opencode-native-desktop: console error ${m.text()}`)
    })

    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await openLead(page, 'session-a:oc')

    const pane = page.locator('.oc-panel--left [data-testid="opencode-native-pane"]')
    await pane.waitFor({ state: 'visible', timeout: 8000 })
    if ((await page.locator('iframe').count()) !== 0) {
      fail('opencode-native-desktop: expected 0 iframes mounted on desktop OpenCode session')
    }
    const initialText = await pane.innerText()
    if (!initialText.includes('Verified the retry loop') || !initialText.includes('$0.08')) {
      fail(`opencode-native-desktop: missing demo OpenCode turn or cost in native pane: ${initialText.slice(0, 300)}`)
    }

    // Send prompt natively via composer -> SSE streams reply
    const ocComposer = pane.locator('textarea[data-composer="opencode"]')
    await ocComposer.fill('Check native SSE stream')
    await ocComposer.press('Enter')
    await page.waitForFunction(
      () => {
        const el = document.querySelector('.oc-panel--left [data-testid="opencode-native-pane"]')
        return Boolean(el && el.textContent && el.textContent.includes('Native OpenCode reply to Check native SSE stream'))
      },
      null,
      { timeout: 8000 },
    )

    // The demo worker under session-a needs a permission: it is its own needs-you leaf. Open it and approve.
    await page.locator('[data-testid="active-workers"] [data-worker-row="worker:ses_demo_w1"][data-needs-you="true"]').click()

    const workerPane = page.locator('.oc-panel--left [data-testid="opencode-native-pane"][data-session-id="ses_demo_w1"]')
    await workerPane.waitFor({ state: 'visible', timeout: 8000 })
    const permBanner = workerPane.locator('[data-testid="oc-permission-banner"]')
    await permBanner.waitFor({ state: 'visible', timeout: 5000 })
    if (!(await permBanner.innerText()).includes('git status --short && pytest -q')) {
      fail('opencode-native-desktop: permission banner missing command details')
    }
    await permBanner.locator('[data-testid="oc-perm-once"]').click()
    await permBanner.waitFor({ state: 'detached', timeout: 5000 })

    // Switch to working lead session-c (ses_demo_b) and interrupt with Stop button
    await openLead(page, 'session-c:oc')

    const workingPane = page.locator('.oc-panel--left [data-testid="opencode-native-pane"][data-session-id="ses_demo_b"]')
    await workingPane.waitFor({ state: 'visible', timeout: 8000 })
    const stopBtn = workingPane.locator('.agy-stop')
    await stopBtn.waitFor({ state: 'visible', timeout: 5000 })
    await stopBtn.click()
    await stopBtn.waitFor({ state: 'detached', timeout: 5000 })

    await ctx.close()
  }

  // 2. Phone (390x844): native OpenCode pane renders cleanly without horizontal overflow or iframes
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`opencode-native-mobile: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`opencode-native-mobile: console error ${m.text()}`)
    })

    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await page.locator('[data-testid="phone-sessions"]').click()
    const sheet = page.locator('.am-sheet')
    await sheet.waitFor({ state: 'visible', timeout: 5000 })
    // Phone: close the sheet, then open the lead through the palette.
    await page.keyboard.press('Escape')
    await openLead(page, 'session-a:oc')
    const phonePane = page.locator('[data-testid="opencode-native-pane"]')
    await phonePane.waitFor({ state: 'visible', timeout: 8000 })
    if ((await page.locator('iframe').count()) !== 0) {
      fail('opencode-native-mobile: expected 0 iframes on mobile OpenCode view')
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow) fail('opencode-native-mobile: unexpected horizontal overflow at 390px')
    await ctx.close()
  }
}

/**
 * Switch the active Antigravity account from Fleet > Usage & Quotas, where the switcher lives
 * (inside the LLM Quotas & Logins card), and wait for the new row to become active.
 */
async function switchAgyFromFleet(page, base, accountId) {
  await page.goto(`${base}/#/fleet?tab=usage`)
  await page.waitForLoadState('networkidle')
  const switcher = page.locator('[data-card="llm-logins"] [data-testid="agy-account-switcher"]')
  await switcher.waitFor({ state: 'visible', timeout: 10000 })
  await switcher.locator(`[data-account-id="${accountId}"] button`).click()
  await switcher.locator(`[data-account-id="${accountId}"][data-active="true"]`).waitFor({ state: 'visible', timeout: 5000 })
}

// Verify 1-click Antigravity account switcher is hidden when unconfigured and switches cleanly when configured.
async function checkAgyAccountSwitcher(browser) {
  // 1. Default unconfigured demo mode renders zero account switcher clutter
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`agy-account-unconfigured: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`agy-account-unconfigured: console error ${m.text()}`)
    })
    await page.goto(`${BASE}/#/fleet?tab=usage`)
    await page.waitForLoadState('networkidle')
    await page.locator('[data-card="llm-logins"]').waitFor({ state: 'visible', timeout: 10000 })
    // Capacity & Concurrency (24h) card: demo fixture renders pool saturation, per-provider rows, lockouts, pace, hint.
    const capacityCard = page.locator('[data-card="capacity"]')
    await capacityCard.waitFor({ state: 'visible', timeout: 10000 })
    const capacityText = (await capacityCard.innerText()).replace(/\s+/g, ' ')
    for (const needle of ['Capacity & Concurrency (24h)', 'Pool >=80% full', '12.5%', 'Saturated / full', 'Alloc refused', 'peak 5', '2x429', '1.42x pace', 'ACTIVE LOCKOUTS']) {
      if (!capacityText.includes(needle)) fail(`capacity-card: missing "${needle}" in ${capacityText.slice(0, 200)}`)
    }
    if ((await page.locator('[data-testid="capacity-providers"] > *').count()) < 2) fail('capacity-card: expected per-provider rows')
    if ((await page.locator('[data-testid="capacity-lockouts"] > *').count()) !== 1) fail('capacity-card: expected 1 demo lockout row')
    if ((await capacityCard.innerText()).includes('@')) fail('capacity-card: lockout row leaked an email address')
    if ((await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1))) fail('capacity-card: horizontal overflow')
    if ((await page.locator('[data-testid="agy-account-switcher"]').count()) !== 0) {
      fail('agy-account-unconfigured: switcher should be hidden when <= 1 account configured')
    }
    await page.locator('.am-sidebar[data-variant="side"] [data-testid="settings-open-footer"]').first().click()
    await page.locator('[data-testid="settings-dialog"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.locator('[data-testid="settings-dialog"] [data-testid="agy-account-switcher"]').count()) !== 0) {
      fail('agy-account-unconfigured: Settings switcher should be hidden when <= 1 account configured')
    }
    await page.keyboard.press('Escape')
    await page.locator('.sb-live--btn').click()
    await page.locator('.sb-host-pop').waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.locator('.sb-host-pop [data-testid="agy-account-switcher"]').count()) !== 0) {
      fail('agy-account-unconfigured: popover switcher should be hidden when <= 1 account configured')
    }
    await ctx.close()
  }

  // 2. Multi-account configured flow: switches via WebAuthn challenge + POST /api/agy/account & refreshes usage/accounts/sessions
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`agy-account-switch: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`agy-account-switch: console error ${m.text()}`)
    })

    let activeId = 'primary'
    let switchCalls = 0
    let agySessionsCalls = 0
    // The active account follows the switch, so the accounts payload and the Provider Quotas do too.
    const accountsPayload = () => accountFixture(activeId)

    await ctx.route('**/api/usage**', async (route) => {
      const res = await route.fetch()
      const base = await res.json()
      const activeRow = accountsPayload().accounts.find((a) => a.active) || accountsPayload().accounts[0]
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...base,
          agy: {
            ...base.agy,
            available: true,
            active_account: activeId,
            groups: activeRow.groups,
            accounts: accountsPayload().accounts,
          },
        }),
      })
    })

    await ctx.route('**/api/agy/accounts**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(accountsPayload()),
      })
    })
    await ctx.route('**/api/agy/sessions', async (route) => {
      if (route.request().method() === 'GET') agySessionsCalls += 1
      await route.continue()
    })
    await ctx.route('**/api/agy/account', async (route) => {
      switchCalls += 1
      const body = route.request().postDataJSON() || {}
      if (!body.challenge_id || body.account_id !== 'secondary') {
        fail(`agy-account-switch: unexpected POST /api/agy/account payload: ${JSON.stringify(body)}`)
      }
      activeId = body.account_id || 'secondary'
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...accountsPayload(), switched: true }),
      })
    })

    await page.goto(`${BASE}/#/fleet?tab=usage`)
    await page.waitForLoadState('networkidle')
    await page.locator('[data-card="llm-logins"]').waitFor({ state: 'visible', timeout: 10000 })
    // The one switcher lives in Fleet > Usage & Quotas, inside the LLM Quotas & Logins card.
    const switcher = page.locator('[data-card="llm-logins"] [data-testid="agy-account-switcher"]')
    await switcher.waitFor({ state: 'visible', timeout: 10000 })
    if ((await page.locator('[data-testid="agy-account-switcher"]').count()) !== 1) {
      fail('agy-account-switch: expected exactly one switcher on the page')
    }
    if ((await page.locator('[data-testid="agy-accounts-section"]').count()) !== 1) {
      fail('agy-account-switch: switcher is missing its Antigravity Accounts section')
    }
    await page.locator('.sb-live--btn').click()
    await page.locator('.sb-host-pop').waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.locator('.sb-host-pop [data-testid="agy-account-switcher"]').count()) !== 0) {
      fail('agy-account-switch: switcher should not render inside the host popover')
    }
    await page.keyboard.press('Escape')
    await page.locator('.am-sidebar[data-variant="side"] [data-testid="settings-open-footer"]').first().click()
    await page.locator('[data-testid="settings-dialog"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.locator('[data-testid="settings-dialog"] [data-testid="agy-account-switcher"]').count()) !== 0) {
      fail('agy-account-switch: switcher should not render in Settings')
    }
    await page.keyboard.press('Escape')
    await page.locator('[data-testid="settings-dialog"]').waitFor({ state: 'hidden', timeout: 5000 })

    const switchBtn = switcher.locator('[data-account-id="secondary"] button')
    await switchBtn.click()
    await switcher.locator('[data-account-id="secondary"][data-active="true"]').waitFor({ state: 'visible', timeout: 5000 })

    if (switchCalls !== 1) fail(`agy-account-switch: expected 1 POST /api/agy/account call, got ${switchCalls}`)
    if (agySessionsCalls < 1) fail('agy-account-switch: expected /api/agy/sessions refresh after switch')
    await page.waitForTimeout(300)
    // Both accounts' bars are always listed, so the proof is which rows are marked active, not
    // whether a number is on the page.
    const card = page.locator('[data-card="llm-logins"]')
    const activeQuota = await card
      .locator('[data-agy-quota-key][data-agy-active="true"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-agy-quota-key')))
    if (activeQuota.join(',') !== 'agy:secondary:gemini,agy:secondary:3p') {
      fail(`agy-account-switch: provider quota did not follow the switched account, active rows: ${activeQuota.join(',') || 'none'}`)
    }
    const activeRowText = await card.locator('[data-agy-quota-key="agy:secondary:gemini"]').innerText().catch(() => '')
    if (!activeRowText.includes('86%')) {
      fail(`agy-account-switch: expected updated 86% weekly quota on the active Gemini row after switch, got ${activeRowText}`)
    }
    const idleRow = card.locator('[data-agy-quota-key="agy:primary:gemini"]')
    if ((await idleRow.getAttribute('data-agy-active')) !== null) fail('agy-account-switch: the former account row is still marked active')
    if (!(await idleRow.innerText()).includes('8%')) fail('agy-account-switch: the former account row lost its own quota')
    await ctx.close()
  }
}

// Verify default account-switch carry-over end-to-end against real demo server with [agy.accounts] configured:
// switch primary -> secondary -> preview history + divider + pill -> first prompt injects cleanly -> second prompt does not -> switch back -> Clear button works.
async function checkAgyAccountCarryover(browser) {
  const coPort = PORT + 1
  const coBase = `http://127.0.0.1:${coPort}`
  const coDir = mkdtempSync(path.join(tmpdir(), 'amaryl-smoke-co-'))
  const coCfg = path.join(coDir, 'demo-accounts.toml')
  writeFileSync(
    coCfg,
    [
      '[web]',
      `session_web_url = "${STUB}"`,
      '',
      '[agy]',
      'default_account = "primary"',
      '',
      '[agy.accounts.primary]',
      'label = "Primary"',
      'app_data_dir = "antigravity-cli"',
      '',
      '[agy.accounts.secondary]',
      'label = "Secondary"',
      'app_data_dir = "antigravity-secondary"',
      '',
    ].join('\n'),
  )
  const coServer = spawn(
    BIN,
    ['web', '--config', coCfg, '--demo', '--unsafe-demo-auth', '--host', '127.0.0.1', '--port', String(coPort)],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  )

  try {
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(coBase)).ok) break
      } catch {}
      await new Promise((r) => setTimeout(r, 150))
    }

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`agy-carryover: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`agy-carryover: console error ${m.text()}`)
    })
    await ctx.route(`${STUB}/**`, (route) => {
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa">OpenCode stub</body>' })
    })

    // 1. Open session-a in Both mode so agy pane renders on Primary with 2 demo messages
    await page.goto(`${coBase}/#/s`)
    await page.waitForLoadState('networkidle')
    await openLead(page, 'session-a:oc')
    await ensureBoth(page)
    const rightPanel = page.locator('.oc-panel--right .deck-panel:not([hidden])')
    await rightPanel.locator('.agy-turn').first().waitFor({ state: 'visible', timeout: 8000 })

    // 2. Switch primary -> secondary from the Fleet > Usage & Quotas switcher, then return to the session
    await switchAgyFromFleet(page, coBase, 'secondary')
    await page.goto(`${coBase}/#/s`)
    await page.waitForLoadState('networkidle')
    await openLead(page, 'session-a:oc')
    await ensureBoth(page)

    // 3. AgySessionPane immediately renders carried-over history, divider, status pill, and Clear button
    const coHistory = rightPanel.locator('[data-testid="agy-carryover-history"]')
    await coHistory.waitFor({ state: 'visible', timeout: 5000 })
    const histText = await coHistory.innerText()
    if (!histText.includes('Carried over from Primary') || !histText.includes('retry budget')) {
      fail(`agy-carryover: expected carried-over history from Primary, got: ${histText}`)
    }
    const coDivider = await rightPanel.locator('[data-testid="agy-carryover-divider"]').innerText()
    if (!coDivider.includes('Continuing on Secondary')) {
      fail(`agy-carryover: expected divider "Continuing on Secondary", got: ${coDivider}`)
    }
    const coBanner = await rightPanel.locator('[data-testid="agy-carryover-banner"]').innerText()
    if (!coBanner.includes('Context from Primary (2 turns) will auto-attach')) {
      fail(`agy-carryover: expected carryover banner text, got: ${coBanner}`)
    }

    // 4. Send first prompt -> clean user bubble with carryover badge, pending banner disappears,
    //    AND carried-over prior-account history + divider STAY visible above Turn 1!
    const composer = rightPanel.locator('textarea.agy-composer__input')
    await composer.fill('First turn on secondary')
    await composer.press('Enter')
    await rightPanel.locator('[data-testid="agy-user-carryover-badge"]').waitFor({ state: 'visible', timeout: 5000 })
    const badgeText = await rightPanel.locator('[data-testid="agy-user-carryover-badge"]').innerText()
    if (!badgeText.includes('Carried over 2 turns from Primary')) {
      fail(`agy-carryover: unexpected user badge text: ${badgeText}`)
    }
    const firstUserText = await rightPanel.locator('.agy-user .agy-text').first().innerText()
    if (firstUserText.trim() !== 'First turn on secondary') {
      fail(`agy-carryover: expected clean user bubble text, got: ${firstUserText}`)
    }
    try {
      await rightPanel.locator('[data-testid="agy-carryover-banner"]').waitFor({ state: 'detached', timeout: 5000 })
    } catch {
      fail('agy-carryover: carryover banner should disappear after first prompt')
    }
    if ((await rightPanel.locator('[data-testid="agy-carryover-history"]').count()) !== 1) {
      fail('agy-carryover: carried-over prior history vanished after Turn 1!')
    }
    if ((await rightPanel.locator('[data-testid="agy-carryover-divider"]').count()) !== 1) {
      fail('agy-carryover: carried-over divider vanished after Turn 1!')
    }
    // Wait for demo assistant reply to finish
    await page.waitForFunction(
      () => {
        const panel = document.querySelector('.oc-panel--right .deck-panel:not([hidden])')
        if (!panel) return false
        return panel.querySelectorAll('.agy-msg').length >= 1 && !panel.querySelector('.agy-working')
      },
      null,
      { timeout: 8000 },
    )

    // 5. Second prompt has NO carryover badge, and prior history STILL remains visible & collapsible above turns
    await composer.fill('Second turn without carryover')
    await composer.press('Enter')
    await page.waitForFunction(
      () => {
        const panel = document.querySelector('.oc-panel--right .deck-panel:not([hidden])')
        if (!panel) return false
        return panel.querySelectorAll('.agy-user').length >= 2 && !panel.querySelector('.agy-working')
      },
      null,
      { timeout: 8000 },
    )
    const badgeCount = await rightPanel.locator('[data-testid="agy-user-carryover-badge"]').count()
    if (badgeCount !== 1) {
      fail(`agy-carryover: expected carryover badge only on first turn, got count=${badgeCount}`)
    }
    if ((await rightPanel.locator('[data-testid="agy-carryover-history"]').count()) !== 1) {
      fail('agy-carryover: carried-over prior history should remain visible after Turn 2')
    }
    await rightPanel.locator('[data-testid="agy-carryover-toggle"]').click()
    await rightPanel.locator('.agy-carryover__list').waitFor({ state: 'detached', timeout: 3000 })
    await rightPanel.locator('[data-testid="agy-carryover-toggle"]').click()
    await rightPanel.locator('.agy-carryover__list').waitFor({ state: 'visible', timeout: 3000 })

    // 6. Switch secondary -> primary from the Fleet > Usage & Quotas switcher, return to the session,
    //    then click Clear button -> clears carryover preview & shows blank slate
    await switchAgyFromFleet(page, coBase, 'primary')
    await page.goto(`${coBase}/#/s`)
    await page.waitForLoadState('networkidle')
    await openLead(page, 'session-a:oc')
    await ensureBoth(page)

    await rightPanel.locator('[data-testid="agy-carryover-clear"]').waitFor({ state: 'visible', timeout: 5000 })
    await rightPanel.locator('[data-testid="agy-carryover-clear"]').click()
    await rightPanel.locator('[data-testid="agy-carryover-history"]').waitFor({ state: 'detached', timeout: 5000 })
    await rightPanel.locator('.agy-empty').waitFor({ state: 'visible', timeout: 5000 })

    await ctx.close()
  } finally {
    coServer.kill()
  }
}

// Verify top-right Refresh button on desktop & mobile: in-place refresh, draft preservation,
// active OpenCode per-URL reload, build-change reload (with SW update), and Shift+click reload.
async function checkTopRightRefreshFlow(browser) {
  // 1. Desktop: in-place refresh + Agy draft preservation + OpenCode active-pane reload + build-change & Shift+click reload
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`top-refresh-desktop: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`top-refresh-desktop: console error ${m.text()}`)
    })

    const iframeLoads = new Map()
    await ctx.route(`${STUB}/**`, (route) => {
      const url = route.request().url()
      if (route.request().resourceType() === 'document') {
        iframeLoads.set(url, (iframeLoads.get(url) || 0) + 1)
      }
      route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><body style="background:#0b0c0e;color:#a0a3aa">OpenCode stub ${url}</body>`,
      })
    })

    let overrideBuild = ''
    await ctx.route('**/api/health', async (route) => {
      const res = await route.fetch()
      const data = await res.json()
      await route.fulfill({
        status: res.status(),
        contentType: 'application/json',
        body: JSON.stringify(overrideBuild ? { ...data, build: overrideBuild } : data),
      })
    })

    const counts = {
      health: 0,
      refresh: 0,
      queue: 0,
      board: 0,
      alerts: 0,
      usage: 0,
      agyAccounts: 0,
      agySessions: 0,
      agyTargetGet: 0,
      ocMsgsA: 0,
      ocMsgsB: 0,
    }
    page.on('request', (req) => {
      const p = new URL(req.url()).pathname
      if (p === '/api/health') counts.health += 1
      else if (p === '/api/refresh' && req.method() === 'POST') counts.refresh += 1
      else if (p === '/api/queue') counts.queue += 1
      else if (p === '/api/board') counts.board += 1
      else if (p === '/api/alerts') counts.alerts += 1
      else if (p === '/api/usage') counts.usage += 1
      else if (p === '/api/agy/accounts') counts.agyAccounts += 1
      else if (p === '/api/agy/sessions') counts.agySessions += 1
      else if (p === '/api/agy/sessions/session-a%3Aagy' && req.method() === 'GET') counts.agyTargetGet += 1
      else if (p === '/api/opencode/sessions/ses_demo_a/messages' && req.method() === 'GET') counts.ocMsgsA += 1
      else if (p === '/api/opencode/sessions/ses_demo_b/messages' && req.method() === 'GET') counts.ocMsgsB += 1
    })

    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')
    await page.evaluate(() => {
      window.__amarylStayAlive = 'still-here'
    })
    for (const k of Object.keys(counts)) counts[k] = 0

    const refreshBtn = page.locator('button[aria-label="Refresh"]:visible')
    await refreshBtn.waitFor({ state: 'visible', timeout: 5000 })
    const titleAttr = await refreshBtn.getAttribute('title')
    if (titleAttr !== 'Refresh (Shift+click for full reload)') {
      fail(`top-refresh-desktop: unexpected title "${titleAttr}"`)
    }
    await refreshBtn.click()
    await page.waitForFunction(
      () => {
        const btn = document.querySelector('button[aria-label="Refresh"]')
        return Boolean(btn && !btn.hasAttribute('disabled'))
      },
      null,
      { timeout: 8000 },
    )
    await page.waitForTimeout(200)

    for (const key of ['health', 'refresh', 'queue', 'board', 'alerts', 'usage', 'agyAccounts', 'agySessions']) {
      if (counts[key] < 1) {
        fail(`top-refresh-desktop: expected ${key} refresh request >= 1, got ${counts[key]}`)
      }
    }
    const stillAlive = await page.evaluate(() => window.__amarylStayAlive)
    if (stillAlive !== 'still-here') {
      fail('top-refresh-desktop: same-build refresh unexpectedly reloaded the page')
    }

    // Open Sessions in Both mode with cached second OpenCode tab + Agy draft preservation
    await page.evaluate(() => {
      window.location.hash = '#/s'
    })
    await openLead(page, 'session-c:oc')
    await page.waitForTimeout(150)
    await openLead(page, 'session-a:oc')
    await ensureBoth(page)
    const rightPanel = page.locator('.oc-panel--right .deck-panel:not([hidden])')
    const composer = rightPanel.locator('textarea.agy-composer__input')
    await composer.waitFor({ state: 'visible', timeout: 8000 })
    await composer.fill('Unsent draft stays safe')

    // Click Refresh while focused on Right Agy pane: refreshes Agy target messages, keeps draft, keeps zero iframes
    counts.agyTargetGet = 0
    const loadsBeforeAgyRefresh = new Map(iframeLoads)
    await page.locator('button[aria-label="Refresh"]:visible').click()
    await page.waitForTimeout(350)
    if (counts.agyTargetGet < 1) {
      fail(`top-refresh-desktop: expected active Agy target GET refresh >= 1, got ${counts.agyTargetGet}`)
    }
    if ((await composer.inputValue()) !== 'Unsent draft stays safe') {
      fail('top-refresh-desktop: unsent Agy composer draft was lost on refresh')
    }
    for (const [u, beforeN] of loadsBeforeAgyRefresh) {
      if ((iframeLoads.get(u) || 0) !== beforeN) {
        fail(`top-refresh-desktop: OpenCode iframe ${u} reloaded while Agy pane was active`)
      }
    }

    // Focus Left native OpenCode pane, preserve unsent draft on top-right Refresh,
    // and verify active OpenCode API refreshes in-place with 0 iframes
    const ocLeftPane = page.locator('.oc-panel--left .deck-panel:not([hidden]) [data-testid="opencode-native-pane"]')
    await ocLeftPane.waitFor({ state: 'visible', timeout: 5000 })
    const ocComposer = ocLeftPane.locator('textarea[data-composer="opencode"]')
    await ocComposer.fill('Unsent OC draft stays safe')
    counts.ocMsgsA = 0
    counts.ocMsgsB = 0
    await page.locator('button[aria-label="Refresh"]:visible').click()
    await page.waitForTimeout(350)
    if (counts.ocMsgsA < 1) {
      fail(`top-refresh-desktop: expected active OpenCode /messages refresh >= 1, got ${counts.ocMsgsA}`)
    }
    if (counts.ocMsgsB !== 0) {
      fail(`top-refresh-desktop: cached inactive OpenCode ses_demo_b unexpectedly fetched ${counts.ocMsgsB}x`)
    }
    if ((await ocComposer.inputValue()) !== 'Unsent OC draft stays safe') {
      fail('top-refresh-desktop: unsent OpenCode composer draft was lost on refresh')
    }
    if ((await composer.inputValue()) !== 'Unsent draft stays safe') {
      fail('top-refresh-desktop: unsent Agy composer draft was lost during OpenCode pane refresh')
    }
    if ((await page.locator('iframe').count()) !== 0) {
      fail('top-refresh-desktop: expected 0 iframes on Sessions refresh')
    }

    // New build detection -> calls serviceWorker.getRegistration().update() + window.location.reload()
    await page.evaluate(async () => {
      window.__amarylPreReloadMarker = 'alive'
      sessionStorage.removeItem('__amarylSwGetRegCalled')
      sessionStorage.removeItem('__amarylSwUpdateCalled')
      if (navigator.serviceWorker) {
        const origGetReg = navigator.serviceWorker.getRegistration.bind(navigator.serviceWorker)
        navigator.serviceWorker.getRegistration = async () => {
          sessionStorage.setItem('__amarylSwGetRegCalled', '1')
          const reg = await origGetReg()
          if (reg) {
            const origUpdate = reg.update.bind(reg)
            reg.update = () => {
              sessionStorage.setItem('__amarylSwUpdateCalled', '1')
              return origUpdate().catch(() => {})
            }
          }
          return reg
        }
      }
    })
    overrideBuild = 'deadbeef99'
    await Promise.all([
      page.waitForEvent('load', { timeout: 10000 }),
      page.locator('button[aria-label="Refresh"]:visible').click(),
    ])
    await page.waitForLoadState('networkidle')
    const afterNewBuild = await page.evaluate(() => ({
      marker: window.__amarylPreReloadMarker ?? null,
      getReg: sessionStorage.getItem('__amarylSwGetRegCalled'),
    }))
    if (afterNewBuild.marker !== null) {
      fail('top-refresh-desktop: new build did not trigger full page reload')
    }
    if (afterNewBuild.getReg !== '1') {
      fail('top-refresh-desktop: new build reload did not query serviceWorker registration')
    }

    // Shift+click forces full reload even when health.build matches boot build
    overrideBuild = ''
    await page.evaluate(() => {
      window.__amarylShiftReloadMarker = 'alive'
    })
    await Promise.all([
      page.waitForEvent('load', { timeout: 10000 }),
      page.locator('button[aria-label="Refresh"]:visible').click({ modifiers: ['Shift'] }),
    ])
    await page.waitForLoadState('networkidle')
    const afterShift = await page.evaluate(() => window.__amarylShiftReloadMarker ?? null)
    if (afterShift !== null) {
      fail('top-refresh-desktop: Shift+click did not trigger full page reload')
    }

    await ctx.close()
  }

  // 2. Mobile (390x844): top-right Refresh visible & works in-place on Home and Sessions + build-change reload
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`top-refresh-mobile: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`top-refresh-mobile: console error ${m.text()}`)
    })
    await ctx.route(`${STUB}/**`, (route) => {
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa">OpenCode stub</body>' })
    })

    let mobileBuild = ''
    await ctx.route('**/api/health', async (route) => {
      const res = await route.fetch()
      const data = await res.json()
      await route.fulfill({
        status: res.status(),
        contentType: 'application/json',
        body: JSON.stringify(mobileBuild ? { ...data, build: mobileBuild } : data),
      })
    })

    let mobileQueueCalls = 0
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/queue') mobileQueueCalls += 1
    })

    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')
    mobileQueueCalls = 0
    const homeRefresh = page.locator('button[aria-label="Refresh"]:visible')
    if ((await homeRefresh.count()) !== 1) {
      fail(`top-refresh-mobile: expected 1 visible Refresh button on Home, got ${await homeRefresh.count()}`)
    }
    await homeRefresh.click()
    await page.waitForTimeout(300)
    if (mobileQueueCalls < 1) {
      fail('top-refresh-mobile: Home tap did not trigger /api/queue refresh')
    }

    // Sessions screen on phone: 1 visible Refresh button in .oc-phone-bar, reloads cleanly on build change
    await page.evaluate(() => {
      window.location.hash = '#/s'
      window.__amarylMobileMarker = 'alive'
    })
    await page.waitForTimeout(300)
    const sessionRefresh = page.locator('button[aria-label="Refresh"]:visible')
    if ((await sessionRefresh.count()) !== 1) {
      fail(`top-refresh-mobile: expected 1 visible Refresh button on Sessions, got ${await sessionRefresh.count()}`)
    }
    mobileBuild = 'mobilebuild77'
    await Promise.all([
      page.waitForEvent('load', { timeout: 10000 }),
      sessionRefresh.click(),
    ])
    await page.waitForLoadState('networkidle')
    const afterMobileReload = await page.evaluate(() => window.__amarylMobileMarker ?? null)
    if (afterMobileReload !== null) {
      fail('top-refresh-mobile: build change on phone Sessions did not trigger full reload')
    }

    await ctx.close()
  }
}

async function checkWebPushUx(browser) {
  // Valid 65-byte uncompressed P-256 public key (0x04 + 64 bytes of 0x11) in base64url.
  const demoVapidKey = 'B' + 'EREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREQ'

  // 1. Desktop (1440x900): Bell popover -> Enable -> Send test alert -> Disable + Sessions bell
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`web-push-desktop: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`web-push-desktop: console error ${m.text()}`)
    })
    await ctx.route(`${STUB}/**`, (route) => {
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa">OpenCode stub</body>' })
    })

    await page.addInitScript(() => {
      let currentSub = null
      let permission = 'default'
      Object.defineProperty(window, 'Notification', {
        configurable: true,
        value: {
          get permission() {
            return permission
          },
          requestPermission: async () => {
            permission = 'granted'
            return 'granted'
          },
        },
      })
      const fakeReg = {
        pushManager: {
          getSubscription: async () => currentSub,
          subscribe: async () => {
            currentSub = {
              endpoint: 'https://web.push.apple.com/QSmokePushSubscription1',
              getKey: (name) => new Uint8Array(name === 'p256dh' ? 65 : 16).fill(7).buffer,
              unsubscribe: async () => {
                currentSub = null
                return true
              },
            }
            return currentSub
          },
        },
      }
      if (!('PushManager' in window)) {
        Object.defineProperty(window, 'PushManager', { configurable: true, value: function PushManager() {} })
      }
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
          getRegistration: async () => fakeReg,
          register: async () => fakeReg,
          ready: Promise.resolve(fakeReg),
          addEventListener: () => {},
          removeEventListener: () => {},
        },
      })
    })

    let subscribeCalls = 0
    let testCalls = 0
    let unsubscribeCalls = 0
    await ctx.route('**/api/push/vapid-key', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ enabled: true, configured: true, public_key: demoVapidKey, mode: 'edge' }),
      })
    })
    await ctx.route('**/api/push/subscribe', (route) => {
      const method = route.request().method()
      if (method === 'POST') {
        subscribeCalls += 1
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, mode: 'edge' }) })
        return
      }
      if (method === 'DELETE') {
        unsubscribeCalls += 1
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, deleted: true }) })
        return
      }
      route.continue()
    })
    await ctx.route('**/api/push/test', (route) => {
      testCalls += 1
      const body = route.request().postDataJSON()
      if (!body?.challenge_id) {
        fail('web-push-desktop: /api/push/test missing challenge_id')
      }
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, enabled: true, configured: true, attempted: 1, delivered: 1, expired_count: 0 }),
      })
    })

    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')
    const bell = page.locator('[data-testid="push-bell-btn"]:visible').first()
    await bell.waitFor({ state: 'visible', timeout: 5000 })
    await bell.click()
    const popover = page.locator('[data-testid="push-popover"]')
    await popover.waitFor({ state: 'visible', timeout: 5000 })
    const preSubscribedText = await popover.innerText()
    if (!preSubscribedText.includes('Off on this device') || preSubscribedText.includes('Enable alerts')) {
      fail(`web-push-desktop: expected muted "Off on this device" before subscribing, got: ${preSubscribedText}`)
    }
    // Unsubscribed is a quiet default: no amber badge, no amber bell dot.
    if ((await popover.locator('.sb-badge--amber').count()) !== 0) {
      fail('web-push-desktop: unsubscribed card must not render an amber badge')
    }
    if ((await bell.locator('[data-status="unsubscribed"]').count()) !== 0) {
      fail('web-push-desktop: unsubscribed bell must not render an amber status dot')
    }
    await popover.getByRole('button', { name: 'Enable' }).click()
    await popover.getByRole('button', { name: 'Send test alert' }).waitFor({ state: 'visible', timeout: 5000 })
    if (subscribeCalls !== 1) {
      fail(`web-push-desktop: expected 1 subscribe call, got ${subscribeCalls}`)
    }
    await popover.getByRole('button', { name: 'Send test alert' }).click()
    await page.waitForFunction(
      () => document.querySelector('[data-testid="push-popover"]')?.textContent?.includes('Test alert sent'),
      null,
      { timeout: 5000 },
    )
    if (testCalls !== 1) {
      fail(`web-push-desktop: expected 1 /api/push/test call, got ${testCalls}`)
    }
    await popover.getByRole('button', { name: 'Disable' }).click()
    await popover.getByRole('button', { name: 'Enable' }).waitFor({ state: 'visible', timeout: 5000 })
    if (unsubscribeCalls !== 1) {
      fail(`web-push-desktop: expected 1 unsubscribe call, got ${unsubscribeCalls}`)
    }

    await page.evaluate(() => { window.location.hash = '#/s' })
    await page.locator('.oc-topbar__right [data-testid="push-bell-btn"]').waitFor({ state: 'visible', timeout: 5000 })
    await ctx.close()
  }

  // 2. iPhone Safari tab (390x844, non-standalone, PushManager/Notification hidden): shows 1-line A2HS guidance
  {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`web-push-ios-tab: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`web-push-ios-tab: console error ${m.text()}`)
    })
    await ctx.route(`${STUB}/**`, (route) => {
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa">OpenCode stub</body>' })
    })
    await page.addInitScript(() => {
      try {
        delete window.Notification
      } catch {
        Object.defineProperty(window, 'Notification', { configurable: true, value: undefined })
      }
      try {
        delete window.PushManager
      } catch {
        Object.defineProperty(window, 'PushManager', { configurable: true, value: undefined })
      }
    })

    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')
    const phoneBell = page.locator('.am-phonebar [data-testid="push-bell-btn"]:visible')
    await phoneBell.waitFor({ state: 'visible', timeout: 5000 })
    await phoneBell.click()
    const popover = page.locator('[data-testid="push-popover"]')
    await popover.waitFor({ state: 'visible', timeout: 5000 })
    const txt = await popover.innerText()
    if (!txt.includes('Add to Home Screen') || !txt.includes('tap Share → Add to Home Screen')) {
      fail(`web-push-ios-tab: missing iPhone A2HS guidance, got: ${txt}`)
    }
    if ((await popover.getByRole('button', { name: 'Enable' }).count()) !== 0) {
      fail('web-push-ios-tab: Enable button should not show in non-standalone Safari tab')
    }
    await page.keyboard.press('Escape')

    await page.evaluate(() => { window.location.hash = '#/s' })
    await page.locator('.oc-phone-bar [data-testid="push-bell-btn"]').waitFor({ state: 'visible', timeout: 5000 })
    await ctx.close()
  }
}

// Verify shared transcript typography scale (S/M/L), multi-colored h1-h4 headers,
// synced toggle persistence, mobile 15.5px/16px composer sizing, and zero horizontal overflow
// across BOTH OpenCodeSessionPane and AgySessionPane.
async function checkTranscriptReadability(browser) {
  const sampleMarkdown = [
    '# H1 Architecture Verdict',
    '',
    'Lead summary with **Green `16/16` PR ready: `#3446`** and *italic `inline`* plus `web/src/tokens.css` and [docs](https://example.com).',
    '',
    '## H2 Key Findings',
    '',
    '> Blockquote callout with readable contrast on dark surface.',
    '',
    '### H3 Component Details',
    '',
    '- Bullet item referencing `OpenCodeSessionPane.tsx`',
    '- Bullet item referencing `AgySessionPane.tsx`',
    '',
    '#### H4 Verification Matrix',
    '',
    '1. First ordered step',
    '2. Second ordered step',
    '',
    '| Surface | DesktopSize | MobileSize | ContrastRatio | HeaderColor | OverflowPolicy |',
    '| --- | --- | --- | --- | --- | --- |',
    '| OpenCodeSessionPane | 15px | 15.5px | 16.4:1 | multi-colored-palette | horizontal-scroll-inside-table-wrap |',
    '| AgySessionPane | 15px | 15.5px | 16.5:1 | multi-colored-palette | zero-page-horizontal-overflow |',
    '',
    '```ts',
    'export const superLongIdentifierThatMustScrollInsideCodeBlockNotBlowOutMobileViewportWidth = "ok"',
    '```',
  ].join('\n')

  const ocPayload = {
    session_id: 'ses_demo_a',
    server: 'local',
    title: 'session-a · OpenCode',
    cwd: '/tmp/amaryl-demo',
    state: 'idle',
    model: 'anthropic/claude-opus-4-6',
    cost: 0.08,
    tokens: { used: 12000, input: 10000, output: 1500, reasoning: 500, cache: { read: 0, write: 0 }, size: 200000 },
    updated_at: '2026-12-09T20:00:00Z',
    messages: [
      { id: 'oc-u1', role: 'user', text: 'Inspect readability across `OpenCode` and `Agy` panes.', at: '2026-12-09T19:59:00Z' },
      { id: 'oc-a1', role: 'assistant', text: sampleMarkdown, reasoning: 'Checked typography scale.', at: '2026-12-09T20:00:00Z' },
    ],
    permissions: [],
    has_more: false,
    cursor: null,
  }

  const agyPayload = {
    target_name: 'session-a:agy',
    label: 'session-a · agy',
    session_id: 'sid-readability-a',
    cwd: '/tmp/amaryl-demo',
    title: 'Readability review',
    adhoc: false,
    state: 'idle',
    loaded: true,
    loading: false,
    messages: [
      { id: 'agy-u1', role: 'user', text: 'Verify multi-colored headers and font scale on Agy.', at: '2026-12-09T19:59:00Z' },
      { id: 'agy-a1', role: 'assistant', text: sampleMarkdown, thoughts: 'Checked contrast ratios.', at: '2026-12-09T20:00:00Z' },
    ],
    config_options: [{ id: 'model', name: 'Model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] }],
    usage: { used: 14000, size: 1048576 },
  }

  const attachMocks = async (ctx) => {
    await ctx.route(`${STUB}/**`, (route) => {
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa">OpenCode stub</body>' })
    })
    await ctx.route('**/api/opencode/sessions/**', (route) => {
      const url = new URL(route.request().url())
      const parts = url.pathname.split('/')
      const idx = parts.indexOf('sessions')
      const sid = idx >= 0 ? decodeURIComponent(parts[idx + 1] || '') : ''
      if (!sid) return route.continue()
      if (url.pathname.endsWith('/events')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          headers: { 'Cache-Control': 'no-cache' },
          body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify(ocPayload)}\n\n`,
        })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ocPayload) })
    })
    await ctx.route('**/api/agy/sessions/**', (route) => {
      const url = new URL(route.request().url())
      const parts = url.pathname.split('/')
      const idx = parts.indexOf('sessions')
      const rawTarget = idx >= 0 ? decodeURIComponent(parts[idx + 1] || '') : ''
      if (!rawTarget) return route.continue()
      if (url.pathname.endsWith('/events')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          headers: { 'Cache-Control': 'no-cache' },
          body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify(agyPayload)}\n\n`,
        })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(agyPayload) })
    })
  }

  const inspectPaneMetrics = async (paneLocator) =>
    paneLocator.evaluate((root) => {
      const md = root.querySelector('.agy-md')
      const p = root.querySelector('.agy-md p')
      const h1 = root.querySelector('.agy-md h1')
      const h2 = root.querySelector('.agy-md h2')
      const h3 = root.querySelector('.agy-md h3')
      const h4 = root.querySelector('.agy-md h4')
      const composer = root.querySelector('textarea.agy-composer__input')
      const tableWrap = root.querySelector('.agy-table-wrap')
      const cs = (el) => (el ? getComputedStyle(el) : null)
      return {
        bodyPx: p ? parseFloat(cs(p).fontSize) : 0,
        lineHeightPx: p ? parseFloat(cs(p).lineHeight) : 0,
        bodyColor: p ? cs(p).color : '',
        h1Px: h1 ? parseFloat(cs(h1).fontSize) : 0,
        h2Px: h2 ? parseFloat(cs(h2).fontSize) : 0,
        h3Px: h3 ? parseFloat(cs(h3).fontSize) : 0,
        h4Px: h4 ? parseFloat(cs(h4).fontSize) : 0,
        h1Color: h1 ? cs(h1).color : '',
        h2Color: h2 ? cs(h2).color : '',
        h3Color: h3 ? cs(h3).color : '',
        h4Color: h4 ? cs(h4).color : '',
        composerPx: composer ? parseFloat(cs(composer).fontSize) : 0,
        mdPresent: Boolean(md),
        strongCodeText: root.querySelector('.agy-md strong code')?.textContent || '',
        emCodeText: root.querySelector('.agy-md em code')?.textContent || '',
        tableOverflowContained: tableWrap ? tableWrap.getBoundingClientRect().width <= root.getBoundingClientRect().width + 1 : false,
      }
    })

  const assertMetrics = (tag, m, expectedBodyPx, expectedComposerPx) => {
    if (!m.mdPresent) {
      fail(`${tag}: missing .agy-md markdown container`)
      return
    }
    if (m.strongCodeText !== '16/16') {
      fail(`${tag}: expected inline <code> inside <strong> to parse cleanly, got "${m.strongCodeText}"`)
    }
    if (m.emCodeText !== 'inline') {
      fail(`${tag}: expected inline <code> inside <em> to parse cleanly, got "${m.emCodeText}"`)
    }
    if (Math.abs(m.bodyPx - expectedBodyPx) > 0.2) {
      fail(`${tag}: expected bodyPx=${expectedBodyPx}, got ${m.bodyPx}`)
    }
    if (m.lineHeightPx < expectedBodyPx * 1.55) {
      fail(`${tag}: expected comfortable line-height >= 1.55x (${expectedBodyPx * 1.55}), got ${m.lineHeightPx}`)
    }
    if (Math.abs(m.composerPx - expectedComposerPx) > 0.2) {
      fail(`${tag}: expected composerPx=${expectedComposerPx}, got ${m.composerPx}`)
    }
    if (!(m.h1Px > m.h2Px && m.h2Px > m.h3Px && m.h3Px > m.h4Px && m.h4Px >= m.bodyPx - 0.1)) {
      fail(`${tag}: expected strict h1 > h2 > h3 > h4 >= body hierarchy, got h1=${m.h1Px} h2=${m.h2Px} h3=${m.h3Px} h4=${m.h4Px} body=${m.bodyPx}`)
    }
    const colors = new Set([m.h1Color, m.h2Color, m.h3Color, m.h4Color, m.bodyColor])
    if (colors.size !== 5) {
      fail(`${tag}: expected 5 distinct colors for h1-h4 + body, got ${JSON.stringify([m.h1Color, m.h2Color, m.h3Color, m.h4Color, m.bodyColor])}`)
    }
    if (!m.tableOverflowContained) {
      fail(`${tag}: wide markdown table escaped pane bounds`)
    }
  }

  // 1. Desktop (1440x900) Both mode: verify OpenCode + Agy parity, S/M/L sync & persistence, and zero overflow
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`readability-desktop: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`readability-desktop: console error ${m.text()}`)
    })
    await attachMocks(ctx)

    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await openLead(page, 'session-a:oc')
    await ensureBoth(page)

    const ocPane = page.locator('.oc-panel--left .deck-panel:not([hidden]) [data-testid="opencode-native-pane"]')
    const agyPane = page.locator('.oc-panel--right .deck-panel:not([hidden]) [data-testid="agy-native-pane"]')
    await ocPane.locator('.agy-md h4').waitFor({ state: 'visible', timeout: 8000 })
    await agyPane.locator('.agy-md h4').waitFor({ state: 'visible', timeout: 8000 })

    assertMetrics('readability-desktop-oc-m', await inspectPaneMetrics(ocPane), 15, 15)
    assertMetrics('readability-desktop-agy-m', await inspectPaneMetrics(agyPane), 15, 15)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'readability-both-1440.png') })

    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (desktopOverflow) fail('readability-desktop: horizontal overflow detected at 1440px')

    // Click L in OpenCode -> BOTH OpenCode and Agy update immediately to 17px and persist
    await ocPane.locator('[data-testid="transcript-size-l"]').click()
    if ((await agyPane.locator('[data-testid="transcript-size-l"]').getAttribute('aria-pressed')) !== 'true') {
      fail('readability-desktop: Agy toggle did not sync to L when clicked in OpenCode')
    }
    const storedL = await page.evaluate(() => window.localStorage.getItem('amaryl:transcript-size'))
    if (storedL !== 'l') fail(`readability-desktop: expected localStorage 'l', got ${storedL}`)
    assertMetrics('readability-desktop-oc-l', await inspectPaneMetrics(ocPane), 17, 17)
    assertMetrics('readability-desktop-agy-l', await inspectPaneMetrics(agyPane), 17, 17)

    // Click S in Agy -> reloads as S -> reset to M
    await agyPane.locator('[data-testid="transcript-size-s"]').click()
    await page.reload({ waitUntil: 'networkidle' })
    await ocPane.locator('.agy-md h4').waitFor({ state: 'visible', timeout: 8000 })
    if ((await ocPane.locator('[data-testid="transcript-size-s"]').getAttribute('aria-pressed')) !== 'true') {
      fail('readability-desktop: persisted S size did not survive reload')
    }
    assertMetrics('readability-desktop-oc-s', await inspectPaneMetrics(ocPane), 13.5, 13.5)

    await ocPane.locator('[data-testid="transcript-size-m"]').click()
    await ctx.close()
  }

  // 2. Mobile (390x844): verify 15.5px body, 16px composer, multi-colored h1-h4, and zero overflow
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`readability-mobile: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`readability-mobile: console error ${m.text()}`)
    })
    await attachMocks(ctx)

    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    const ocPane = page.locator('[data-phone-stage] .deck-panel:not([hidden]) [data-testid="opencode-native-pane"]')
    await ocPane.locator('.agy-md h4').waitFor({ state: 'visible', timeout: 8000 })
    assertMetrics('readability-mobile-oc-m', await inspectPaneMetrics(ocPane), 15.5, 16)
    const ocMobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (ocMobileOverflow) fail('readability-mobile: OpenCode horizontal overflow at 390px')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'readability-oc-390.png') })

    // Switch to Agy on phone (showLeadView('agy') mounts inside .oc-panel--left) and verify parity + zero overflow
    // The header dropdown switches the OpenCode session to its agy peer.
    await pickPhoneSession(page, 'agy')
    const agyPane = page.locator('[data-phone-stage] .deck-panel:not([hidden]) [data-testid="agy-native-pane"]')
    await agyPane.locator('.agy-md h4').waitFor({ state: 'visible', timeout: 8000 })
    assertMetrics('readability-mobile-agy-m', await inspectPaneMetrics(agyPane), 15.5, 16)
    const agyMobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (agyMobileOverflow) fail('readability-mobile: Agy horizontal overflow at 390px')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'readability-agy-390.png') })

    // Verify S/M/L sync on mobile between Agy and OpenCode (composer remains 16px on mobile to prevent iOS zoom)
    await agyPane.locator('[data-testid="transcript-size-l"]').click()
    assertMetrics('readability-mobile-agy-l', await inspectPaneMetrics(agyPane), 17, 16)
    await pickPhoneSession(page, 'opencode')
    await ocPane.locator('.agy-md h4').waitFor({ state: 'visible', timeout: 8000 })
    if ((await ocPane.locator('[data-testid="transcript-size-l"]').getAttribute('aria-pressed')) !== 'true') {
      fail('readability-mobile: OpenCode toggle did not sync to L after switching in Agy')
    }
    assertMetrics('readability-mobile-oc-l', await inspectPaneMetrics(ocPane), 17, 16)
    await ocPane.locator('[data-testid="transcript-size-m"]').click()

    await ctx.close()
  }
}

// Verify live Unicode WebAuthn challenge digest parity in Chromium and verify
// that failed sends pin .agy-error outside .agy-feed right above .agy-composer
// with a working Dismiss button in both OpenCodeSessionPane and AgySessionPane.
async function checkUnicodeChallengeAndPinnedErrorBanner(browser) {
  // 1. Live Chromium -> FastAPI WebAuthn challenge roundtrip with Unicode payload
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`unicode-roundtrip: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`unicode-roundtrip: console error ${m.text()}`)
    })
    await ctx.route(`${STUB}/**`, (route) => {
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>stub</body>' })
    })

    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await openLead(page, 'session-a:oc')
    const ocPane = page.locator('.oc-panel--left [data-testid="opencode-native-pane"]')
    await ocPane.waitFor({ state: 'visible', timeout: 8000 })

    const unicodePrompt = 'fyi→ # Prime — ‘test’ 🚀'
    const ocComposer = ocPane.locator('textarea[data-composer="opencode"]')
    await ocComposer.fill(unicodePrompt)
    await ocComposer.press('Enter')
    await page.waitForFunction(
      (expected) => {
        const el = document.querySelector('.oc-panel--left [data-testid="opencode-native-pane"]')
        return Boolean(el && el.textContent && el.textContent.includes(expected))
      },
      `Native OpenCode reply to ${unicodePrompt}`,
      { timeout: 8000 },
    )
    if ((await ocPane.locator('[data-testid="session-error-banner"]').count()) !== 0) {
      fail('unicode-roundtrip: unexpected error banner on valid Unicode prompt')
    }
    await ctx.close()
  }

  // 2. Pinned error banner outside .agy-feed right above AgyComposer in both panes
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`pinned-error-banner: page error ${e.message}`))
    page.on('console', (m) => {
      const txt = m.text()
      if (m.type() === 'error' && !txt.includes('status of 400')) {
        fail(`pinned-error-banner: console error ${txt}`)
      }
    })

    const longOcMessages = Array.from({ length: 24 }, (_, idx) => ({
      id: `err-oc-${idx}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      text: `OpenCode message ${idx + 1}: ${'long scroll content '.repeat(8)}`,
      at: '2026-12-09T20:00:00Z',
    }))
    const longAgyMessages = Array.from({ length: 24 }, (_, idx) => ({
      id: `err-agy-${idx}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      text: `Agy message ${idx + 1}: ${'long scroll content '.repeat(8)}`,
      at: '2026-12-09T20:00:00Z',
    }))
    const ocSnap = {
      session_id: 'ses_demo_a',
      server: 'local',
      title: 'session-a · OpenCode',
      cwd: '/tmp/amaryl-demo',
      state: 'idle',
      model: 'anthropic/claude-opus-4-6',
      updated_at: '2026-12-09T20:00:00Z',
      messages: longOcMessages,
      permissions: [],
      has_more: false,
      cursor: null,
    }
    const agySnap = {
      target_name: 'session-a:agy',
      label: 'session-a · agy',
      session_id: 'sid-err-agy',
      cwd: '/tmp/amaryl-demo',
      title: 'Error banner smoke',
      adhoc: false,
      state: 'idle',
      loaded: true,
      loading: false,
      messages: longAgyMessages,
      config_options: [],
      usage: { used: 1000, size: 100000 },
    }

    await ctx.route(`${STUB}/**`, (route) => {
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>stub</body>' })
    })
    await ctx.route('**/api/opencode/sessions/**', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (req.method() === 'POST' && url.pathname.endsWith('/prompt')) {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Simulated OpenCode send error' }),
        })
      }
      if (url.pathname.endsWith('/events')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          headers: { 'Cache-Control': 'no-cache' },
          body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify(ocSnap)}\n\n`,
        })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ocSnap) })
    })
    await ctx.route('**/api/agy/sessions/**', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (req.method() === 'POST' && url.pathname.endsWith('/prompt')) {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Simulated Agy send error' }),
        })
      }
      if (url.pathname.endsWith('/events')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          headers: { 'Cache-Control': 'no-cache' },
          body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify(agySnap)}\n\n`,
        })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(agySnap) })
    })

    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await openLead(page, 'session-a:oc')
    await ensureBoth(page)

    const ocPane = page.locator('.oc-panel--left .deck-panel:not([hidden]) [data-testid="opencode-native-pane"]')
    const agyPane = page.locator('.oc-panel--right .deck-panel:not([hidden]) [data-testid="agy-native-pane"]')
    await ocPane.locator('.agy-feed__inner').waitFor({ state: 'visible', timeout: 8000 })
    await agyPane.locator('.agy-feed__inner').waitFor({ state: 'visible', timeout: 8000 })

    const verifyPaneError = async (pane, tag, expectedText) => {
      // Ensure feed actually overflows and is scrolled to bottom
      const overflow = await pane.locator('.agy-feed').evaluate((el) => {
        el.scrollTop = el.scrollHeight
        return el.scrollHeight - el.clientHeight
      })
      if (overflow < 80) {
        fail(`${tag}: expected scrollable feed overflow >= 80px, got ${overflow}`)
      }
      const input = pane.locator('textarea.agy-composer__input')
      await input.fill('Draft that fails to send → 🚀')
      await input.press('Enter')

      const banner = pane.locator('[data-testid="session-error-banner"]')
      await banner.waitFor({ state: 'visible', timeout: 5000 })
      const layout = await banner.evaluate((el) => {
        const paneEl = el.closest('.agy-pane')
        const composerEl = paneEl?.querySelector('.agy-composer')
        const er = el.getBoundingClientRect()
        const cr = composerEl ? composerEl.getBoundingClientRect() : null
        return {
          text: el.textContent || '',
          insideFeed: Boolean(el.closest('.agy-feed')),
          inViewport: er.top >= 0 && er.bottom <= window.innerHeight && er.height > 0,
          aboveComposer: cr ? er.bottom <= cr.top + 1 : false,
        }
      })
      if (!layout.text.includes(expectedText)) {
        fail(`${tag}: expected banner text "${expectedText}", got "${layout.text}"`)
      }
      if (layout.insideFeed) {
        fail(`${tag}: error banner was rendered inside scrollable .agy-feed`)
      }
      if (!layout.inViewport) {
        fail(`${tag}: error banner is not visible inside viewport`)
      }
      if (!layout.aboveComposer) {
        fail(`${tag}: error banner is not positioned right above .agy-composer`)
      }
      // Draft was preserved in composer on failure
      if ((await input.inputValue()) !== 'Draft that fails to send → 🚀') {
        fail(`${tag}: expected failed draft preserved in composer`)
      }
      // Dismiss button clears the error banner
      await banner.getByRole('button', { name: 'Dismiss error' }).click()
      await banner.waitFor({ state: 'detached', timeout: 3000 })
    }

    await verifyPaneError(ocPane, 'pinned-err-oc', 'Simulated OpenCode send error')
    await verifyPaneError(agyPane, 'pinned-err-agy', 'Simulated Agy send error')
    await ctx.close()
  }
}

async function checkLiveScopesFlow(browser) {
  // Home is the Unified Priority Inbox: the four-view nav stays, the four sections
  // (Needs Decision, Discussions & Artifacts, Briefings, Updates) render in order, a
  // Briefings row opens the brief in the reading pane, the inbox bridges into Feed and
  // decision-card discuss flows, and Issues filters remain.
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`home-inbox-desktop: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`home-inbox-desktop: console error ${m.text()}`)
    })

    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')

    // 5-view primary nav check in Sidebar
    const navLabels = await page.locator('.sb-nav .sb-item').evaluateAll((els) =>
      els.map((el) => el.getAttribute('aria-label') || el.textContent?.trim() || ''),
    )
    if (navLabels.length !== 5 || !navLabels.every((l, idx) => l.includes(['Home', 'Sessions', 'Fleet', 'Issues', 'Strategy'][idx]))) {
      fail(`home-inbox-desktop: expected 5 nav items [Home, Sessions, Fleet, Issues, Strategy], got ${JSON.stringify(navLabels)}`)
    }

    // Home inbox: list + reading pane, the four sections in order, Feed button present.
    // Scoped to main's own inbox: the right rail renders the same component once opened.
    const inbox = page.locator(HOME_INBOX)
    await inbox.waitFor({ state: 'visible', timeout: 8000 })
    if ((await inbox.getAttribute('data-list')) !== 'true' || (await inbox.getAttribute('data-detail')) !== 'true') {
      fail('home-inbox-desktop: expected list and reading pane side by side')
    }
    const SECTION_ORDER = ['decisions', 'discussions', 'briefings', 'updates']
    const sectionSelector = SECTION_ORDER.map((id) => `[data-testid="inbox-section-${id}"]`).join(', ')
    const sections = await page
      .locator(sectionSelector)
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-section')))
    if (JSON.stringify(sections) !== JSON.stringify(SECTION_ORDER)) {
      fail(`home-inbox-desktop: expected Needs Decision, Discussions & Artifacts, Briefings, Updates; got ${JSON.stringify(sections)}`)
    }
    // The demo scopes carry product briefs: one Briefings row per repo, opening in the reading pane.
    await page.locator('[data-testid="inbox-brief-row"]').first().waitFor({ state: 'visible', timeout: 8000 })
    await page.locator('[data-testid="inbox-brief-row"]').first().locator('button').first().click()
    await page.locator('[data-testid="brief-pane"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.locator('[data-testid="inbox-back"], [data-testid="brief-refresh"]').first().waitFor({ state: 'visible', timeout: 5000 })
    if (!(await page.locator('[data-testid="brief-pane"]').innerText()).includes('Brief ·')) fail('home-inbox-desktop: the brief pane does not show its Brief clock')
    // Back to a gate: the decision card returns and a brief never keeps the reading pane from a gate.
    await page.locator('[data-testid="inbox-section-decisions"] [data-testid="inbox-row"] button').first().click()
    await page.locator('[data-testid="brief-pane"]').waitFor({ state: 'detached', timeout: 5000 })
    await page.locator('[data-testid="inbox-section-updates"] [data-testid="inbox-update-row"]').first().waitFor({ state: 'visible', timeout: 8000 })
    const feedBtn = page.locator('.oc-feed-btn:visible').first()
    await feedBtn.waitFor({ state: 'visible', timeout: 5000 })

    // 1-click "Discuss with <repo> · agy" from the Needs Decision card, then return via breadcrumb.
    const discuss = page.locator('[data-testid="ask-discuss"]:visible').first()
    await discuss.waitFor({ state: 'visible', timeout: 5000 })
    await discuss.click()
    await page.locator('[data-testid="session-back-breadcrumb"]').waitFor({ state: 'visible', timeout: 8000 })
    const decChip = page.locator('.agy-context-chip:visible').first()
    await decChip.waitFor({ state: 'visible', timeout: 5000 })
    if (!(await decChip.innerText()).trim()) fail('home-inbox-desktop: missing decision context chip in Sessions')
    await page.locator('[data-testid="session-back-breadcrumb"]').click()
    await inbox.waitFor({ state: 'visible', timeout: 8000 })

    // Feed opens the right rail from the inbox header: the unified inbox as an overlay at
    // this width, the same section order as Home, the Inbox | Feed strip with its Artifacts
    // link, list above reading pane.
    await feedBtn.click()
    const rail = page.locator(INBOX_RAIL)
    await rail.waitFor({ state: 'visible', timeout: 5000 })
    if ((await rail.count()) !== 1) fail(`home-inbox-desktop: expected exactly one inbox rail, got ${await rail.count()}`)
    if ((await rail.getAttribute('data-overlay')) !== 'true') fail('home-inbox-desktop: the rail should be the overlay at 1440px')
    if ((await rail.getAttribute('data-docked')) !== null) fail('home-inbox-desktop: an overlay rail must not be marked docked')
    await assertRailTabs(rail, 'home-inbox-desktop', fail)
    await assertRailArtifactsLink(rail, 'home-inbox-desktop', false, fail)
    const railSections = await rail
      .locator('[data-testid="inbox-list"] [data-section]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-section')))
    if (JSON.stringify(railSections) !== JSON.stringify(SECTION_ORDER)) {
      fail(`home-inbox-desktop: rail section order differs from Home order: ${JSON.stringify(railSections)}`)
    }
    // A Briefings row reads in the rail's pane below the list, exactly as it does on Home.
    const railBrief = rail.locator('[data-testid="inbox-brief-row"]').first()
    if ((await railBrief.count()) === 0) {
      fail('home-inbox-desktop: no Briefings row in the rail')
    } else {
      await railBrief.scrollIntoViewIfNeeded()
      await railBrief.locator('button').first().click()
      const railPane = rail.locator('[data-testid="inbox-reading-pane"]')
      await railPane.locator('[data-testid="brief-pane"]').waitFor({ state: 'visible', timeout: 5000 })
      const listBox = await rail.locator('[data-testid="inbox-list"]').boundingBox()
      const paneBox = await railPane.boundingBox()
      if (!listBox || !paneBox || paneBox.y < listBox.y + listBox.height - 2) fail('home-inbox-desktop: rail reading pane is not below the list')
      else if (Math.abs(paneBox.x - listBox.x) > 1 || Math.abs(paneBox.width - listBox.width) > 1) fail('home-inbox-desktop: rail reading pane is not stacked under the list')
    }
    // The rail bridges into Sessions the same way the decision card does where a row names a
    // session: an artifact's "Open session" lands on the session with a back breadcrumb, and
    // the breadcrumb returns to the inbox. (Artifact rows come from live session widgets, so
    // the demo board has none; this runs wherever they exist.)
    const artifact = rail.locator('[data-testid="inbox-section-discussions"] [data-testid="inbox-artifact-row"]').first()
    if ((await artifact.count()) > 0) {
      await artifact.scrollIntoViewIfNeeded()
      await artifact.locator('button').first().click()
      const openSession = rail.locator('[data-testid="inbox-reading-pane"] [data-testid="artifact-open-session"]')
      await openSession.waitFor({ state: 'visible', timeout: 5000 })
      await openSession.click()
      await page.locator('[data-testid="session-back-breadcrumb"]').waitFor({ state: 'visible', timeout: 8000 })
      await page.locator('[data-testid="session-back-breadcrumb"]').click()
      await inbox.waitFor({ state: 'visible', timeout: 8000 })
    }
    // A soft alert in the rail reaches its bead and bridges into Sessions, as the old Feed
    // tab's alert card did: the row reads in the pane below, Open bead opens the issue
    // detail, and "Discuss with <repo> · agy" lands on the session with a back breadcrumb
    // and a context chip; the breadcrumb returns to the inbox.
    const alertRow = rail.locator('[data-testid="inbox-section-updates"] [data-testid="inbox-update-row"][data-id="alert:stall:demo-105"]')
    if ((await alertRow.count()) !== 1) {
      fail('home-inbox-desktop: the demo stall alert is missing from the rail Updates section')
    } else {
      await alertRow.scrollIntoViewIfNeeded()
      await alertRow.locator('button').first().click()
      const railReceipt = rail.locator('[data-testid="inbox-reading-pane"] [data-testid="update-receipt"]')
      await railReceipt.waitFor({ state: 'visible', timeout: 5000 })
      const jump = railReceipt.locator('[data-testid="update-jump"][data-jump-kind="detail"][data-jump-target="demo-105"]')
      if ((await jump.count()) !== 1) fail('home-inbox-desktop: the alert receipt should offer exactly one Open bead jump to demo-105')
      else {
        await jump.click()
        const modal = page.locator('dialog[open]')
        await modal.waitFor({ state: 'visible', timeout: 5000 })
        if (!(await modal.innerText()).includes('demo-105')) fail('home-inbox-desktop: alert Open bead did not open the issue detail for demo-105')
        await page.keyboard.press('Escape')
        await modal.waitFor({ state: 'hidden', timeout: 5000 })
      }
      // Closing the dialog can close the overlay rail with it; reopen to continue.
      if (!(await rail.isVisible().catch(() => false))) {
        await feedBtn.click()
        await rail.waitFor({ state: 'visible', timeout: 5000 })
      }
      if (!(await alertRow.getAttribute('data-selected'))) await alertRow.locator('button').first().click()
      const alertDiscuss = rail.locator('[data-testid="inbox-reading-pane"] [data-testid="update-discuss-agy-alert"]')
      if ((await alertDiscuss.count()) !== 1) {
        fail(`home-inbox-desktop: the alert receipt should offer one Discuss with <repo> · agy control, got ${await alertDiscuss.count()}`)
      } else {
        await alertDiscuss.click()
        await page.locator('[data-testid="session-back-breadcrumb"]').waitFor({ state: 'visible', timeout: 8000 })
        const alertChip = page.locator('.agy-context-chip:visible').first()
        await alertChip.waitFor({ state: 'visible', timeout: 5000 })
        if (!(await alertChip.innerText()).trim()) fail('home-inbox-desktop: missing alert context chip in Sessions')
        await page.locator('[data-testid="session-back-breadcrumb"]').click()
        await inbox.waitFor({ state: 'visible', timeout: 8000 })
      }
    }

    // Issues view consolidated filters + legacy route aliases
    await page.evaluate(() => { window.location.hash = '#/issues' })
    const issuesTabs = page.getByRole('tablist', { name: 'Issues filter' })
    await issuesTabs.waitFor({ state: 'visible', timeout: 5000 })
    for (const label of ['Focus', 'Triage', 'All', 'Active']) {
      await issuesTabs.getByRole('tab', { name: new RegExp(label, 'i') }).click()
      await page.waitForTimeout(120)
    }

    const deskOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (deskOverflow) fail('home-inbox-desktop: horizontal overflow detected at 1440px')
    await ctx.close()
  }

  // 2. Phone (390x844): 4-tab mobile nav, full list before selection, zero overflow.
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`home-inbox-mobile: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`home-inbox-mobile: console error ${m.text()}`)
    })

    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')

    const tabLabels = await page.locator('.am-tabbar .am-tab').evaluateAll((els) =>
      els.map((el) => el.textContent?.replace(/\d+$/, '').trim() || ''),
    )
    if (tabLabels.length !== 5 || !tabLabels.every((l, idx) => l.includes(['Home', 'Sessions', 'Fleet', 'Issues', 'Strategy'][idx]))) {
      fail(`home-inbox-mobile: expected 5 bottom tabs [Home, Sessions, Fleet, Issues, Strategy], got ${JSON.stringify(tabLabels)}`)
    }

    const inbox = page.locator('[data-testid="unified-inbox"]')
    await inbox.waitFor({ state: 'visible', timeout: 8000 })
    if ((await inbox.getAttribute('data-list')) !== 'true' || (await inbox.getAttribute('data-detail')) !== 'false') {
      fail('home-inbox-mobile: expected the full list before a row is selected')
    }
    if ((await page.locator('[data-testid="inbox-reading-pane"]').count()) !== 0) {
      fail('home-inbox-mobile: reading pane rendered before a row was selected')
    }
    await page.locator('[data-testid="inbox-section-updates"]').waitFor({ state: 'visible', timeout: 5000 })

    const mobOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (mobOverflow) fail('home-inbox-mobile: horizontal overflow detected at 390px')
    await ctx.close()
  }
}

async function checkModelEvalsFlow(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => fail(`model-evals: page error ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') fail(`model-evals: console error ${m.text()}`)
  })

  await page.goto(`${BASE}/#/fleet?tab=evals`)
  await page.waitForLoadState('networkidle')
  await page.getByRole('heading', { name: 'Worker Objective Code Quality' }).waitFor({ state: 'visible', timeout: 8000 })
  await page.getByRole('heading', { name: 'Lead Model Evaluation' }).waitFor({ state: 'visible', timeout: 8000 })

  // Versioned projection panels: weekly 6-question report, coverage banners, unresolved
  // founder judgment queue (cap 5), content-free behavioral findings, and pairing turns/time.
  await page.getByRole('heading', { name: 'Weekly 6-Question Evaluation Report' }).waitFor({ state: 'visible', timeout: 8000 })
  const questionCount = await page.locator('[data-testid="evals-weekly-questions"] > li').count()
  if (questionCount !== 6) fail(`model-evals: expected all 6 weekly questions, got ${questionCount}`)
  await page.locator('[data-testid="evals-coverage-banners"]').waitFor({ state: 'visible', timeout: 5000 })
  const bannerCount = await page.locator('[data-testid="evals-coverage-banner"]').count()
  if (bannerCount < 1) fail('model-evals: expected at least one coverage/missing-source banner')
  const queueBadges = await page.locator('[data-testid="evals-founder-queue"]').innerText()
  if (!/\d+\/5/.test(queueBadges) || !/deferred/i.test(queueBadges)) {
    fail(`model-evals: founder queue missing cap/deferred count: ${queueBadges}`)
  }
  await page.getByRole('heading', { name: 'Host-Local Behavioral Findings' }).waitFor({ state: 'visible', timeout: 5000 })
  await page.locator('[data-testid="evals-behavioral-findings"]').waitFor({ state: 'visible', timeout: 5000 })
  const behavioralText = await page.locator('[data-testid="evals-behavioral-findings"]').innerText()
  if (/sha256:/.test(behavioralText)) fail('model-evals: behavioral findings leaked opaque transcript refs')
  await page.getByRole('heading', { name: 'Paired Orchestration Efficiency' }).waitFor({ state: 'visible', timeout: 5000 })
  const pairingText = await page.locator('[data-testid="evals-pairing"]').innerText()
  if (!/turns unknown/.test(pairingText)) fail('model-evals: unknown agy turns should render as unknown, not 0')
  if (/\$/.test(pairingText)) fail('model-evals: pairing card must show turns/time, never dollars')

  // Switch time window to 30d and verify KPI updates without losing content
  await page.getByRole('radiogroup', { name: 'Time window' }).getByRole('radio', { name: '30d' }).click()
  await page.waitForTimeout(250)

  // Toggle Workers only -> hides Lead card, then Leads only -> hides Worker card, then All
  const roleGroup = page.getByRole('radiogroup', { name: 'Role filter' })
  await roleGroup.getByRole('radio', { name: 'Workers' }).click()
  if ((await page.getByRole('heading', { name: 'Lead Model Evaluation' }).count()) !== 0) {
    fail('model-evals: Lead card remained visible under Workers filter')
  }
  await roleGroup.getByRole('radio', { name: 'Leads' }).click()
  if ((await page.getByRole('heading', { name: 'Worker Objective Code Quality' }).count()) !== 0) {
    fail('model-evals: Worker card remained visible under Leads filter')
  }
  await roleGroup.getByRole('radio', { name: 'All' }).click()
  await page.getByRole('heading', { name: 'Worker Objective Code Quality' }).waitFor({ state: 'visible', timeout: 5000 })

  // Absent optional projection sections render nothing: no placeholder line, no dead
  // cards, and no amber missing-section banner. Active behavioral_findings + coverage
  // stay present in the clean projection.
  const basePayload = await page.evaluate(async () => (await fetch('/api/evals?window=7d')).json())
  const missingSections = ['weekly_report', 'founder_questions', 'pairing', 'lead_overhead', 'clobber_events']
  const optionalMissingBanners = missingSections.map((source) => ({
    source,
    reason: 'missing_section',
    detail: `Projection section '${source}' not provided by the producer.`,
  }))
  const strippedPayload = {
    ...basePayload,
    weekly_report: null,
    founder_questions: [],
    founder_questions_cap: 5,
    founder_questions_deferred_count: 0,
    pairing: null,
    lead_overhead: null,
    clobber_events: null,
    coverage_banners: optionalMissingBanners,
  }
  await page.route('**/api/evals*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(strippedPayload) }),
  )
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/evals') && r.ok(), { timeout: 5000 }),
    page.getByRole('radiogroup', { name: 'Time window' }).getByRole('radio', { name: '14d' }).click(),
  ])
  await page.locator('[data-testid="evals-weekly-report"]').waitFor({ state: 'detached', timeout: 5000 })
  if ((await page.locator('[data-testid="evals-unproduced-sections"]').count()) !== 0) {
    fail('model-evals: placeholder line should not render for absent optional sections')
  }
  if ((await page.locator('body').innerText()).toLowerCase().includes('not yet produced')) {
    fail("model-evals: page still contains 'not yet produced' placeholder text")
  }
  for (const deadCard of ['evals-weekly-report', 'evals-pairing']) {
    if ((await page.locator(`[data-testid="${deadCard}"]`).count()) !== 0) {
      fail(`model-evals: absent optional card ${deadCard} should not render`)
    }
  }
  await page.locator('[data-testid="evals-behavioral-findings"]').waitFor({ state: 'visible', timeout: 5000 })
  if ((await page.locator('[data-testid="evals-coverage-banners"]').count()) !== 0) {
    fail('model-evals: missing optional sections should not render the amber coverage banner')
  }

  // Genuine stale active-source warnings still surface in the amber coverage banner.
  const stalePayload = {
    ...strippedPayload,
    coverage_banners: [
      { source: 'summary', reason: 'stale', detail: 'summary.json not used (stale); falling back to the raw ledger.' },
      ...optionalMissingBanners,
    ],
  }
  await page.unroute('**/api/evals*')
  await page.route('**/api/evals*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stalePayload) }),
  )
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/evals') && r.ok(), { timeout: 5000 }),
    page.getByRole('radiogroup', { name: 'Time window' }).getByRole('radio', { name: '30d' }).click(),
  ])
  await page.locator('[data-testid="evals-weekly-report"]').waitFor({ state: 'detached', timeout: 5000 })
  await page.locator('[data-testid="evals-coverage-banners"]').waitFor({ state: 'visible', timeout: 5000 })
  const staleBanners = await page.locator('[data-testid="evals-coverage-banner"]').count()
  if (staleBanners !== 1) fail(`model-evals: expected only genuine stale banner, got ${staleBanners}`)
  const staleText = await page.locator('[data-testid="evals-coverage-banners"]').innerText()
  if (!/summary\.json not used \(stale\)/.test(staleText)) {
    fail(`model-evals: stale banner text missing: ${staleText}`)
  }
  if ((await page.locator('[data-testid="evals-unproduced-sections"]').count()) !== 0) {
    fail('model-evals: placeholder line should not render alongside genuine banners')
  }

  // Absent active behavioral_findings/coverage in a used v2 projection still warn.
  const activeMissingPayload = {
    ...strippedPayload,
    behavioral_findings: null,
    coverage: null,
    coverage_banners: [
      ...optionalMissingBanners,
      {
        source: 'behavioral_findings',
        reason: 'missing_section',
        detail: "Projection section 'behavioral_findings' not provided by the producer.",
      },
      {
        source: 'coverage',
        reason: 'missing_section',
        detail: "Projection section 'coverage' not provided by the producer.",
      },
    ],
  }
  await page.unroute('**/api/evals*')
  await page.route('**/api/evals*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(activeMissingPayload) }),
  )
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/evals') && r.ok(), { timeout: 5000 }),
    page.getByRole('radiogroup', { name: 'Time window' }).getByRole('radio', { name: '7d' }).click(),
  ])
  await page.locator('[data-testid="evals-behavioral-findings"]').waitFor({ state: 'detached', timeout: 5000 })
  await page.locator('[data-testid="evals-coverage-banners"]').waitFor({ state: 'visible', timeout: 5000 })
  const activeBanners = await page.locator('[data-testid="evals-coverage-banner"]').count()
  if (activeBanners !== 2) fail(`model-evals: expected missing-section banners for both active sections, got ${activeBanners}`)
  const activeText = await page.locator('[data-testid="evals-coverage-banners"]').innerText()
  if (!/Projection section 'behavioral_findings' not provided by the producer/.test(activeText)) {
    fail(`model-evals: behavioral_findings warning missing: ${activeText}`)
  }
  if (!/Projection section 'coverage' not provided by the producer/.test(activeText)) {
    fail(`model-evals: coverage warning missing: ${activeText}`)
  }
  await ctx.close()
}

async function checkRichChatBlocksFlow(browser) {
  const pngA =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const pngB =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

  const msg1 = [
    '## Eval Metrics & Cold Start',
    '```amaryl-ui',
    JSON.stringify({
      type: 'kpi',
      title: 'Eval Budget & Latency',
      items: [
        { label: 'Spend', value: '$1.42', target: '$5.00', pct: 28, tone: 'good' },
        { label: 'Warm p95', value: '310', unit: 'ms', delta: '-42ms', tone: 'good' },
        { label: 'Pass rate', value: '94%', pct: 94, tone: 'primary' },
      ],
    }),
    '```',
    '```amaryl-ui',
    JSON.stringify({
      type: 'waterfall',
      title: 'Cold Start Phases',
      unit: 'ms',
      budget: 1500,
      steps: [
        { label: 'Hook 1', duration: 240, tone: 'primary' },
        { label: 'Query', duration: 610, tone: 'warn' },
        { label: 'Model', duration: 480, offset: 500, detail: 'overlap', tone: 'good' },
      ],
    }),
    '```',
    '```amaryl-ui',
    JSON.stringify({ type: 'kpi', items: [{ label: 'Third Capped', value: '99' }] }),
    '```',
  ].join('\n')

  const msg2 = [
    '## Scorecard & Screenshot Pair',
    '```amaryl-ui',
    JSON.stringify({
      type: 'scorecard',
      title: 'Benchmark Diff',
      columns: [{ key: 'lat', label: 'Latency', align: 'right' }],
      rows: [
        { name: 'Case Alpha', status: 'flipped_pass', score: '0.96', delta: '+0.12', metrics: { lat: '410ms' } },
        { name: 'Case Beta', status: 'fail', score: '0.41', note: 'Timeout', metrics: { lat: '820ms' } },
      ],
    }),
    '```',
    '```amaryl-ui',
    JSON.stringify({
      type: 'image-compare',
      title: 'Header Contrast',
      viewport: '390px',
      before: { src: pngA, label: 'Before' },
      after: { src: pngB, label: 'After', caption: 'Improved contrast' },
    }),
    '```',
  ].join('\n')

  const msg3 = [
    '## Approval & Architecture',
    '```amaryl-ui',
    JSON.stringify({
      type: 'decision',
      title: 'Run full benchmark sweep?',
      ask: 'Runs 40 fixtures against the candidate model.',
      cost: '$1.85',
      recommendation: 'approve',
      options: [
        { id: 'approve', label: 'Approve full sweep', description: '~4 min total', reply: 'Approved: run full benchmark sweep' },
        { id: 'sample', label: 'Run 10-case sample', cost: '$0.45', reply: 'Run 10-case sample only' },
      ],
    }),
    '```',
    '```mermaid',
    'flowchart LR',
    '  A[Request] --> B[Eval Runner]',
    '```',
    '```amaryl-ui',
    '{ broken json fallback',
    '```',
  ].join('\n')

  const agyPayload = {
    target_name: 'session-a:agy',
    label: 'session-a · agy',
    session_id: 'sid-rich-blocks',
    cwd: '/tmp/amaryl-demo',
    title: 'Rich Chat Blocks Demo',
    adhoc: false,
    state: 'idle',
    loaded: true,
    loading: false,
    messages: [
      { id: 'rb-u1', role: 'user', text: 'Show rich declarative blocks.', at: '2026-12-11T19:00:00Z' },
      { id: 'rb-a1', role: 'assistant', text: msg1, at: '2026-12-11T19:01:00Z' },
      { id: 'rb-a2', role: 'assistant', text: msg2, at: '2026-12-11T19:02:00Z' },
      { id: 'rb-a3', role: 'assistant', text: msg3, at: '2026-12-11T19:03:00Z' },
    ],
    config_options: [{ id: 'model', name: 'Model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] }],
    usage: { used: 12000, size: 1048576 },
  }

  for (const [label, width, height] of [
    ['desktop', 1440, 900],
    ['mobile', 390, 844],
  ]) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`rich-chat-blocks-${label}: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`rich-chat-blocks-${label}: console error ${m.text()}`)
    })
    await ctx.route('**/api/agy/sessions/**', (route) => {
      const url = new URL(route.request().url())
      if (url.pathname.endsWith('/events')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          headers: { 'Cache-Control': 'no-cache' },
          body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify(agyPayload)}\n\n`,
        })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(agyPayload) })
    })

    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    let pane
    if (width >= 1200) {
      await openLead(page, 'session-a:oc')
      await ensureBoth(page)
      pane = page.locator('.oc-panel--right .deck-panel:not([hidden]) [data-testid="agy-native-pane"]')
    } else {
      await pickPhoneSession(page, 'agy')
      pane = page.locator('[data-phone-stage] .deck-panel:not([hidden]) [data-testid="agy-native-pane"]')
    }
    await pane.locator('[data-amaryl-ui="decision"]').waitFor({ state: 'visible', timeout: 8000 })

    // Verify all 5 primitives + mermaid rendered
    for (const kind of ['kpi', 'waterfall', 'scorecard', 'image-compare', 'decision', 'mermaid']) {
      const count = await pane.locator(`[data-amaryl-ui="${kind}"]`).count()
      if (count !== 1) fail(`rich-chat-blocks-${label}: expected 1 ${kind} block, got ${count}`)
    }

    // Mermaid renders inline SVG cleanly
    await pane.locator('[data-amaryl-mermaid-svg] svg').waitFor({ state: 'visible', timeout: 8000 })

    // 3rd rich block in msg1 (capped) and broken JSON in msg3 stay code fallbacks
    const codeText = await pane.locator('.agy-code').allInnerTexts()
    if (!codeText.some((t) => t.includes('Third Capped'))) {
      fail(`rich-chat-blocks-${label}: expected 3rd block in msg1 to degrade to CodeBlock`)
    }
    if (!codeText.some((t) => t.includes('broken json fallback'))) {
      fail(`rich-chat-blocks-${label}: expected invalid JSON to degrade to CodeBlock`)
    }

    // Toggle image-compare to Slider mode
    await pane.locator('[data-amaryl-ui="image-compare"]').getByRole('button', { name: 'Slider' }).click()
    await pane.locator('input[aria-label="Before and after comparison split"]').waitFor({ state: 'visible', timeout: 3000 })

    // Click recommended decision option -> prefills composer textarea
    await pane.locator('[data-amaryl-ui="decision"]').getByRole('button', { name: /Approve full sweep/i }).click()
    const draftVal = await pane.locator('textarea.agy-composer__input').inputValue()
    if (draftVal !== 'Approved: run full benchmark sweep') {
      fail(`rich-chat-blocks-${label}: decision click expected composer prefill, got ${JSON.stringify(draftVal)}`)
    }

    // Zero horizontal overflow on mobile and desktop
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow) fail(`rich-chat-blocks-${label}: horizontal overflow at ${width}px`)
    await ctx.close()
  }
}

async function checkDemoBannerFlow(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => fail(`demo-banner: page error ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') fail(`demo-banner: console error ${m.text()}`)
  })

  await page.goto(`${BASE}/#/`)
  await page.waitForLoadState('networkidle')

  const banner = page.locator('[data-testid="demo-banner"]')
  await banner.waitFor({ state: 'visible', timeout: 8000 })
  const text = await banner.innerText()
  if (!text.includes('bd init') || !text.includes('amaryl up')) {
    fail(`demo-banner: missing next-steps guidance in ${JSON.stringify(text)}`)
  }

  await banner.getByRole('button', { name: 'Dismiss demo banner' }).click()
  await banner.waitFor({ state: 'hidden', timeout: 3000 })

  await page.reload({ waitUntil: 'networkidle' })
  if ((await banner.count()) !== 0) {
    fail('demo-banner: stayed visible after reload once dismissed')
  }
  await ctx.close()
}

// Ultrawide (wide >= 1800px, ultra >= 2200px): the unified inbox rail docks as a column in the
// App shell, open by default at ultra, never overlapping main, no horizontal overflow; an
// explicit unpin survives reload. Home, Sessions, Fleet, Fleet Usage and Fleet Evals are
// covered at 2560x1440 and 3440x1440, plus the wide tier at 1920x1080.
const INBOX_RAIL = '[data-testid="inbox-rail"]'
// Home and the docked rail both render the unified inbox; Home's is the one inside main.
const HOME_INBOX = 'main.am-main [data-testid="unified-inbox"]'
const INBOX_SECTION_ORDER = ['decisions', 'discussions', 'briefings', 'updates']

/**
 * Assert the rail is the one unified inbox, stacked: the same list as Home (same section order)
 * above the reading pane, full width, under its Inbox | Feed strip with the Artifacts link
 * (opened on Inbox). Returns the rail locator, or null when there is not exactly one rail
 * (already reported).
 */
async function assertStackedInboxRail(page, tag) {
  const rail = page.locator(INBOX_RAIL)
  const rails = await rail.count()
  if (rails !== 1) {
    fail(`${tag}: expected exactly one inbox rail, got ${rails}`)
    return null
  }
  // The strip is Inbox | Feed, then the Artifacts link; the Inbox tab is the one showing here.
  // None of these flows is on #/artifacts, so the link must not claim to be current.
  const tabsOk = await assertRailTabs(rail, tag, fail)
  if (tabsOk && (await rail.getAttribute('data-tab')) !== 'inbox') fail(`${tag}: the rail should open on its Inbox tab`)
  await assertRailArtifactsLink(rail, tag, false, fail)
  const view = rail.locator('[data-testid="unified-inbox"]')
  if ((await view.count()) !== 1) {
    fail(`${tag}: rail does not render exactly one unified inbox`)
  } else if ((await view.getAttribute('data-list')) !== 'true' || (await view.getAttribute('data-detail')) !== 'true') {
    fail(`${tag}: rail should show the unified inbox list and its reading pane`)
  } else {
    const rows = (await view.evaluate((el) => getComputedStyle(el).gridTemplateRows.trim())).split(/\s+/).length
    const cols = (await view.evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim())).split(/\s+/).length
    if (rows !== 2 || cols !== 1) fail(`${tag}: rail inbox is not a one-column, two-row (list, pane) grid: rows=${rows} cols=${cols}`)
  }
  const sections = await rail
    .locator('[data-testid="inbox-list"] [data-section]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-section')))
  if (JSON.stringify(sections) !== JSON.stringify(INBOX_SECTION_ORDER)) {
    fail(`${tag}: rail section order differs from Home order: ${JSON.stringify(sections)}`)
  }
  const list = await rail.locator('[data-testid="inbox-list"]').boundingBox()
  const pane = await rail.locator('[data-testid="inbox-reading-pane"]').boundingBox()
  if (!list || !pane) fail(`${tag}: rail list or reading pane has no layout box`)
  else if (pane.y < list.y + list.height - 2) fail(`${tag}: rail is not list above reading pane (list.y=${list.y} h=${list.height} pane.y=${pane.y})`)
  else if (Math.abs(list.x - pane.x) > 1 || Math.abs(list.width - pane.width) > 1) fail(`${tag}: rail list and pane sit side by side, not stacked`)
  return rail
}

async function checkUltrawideFeedDock(browser) {
  const RAIL = 'aside[data-docked="true"][aria-label="Decisions and recent activity"]'
  const PINNED = 'aside[aria-label="Decisions and recent activity"]'
  const hashNav = async (page, h) => {
    await page.keyboard.press('Escape')
    await page.evaluate((v) => { window.location.hash = v }, h)
  }
  const gridColumns = async (page, selector) => {
    const exists = await page.locator(selector).count()
    if (!exists) return 0
    return page.locator(selector).first().evaluate((el) => {
      const cols = getComputedStyle(el).gridTemplateColumns.trim()
      return cols ? cols.split(/\s+/).length : 0
    })
  }
  const maxWidthPx = async (page, selector) => {
    const exists = await page.locator(selector).count()
    if (!exists) return null
    return page.locator(selector).first().evaluate((el) => {
      const raw = getComputedStyle(el).maxWidth
      return raw.endsWith('px') ? Number.parseFloat(raw) : raw
    })
  }
  const assertNear = (actual, expected, message) => {
    if (typeof actual !== 'number' || Math.abs(actual - expected) > 1) fail(message)
  }
  const assertDensity = async (page, width, label) => {
    const ultra = width >= 2200
    const fleetCap = await maxWidthPx(page, '[data-testid="fleet-content"]')
    if (label === 'home') {
      // Home is the full-bleed Unified Priority Inbox: no content cap, no old
      // scope grid, and the split fills the main area to the docked rail.
      const inbox = page.locator(HOME_INBOX)
      if ((await inbox.count()) !== 1) {
        fail(`density-${width} home: expected exactly one Unified Priority Inbox in main, got ${await inbox.count()}`)
      } else {
        const box = await inbox.boundingBox()
        const mainBox = await page.locator('main.am-main').boundingBox()
        if (!box || !mainBox) {
          fail(`density-${width} home: missing inbox or main bounds`)
        } else {
          assertNear(box.x, mainBox.x, `density-${width} home: inbox left ${box.x} != main left ${mainBox.x}`)
          assertNear(box.x + box.width, mainBox.x + mainBox.width, `density-${width} home: inbox right ${box.x + box.width} != main right ${mainBox.x + mainBox.width}`)
        }
        const grid = await inbox.evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim())
        if (!/^340px\s/.test(grid)) fail(`density-${width} home: expected 340px inbox list column, got ${grid}`)
        if ((await inbox.locator('[data-testid="inbox-reading-pane"]').count()) !== 1) {
          fail(`density-${width} home: inbox reading pane missing from Home's inbox`)
        }
      }
      if ((await page.locator('[data-testid="home-content"]').count()) !== 0) {
        fail(`density-${width} home: legacy Home content cap should be removed`)
      }
      if ((await page.locator('[data-testid="home-scope-grid"]').count()) !== 0) {
        fail(`density-${width} home: legacy Home scope grid should not render on the inbox Home`)
      }
    } else if (label === 'fleet-usage') {
      assertNear(fleetCap, ultra ? 2400 : 1760, `density-${width} fleet-usage: expected shared fleet cap ${ultra ? 2400 : 1760}px, got ${fleetCap}`)
      const cols = await gridColumns(page, '[data-testid="fleet-usage-grid"]')
      if (cols !== (ultra ? 4 : 3)) fail(`density-${width} fleet-usage: expected ${ultra ? 4 : 3} top-grid columns, got ${cols}`)
      const quotaCols = await gridColumns(page, '[data-testid="fleet-quotas-grid"]')
      if (quotaCols !== 3) fail(`density-${width} fleet-usage: expected 3 quotas card columns, got ${quotaCols}`)
    } else if (label === 'fleet-evals') {
      assertNear(fleetCap, ultra ? 2400 : 1760, `density-${width} fleet-evals: expected shared fleet cap ${ultra ? 2400 : 1760}px, got ${fleetCap}`)
    } else if (label === 'fleet') {
      assertNear(fleetCap, ultra ? 2400 : 1760, `density-${width} fleet: expected shared fleet cap ${ultra ? 2400 : 1760}px, got ${fleetCap}`)
    }

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow) fail(`density-${width} ${label}: horizontal overflow`)
    const overlap = await page.evaluate((sel) => {
      const railEl = document.querySelector(sel)
      const main = document.querySelector('main.am-main')
      if (!railEl || !main) return ''
      const a = railEl.getBoundingClientRect()
      const b = main.getBoundingClientRect()
      return a.left < b.right - 1 ? `rail.left=${a.left} main.right=${b.right}` : ''
    }, RAIL)
    if (overlap) fail(`density-${width} ${label}: Inbox rail overlaps main (${overlap})`)
  }

  for (const [width, height] of [[2560, 1440], [3440, 1440]]) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    let current = 'home'
    page.on('pageerror', (e) => fail(`ultrawide-${width} ${current}: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`ultrawide-${width} ${current}: console error ${m.text()}`)
    })
    await ctx.route(`${STUB}/**`, (route) => {
      if (route.request().resourceType() === 'document') route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa;font:13px sans-serif">OpenCode stub</body>' })
      else route.continue()
    })

    const assertLayout = async (label) => {
      await page.waitForTimeout(500)
      const rail = page.locator(RAIL)
      if ((await rail.count()) === 0) {
        fail(`ultrawide-${width} ${label}: Inbox rail not docked by default`)
        return
      }
      await assertStackedInboxRail(page, `ultrawide-${width} ${label}`)
      const r = await rail.boundingBox()
      if (!r) return
      // Docked = a static column flush right inside the shell, not a fixed overlay.
      const position = await rail.evaluate((el) => getComputedStyle(el).position)
      if (position === 'fixed') fail(`ultrawide-${width} ${label}: Inbox rail is still a fixed overlay`)
      if (Math.abs(r.x + r.width - width) > 1 || r.x < width * 0.7) fail(`ultrawide-${width} ${label}: Inbox rail not flush right: ${JSON.stringify(r)}`)
      if (r.y < 0 || r.y + r.height < height - 1) fail(`ultrawide-${width} ${label}: Inbox rail not full height: ${JSON.stringify(r)}`)
      // Main content must end where the rail begins (no overlap, nothing hidden underneath).
      const overlap = await page.evaluate((sel) => {
        const railEl = document.querySelector(sel)
        const main = document.querySelector('main.am-main')
        if (!railEl || !main) return 'missing rail or main'
        const a = railEl.getBoundingClientRect()
        const b = main.getBoundingClientRect()
        return a.left < b.right - 1 ? `rail.left=${a.left} main.right=${b.right}` : ''
      }, RAIL)
      if (overlap) fail(`ultrawide-${width} ${label}: Inbox rail overlaps main (${overlap})`)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
      if (overflow) fail(`ultrawide-${width} ${label}: horizontal overflow`)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `ultrawide-${label}-${width}.png`) })
    }

    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')
    await assertLayout('home')
    await assertDensity(page, width, 'home')
    current = 'sessions'
    await hashNav(page, '#/s')
    await assertLayout('sessions')
    current = 'fleet'
    await hashNav(page, '#/fleet')
    await assertLayout('fleet')
    await assertDensity(page, width, 'fleet')
    current = 'fleet-usage'
    await hashNav(page, '#/fleet?tab=usage')
    await page.locator('[data-testid="fleet-usage-grid"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`ultrawide-${width} fleet-usage: grid not visible`))
    await assertLayout('fleet-usage')
    await assertDensity(page, width, 'fleet-usage')
    current = 'fleet-evals'
    await hashNav(page, '#/fleet?tab=evals')
    await page.locator('[data-testid="fleet-content"][data-fleet-view="evals"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`ultrawide-${width} fleet-evals: content not visible`))
    await assertLayout('fleet-evals')
    await assertDensity(page, width, 'fleet-evals')
    current = 'home'
    await hashNav(page, '#/')

    // Explicit unpin wins and survives a reload.
    if (!(await page.locator(RAIL).locator('button[aria-label="Unpin feedbar"]').isVisible().catch(() => false))) {
      await ctx.close()
      continue
    }
    await page.locator(RAIL).locator('button[aria-label="Unpin feedbar"]').click()
    await page.waitForTimeout(400)
    if ((await page.locator(RAIL).count()) !== 0) fail(`ultrawide-${width}: Inbox rail still docked after unpin`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `ultrawide-home-unpinned-${width}.png`) })
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForTimeout(500)
    if ((await page.locator(PINNED).count()) !== 0) fail(`ultrawide-${width}: Inbox rail reopened after reload despite explicit unpin`)
    if ((await page.evaluate(() => localStorage.getItem('amaryl.feed.pinned.v1'))) !== '0') fail(`ultrawide-${width}: unpin not persisted`)
    await ctx.close()
  }

  // Wide (>=1800px, <2200px): nothing opens by default, but the unified inbox rail docks
  // when opened with Cmd/Ctrl+I. Also covers the wide density tier (3-col Home/Fleet Usage,
  // 3-col quotas card, shared caps).
  {
    const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`wide-1920: page error ${e.message}`))
    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')
    if ((await page.locator(PINNED).count()) !== 0) fail('wide-1920: Inbox rail open by default below ultra')
    await page.keyboard.press('Control+i')
    const rail = page.locator(RAIL)
    await rail.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('wide-1920: Cmd+I did not dock the Inbox rail'))
    const r = (await rail.count()) ? await rail.boundingBox() : null
    if (!r) fail('wide-1920: Inbox rail not docked at 1920px')
    else if ((await rail.evaluate((el) => getComputedStyle(el).position)) === 'fixed') fail('wide-1920: Inbox rail still a fixed overlay at 1920px')
    if ((await page.locator(INBOX_RAIL).count()) !== 1) fail('wide-1920: expected one unified inbox rail at 1920px')
    if ((await page.locator(INBOX_RAIL).getAttribute('data-docked')) !== 'true') fail('wide-1920: Inbox rail not marked data-docked=true')
    if ((await page.locator(INBOX_RAIL).getAttribute('data-overlay')) !== null) fail('wide-1920: a docked rail must not carry data-overlay')
    await assertStackedInboxRail(page, 'wide-1920')
    if ((await page.locator('aside[aria-label="Decisions and recent activity"]').count()) !== 1) fail('wide-1920: more than one rail rendered')
    await assertDensity(page, 1920, 'home')
    await hashNav(page, '#/fleet?tab=usage')
    await page.locator('[data-testid="fleet-usage-grid"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('wide-1920 fleet-usage: grid not visible'))
    await page.waitForTimeout(300)
    await assertDensity(page, 1920, 'fleet-usage')
    await hashNav(page, '#/fleet?tab=evals')
    await page.locator('[data-testid="fleet-content"][data-fleet-view="evals"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('wide-1920 fleet-evals: content not visible'))
    await page.waitForTimeout(300)
    await assertDensity(page, 1920, 'fleet-evals')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'ultrawide-home-rail-1920.png') })
    await ctx.close()
  }
}

// Decision inbox (Needs Decision v1.1): one flat Needs Decision list in the server's
// (effective priority, repo rank, wait age) order, with an optional caution badge and a wait age,
// the #/needs split on desktop, list-then-detail on a 390px phone, and the stacked ultrawide rail
// (the unified inbox with open asks on top, decision card in the reading pane below, no tabs,
// width-only rail prefs, one rail, no horizontal overflow).
async function checkDecisionInbox(browser) {
  const RAIL = 'aside[data-docked="true"][aria-label="Decisions and recent activity"]'
  const noOverflow = async (page, tag) => {
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) fail(`${tag}: horizontal overflow`)
  }
  // Needs Decision v1.1: one flat list. A caution badge is optional (a regular ask has
  // none) and, when present, must be one of the known risk/blocked badges: risk only
  // ever colours a row, it never groups or reorders the list.
  const assertBuckets = async (page, tag, root = null) => {
    const scope = root ? page.locator(root) : page
    const priority = scope.locator('[data-testid="inbox-priority"]')
    const other = scope.locator('[data-testid="inbox-other"]')
    await priority.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${tag}: Needs Decision list missing`))
    if ((await other.count()) > 0) fail(`${tag}: "Everything else" bucket is back; v1.1 has one flat list`)
    const rows = scope.locator('[data-testid="inbox-priority"] [data-testid="inbox-row"]')
    const n = await rows.count()
    if (n === 0) fail(`${tag}: no Needs Decision rows`)
    const tags = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-tag')))
    for (const t of tags) {
      if (t === null) continue
      if (!/^(Red Zone|Irreversible|PROD|blocks \d+)$/.test(t || '')) fail(`${tag}: bad caution badge ${JSON.stringify(t)}`)
    }
    const ages = await rows.evaluateAll((els) => els.map((el) => el.querySelector('[data-testid="inbox-row-age"]')?.textContent?.trim()))
    for (const a of ages) if (!a) fail(`${tag}: Priority row without wait age`)
    const text = await priority.innerText()
    if (/\b\d+(\.\d+)?\s*\/.\s*\d+\b/.test(text) || /\bscore\b/i.test(text)) fail(`${tag}: numeric score leaked into the inbox list`)
    const pr = await priority.boundingBox()
    if ((await other.count()) > 0) {
      const ob = await other.boundingBox()
      if (pr && ob && (ob.y < pr.y + pr.height - 2 || Math.abs(ob.x - pr.x) > 2)) fail(`${tag}: buckets not stacked`)
    }
  }
  // Decision card PR A: context strip, Before->After, option consequence+tags, typed evidence.
  const assertDecisionCard = async (page, tag, root = null) => {
    const scope = root ? page.locator(root) : page
    const strip = scope.locator('[data-testid="ask-context-strip"]')
    await strip.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${tag}: context strip missing`))
    const stripText = await strip.innerText()
    for (const needle of ['helios', '#412', 'Blocks 1', 'CI passing', 'Reversible']) {
      if (!stripText.includes(needle)) fail(`${tag}: context strip missing ${needle}: ${JSON.stringify(stripText)}`)
    }
    const beforeAfter = scope.locator('[data-testid="ask-before-after"]')
    await beforeAfter.waitFor({ state: 'visible', timeout: 6000 }).catch(() => fail(`${tag}: Before/After block missing`))
    const baText = await beforeAfter.innerText()
    for (const needle of ['before', 'after', '60 req/min', '120 req/min']) {
      if (!baText.toLowerCase().includes(needle)) fail(`${tag}: Before/After missing ${needle}: ${JSON.stringify(baText)}`)
    }
    if ((await scope.locator('[data-testid="ask-option-consequence"]').count()) < 1) fail(`${tag}: option consequence missing`)
    if ((await scope.locator('[data-testid="ask-option-tag"]').count()) < 1) fail(`${tag}: option tags missing`)
    for (const kind of ['pr', 'spend']) {
      if ((await scope.locator(`[data-evidence-kind="${kind}"]`).count()) < 1) fail(`${tag}: typed evidence ${kind} missing`)
    }
    // demo-g1 carries the Before/After screenshot compare and the PR diff-impact bar.
    const compare = scope.locator('[data-testid="ask-screenshot-compare"]')
    await compare.waitFor({ state: 'visible', timeout: 6000 }).catch(() => fail(`${tag}: screenshot compare missing`))
    const imgs = scope.locator('[data-testid="ask-screenshot-compare"] img')
    if ((await imgs.count()) !== 2) fail(`${tag}: expected 2 comparison screenshots, got ${await imgs.count()}`)
    for (const img of await imgs.all()) {
      const src = await img.getAttribute('src')
      if (!/^https:\/\//.test(src || '')) fail(`${tag}: screenshot not loaded from https: ${JSON.stringify(src)}`)
      if ((await img.getAttribute('loading')) !== 'lazy') fail(`${tag}: screenshot not lazy-loaded`)
      if ((await img.getAttribute('referrerpolicy')) !== 'no-referrer') fail(`${tag}: screenshot sends a referrer`)
    }
    const diff = scope.locator('[data-testid="ask-diff-impact"]')
    await diff.waitFor({ state: 'visible', timeout: 6000 }).catch(() => fail(`${tag}: diff-impact bar missing`))
    if (!(await diff.innerText()).includes('+84')) fail(`${tag}: diff-impact additions missing`)
    if (!(await diff.innerText()).includes('-19')) fail(`${tag}: diff-impact deletions missing`)
    if ((await page.getByRole('button', { name: /^Approve/ }).count()) < 1) fail(`${tag}: Approve action missing`)
    await noOverflow(page, tag)
  }

  // Desktop split #/needs.
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    await ctx.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }))
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`inbox-1440: page error ${e.message}`))
    await page.goto(`${BASE}/#/needs`)
    await page.waitForLoadState('networkidle')
    await assertBuckets(page, 'inbox-1440')
    const grid = await page.locator('.am-needs__list').first().evaluate((el) => getComputedStyle(el.parentElement).gridTemplateColumns)
    if (!/^340px\s/.test(grid.trim())) fail(`inbox-1440: expected 340px list column, got ${grid}`)
    await page.locator('[data-testid="inbox-priority"] [data-id="demo-g1"] button').click()
    await page.waitForTimeout(300)
    for (const name of [/^Approve/, /^Not needed/, /^Defer/]) {
      if ((await page.getByRole('button', { name }).count()) < 1) fail(`inbox-1440: card action ${name} missing`)
    }
    if ((await page.getByRole('button', { name: /^Discuss with .* · agy$/ }).count()) < 1) fail('inbox-1440: card action Discuss missing')
    await assertDecisionCard(page, 'inbox-1440')

    // Unsent-note guard: Approve with Notes label; Discuss prompts before discarding the note.
    const noteBox = page.locator('textarea').first()
    await noteBox.fill('keep the burst at 90 until Monday')
    if ((await page.getByRole('button', { name: /^Approve with Notes/ }).count()) < 1) {
      fail('inbox-1440: Approve with Notes label missing while a note is typed')
    }
    await page.locator('[data-testid="ask-discuss"]').click()
    const noteGuard = page.getByTestId('ask-note-guard')
    await noteGuard.waitFor({ state: 'visible', timeout: 4000 }).catch(() => fail('inbox-1440: unsent-note guard missing'))
    if (!(await noteGuard.innerText()).includes('unsent note')) fail('inbox-1440: unsent-note guard copy missing')
    await page.getByRole('button', { name: /^Keep editing$/ }).click()
    await page.waitForTimeout(150)
    if ((await noteBox.inputValue()) !== 'keep the burst at 90 until Monday') {
      fail('inbox-1440: Keep editing did not preserve the note')
    }
    await noteBox.fill('')
    await noOverflow(page, 'inbox-1440')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'inbox-1440.png') })
    await ctx.close()
  }

  // Phone: list, then detail via the existing route.
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 })
    await ctx.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }))
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`inbox-390: page error ${e.message}`))
    await page.goto(`${BASE}/#/needs`)
    await page.waitForLoadState('networkidle')
    await assertBuckets(page, 'inbox-390')
    await noOverflow(page, 'inbox-390-list')
    if ((await page.locator('[data-testid="ask-stepper"]').count()) > 0) fail('inbox-390: detail shown before a row is tapped')
    await page.locator('[data-testid="inbox-priority"] [data-id="demo-g1"] button').click()
    await page.waitForTimeout(400)
    if ((await page.locator('[data-testid="ask-stepper"]').count()) !== 1) fail('inbox-390: detail did not open after tapping a row')
    await assertDecisionCard(page, 'inbox-390-detail')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'inbox-390.png') })
    await ctx.close()
  }

  // Ultrawide stacked unified inbox rail.
  for (const [width, height] of [[3440, 1440], [2560, 1440]]) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    await ctx.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }))
    const page = await ctx.newPage()
    const tag = `inbox-rail-${width}`
    page.on('pageerror', (e) => fail(`${tag}: page error ${e.message}`))
    await page.goto(`${BASE}/#/needs`)
    await page.waitForLoadState('networkidle')
    await page.locator(RAIL).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${tag}: rail not docked at ultrawide`))
    const rail = await assertStackedInboxRail(page, tag)
    if (!rail) {
      await ctx.close()
      continue
    }
    const box = await page.locator(RAIL).boundingBox()
    if (!box || box.width < 440 || box.width > 481 || Math.abs(box.x + box.width - width) > 1) fail(`${tag}: rail not 440-480px flush right: ${JSON.stringify(box)}`)
    await assertBuckets(page, tag, INBOX_RAIL)
    // The open asks lead the rail list: the first row is a decision, as on Home.
    const railFirst = await rail.locator('[data-testid="inbox-list"] [data-section] [data-id]').first().getAttribute('data-id')
    const homeFirst = await page.locator(`${HOME_INBOX} [data-section] [data-id]`).first().getAttribute('data-id')
    if (!railFirst || railFirst !== homeFirst) fail(`${tag}: rail does not lead with Home's first row (rail=${railFirst} home=${homeFirst})`)
    const list = await rail.locator('[data-testid="inbox-list"]').boundingBox()
    const detail = await rail.locator('[data-testid="inbox-reading-pane"]').boundingBox()
    if (list && detail && Math.abs(list.height / (list.height + detail.height) - 0.5) > 0.05) fail(`${tag}: stacked rows not near 50/50 by default`)
    if ((await page.locator('aside[aria-label="Decisions and recent activity"]').count()) !== 1) fail(`${tag}: more than one rail`)
    await noOverflow(page, tag)
    // The rail pref is width only: nothing remembers a tab, and a stale tab/split value
    // never leaks back under amaryl.inbox.rail.v1.
    const readRailPref = () =>
      page.evaluate(() => {
        const raw = localStorage.getItem('amaryl.inbox.rail.v1')
        try { return { raw, value: JSON.parse(raw || 'null') } } catch { return { raw, value: null } }
      })
    const assertWidthOnlyPref = (stored, when) => {
      if (stored.raw === null) return // Nothing is stored until the founder resizes the rail.
      const v = stored.value
      if (!v || typeof v !== 'object' || typeof v.width !== 'number' || Object.keys(v).some((k) => k !== 'width')) {
        fail(`${tag}: amaryl.inbox.rail.v1 should hold a width-only pref ${when}, got ${stored.raw}`)
      }
    }
    assertWidthOnlyPref(await readRailPref(), 'on first open')
    // An explicit resize is the one write: drag the left edge inward and the narrower width persists.
    const grip = page.locator(`${INBOX_RAIL} [data-testid="inbox-rail-width-resize"]`)
    await grip.waitFor({ state: 'attached', timeout: 5000 }).catch(() => fail(`${tag}: rail resize grip missing`))
    const g = await grip.boundingBox()
    if (!g) fail(`${tag}: rail resize grip has no layout box`)
    else {
      const before = box.width
      await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2)
      await page.mouse.down()
      await page.mouse.move(g.x + g.width / 2 + 14, g.y + g.height / 2, { steps: 4 })
      await page.mouse.up()
      await page.waitForTimeout(200)
      const resizedBox = await page.locator(RAIL).boundingBox()
      if (!resizedBox || !(resizedBox.width < before - 8 && resizedBox.width >= 440)) {
        fail(`${tag}: dragging the rail edge inward did not narrow it (${before} -> ${resizedBox?.width})`)
      }
      const stored = await readRailPref()
      if (stored.raw === null) fail(`${tag}: resizing the rail did not store its width under amaryl.inbox.rail.v1`)
      assertWidthOnlyPref(stored, 'after a resize')
      if (stored.value && typeof stored.value.width === 'number' && resizedBox && Math.abs(stored.value.width - resizedBox.width) > 1) {
        fail(`${tag}: stored rail width ${stored.value.width} differs from the rendered ${resizedBox.width}`)
      }
    }
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForTimeout(500)
    // The rail comes back docked as the same stacked inbox with the resized width after a reload.
    await page.locator(RAIL).waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${tag}: rail not docked after reload`))
    await assertStackedInboxRail(page, `${tag}-reloaded`)
    assertWidthOnlyPref(await readRailPref(), 'after reload')
    const reloadedBox = await page.locator(RAIL).boundingBox()
    const storedAfter = (await readRailPref()).value
    const expectedWidth = storedAfter && typeof storedAfter.width === 'number' ? storedAfter.width : box.width
    if (reloadedBox && Math.abs(reloadedBox.width - expectedWidth) > 1) {
      fail(`${tag}: rail width not restored after reload (expected ${expectedWidth}, got ${reloadedBox.width})`)
    }
    if (reloadedBox && !(reloadedBox.width < box.width - 8)) fail(`${tag}: reload forgot the resized rail width (${box.width} -> ${reloadedBox.width})`)
    // Selecting a decision row opens its card in the reading pane below the list.
    await rail.locator('[data-testid="inbox-list"] [data-id="demo-g1"] button').click()
    await page.waitForTimeout(300)
    await assertDecisionCard(page, tag, `${INBOX_RAIL} [data-testid="inbox-reading-pane"]`)
    if ((await rail.locator('[data-testid="inbox-list"]').count()) !== 1) fail(`${tag}: selecting a decision replaced the rail list instead of reading below it`)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `inbox-rail-${width}.png`) })
    await ctx.close()
  }
}

// Tall sidebars: healthy workers stay collapsed behind an attention-aware chip,
// Model quality (24h) + Quota & pool macro gauges replace the compact cards, and an explicit
// toggle survives both a data refresh and a reload. Short viewports stay compact.
async function checkTallSidebar(browser) {
  const SUMMARY = '[data-testid="sidebar-summary"]'
  const USAGE = '.am-sidebar section[aria-label="Model quota summary"]'
  const assertUnchanged = async (page, label) => {
    await page.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 10000 })
    if ((await page.locator('[data-tall-sidebar="true"]').count()) !== 0) fail(`tall-${label}: sidebar marked tall below 950px`)
    if ((await page.locator(SUMMARY).count()) !== 0) fail(`tall-${label}: host/worker summary rendered below 950px`)
    // No leads tree remains to auto-expand, on any viewport.
    if ((await page.locator('[data-repo-group], [data-leaf-kind]').count()) !== 0) fail(`tall-${label}: leads tree rendered`)
  }
  // Short viewports are unchanged.
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await ctx.newPage()
    await ctx.route(`${STUB}/**`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>stub</body>' }))
    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await assertUnchanged(page, '1440x900')
    await ctx.close()
  }
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const page = await ctx.newPage()
    await ctx.route(`${STUB}/**`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>stub</body>' }))
    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    if ((await page.locator(SUMMARY).count()) !== 0) fail('tall-390x844: summary rendered in phone layout')
    await ctx.close()
  }

  for (const [width, height] of [[2560, 1440], [3440, 1440]]) {
    const ctx = await browser.newContext({ viewport: { width, height } })
    const page = await ctx.newPage()
    const tag = `tall-${width}`
    page.on('pageerror', (e) => fail(`${tag}: page error ${e.message}`))
    page.on('console', (m) => { if (m.type() === 'error') fail(`${tag}: console error ${m.text()}`) })
    await ctx.route(`${STUB}/**`, (route) => {
      if (route.request().resourceType() === 'document') route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>stub</body>' })
      else route.continue()
    })
    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await page.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 10000 })

    // Active Workers is the one worker list on tall viewports too; the needs-you worker surfaces first, in amber.
    await page.locator('[data-testid="active-workers"] [data-worker-row]').first().waitFor({ state: 'visible', timeout: 5000 })
    const attn = page.locator('[data-testid="active-workers"] [data-worker-row][data-needs-you="true"]')
    await attn.first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${tag}: needs-attention worker not surfaced`))
    const attnColor = await attn.first().evaluate((el) => getComputedStyle(el).color)
    if (!/rgb\(/.test(attnColor)) fail(`${tag}: attention row colour unreadable`)

    // Macro gauges: Model quality (24h) above Quota & pool, both clickable into Fleet.
    const mq = page.locator('[data-testid="sidebar-model-quality"]')
    const qp = page.locator('[data-testid="sidebar-quota-pool"]')
    await mq.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${tag}: Model quality card missing`))
    await qp.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${tag}: Quota & pool card missing`))
    if ((await page.locator(USAGE).count()) !== 0) fail(`${tag}: compact UsageCard should be replaced on tall viewport`)
    if ((await page.locator(SUMMARY).count()) !== 0) fail(`${tag}: host summary line should be replaced by Quota & pool card`)
    {
      const rows = page.locator('[data-testid="model-quality-row"]')
      const n = await rows.count()
      if (n < 1 || n > 4) fail(`${tag}: expected 1-4 model quality rows, got ${n}`)
      // Two lines: concise model name over the exact vendor, metric pill to the right, nothing clipped.
      for (let i = 0; i < n; i++) {
        const row = rows.nth(i)
        const box = await row.boundingBox()
        if (box && box.height > 40) fail(`${tag}: model quality row ${i} taller than two lines (${box.height.toFixed(0)}px)`)
        const facts = await row.evaluate((el) => {
          const pick = (sel) => el.querySelector(sel)
          const fits = (node) => Boolean(node) && node.scrollWidth <= node.clientWidth + 0.5
          return { model: el.getAttribute('data-model') ?? '', vendor: pick('[data-testid="model-quality-vendor"]')?.textContent ?? '', name: pick('[data-testid="model-quality-name"]')?.textContent ?? '', vendorFits: fits(pick('[data-testid="model-quality-vendor"]')), nameFits: fits(pick('[data-testid="model-quality-name"]')) }
        })
        if (!facts.name || facts.name !== facts.model) fail(`${tag}: model quality row ${i} lacks its model name`)
        if (facts.vendor && !facts.vendorFits) fail(`${tag}: model quality row ${i} vendor "${facts.vendor}" is clipped`)
        if (!facts.nameFits) fail(`${tag}: model quality row ${i} model name "${facts.name}" is clipped`)
      }
      const prov = page.locator('[data-testid="quota-provider-row"]')
      const provCount = await prov.count()
      if (provCount < 2) fail(`${tag}: expected bars for every active provider, got ${provCount}`)
      const lockoutBadge = page.locator('[data-testid="sidebar-quota-pool"] [data-testid="quota-lockout-badge"]')
      await lockoutBadge.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${tag}: active limit notice should show lockout badge`))
      if ((await lockoutBadge.innerText()).trim() !== 'Lockout') fail(`${tag}: lockout badge text unexpected`)
      for (const t of ['quota-colab', 'quota-slots', 'quota-host']) {
        const n = await page.locator(`[data-testid="${t}"]`).count()
        if (n !== 1) fail(`${tag}: ${t} row missing (${n})`)
      }
      // On ultrawide the four-slot default puts four agy panes on screen, so the slot map (folded by
      // default) lists all four once unfolded.
      const slotMap = page.locator('[data-testid="sidebar-slot-map"]')
      if ((await slotMap.count()) !== 1) fail(`${tag}: slot map missing with four tiles`)
      else {
        await slotMap.locator('[data-testid="section-toggle"]').click()
        await page.waitForTimeout(200)
        if ((await slotMap.locator('[data-slot]').count()) < 3) fail(`${tag}: slot map should list 3+ tiles`)
      }
      const mBox = await mq.boundingBox()
      const qBox = await qp.boundingBox()
      if (!mBox || !qBox || mBox.y + mBox.height > qBox.y + 1) fail(`${tag}: Model quality must sit above Quota & pool`)
    }
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `tall-sessions-${width}.png`) })

    await mq.click()
    await page.waitForFunction(() => /#\/fleet\?tab=evals/.test(location.hash), null, { timeout: 5000 }).catch(() => fail(`${tag}: Model quality click should open Fleet > Model Evals`))
    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await qp.waitFor({ state: 'visible', timeout: 10000 })
    await qp.click()
    await page.waitForFunction(() => /#\/fleet\?tab=usage/.test(location.hash), null, { timeout: 5000 }).catch(() => fail(`${tag}: Quota & pool click should open Fleet > Usage & Quotas`))
    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await page.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 10000 })

    // Active Workers + the macro gauges persist across a data refresh ...
    const workersBefore = await page.locator('[data-testid="active-workers"] [data-worker-row]').evaluateAll((els) => els.map((el) => el.getAttribute('data-worker-row')).join(','))
    await page.locator('[data-testid="top-refresh-btn"]:visible').first().click()
    await page.waitForTimeout(2500)
    const workersAfterRefresh = await page.locator('[data-testid="active-workers"] [data-worker-row]').evaluateAll((els) => els.map((el) => el.getAttribute('data-worker-row')).join(','))
    if (workersAfterRefresh !== workersBefore) fail(`${tag}: Active Workers changed across a data refresh (${workersBefore} -> ${workersAfterRefresh})`)
    // ... and a reload.
    await page.reload({ waitUntil: 'networkidle' })
    await page.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForTimeout(800)
    const workersAfterReload = await page.locator('[data-testid="active-workers"] [data-worker-row]').evaluateAll((els) => els.map((el) => el.getAttribute('data-worker-row')).join(','))
    if (workersAfterReload !== workersBefore) fail(`${tag}: Active Workers changed across a reload (${workersBefore} -> ${workersAfterReload})`)
    if ((await page.locator('[data-testid="sidebar-model-quality"]').count()) !== 1) fail(`${tag}: Model quality card missing after reload`)
    if ((await page.locator('[data-testid="sidebar-quota-pool"]').count()) !== 1) fail(`${tag}: Quota & pool card missing after reload`)
    await ctx.close()
  }
}


// 1440x900 and 390x844 keep the pre-ultrawide layout and never overflow.
async function checkUltrawideDensityBaseline(browser) {
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`density-1440: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`density-1440: console error ${m.text()}`)
    })
    const cols = (selector) => page.locator(selector).first().evaluate((el) => {
      const value = getComputedStyle(el).gridTemplateColumns.trim()
      return value ? value.split(/\s+/).length : 0
    })
    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')
    const inbox = page.locator('[data-testid="unified-inbox"]')
    await inbox.waitFor({ state: 'visible', timeout: 5000 })
    if ((await page.locator('[data-testid="home-content"]').count()) !== 0) fail('density-1440 home: legacy Home content cap should be removed')
    if ((await page.locator('[data-testid="home-scope-grid"]').count()) !== 0) fail('density-1440 home: legacy Home scope grid should not render on the inbox Home')
    const inboxBox = await inbox.boundingBox()
    const mainBox = await page.locator('main.am-main').boundingBox()
    if (!inboxBox || !mainBox || Math.abs(inboxBox.x - mainBox.x) > 1 || Math.abs(inboxBox.x + inboxBox.width - mainBox.x - mainBox.width) > 1) {
      fail(`density-1440 home: inbox should be full-bleed inside main (inbox=${JSON.stringify(inboxBox)} main=${JSON.stringify(mainBox)})`)
    }
    const homeGrid = await inbox.evaluate((el) => getComputedStyle(el).gridTemplateColumns.trim())
    if (!/^340px\s/.test(homeGrid)) fail(`density-1440 home: expected 340px inbox list column, got ${homeGrid}`)
    await page.locator('[data-testid="inbox-reading-pane"]').waitFor({ state: 'visible', timeout: 5000 })
    await page.evaluate(() => { window.location.hash = '#/fleet?tab=usage' })
    await page.locator('[data-testid="fleet-usage-grid"]').waitFor({ state: 'visible', timeout: 5000 })
    if ((await cols('[data-testid="fleet-usage-grid"]')) !== 2) fail('density-1440 fleet-usage: expected 2 top-grid columns')
    if ((await cols('[data-testid="fleet-quotas-grid"]')) !== 2) fail('density-1440 fleet-usage: expected 2 quotas card columns')
    const fleetMax = await page.locator('[data-testid="fleet-content"]').evaluate((el) => getComputedStyle(el).maxWidth)
    if (fleetMax !== '1440px') fail(`density-1440 fleet-usage: expected 1440px content cap, got ${fleetMax}`)
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) fail('density-1440: horizontal overflow')
    await ctx.close()
  }
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => fail(`density-390: page error ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') fail(`density-390: console error ${m.text()}`)
    })
    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) fail('density-390 home: horizontal overflow')
    const mobileInbox = page.locator('[data-testid="unified-inbox"]')
    await mobileInbox.waitFor({ state: 'visible', timeout: 5000 })
    if ((await mobileInbox.getAttribute('data-list')) !== 'true' || (await mobileInbox.getAttribute('data-detail')) !== 'false') {
      fail('density-390 home: expected the inbox list before a row is selected')
    }
    if ((await page.locator('[data-testid="inbox-reading-pane"]').count()) !== 0) fail('density-390 home: reading pane rendered before selection')
    await page.evaluate(() => { window.location.hash = '#/fleet?tab=usage' })
    await page.locator('[data-testid="fleet-usage-grid"]').waitFor({ state: 'visible', timeout: 5000 })
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) fail('density-390 fleet-usage: horizontal overflow')
    await ctx.close()
  }
}

// Ultrawide Sessions: four native agy panes side by side beside the docked unified inbox rail on
// equal tracks (no per-harness minimum), no horizontal overflow; the 2x2 toggle works and survives a reload.
// 2200-2560px keeps the same equal tracks (never fewer panes). 1440x900 and 390x844 never auto-open four panes.
async function checkUltrawideQuad(browser) {
  const RAIL = 'aside[data-docked="true"][aria-label="Decisions and recent activity"]'
  const GRID = '[data-testid="quad-grid"]'
  const agy = (name, extra = {}) => ({ target_name: name, window_label: name.split(':')[0], block_id: `acp-${name}`, app: 'antigravity', state: 'idle', delivery_mode: 'agy-acp', ...extra })
  // Four configured leads with an agy session each; `updated_at` drives "most active first".
  const quadTargets = [
    { target_name: 'lead-a:oc', window_label: 'lead-a', block_id: 'oc-a', app: 'opencode', state: 'idle', delivery_mode: 'opencode-http', session_id: 'ses_qa', session_url: `${STUB}/session/ses_qa` },
    agy('lead-a:agy', { updated_at: '2026-12-16T11:00:00Z' }),
    agy('lead-b:agy', { updated_at: '2026-12-16T11:30:00Z' }),
    agy('lead-c:agy', { updated_at: '2026-12-16T11:50:00Z' }),
    agy('lead-d:agy', { needs_attention: 'question', updated_at: '2026-12-16T11:40:00Z' }),
  ]
  const sidebarCfg = { primary_leads: ['lead-a', 'lead-b', 'lead-c', 'lead-d'], agy_only_leads: ['lead-b', 'lead-c', 'lead-d'] }
  const patch = async (route) => {
    const res = await route.fetch()
    const data = await res.json()
    await route.fulfill({ status: res.status(), contentType: 'application/json', body: JSON.stringify({ ...data, sidebar: sidebarCfg, targets: quadTargets }) })
  }
  const openSessions = async (page) => {
    await page.goto(`${BASE}/#/s`)
    await page.waitForLoadState('networkidle')
    await page.locator('.oc-session').waitFor({ state: 'visible', timeout: 10000 })
  }
  const noOverflow = async (page, tag) => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    if (overflow) fail(`${tag}: horizontal overflow`)
  }

  for (const [width, height] of [[3440, 1440], [2560, 1440], [2200, 1440]]) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    await ctx.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }))
    const page = await ctx.newPage()
    const tag = `quad-${width}`
    page.on('pageerror', (e) => fail(`${tag}: page error ${e.message}`))
    page.on('console', (m) => { if (m.type() === 'error') fail(`${tag}: console error ${m.text()}`) })
    await ctx.route(`${STUB}/**`, (route) => {
      if (route.request().resourceType() === 'document') route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="background:#0b0c0e;color:#a0a3aa;font:13px sans-serif">OpenCode stub</body>' })
      else route.continue()
    })
    await ctx.route('**/api/health', async (route) => {
      const res = await route.fetch()
      const data = await res.json()
      await route.fulfill({ status: res.status(), contentType: 'application/json', body: JSON.stringify({ ...data, sidebar: sidebarCfg }) })
    })
    await ctx.route('**/api/sessions', patch)
    await ctx.route('**/api/review-targets', patch)
    await ctx.route('**/api/agy/sessions/**', (route) => {
      const url = new URL(route.request().url())
      const name = decodeURIComponent(url.pathname.split('/').slice(-2, -1)[0] || '') || 'lead-a:agy'
      const snap = buildLongAgySnapshot(name, `sid-${name}`, `${name.split(':')[0]} · agy`)
      if (url.pathname.endsWith('/events')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n` })
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(snap) })
    })

    await openSessions(page)
    await page.waitForTimeout(800)
    const feedDocked = (await page.locator(RAIL).count()) === 1
    if (!feedDocked) fail(`${tag}: Inbox rail not docked beside Sessions`)
    const shell = page.locator('.oc-session')
    const layout = await shell.getAttribute('data-slots')
    const arrangement = await page.locator(GRID).getAttribute('data-arrangement').catch(() => null)
    if (width === 3440) {
      if (layout !== '4') fail(`${tag}: expected four visible slots by default at ultrawide, got data-slots=${layout}`)
      if (arrangement !== 'row') fail(`${tag}: expected four across at 3440, got ${arrangement}`)
      const panes = page.locator('[data-testid="quad-grid"] > .am-quad-cell')
      await panes.first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      const n = await panes.count()
      const agyCount = await panes.evaluateAll((els) => els.filter((el) => el.firstElementChild?.getAttribute('data-agy') === 'true').length)
      if (n !== 4 || agyCount !== 4) fail(`${tag}: expected 4 agy panes, got ${n} slots / ${agyCount} agy`)
      const boxes = await panes.evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { x: r.x, w: r.width } }))
      // Equal tracks: every column is within 1px of every other (no per-harness minimum width).
      const ws = boxes.map((b) => b.w)
      if (Math.max(...ws) - Math.min(...ws) > 1) fail(`${tag}: four across should be equal tracks, got ${JSON.stringify(ws)}`)
      const xs = boxes.map((b) => b.x)
      if (JSON.stringify(xs) !== JSON.stringify([...xs].sort((a, b) => a - b)) || new Set(xs).size !== 4) fail(`${tag}: panes not side by side: ${JSON.stringify(boxes)}`)
      const railBox = await page.locator(RAIL).boundingBox()
      if (railBox && Math.max(...boxes.map((b) => b.x + b.w)) > railBox.x + 1) fail(`${tag}: panes overlap the docked inbox rail`)
      // Most active first: the needs-founder session leads, then by recency.
      const names = await panes.evaluateAll((els) => els.map((el) => el.firstElementChild?.getAttribute('data-pane-slot')))
      if (JSON.stringify(names) !== JSON.stringify(['0', '1', '2', '3'])) fail(`${tag}: slots out of order: ${JSON.stringify(names)}`)
      await noOverflow(page, tag)
      // Exactly one rail beside Sessions: the stacked unified inbox with the open asks on top, no tabs.
      if (width === 3440) {
        const rail = await assertStackedInboxRail(page, tag)
        if (rail) {
          const first = await rail.locator('[data-testid="inbox-list"] [data-section] [data-id]').first().getAttribute('data-id')
          if (!first) fail(`${tag}: rail list has no rows beside Sessions`)
          else if (!(await rail.locator(`[data-testid="inbox-section-decisions"] [data-id="${first}"]`).count())) {
            fail(`${tag}: rail should lead with an open ask beside Sessions, got ${first}`)
          }
        }
      }
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `quad-row-${width}.png`) })

      // Explicit segmented switcher: 4x1 | 2x2 | 2x1, each with its glyph and the active choice highlighted.
      const switcher = page.locator('[data-testid="layout-switcher"]')
      if ((await switcher.count()) !== 1) fail(`${tag}: layout switcher missing in four-slot mode`)
      if ((await switcher.locator('[role="radio"]:checked, [role="radio"][aria-checked="true"]').getAttribute('data-testid')) !== 'layout-4x1') fail(`${tag}: 4x1 not highlighted`)
      // 2x2 works and persists across a reload.
      await page.locator('[data-testid="layout-2x2"]').click()
      await page.waitForTimeout(300)
      if ((await page.locator('[data-testid="layout-2x2"]').getAttribute('aria-checked')) !== 'true') fail(`${tag}: 2x2 not highlighted after click`)
      const gridArr = await page.locator(GRID).getAttribute('data-arrangement')
      if (gridArr !== 'grid') fail(`${tag}: 2x2 toggle did not switch to grid (${gridArr})`)
      const gridBoxes = await page.locator('[data-testid="quad-grid"] > .am-quad-cell').evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: r.width } }))
      const rows = new Set(gridBoxes.map((b) => b.y))
      if (rows.size !== 2 || new Set(gridBoxes.filter((b) => b.y === [...rows][0]).map((b) => b.x)).size !== 2) fail(`${tag}: 2x2 not a 2x2: ${JSON.stringify(gridBoxes)}`)
      const gw = gridBoxes.map((b) => b.w)
      if (Math.max(...gw) - Math.min(...gw) > 1) fail(`${tag}: 2x2 should be equal tracks, got ${JSON.stringify(gw)}`)
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('.am-nav').waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForTimeout(600)
      const after = await page.locator(GRID).getAttribute('data-arrangement').catch(() => null)
      if (after !== 'grid') fail(`${tag}: 2x2 preset did not persist across reload (${after})`)
      if ((await shell.getAttribute('data-slots')) !== '4') fail(`${tag}: four-slot layout did not persist across reload`)
      if ((await page.evaluate(`(${READ_SLOTS_EXPR}).preset`)) !== 'grid') fail(`${tag}: preset not in the saved layout document`)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `quad-grid-${width}.png`) })
      // Back to four across via the explicit 4x1, then collapse to two panes via 2x1.
      await page.locator('[data-testid="layout-4x1"]').click()
      await page.waitForTimeout(200)
      if ((await page.locator(GRID).getAttribute('data-arrangement')) !== 'row') fail(`${tag}: switching back to 4x1 failed`)
      await page.locator('[data-testid="layout-2x1"]').click()
      await page.waitForTimeout(300)
      // The switcher lives in the toolbar for good (spec section 1): 2x1 keeps it, with 2x1 checked.
      if ((await switcher.count()) !== 1) fail(`${tag}: layout switcher missing after 2x1`)
      if ((await page.locator('[data-testid="layout-2x1"]').getAttribute('aria-checked')) !== 'true') fail(`${tag}: 2x1 not highlighted after click`)
      if ((await page.locator(GRID).count()) !== 0) fail(`${tag}: quad grid still rendered after close`)
      if ((await shell.getAttribute('data-slots')) !== '2') fail(`${tag}: closing four-slot layout should leave two panes`)
    } else {
      // 2200-2560: four across on equal tracks (the same plan as 3440; nothing falls back).
      if (arrangement !== 'row') fail(`${tag}: expected four across at ${width}px, got ${arrangement}`)
      const panes = page.locator('[data-testid="quad-grid"] > .am-quad-cell')
      await panes.first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      const ws = await panes.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width))
      if (ws.length !== 4) fail(`${tag}: expected four columns at ${width}px, got ${ws.length}`)
      else if (Math.max(...ws) - Math.min(...ws) > 1) fail(`${tag}: columns uneven at ${width}px: ${JSON.stringify(ws)}`)
      // Mixed case: put the OpenCode lead in slot 0; tracks stay equal and the layout stays four across.
      await openLead(page, 'lead-a:oc')
      await page.waitForTimeout(600)
      const mixedArr = await page.locator(GRID).getAttribute('data-arrangement').catch(() => null)
      if (mixedArr !== 'row') fail(`${tag}-mixed: mixed OpenCode + agy must stay four across on equal tracks, got ${mixedArr}`)
      const mixed = await page.locator('[data-testid="quad-grid"] > .am-quad-cell').evaluateAll((els) => els.map((el) => ({ agy: el.firstElementChild?.getAttribute('data-agy') === 'true', w: el.getBoundingClientRect().width })))
      if (!mixed.some((m) => !m.agy)) fail(`${tag}-mixed: OpenCode lead did not land in the quad`)
      const mw = mixed.map((m) => m.w)
      if (Math.max(...mw) - Math.min(...mw) > 1) fail(`${tag}-mixed: columns uneven: ${JSON.stringify(mixed)}`)
      await noOverflow(page, `${tag}-mixed`)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `quad-mixed-${width}.png`) })
      console.log(`quad-${width}-mixed: arrangement=${mixedArr} widths=${JSON.stringify(mw.map((w) => Math.round(w)))}`)
      await noOverflow(page, tag)
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `quad-fallback-${width}.png`) })
    }
    await ctx.close()
  }

  // Below ultrawide the four-pane default never opens: 1440x900 and 390x844 keep their layout.
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    await ctx.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }))
    const page = await ctx.newPage()
    const tag = `quad-unchanged-${width}`
    page.on('pageerror', (e) => fail(`${tag}: page error ${e.message}`))
    await ctx.route(`${STUB}/**`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>stub</body>' }))
    await ctx.route('**/api/sessions', patch)
    await ctx.route('**/api/review-targets', patch)
    await ctx.route('**/api/agy/sessions/**', (route) => {
      const snap = buildLongAgySnapshot('lead-a:agy', 'sid-lead-a', 'lead-a · agy')
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(snap) })
    })
    await openSessions(page)
    await page.waitForTimeout(800)
    if ((await page.locator(GRID).count()) !== 0) fail(`${tag}: four-slot layout rendered below ultrawide`)
    const slots = await page.locator('.oc-session').getAttribute('data-slots')
    if (slots === '4') fail(`${tag}: four visible slots below ultrawide`)
    if ((await page.locator('[data-testid="quad-open"]').count()) !== 0) fail(`${tag}: four-slot toggle offered below ultrawide`)
    // The phone has no slot layouts: one session, full-screen, with no split path at all (no panel
    // group, no resize handle, no second pane frame). The desktop keeps its two-pane split.
    const groups = await page.locator('.oc-panel-group').count()
    const panes = await page.locator('[data-pane-slot]').count()
    const handles = await page.locator('[data-panel-resize-handle-id]').count()
    if (width === 390) {
      if (groups !== 0 || handles !== 0) fail(`${tag}: phone still renders a split path (panel groups ${groups}, resize handles ${handles})`)
      if (panes !== 1) fail(`${tag}: phone mounts ${panes} pane frames, expected one`)
      if (slots !== '1') fail(`${tag}: phone shows ${slots} slots, expected one`)
    } else if (groups !== 1 || panes !== 2) {
      fail(`${tag}: desktop two-pane split changed (panel groups ${groups}, pane frames ${panes})`)
    }
    await ctx.close()
  }
}

// Decision card visual blocks: screenshot compare, Mermaid + diff-impact bar, receipt strip
// and option cards. One demo ask per block; each ask is opened at phone, desktop and ultrawide
// (split and stacked rail) with zero horizontal overflow. Image requests to example.com are stubbed locally.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

async function checkDecisionVisualBlocks(browser) {
  const RAIL = 'aside[data-docked="true"][aria-label="Decisions and recent activity"]'
  const noOverflow = async (page, tag) => {
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) fail(`${tag}: horizontal overflow`)
  }
  const stubImages = async (ctx) => {
    await ctx.route('https://example.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }),
    )
  }
  const scopeOf = (page, width) =>
    width >= 2200 ? page.locator(`${INBOX_RAIL} [data-testid="inbox-reading-pane"]`) : page.locator('body')

  const openAsk = async (page, width, id) => {
    if (width < 768) {
      await page.goto(`${BASE}/#/needs/${id}`)
    } else if (width >= 2200) {
      await page.goto(`${BASE}/#/needs`)
      await page.locator(INBOX_RAIL).waitFor({ state: 'visible', timeout: 8000 })
      await page.locator(`${INBOX_RAIL} [data-testid="inbox-list"] [data-id="${id}"] button`).click()
    } else {
      await page.goto(`${BASE}/#/needs`)
      await page.locator(`[data-id="${id}"] button`).first().click()
    }
    await page.waitForTimeout(500)
  }

  const assertBlocks = async (page, width, tag) => {
    const scope = scopeOf(page, width)
    // demo-g1: Before/After screenshot compare, lightbox opens and closes.
    await openAsk(page, width, 'demo-g1')
    const compare = scope.locator('[data-testid="ask-screenshot-compare"]')
    await compare.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${tag}: screenshot compare missing`))
    const shotButtons = scope.locator('[data-testid="ask-screenshot-before"], [data-testid="ask-screenshot-after"]')
    if ((await shotButtons.count()) !== 2) fail(`${tag}: expected 2 screenshot buttons`)
    const imgs = scope.locator('[data-testid="ask-screenshot-compare"] img')
    for (const img of await imgs.all()) {
      if (!/^https:\/\//.test((await img.getAttribute('src')) || '')) fail(`${tag}: screenshot src not https: ${JSON.stringify(await img.evaluate((e) => ({ src: e.getAttribute('src'), html: e.outerHTML.slice(0, 200) })))}`)
      if ((await img.getAttribute('loading')) !== 'lazy') fail(`${tag}: screenshot not lazy`)
      if ((await img.getAttribute('referrerpolicy')) !== 'no-referrer') fail(`${tag}: screenshot sends referrer`)
    }
    await scope.locator('[data-testid="ask-screenshot-before"]').click()
    const lightbox = page.locator('[data-testid="ask-screenshot-lightbox"]')
    await lightbox.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${tag}: screenshot lightbox did not open`))
    if (lightbox.count() === 1 && (await lightbox.locator('img').count()) !== 1) fail(`${tag}: lightbox has no image`)
    await page.keyboard.press('Escape')
    await lightbox.waitFor({ state: 'detached', timeout: 5000 }).catch(() => fail(`${tag}: screenshot lightbox did not close`))
    await noOverflow(page, `${tag}-g1`)

    // demo-g2: receipt strip (Red Zone, target env, spend cap meter, irreversible).
    await openAsk(page, width, 'demo-g2')
    const receipt = scope.locator('[data-testid="ask-receipt-strip"]')
    await receipt.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${tag}: receipt strip missing`))
    const receiptText = await receipt.innerText()
    for (const needle of ['production', 'irreversible', '$120', '$400']) {
      if (!receiptText.toLowerCase().includes(needle.toLowerCase())) fail(`${tag}: receipt missing ${needle}: ${JSON.stringify(receiptText)}`)
    }
    const meter = receipt.locator('[role="meter"]')
    if ((await meter.count()) !== 1) fail(`${tag}: spend cap meter missing`)
    else if ((await meter.getAttribute('aria-valuenow')) !== '30') fail(`${tag}: spend cap meter should be 30%, got ${await meter.getAttribute('aria-valuenow')}`)
    if ((await scope.locator('[data-testid="ask-screenshot-compare"]').count()) > 0) fail(`${tag}: screenshot block shown without screenshot data`)
    await noOverflow(page, `${tag}-g2`)

    // demo-g3: Mermaid SVG (sanitized, no script/foreignObject/on* handlers) + diff-impact bar + key hunk.
    await openAsk(page, width, 'demo-g3')
    const mermaid = scope.locator('[data-testid="ask-mermaid"]')
    await mermaid.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${tag}: mermaid block missing`))
    const svgWrap = scope.locator('[data-testid="ask-mermaid-svg"]')
    await svgWrap.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail(`${tag}: mermaid SVG did not render`))
    if (await svgWrap.count()) {
      const svg = svgWrap.locator('svg').first()
      if ((await svg.count()) === 0) fail(`${tag}: mermaid wrapper has no svg`)
      const unsafe = await svgWrap.evaluate((el) => {
        const bad = []
        if (el.querySelector('script, foreignObject, iframe, object, embed')) bad.push('script-like element')
        for (const node of el.querySelectorAll('*')) {
          for (const attr of Array.from(node.attributes)) {
            const name = attr.name.toLowerCase()
            if (name.startsWith('on')) bad.push(name)
            if ((name === 'href' || name === 'xlink:href') && /^(javascript|data:text)/i.test(attr.value.trim())) bad.push(`${name}=${attr.value}`)
          }
        }
        return bad
      })
      if (unsafe.length) fail(`${tag}: mermaid SVG not sanitized: ${JSON.stringify(unsafe)}`)
    }
    const diff = scope.locator('[data-testid="ask-diff-impact"]')
    await diff.waitFor({ state: 'visible', timeout: 6000 }).catch(() => fail(`${tag}: diagram-ask diff bar missing`))
    const diffText = await diff.innerText()
    for (const needle of ['+212', '-37', '9 files', 'CI passing']) {
      if (!diffText.includes(needle)) fail(`${tag}: diff bar missing ${needle}: ${JSON.stringify(diffText)}`)
    }
    if ((await scope.locator('[data-testid="ask-diff-hunk"]').count()) > 0) fail(`${tag}: key hunk should start collapsed`)
    await diff.getByRole('button', { name: /Key hunk/ }).click()
    await scope.locator('[data-testid="ask-diff-hunk"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail(`${tag}: key hunk did not expand`))
    if (!(await scope.locator('[data-testid="ask-diff-hunk"]').innerText()).includes('cursor guard')) fail(`${tag}: key hunk text missing`)
    await noOverflow(page, `${tag}-g3`)

    // demo-g4: side-by-side option cards, recommendation preselected, tags + consequences, stacked on phone.
    await openAsk(page, width, 'demo-g4')
    const cards = scope.locator('[data-testid="ask-option-cards"]')
    await cards.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${tag}: option cards missing`))
    const items = cards.locator('[data-testid="ask-option-card"]')
    if ((await items.count()) !== 3) fail(`${tag}: expected 3 option cards, got ${await items.count()}`)
    if ((await cards.locator('[data-testid="ask-option-consequence"]').count()) < 3) fail(`${tag}: option consequence subtitles missing`)
    if ((await cards.locator('[data-testid="ask-option-tag"]').count()) < 3) fail(`${tag}: option tags missing`)
    const checked = cards.locator('[role="radio"][aria-checked="true"]')
    if ((await checked.count()) !== 1) fail(`${tag}: exactly one option card should be preselected`)
    if (!(await checked.first().innerText()).includes('02:00')) fail(`${tag}: recommendation not preselected`)
    const boxes = await items.evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) } }))
    if (width < 768) {
      for (let i = 1; i < boxes.length; i++) if (boxes[i].y <= boxes[i - 1].y) fail(`${tag}: option cards should stack on phone: ${JSON.stringify(boxes)}`)
    } else if (width >= 768) {
      if (new Set(boxes.map((b) => b.x)).size < 2 && new Set(boxes.map((b) => b.y)).size < 3) fail(`${tag}: option cards not side by side at ${width}px: ${JSON.stringify(boxes)}`)
    }
    // Keyboard reachable: focusing the card group's buttons works and Enter selects.
    await items.nth(1).focus()
    await page.keyboard.press('Enter')
    await page.waitForTimeout(100)
    if ((await items.nth(1).getAttribute('aria-checked')) !== 'true') fail(`${tag}: Enter did not select the focused option card`)
    if ((await scope.locator('[data-testid="ask-option-other"] [role="radio"]').count()) < 2) fail(`${tag}: other choices missing under option cards`)
    await noOverflow(page, `${tag}-g4`)
  }

  for (const [width, height] of [[390, 844], [1440, 900], [2560, 1440]]) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    await stubImages(ctx)
    const page = await ctx.newPage()
    const tag = `blocks-${width}`
    page.on('pageerror', (e) => fail(`${tag}: page error ${e.message}`))
    page.on('console', (m) => { if (m.type() === 'error') fail(`${tag}: console error ${m.text()}`) })
    await assertBlocks(page, width, tag)
    if (width >= 2200) {
      if ((await page.locator(RAIL).count()) !== 1) fail(`${tag}: expected the unified inbox rail at ultrawide`)
      await assertStackedInboxRail(page, tag)
      if ((await page.locator(`${INBOX_RAIL} [data-testid="inbox-reading-pane"] [data-testid="ask-option-cards"]`).count()) !== 1) fail(`${tag}: blocks not inside the rail reading pane`)
    } else {
      if ((await page.locator(RAIL).count()) !== 0) fail(`${tag}: unexpected docked rail below ultrawide`)
    }
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `blocks-${width}.png`) })
    await ctx.close()
  }
}

async function checkSettingsAndShortcuts(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => fail(`settings-smoke: page error ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') fail(`settings-smoke: console error ${m.text()}`)
  })
  try {
    await page.goto(`${BASE}/#/`)
    await page.waitForLoadState('networkidle')
    await page.locator('.am-sidebar[data-variant="side"] [data-testid="settings-open-footer"]').first().click()
    const settings = page.locator('[data-testid="settings-dialog"]')
    await settings.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('settings-smoke: Settings dialog missing'))
    const sectionForTab = {
      general: 'general-section',
      layout: 'sidebar-layout-section',
      appearance: 'appearance-section',
      notifications: 'notifications-section',
      security: 'security-section',
      system: 'system-section',
    }
    for (const [tabId, sectionId] of Object.entries(sectionForTab)) {
      const tab = settings.locator(`[data-testid="settings-tab-${tabId}"]`)
      if ((await tab.count()) !== 1) {
        fail(`settings-smoke: tab ${tabId} missing`)
        continue
      }
      await tab.click()
      if ((await settings.locator(`[data-testid="${sectionId}"]`).count()) !== 1) {
        fail(`settings-smoke: ${sectionId} missing in the ${tabId} tab`)
      }
    }
    const system = settings.locator('[data-testid="system-section"]')
    if ((await system.count()) === 1) {
      const zone = (await system.locator('[data-testid="settings-timezone"]').innerText().catch(() => '')).trim()
      if (!zone || /^(UTC|GMT)/.test(zone)) fail(`settings-smoke: board timezone reads ${JSON.stringify(zone)}`)
      const internals = (await system.locator('[data-testid="settings-internals"]').innerText().catch(() => '')).trim()
      if (!/Amaryl/.test(internals)) fail(`settings-smoke: version/refresh internals missing: ${JSON.stringify(internals)}`)
      if (!(await system.locator('[data-testid="settings-telemetry"]').innerText().catch(() => '')).includes('Usage telemetry')) {
        fail('settings-smoke: usage telemetry section missing from System')
      }
    }
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
    await page.locator('.am-sidebar[data-variant="side"] [aria-label="Shortcuts and help"]').first().click()
    const help = page.locator('[role="dialog"]').filter({ has: page.locator('text=Shortcuts').first() }).last()
    await help.waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('settings-smoke: Shortcuts dialog missing'))
    const helpText = await help.innerText().catch(() => '')
    if (!helpText.includes('Quick Search')) fail('settings-smoke: Shortcuts dialog missing keyboard shortcuts')
    if (/asks every|Usage telemetry|Export my data|Wipe stored events/.test(helpText)) {
      fail('settings-smoke: Shortcuts dialog still carries internals or telemetry')
    }
    await page.keyboard.press('Escape')
    await help.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  } finally {
    await ctx.close()
  }
}

let code = 0
try {
  if (SHOTS) mkdirSync(SHOTS, { recursive: true })
  await waitForServer()
  const browser = await chromium.launch()
  // SMOKE_ONLY=<checkName> runs a single named check (e.g. SMOKE_ONLY=checkTallSidebar).
  // SHARD=<i>/<n> runs only the checks at positions i, i+n, i+2n... (CI runs the
  // smoke as parallel shards). Both select from the full list below, so adding a
  // check needs no second edit.
  const only = process.env.SMOKE_ONLY || ''
  const checks = [
    ['run', () => run(browser, 1440, 900)],
    ['run', () => run(browser, 390, 844)],
    ['checkDemoBannerFlow', () => checkDemoBannerFlow(browser)],
    ['checkAgyScrollSwitch', () => checkAgyScrollSwitch(browser)],
    ['checkAgyLongTranscriptStreamStability', () => checkAgyLongTranscriptStreamStability(browser)],
    ['checkOpenCodeInstantTabSwitch', () => checkOpenCodeInstantTabSwitch(browser)],
    ['checkOpenCodeNativePane', () => checkOpenCodeNativePane(browser)],
    ['checkCompactSidebarRail', () => checkCompactSidebarRail(browser)],
    ['checkLiveScopesFlow', () => checkLiveScopesFlow(browser)],
    ['checkSoftAlertsFlow', () => checkSoftAlertsFlow(browser)],
    ['checkAgyAccountSwitcher', () => checkAgyAccountSwitcher(browser)],
    ['checkAgyAccountCarryover', () => checkAgyAccountCarryover(browser)],
    ['checkTopRightRefreshFlow', () => checkTopRightRefreshFlow(browser)],
    ['checkWebPushUx', () => checkWebPushUx(browser)],
    ['checkTranscriptReadability', () => checkTranscriptReadability(browser)],
    ['checkUnicodeChallengeAndPinnedErrorBanner', () => checkUnicodeChallengeAndPinnedErrorBanner(browser)],
    ['checkModelEvalsFlow', () => checkModelEvalsFlow(browser)],
    ['checkRichChatBlocksFlow', () => checkRichChatBlocksFlow(browser)],
    ['checkUltrawideFeedDock', () => checkUltrawideFeedDock(browser)],
    ['checkUltrawideDensityBaseline', () => checkUltrawideDensityBaseline(browser)],
    ['checkUltrawideQuad', () => checkUltrawideQuad(browser)],
    ['checkDecisionInbox', () => checkDecisionInbox(browser)],
    ['checkDecisionVisualBlocks', () => checkDecisionVisualBlocks(browser)],
    ['checkSettingsAndShortcuts', () => checkSettingsAndShortcuts(browser)],
    ['checkTallSidebar', () => checkTallSidebar(browser)],
  ]
  for (const [name, fn] of shard(checks)) {
    if (only && only !== name) continue
    await fn()
  }
  await browser.close()
  console.log(failures.length ? `smoke: ${failures.length} failure(s)` : 'smoke: ok')
  code = failures.length ? 1 : 0
} catch (e) {
  console.error(e)
  code = 1
} finally {
  server.kill()
}
process.exit(code)
