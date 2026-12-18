/**
 * Binding behavioural gate for the left sidebar without the leads tree.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs): made-up
 * repos, leads and titles only; no real session, path or host.
 *
 *   node e2e/sidebar.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. no leads tree is rendered (no repo group, no leaf row, no session row);
 *   2. the sidebar never clips its right edge: scrollWidth <= clientWidth at
 *      3440x1440 and 1440x900, for the aside and every descendant box;
 *   3. Active Workers lists every running worker from the payload with its repo
 *      colour dot, label, harness pill, host and elapsed time, amber only when
 *      it needs you; nothing is listed that the payload does not carry;
 *   4. stats come from the fixture payloads only: slots N/M, per-repo running
 *      counts and recent workers;
 *   5. clicking an already-open worker focuses its pane and changes no slot;
 *      clicking a worker that is not open places it in the active column;
 *   6. layout: every WORKERS stat row is one line (repo dot + name on the left,
 *      count on the right, as the SLOTS row is) and every Active Workers title
 *      is one line that ends in an ellipsis before its pill; no row or title
 *      overlaps a neighbour horizontally or vertically, at 3440x1440, 1440x900
 *      and 390x844.
 *
 * Writes PNGs (3440x1440 4x1, 1440x900 2x1, 390x844 phone) to SHOTS_DIR for
 * lead review; they are CI artifacts, never committed.
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions } from './seedLayout.mjs'
import { READ_SLOTS_EXPR, hasSlot, waitForSessionModel } from './slotsDocument.mjs'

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

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

/** The fixture's worker roster, read from the payload the page was served. */
const health = await fetch(`${BASE}/api/health`).then((r) => r.json())
const targetsRes = await fetch(`${BASE}/api/review-targets`).then((r) => r.json())
const fixtureWorkers = targetsRes.targets.flatMap((t) =>
  (t.workers ?? []).map((w) => ({ ...w, owner: t.target_name, repoOfOwner: t.directory.split('/').pop() })),
)
const fixtureRepos = health.sidebar?.repos ?? []
const board = await fetch(`${BASE}/api/board`).then((r) => r.json())
const ISSUE_TITLES = Object.fromEntries((board.all_issues ?? []).map((i) => [i.id, i.title]))

/**
 * Every box inside the sidebar that overflows its own right edge. Two kinds count:
 *   - a box whose content is wider than the box and that is not a deliberate truncation
 *     (`text-overflow: ellipsis`);
 *   - a box whose right edge runs past the aside and that no ancestor clips. A child inside a
 *     `truncate` / `overflow: hidden` ancestor is clipped by it and paints nothing, so it is fine.
 */
const clippedIn = (page, root) =>
  page.locator(root).evaluate((el) => {
    const asideRight = el.getBoundingClientRect().right
    const out = []
    const clips = (node) => {
      const s = getComputedStyle(node)
      return s.overflowX === 'hidden' || s.overflowX === 'clip'
    }
    const visit = (node, clipped) => {
      const r = node.getBoundingClientRect()
      const cs = getComputedStyle(node)
      const here = clipped || (node !== el && clips(node))
      const ellipsis = cs.textOverflow === 'ellipsis'
      const desc = { tag: node.tagName.toLowerCase(), cls: String(node.className?.baseVal ?? node.className ?? '').slice(0, 60) }
      if (r.width > 0 && !ellipsis && node.scrollWidth > node.clientWidth + 1 && !here) out.push({ ...desc, scroll: node.scrollWidth, client: node.clientWidth })
      if (node !== el && r.width > 0 && r.right > asideRight + 1 && !here && cs.position !== 'fixed' && cs.visibility !== 'hidden') out.push({ ...desc, pastAside: Math.round(r.right - asideRight) })
      for (const c of node.children) visit(c, here)
    }
    visit(el, false)
    return { scroll: el.scrollWidth, client: el.clientWidth, boxes: out.slice(0, 8) }
  })

const SLOT_DOC = {
  version: 3,
  visible: 4,
  preset: 'row',
  slots: [
    { targetName: 'lumen-park:agy', url: 'agy-acp://lumen-park%3Aagy', kind: 'agy' },
    { targetName: 'lumen-park:oc', url: '/session/ses_lumen_park', kind: 'opencode' },
    { targetName: 'quill-ferry:agy', url: 'agy-acp://quill-ferry%3Aagy', kind: 'agy' },
    { targetName: 'orchid-bay:agy', url: 'agy-acp://orchid-bay%3Aagy', kind: 'agy' },
  ],
}
/** The fixture's first running worker on quill-ferry, opened in column 4 for the focus gate. */
const OPEN_WORKER = fixtureWorkers.find((w) => w.active && !w.needs_attention && w.repoOfOwner === 'quill-ferry')
if (OPEN_WORKER) SLOT_DOC.slots[3] = { targetName: `worker:${OPEN_WORKER.session_id}`, url: OPEN_WORKER.session_url, kind: 'opencode' }

/** Below 1800px the 4x1 row layout is disabled; seed an allowed two-pane layout instead. */
const SLOT_DOC_PAIR = {
  ...SLOT_DOC,
  visible: 2,
  slots: [...SLOT_DOC.slots.slice(0, 2), ...SLOT_DOC.slots.slice(2).map(() => ({ targetName: '', url: null, kind: 'opencode' }))],
}

/** Waits for the sidebar and the session model to be ready. */
async function openSessions(page) {
  await page.goto(`${BASE}/#/s`)
  await page.locator('.am-sidebar[data-variant="side"]').waitFor({ timeout: 15000 })
  await page.locator('.am-nav').waitFor({ timeout: 15000 })
  await waitForSessionModel(page)
}

async function openQuad(page, width = 3440) {
  await openSeededSessions(page, `${BASE}/#/s`, width >= 1800 ? SLOT_DOC : SLOT_DOC_PAIR, { headerSelector: 'header[aria-label="Session"]', phoneSelector: '.am-nav' })
  await page.locator('.am-sidebar[data-variant="side"]').waitFor({ timeout: 15000 })
  await page.locator('.am-nav').waitFor({ timeout: 15000 })
}

const slotState = (page) =>
  // A template literal, so the imported reader's own source is expanded here in Node and
  // travels into the page: Playwright evaluates the resulting string in the browser.
  page.evaluate(`(() => {
    // The live document: the active tier's profile once the app has saved one.
    const doc = ${READ_SLOTS_EXPR}
    return {
      active: Number(document.querySelector('[data-pane-slot][data-active="true"]')?.getAttribute('data-pane-slot') ?? -1),
      slots: (doc.slots ?? []).map((s) => s?.targetName ?? ''),
      visible: doc.visible,
    }
  })()`)

const workerRows = (page) => page.locator('[data-testid="active-workers"] [data-worker-row]')

async function rowFacts(page) {
  return workerRows(page).evaluateAll((els) =>
    els.map((el) => {
      const dot = el.querySelector('[data-worker-dot]')
      return {
        key: el.getAttribute('data-worker-row'),
        label: el.querySelector('[data-worker-label]')?.textContent?.trim() ?? '',
        pill: el.querySelector('[data-worker-pill]')?.textContent?.trim() ?? '',
        host: el.querySelector('[data-worker-host]')?.textContent?.trim() ?? '',
        elapsed: el.querySelector('[data-worker-elapsed]')?.textContent?.trim() ?? '',
        needsYou: el.getAttribute('data-needs-you') === 'true',
        hue: dot ? getComputedStyle(dot).getPropertyValue('--repo-h').trim() : '',
        dotColor: dot ? getComputedStyle(dot).backgroundColor : '',
        open: el.getAttribute('data-open') === 'true',
        color: getComputedStyle(el).color,
      }
    }),
  )
}

// ---- 1 + 2. No leads tree; nothing clips at the right edge ----------------------
for (const [width, height] of [[3440, 1440], [1440, 900]]) {
  const { ctx, page } = await newPage({ width, height })
  await openQuad(page, width)
  const treeBits = await page.evaluate(() => ({
    groups: document.querySelectorAll('[data-repo-group]').length,
    leaves: document.querySelectorAll('[data-leaf-kind]').length,
    sessions: document.querySelectorAll('.am-sidebar [data-session-row]').length,
    tree: document.querySelectorAll('[data-testid="repo-tree"]').length,
    toggles: document.querySelectorAll('[data-testid="repo-toggle"]').length,
  }))
  const treeCount = Object.values(treeBits).reduce((a, b) => a + b, 0)
  if (treeCount !== 0) fail(`${width}x${height}: leads tree still rendered ${JSON.stringify(treeBits)}`)
  else log(`${width}x${height}: no leads tree (no repo groups, leaf rows or session rows)`)

  const sidebar = page.locator('.am-sidebar[data-variant="side"]')
  await sidebar.waitFor({ timeout: 10000 })
  const clip = await clippedIn(page, '.am-sidebar[data-variant="side"]')
  if (clip.scroll > clip.client) fail(`${width}x${height}: sidebar clips horizontally scrollWidth ${clip.scroll} > clientWidth ${clip.client}`)
  else log(`${width}x${height}: sidebar scrollWidth ${clip.scroll} <= clientWidth ${clip.client}`)
  if (clip.boxes.length) fail(`${width}x${height}: boxes clipped at the sidebar right edge ${JSON.stringify(clip.boxes)}`)
  else log(`${width}x${height}: no box inside the sidebar overflows or paints past the right edge`)

  // The labels named in the bug are whole on screen: their text box fits their own box.
  const whole = await page.evaluate(() => {
    const sel = [
      ['Quick Search', '.am-sidebar button:has(kbd)'],
      ['nav keys', '.am-sidebar .sb-nav span.font-mono'],
      ['Inbox count', '[data-testid="inbox-count"]'],
    ]
    const out = []
    for (const [name, s] of sel) {
      for (const el of document.querySelectorAll(s)) {
        if (el.offsetParent && el.scrollWidth > el.clientWidth + 1) out.push(`${name}: ${el.scrollWidth}>${el.clientWidth}`)
      }
    }
    return out
  })
  if (whole.length) fail(`${width}x${height}: clipped sidebar labels ${whole.join('; ')}`)
  await ctx.close()
}

// ---- 3. Active Workers rows mirror the payload --------------------------------------
{
  const { ctx, page } = await newPage({ width: 3440, height: 1440 })
  await openQuad(page)
  const running = fixtureWorkers.filter((w) => w.active)
  if ((await page.locator('[data-testid="active-workers"]').count()) === 0) fail('active workers: no Active Workers section in the sidebar')
  const facts = await rowFacts(page)
  const runningFacts = facts.filter((f) => !f.key.endsWith(':recent'))
  if (running.length === 0) fail('fixture: the fixture carries no running workers')
  for (const w of running) {
    const key = `worker:${w.session_id}`
    const f = runningFacts.find((x) => x.key === key)
    if (!f) {
      fail(`active workers: running worker ${w.session_id} is not listed`)
      continue
    }
    // "Bead ID / concise task label": a worker with a bead shows that id, plus the board title when known.
    const expectBead = (w.bead || '').trim()
    const expectTitle = (ISSUE_TITLES[expectBead] ?? w.title.replace(/^worker\s+/i, '')) || w.session_id
    if (expectBead ? !f.label.includes(expectBead) : !f.label.includes(expectTitle)) fail(`active workers: ${key} label "${f.label}" does not carry "${expectBead || expectTitle}"`)
    if (!f.label.includes(expectTitle)) fail(`active workers: ${key} label "${f.label}" does not carry its task label "${expectTitle}"`)
    if (!f.pill) fail(`active workers: ${key} has no harness/model pill`)
    if (w.worker_host && !f.host.includes(w.worker_host)) fail(`active workers: ${key} host "${f.host}" lacks "${w.worker_host}"`)
    if (w.active && !/^\d+[smhd]( \d+[smhd])?$/.test(f.elapsed)) fail(`active workers: ${key} has no elapsed time ("${f.elapsed}")`)
    const needs = Boolean(w.needs_attention)
    if (f.needsYou !== needs) fail(`active workers: ${key} needs-you is ${f.needsYou}, payload says ${needs}`)
    // Amber only when it needs you.
    const amber = await page.evaluate(() => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--color-attn)'
      document.body.appendChild(probe)
      const c = getComputedStyle(probe).color
      probe.remove()
      return c
    })
    if (f.needsYou && f.color !== amber) fail(`active workers: ${key} needs you but is not amber (${f.color})`)
    if (!f.needsYou && f.color === amber) fail(`active workers: ${key} is amber without needs-you`)
    // Repo colour dot: the owning repo's own --repo-h and a distinct colour per repo.
    const repo = w.repoOfOwner
    const hueOfRepo = String([258, 42, 330, 114, 186][fixtureRepos.indexOf(repo) % 5])
    if (f.hue !== hueOfRepo) fail(`active workers: ${key} dot hue ${f.hue} != repo ${repo} hue ${hueOfRepo}`)
  }
  const listed = new Set(runningFacts.map((f) => f.key))
  for (const key of listed) {
    const w = fixtureWorkers.find((x) => `worker:${x.session_id}` === key)
    if (!w || !w.active) fail(`active workers: ${key} is listed but is not a running worker in the payload`)
  }
  if (runningFacts.length) log(`active workers: ${runningFacts.length} running rows, each with repo hue dot, label, pill, host, elapsed; amber only for needs-you`)

  // Distinct repo dots: workers of different repos never share a colour.
  const byRepo = new Map()
  for (const w of running) {
    const f = runningFacts.find((x) => x.key === `worker:${w.session_id}`)
    if (f) byRepo.set(w.repoOfOwner, f.dotColor)
  }
  if (byRepo.size >= 2 && new Set(byRepo.values()).size !== byRepo.size) fail(`active workers: repo dots collide ${JSON.stringify([...byRepo])}`)
  else if (byRepo.size >= 2) log(`active workers: repo dots distinct per repo (${[...byRepo].map(([r, c]) => `${r}=${c}`).join(', ')})`)

  // ---- 4. Stats from payloads only -----------------------------------------------
  const stats = await page.evaluate(() => {
    const sec = document.querySelector('[data-testid="worker-stats"]')
    if (!sec) return null
    return {
      slots: sec.querySelector('[data-stat="slots"]')?.textContent?.trim() ?? '',
      perRepo: [...sec.querySelectorAll('[data-stat="repo-count"]')].map((el) => [el.getAttribute('data-repo'), el.textContent.trim()]),
      recent: [...document.querySelectorAll('[data-testid="recent-workers"] [data-worker-row$=":recent"]')].map((el) => ({
        key: el.getAttribute('data-worker-row'),
        label: el.querySelector('[data-worker-label]')?.textContent?.trim() ?? '',
        state: el.getAttribute('data-worker-state') ?? '',
      })),
    }
  })
  if (!stats) fail('stats: no worker stats section')
  else {
    const usage = await fetch(`${BASE}/api/usage`).then((r) => r.json())
    const colab = usage.compute?.colab
    const expectSlots = colab?.available && typeof colab.remote_active_workers === 'number' ? `${colab.remote_active_workers} / ${colab.remote_capacity || colab.max_capacity} slots` : null
    if (expectSlots === null) {
      if (stats.slots) fail(`stats: slots shown ("${stats.slots}") but the payload carries no slot capacity`)
      else log('stats: slots omitted because no payload carries slot capacity')
    } else if (stats.slots !== expectSlots) fail(`stats: slots "${stats.slots}" != payload "${expectSlots}"`)
    else log(`stats: slots ${stats.slots} from /api/usage`)

    const expectPerRepo = new Map()
    for (const w of running) expectPerRepo.set(w.repoOfOwner, (expectPerRepo.get(w.repoOfOwner) ?? 0) + 1)
    const got = new Map(stats.perRepo)
    for (const [repo, n] of expectPerRepo) {
      if (!String(got.get(repo) ?? '').includes(String(n))) fail(`stats: repo ${repo} should show ${n} running, got "${got.get(repo) ?? ''}"`)
    }
    for (const [repo] of got) if (!expectPerRepo.has(repo)) fail(`stats: repo ${repo} has no running worker in the payload`)
    if (stats.perRepo.length) log(`stats: per-repo running ${stats.perRepo.map(([r, n]) => `${r} ${n}`).join(', ')}`)
    else log('stats: no per-repo counts (no running workers in the payload)')

    const done = fixtureWorkers.filter((w) => !w.active)
    // Recent lists up to the three most recently finished workers; the fixture has two, so both must be there.
    for (const w of done.slice().sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).slice(0, 3)) {
      if (!stats.recent.some((r) => r.label.includes(w.bead || w.session_id))) fail(`stats: finished worker ${w.session_id} missing from recent`)
    }
    for (const r of stats.recent) {
      const w = done.find((x) => r.label.includes((x.bead || x.title.replace(/^worker\s+/i, '') || x.session_id)))
      if (!w) fail(`stats: recent row "${r.label}" is not a non-running worker in the payload`)
    }
    log(`stats: ${stats.recent.length} recent non-running workers from the payload`)
  }

  // ---- 5a. Clicking an already-open worker focuses its pane, changes no slot ----
  const before = await slotState(page)
  const openKey = before.slots.find((s) => s.startsWith('worker:'))
  if (!openKey) fail('already-open: no worker is open in the seeded quad')
  else {
    const slot = before.slots.indexOf(openKey)
    await page.locator('[data-quad-slot]').nth(slot === 0 ? 3 : 0).click({ position: { x: 30, y: 30 } })
    await page.waitForTimeout(200)
    const pre = await slotState(page)
    if (pre.active === slot) fail(`already-open: slot ${slot + 1} should not be active before the click`)
    const row = page.locator(`[data-testid="active-workers"] [data-worker-row="${openKey}"]`)
    await row.waitFor({ timeout: 3000 }).catch(() => fail(`already-open: no Active Workers row for ${openKey}`))
    await row.click({ timeout: 3000 }).catch(() => {})
    await page.waitForTimeout(400)
    const after = await slotState(page)
    if (JSON.stringify(after.slots) !== JSON.stringify(before.slots)) fail(`already-open click changed slots: ${before.slots.join(',')} -> ${after.slots.join(',')}`)
    else if (after.active !== slot) fail(`already-open click did not focus slot ${slot + 1} (active is ${after.active + 1})`)
    else log(`clicking already-open worker ${openKey} focused its slot ${slot + 1} and changed no slot`)
  }

  // ---- 5b. A worker that is not open lands in the active column -----------------
  {
    const notOpen = running.map((w) => `worker:${w.session_id}`).find((k) => !before.slots.includes(k))
    if (!notOpen) log('open: every running worker already open; nothing to place')
    else {
      const pre = await slotState(page)
      const activeCol = pre.active
      const row = page.locator(`[data-testid="active-workers"] [data-worker-row="${notOpen}"]`)
      await row.waitFor({ timeout: 3000 }).catch(() => fail(`open: no Active Workers row for ${notOpen}`))
      await row.click({ timeout: 3000 }).catch(() => {})
      await page.waitForTimeout(400)
      const after = await slotState(page)
      const changed = after.slots.map((s, i) => (s !== pre.slots[i] ? i : -1)).filter((i) => i >= 0)
      if (!(changed.length === 1 && changed[0] === activeCol && after.slots[activeCol] === notOpen)) {
        fail(`open: ${notOpen} should land in the active column ${activeCol + 1}: ${pre.slots.join(',')} -> ${after.slots.join(',')}`)
      } else log(`clicking ${notOpen} opened it in the active column ${activeCol + 1}`)
      // Cmd+[ undoes the replace.
      // Cmd+[ is bound with Shift as well (Cmd+Shift+[); the plain chord is a browser back on some platforms.
      await page.keyboard.press('Meta+Shift+[')
      await page.waitForTimeout(400)
      const undone = await slotState(page)
      if (undone.slots[activeCol] !== pre.slots[activeCol]) fail(`undo: Cmd+[ did not restore ${pre.slots[activeCol]} in column ${activeCol + 1}`)
      else log(`Cmd+[ restored column ${activeCol + 1}`)
    }
  }
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'sidebar-4x1-3440x1440.png') })
  await ctx.close()
}

// ---- 6. Stats rows and worker titles are single-line and never overlap ----------------
const overlapArea = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
const statsLayout = (page, root) =>
  page.locator(root).evaluate((el) => {
    const box = (n) => {
      const r = n.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height }
    }
    const sec = el.querySelector('[data-testid="worker-stats"]')
    if (!sec) return null
    // A row is an element with a data-stat that itself has child parts (the CU row is a <button>); the
    // value spans inside rows carry data-stat too and are never rows.
    const rows = [...sec.querySelectorAll('[data-stat]')].filter((el) => el.children.length > 0)
    return {
      rows: rows.map((row) => {
        const parts = [...row.children].map((c) => ({ box: box(c), text: c.textContent.trim(), cls: String(c.className).slice(0, 80) }))
        const inline = [...row.querySelectorAll('*')].filter((n) => n.childNodes && [...n.childNodes].some((x) => x.nodeType === 3 && x.textContent.trim()))
        const lines = new Set(inline.map((n) => Math.round(box(n).top)))
        return {
          stat: row.getAttribute('data-stat'),
          repo: row.getAttribute('data-repo'),
          box: box(row),
          parts,
          lines: lines.size,
          scroll: row.scrollWidth,
          client: row.clientWidth,
          overflowParts: parts.filter((p) => p.box.right > box(row).right + 0.5).map((p) => p.text),
        }
      }),
    }
  })

async function checkStatsLayout(page, tag, root = '.am-sidebar[data-variant="side"]') {
  const stats = await statsLayout(page, root)
  if (!stats) {
    fail(`${tag}: layout: no worker stats`)
    return
  }
  let bad = []
  for (const row of stats.rows) {
    const id = `${row.stat}${row.repo ? ` ${row.repo}` : ''}`
    if (row.parts.length < 2) {
      bad.push(`${id}: expected a left part and a right part, got ${row.parts.length}`)
      continue
    }
    const left = row.parts[0]
    const right = row.parts[row.parts.length - 1]
    // Left part: dot + name (or the fixed key), takes the free width; right part: the value / count.
    if (row.lines !== 1) bad.push(`${id}: text on ${row.lines} lines`)
    if (row.overflowParts.length) bad.push(`${id}: paints past its row (${row.overflowParts.join(' | ')})`)
    if (right.box.left < left.box.right - 0.5) bad.push(`${id}: right part overlaps the left (${right.text})`)
    if (right.box.height > 22) bad.push(`${row.stat}: right part is ${right.box.height.toFixed(0)}px tall (wrapped?)`)
  }
  // Neighbouring rows never overlap vertically; row values share one right edge (like the SLOTS value).
  for (let i = 1; i < stats.rows.length; i++) {
    const a = stats.rows[i - 1].box
    const b = stats.rows[i].box
    if (overlapArea(a, b) > 0.5) bad.push(`stats rows ${i} and ${i + 1} overlap vertically`)
  }
  const rights = stats.rows.filter((r) => r.parts.length > 0).map((r) => r.parts[r.parts.length - 1].box.right)
  if (new Set(rights.map((x) => Math.round(x))).size > 1) bad.push(`stats values do not share a right edge: ${rights.map((x) => x.toFixed(1)).join(', ')}`)
  const tall = stats.rows.filter((r) => r.box.height > 22)
  if (tall.length) bad.push(`stats rows taller than one line: ${tall.map((r) => `${r.stat}=${r.box.height.toFixed(0)}px`).join(', ')}`)
  if (bad.length) fail(`${tag}: layout: ${bad.join('; ')}`)
  else log(`${tag}: ${stats.rows.length} stats rows are single-line (name left, value right), none overlapping`)
}

async function checkWorkerTitles(page, tag, root = '.am-sidebar[data-variant="side"]') {
  const section = page.locator(`${root} [data-testid="active-workers"], ${root} [data-testid="recent-workers"]`).first()
  if ((await section.count()) === 0) {
    fail(`${tag}: layout: no Active Workers section in ${root}`)
    return
  }
  const facts = await section.evaluate((el) => {
    const box = (n) => {
      const r = n.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
    }
    const rows = [...el.querySelectorAll('[data-worker-row]')]
    return rows.map((row) => {
      const label = row.querySelector('[data-worker-label]')
      const pill = row.querySelector('[data-worker-pill]')
      const titleLine = label?.parentElement
      const cs = label ? getComputedStyle(label) : null
      // Lines: the text nodes' client rects, grouped by the title's line box (mixed font sizes in one line
      // share a baseline, so compare within one line-height rather than by exact top).
      let lines = 0
      if (label) {
        const range = document.createRange()
        range.selectNodeContents(label)
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3
        const tops = []
        for (const r of range.getClientRects()) {
          if (r.width <= 0) continue
          if (!tops.some((t) => Math.abs(t - r.top) < lh - 2)) tops.push(r.top)
        }
        lines = tops.length
      }
      return {
        key: row.getAttribute('data-worker-row'),
        text: label?.textContent?.trim() ?? '',
        row: box(row),
        title: titleLine ? box(titleLine) : null,
        label: label ? box(label) : null,
        pill: pill ? box(pill) : null,
        pillText: pill?.textContent?.trim() ?? '',
        truncates: cs ? cs.overflow === 'hidden' && cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap' : false,
        clipped: label ? label.scrollWidth > label.clientWidth + 1 : false,
        lines,
      }
    })
  })
  let bad = []
  let longOnes = 0
  if (facts.length === 0) bad.push('no worker rows rendered')
  for (const f of facts) {
    const id = f.key ?? 'row'
    if (!f.title || !f.label || !f.pill) {
      bad.push(`${id}: no title line / label / pill`)
      continue
    }
    if (!f.truncates) bad.push(`${id}: title is not nowrap+hidden+ellipsis`)
    if (f.lines !== 1) bad.push(`${id}: title text on ${f.lines} lines ("${f.text}")`)
    if (f.label.height > 22) bad.push(`${id}: title box is ${f.label.height.toFixed(0)}px tall (wrapped)`)
    if (f.pill.left < f.label.right - 0.5) bad.push(`${id}: pill overlaps the title ("${f.pillText}")`)
    if (f.title.right > f.row.right + 0.5) bad.push(`${id}: title line paints past its row`)
    // Long titles end with an ellipsis; short ones never do.
    if (f.text.length > 60) {
      longOnes += 1
      if (!f.clipped) bad.push(`${id}: long title ("${f.text.slice(0, 40)}…") is not truncated`)
    }
    if (!f.clipped && /…$/.test(f.text)) bad.push(`${id}: short title ends with a stray ellipsis`)
  }
  // Neighbouring titles: same rows, so they stack; they must never share a line vertically.
  for (let i = 1; i < facts.length; i++) {
    if (overlapArea(facts[i - 1].row, facts[i].row) > 0.5) bad.push(`${facts[i - 1].key} and ${facts[i].key} rows overlap`)
    if (overlapArea(facts[i - 1].title ?? facts[i - 1].row, facts[i].title ?? facts[i].row) > 0.5) bad.push(`${facts[i - 1].key} and ${facts[i].key} titles overlap vertically`)
  }
  if (longOnes === 0) bad.push('fixture carries no long title; the ellipsis gate is unexercised')
  if (bad.length) fail(`${tag}: layout: ${bad.join('; ')}`)
  else log(`${tag}: ${facts.length} worker titles are single-line, ${longOnes} long one(s) end in an ellipsis, none overlap their pill or a neighbour`)
}

{
  for (const [width, height] of [[3440, 1440], [1440, 900]]) {
    const { ctx, page } = await newPage({ width, height })
    await openQuad(page, width)
    await page.locator('[data-testid="worker-stats"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    await checkStatsLayout(page, `${width}x${height}`)
    await checkWorkerTitles(page, `${width}x${height}`)
    await ctx.close()
  }
  // Phone: the sidebar is the Sessions sheet; same rows, same rules.
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 })
    await page.goto(`${BASE}/#/s`)
    await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
    await page.locator('[data-testid="phone-sessions"]').click()
    const sheet = page.locator('.am-sheet')
    await sheet.waitFor({ state: 'visible', timeout: 5000 })
    await sheet.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    await page.waitForTimeout(400)
    await checkStatsLayout(page, '390x844 sheet', '.am-sheet')
    await checkWorkerTitles(page, '390x844 sheet', '.am-sheet')
    await ctx.close()
  }
}

// ---- Collapsed icon rail is unchanged ------------------------------------------------
// The spec calls it "52px": that is `w-12` (3rem) at a 16px root. Amaryl sets a 13px root, so the rail
// measures 39px + its 1px border. The gate pins the rail to that same rule rather than a number, so
// it cannot drift, and checks the rail still draws the repo dots and no worker rows.
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 })
  await openSessions(page)
  const expanded = await page.locator('.am-sidebar[data-variant="side"]').evaluate((el) => el.getBoundingClientRect().width)
  if (Math.round(expanded) !== 220) fail(`collapsed rail: expanded sidebar is ${expanded}px, expected 220`)
  const repoCount = await page.locator('[data-testid="active-workers"] [data-worker-dot]').evaluateAll((els) => new Set(els.map((e) => getComputedStyle(e).getPropertyValue('--repo-h').trim())).size)
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await page.locator('.am-sidebar[data-open="false"]').waitFor({ timeout: 5000 })
  const rail = await page.evaluate(() => {
    const el = document.querySelector('.am-sidebar[data-open="false"]')
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
    return { width: el.getBoundingClientRect().width, expected: rem * 3, workerRows: el.querySelectorAll('[data-worker-row]').length, swatches: el.querySelectorAll('.sb-repo__swatch').length, expandedNodes: el.querySelectorAll('[data-testid="active-workers"], [data-testid="worker-stats"], .am-nav').length }
  })
  if (Math.abs(rail.width - rail.expected) > 1) fail(`collapsed rail: width ${rail.width.toFixed(1)} != w-12 (${rail.expected}px at this root)`)
  else if (rail.workerRows !== 0 || rail.expandedNodes !== 0) fail(`collapsed rail: expanded-only content rendered in the icon rail (${rail.workerRows} worker rows, ${rail.expandedNodes} sections)`)
  else if (rail.swatches < 1) fail('collapsed rail: repo dots missing')
  else log(`collapsed icon rail unchanged: w-12 (${rail.width.toFixed(0)}px at a ${rail.expected / 3}px root), ${rail.swatches} repo dots for ${repoCount} repos with workers, no worker rows`)
  // Expanding restores the Active Workers section.
  await page.getByRole('button', { name: 'Expand sidebar' }).click()
  await page.locator('[data-testid="active-workers"]').waitFor({ timeout: 5000 }).catch(() => fail('collapsed rail: expanding did not restore Active Workers'))
  await ctx.close()
}

// ---- Screenshots for lead review -------------------------------------------------------
if (SHOTS) {
  {
    const { ctx, page } = await newPage({ width: 1440, height: 900 })
    await openSessions(page)
    await page.waitForTimeout(800)
    await page.screenshot({ path: path.join(SHOTS, 'sidebar-2x1-1440x900.png') })
    await ctx.close()
  }
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 })
    await page.goto(`${BASE}/#/s`)
    await page.locator('section[aria-label="Sessions"]').waitFor({ timeout: 15000 })
    await page.waitForTimeout(500)
    // Phone: the sidebar is the Sessions sheet, opened from the phone bar. Same Active Workers rows.
    await page.screenshot({ path: path.join(SHOTS, 'sidebar-phone-390x844.png') })
    await page.locator('[data-testid="phone-sessions"]').click()
    const sheet = page.locator('.am-sheet')
    await sheet.waitFor({ state: 'visible', timeout: 5000 })
    await sheet.locator('[data-testid="active-workers"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => fail('phone: Active Workers missing from the Sessions sheet'))
    const sheetFacts = await sheet.locator('[data-testid="active-workers"] [data-worker-row]').evaluateAll((els) => els.length)
    if (sheetFacts !== fixtureWorkers.filter((w) => w.active).length) fail(`phone: sheet lists ${sheetFacts} running workers, the payload carries ${fixtureWorkers.filter((w) => w.active).length}`)
    else log(`phone sheet lists the same ${sheetFacts} running workers`)
    const sheetClip = await sheet.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }))
    if (sheetClip.scroll > sheetClip.client + 1) fail(`phone: sheet clips horizontally ${sheetClip.scroll} > ${sheetClip.client}`)
    else log(`phone: sheet scrollWidth ${sheetClip.scroll} <= clientWidth ${sheetClip.client}`)
    await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(SHOTS, 'sidebar-phone-sheet-390x844.png') })
    await ctx.close()
  }
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
const summary = 'sidebar e2e: all gates passed'
console.log(`\n${summary}`)
if (SHOTS) writeFileSync(path.join(SHOTS, 'summary.txt'), `${summary}\n`)
