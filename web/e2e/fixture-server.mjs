/**
 * Synthetic fixture backend for the sessions E2E (Playwright).
 *
 * Serves the built `amaryl/web_dist` plus the JSON endpoints the Sessions
 * route reads, with made-up repos and leads only. Nothing here talks to Rex,
 * OpenCode, Antigravity, Beads, or any real path.
 *
 *   node e2e/fixture-server.mjs            (env: FIXTURE_PORT, WEB_DIST)
 *
 * Workers ride on the lead targets (`workers`), exactly as the real
 * `/api/review-targets` payload carries them: running, needs-you and finished,
 * with host and timestamps. `/api/usage` carries a remote slot capacity.
 *
 * Control endpoints for the test:
 *   POST /__fixture/emit?target=<name>&n=<count>   stream N more chunks into an agy pane
 *   GET  /__fixture/state                          what the server has streamed so far
 *   POST /__fixture/reset                          clear streamed state
 *   POST /__fixture/needs-you?target=<name>        mark a target as needs-you (no target: clear all)
 */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = Number(process.env.FIXTURE_PORT || 8799)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIST = process.env.WEB_DIST || path.resolve(HERE, '../../amaryl/web_dist')

/** Made-up repos, in configured order. Each has one OpenCode lead and one native agy buddy. */
export const REPOS = ['lumen-park', 'quill-ferry', 'orchid-bay', 'sable-ridge']

/** Minutes before "now" for a worker's last update; also stands in for its runtime. */
const agoMin = (m) => new Date(Date.now() - m * 60_000).toISOString()

/**
 * Made-up workers per repo, shaped like the payload the backend serves:
 * running ones with host + updated_at, one that needs you, two finished.
 */
export const WORKERS = {
  'lumen-park': [
    { session_id: 'w_lp_1', bead: 'fx-201', title: 'worker fx-201', active: true, session_url: '/session/w_lp_1', updated_at: agoMin(47), worker_host: 'lab-1', worker_backend: 'opencode' },
    { session_id: 'w_lp_2', bead: 'fx-202', title: 'worker fx-202', active: false, session_url: '/session/w_lp_2', updated_at: agoMin(310), worker_state: 'exited' },
  ],
  'quill-ferry': [
    { session_id: 'w_qf_1', bead: 'fx-211', title: 'worker fx-211', active: true, session_url: '/session/w_qf_1', updated_at: agoMin(12), worker_host: 'lab-1', worker_backend: 'opencode' },
    { session_id: 'w_qf_2', bead: 'fx-212', title: 'worker fx-212', active: true, session_url: '/session/w_qf_2', updated_at: agoMin(133), worker_host: 'lab-2', worker_backend: 'opencode' },
    { session_id: 'w_qf_3', bead: 'fx-213', title: 'worker fx-213', active: true, needs_attention: 'permission', session_url: '/session/w_qf_3', updated_at: agoMin(5), worker_host: 'lab-2', worker_backend: 'opencode' },
  ],
  'orchid-bay': [
    { session_id: 'w_ob_1', bead: 'fx-221', title: 'worker fx-221', active: true, session_url: '/session/w_ob_1', updated_at: agoMin(26), worker_host: 'lab-3', worker_backend: 'opencode' },
    { session_id: 'w_ob_2', bead: 'fx-222', title: 'worker fx-222', active: false, session_url: '/session/w_ob_2', updated_at: agoMin(1900), worker_state: 'failed' },
  ],
  'sable-ridge': [
    { session_id: 'w_sr_1', bead: 'fx-231', title: 'worker fx-231', active: true, needs_attention: 'question', session_url: '/session/w_sr_1', updated_at: agoMin(9), worker_host: 'lab-3', worker_backend: 'opencode' },
  ],
}

/** Board titles for the made-up worker beads, as `/api/board` would carry them. */
const ISSUE_TITLES = {
  'fx-201': 'Tighten fixture search ranking',
  'fx-211': 'Retry the fixture sync once',
  // Deliberately long: the sidebar title must end in an ellipsis, never wrap or push its pill (visual gate).
  'fx-212': 'Trim unused fixture styles and collapse the duplicated repo-hue swatch rules into one shared sidebar block',
  'fx-213': 'Fixture permission gate',
  'fx-221': 'Add a fixture health probe',
  'fx-222': 'Failed fixture migration',
  'fx-231': 'Fixture question for the founder',
}

const now = () => new Date().toISOString()

/** Targets marked needs-you through the control endpoint (cleared by /__fixture/needs-you with no target). */
const needsYou = new Set()

function targets() {
  const out = []
  for (const repo of REPOS) {
    out.push({
      target_name: `${repo}:oc`,
      window_label: repo,
      block_id: `oc-${repo}`,
      app: 'opencode',
      state: 'idle',
      delivery_mode: 'opencode-http',
      session_id: `ses_${repo.replace(/-/g, '_')}`,
      session_url: `/session/ses_${repo.replace(/-/g, '_')}`,
      directory: `/fixtures/${repo}`,
      session_title: `${repo} lead`,
      ...(needsYou.has(`${repo}:oc`) ? { needs_attention: true } : {}),
      updated_at: now(),
      ...(WORKERS[repo] ? { workers: WORKERS[repo] } : {}),
    })
    out.push({
      target_name: `${repo}:agy`,
      window_label: repo,
      block_id: `acp-${repo}`,
      app: 'antigravity',
      state: 'idle',
      delivery_mode: 'agy-acp',
      directory: `/fixtures/${repo}`,
      session_title: `${repo} buddy`,
      updated_at: now(),
    })
  }
  return out
}

const json = (res, body, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache': 'no-store' })
  res.end(JSON.stringify(body))
}

// --- Streaming agy fixtures ----------------------------------------------------

const SEED_TEXT = 'Here is the plan for this step. '
const streams = new Map() // target -> { messages, chunks, clients:Set<res> }

function streamFor(target) {
  let s = streams.get(target)
  if (!s) {
    const messages = Array.from({ length: 24 }, (_, i) => ({
      id: `${target}-m${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `${SEED_TEXT}(${i + 1}) `.repeat(6).trim(),
      at: now(),
    }))
    s = { messages, chunks: 0, clients: new Set() }
    streams.set(target, s)
  }
  return s
}

function snapshot(target) {
  const s = streamFor(target)
  return {
    target_name: target,
    label: target.split(':')[0],
    session_id: `acp-${target}`,
    cwd: `/fixtures/${target.split(':')[0]}`,
    title: `${target.split(':')[0]} buddy`,
    adhoc: false,
    state: s.clients.size > 0 ? 'working' : 'idle',
    loaded: true,
    loading: false,
    updated_at: now(),
    messages: s.messages,
    total_messages: s.messages.length,
    has_more: false,
    config_options: [],
    available_commands: [],
    active_turns: 0,
  }
}

function emit(target, n) {
  const s = streamFor(target)
  const last = s.messages[s.messages.length - 1]
  for (let i = 0; i < n; i += 1) {
    s.chunks += 1
    const text = `chunk ${s.chunks} `
    if (last.role === 'assistant') last.text += text
    else s.messages.push({ id: `${target}-a${s.chunks}`, role: 'assistant', text, at: now() })
    for (const res of s.clients) {
      res.write(`event: text_delta\ndata: ${JSON.stringify({ message_id: last.id, text, at: now() })}\n\n`)
    }
    resWriteState(s, last)
  }
  return s.chunks
}

function resWriteState(s, last) {
  for (const res of s.clients) {
    res.write(`event: state_update\ndata: ${JSON.stringify({ state: 'working', updated_at: now(), message_id: last.id })}\n\n`)
  }
}

// --- Misc read endpoints (static, minimal) -------------------------------------

const emptyBoard = {
  focus_title: '',
  focus_mode: '',
  leads_mode: '',
  focus_now: [],
  leads: REPOS.map((repo, i) => ({
    lead: `${repo}:oc`,
    slug: repo,
    state: 'idle',
    receipt_age: '',
    active_workers_estimate: false,
    stale_workers: 0,
    is_stale: false,
    repo,
    role: 'lead',
    order: i,
    current: { id: `fx-${i}`, title: `${repo} fixture task`, status: 'in_progress', updated_at: now() },
  })),
  review_holds: [],
  specs: [],
  triage: [],
  triage_old: [],
  triage_cap: 0,
  closed: [],
  activity: [],
  all_issues: Object.entries(ISSUE_TITLES).map(([id, title]) => ({ id, title, status: 'in_progress', priority: 1 })),
  lanes: [],
  internals: { version: 'fixture' },
  as_of: now(),
}

const queue = {
  queue_source_state: 'complete',
  refresh_seconds: 30,
  items: [],
  counts: {},
  intents: [],
  alerts: [],
  as_of: now(),
  title: 'Fixture',
  auth_mode: 'demo',
  passkey_enrolled: false,
}

const scopes = { as_of: now(), source_state: 'ok', scopes_dir: '/fixtures', pulse: {}, products: [] }

const usage = {
  as_of: now(),
  unit: 'left',
  gateway: { available: false, gateway_alive: false, version: '', providers: [] },
  agy: { available: false, accounts: [] },
  compute: {
    host: { available: true, label: 'lab-1', memory: { available: false }, cpu: { available: false } },
    // Remote worker slots: 5 of the 8 taken, from the payload only.
    colab: { available: true, configured: true, cu_balance: 1400, cu_floor: 200, max_vms: 4, remote_active_workers: 5, remote_capacity: 8, max_capacity: 8 },
  },
}

const sidebar = {
  primary_leads: REPOS.map((r) => `${r}:oc`),
  agy_only_leads: [],
  collapse_secondary_sections: false,
  repos: REPOS,
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
}

async function serveStatic(res, urlPath) {
  let p = path.join(DIST, path.normalize(urlPath).replace(/^(\.\.[/\\])+/, ''))
  if (!p.startsWith(DIST)) {
    res.writeHead(403)
    res.end()
    return
  }
  if (!existsSync(p) || (await readFile(p).catch(() => null)) === null) p = path.join(DIST, 'index.html')
  try {
    const body = await readFile(p)
    res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream', 'cache': 'no-store' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('not built: run `npm run build` first')
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture.local')
  const p = url.pathname
  if (p.startsWith('/api/')) {
    if (p === '/api/health') return json(res, { ok: true, version: 'fixture', demo: true, auth_mode: 'demo', sidebar })
    if (p === '/api/review-targets') {
      return json(res, { available: true, session: 'fixture', opencode: 'ok', opencode_restart: false, default_lead: '', pin_command: '', sidebar, targets: targets() })
    }
    if (p === '/api/board') return json(res, emptyBoard)
    if (p === '/api/queue') return json(res, queue)
    if (p === '/api/work') return json(res, { entries: [], as_of: now() })
    if (p === '/api/scopes') return json(res, scopes)
    if (p === '/api/usage') return json(res, usage)
    if (p === '/api/agy/accounts') return json(res, { ok: true, active_account: '', accounts: [] })
    if (p === '/api/agy/sessions') return json(res, { available: true, sessions: [], workspaces: [] })
    if (p === '/api/alerts') return json(res, { alerts: [] })
    if (p === '/api/host-status' || p === '/api/fleet-activity' || p === '/api/ui-telemetry') return json(res, {})
    if (p === '/api/evals') return json(res, { window: '7d', rows: [], summary: {} })
    if (p === '/api/push/vapid-key') return json(res, {})
    if (p === '/api/cf-harness/targets') return json(res, { targets: [] })
    const m = /^\/api\/agy\/sessions\/([^/]+)\/events$/.exec(p)
    if (m) {
      const target = decodeURIComponent(m[1])
      const s = streamFor(target)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache': 'no-cache', connection: 'keep-alive' })
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot(target))}\n\n`)
      s.clients.add(res)
      req.on('close', () => s.clients.delete(res))
      return undefined
    }
    const g = /^\/api\/agy\/sessions\/([^/]+)$/.exec(p)
    if (g) return json(res, snapshot(decodeURIComponent(g[1])))
    const h = /^\/api\/agy\/sessions\/([^/]+)\/messages/.exec(p)
    if (h) {
      const s = streamFor(decodeURIComponent(h[1]))
      return json(res, { target_name: decodeURIComponent(h[1]), session_id: 'acp', messages: s.messages.slice(-30), window_offset: 0, end_offset: s.messages.length, total_messages: s.messages.length, has_more: false })
    }
    const oc = /^\/api\/opencode\/sessions\/([A-Za-z0-9_-]+)\/events$/.exec(p)
    if (oc) {
      const id = oc[1]
      const snap = {
        session_id: id,
        server: 'local',
        title: `${id} lead`,
        cwd: '/fixtures',
        state: 'idle',
        updated_at: now(),
        messages: [{ id: `${id}-m0`, role: 'user', text: 'Fixture lead conversation. ', at: now() }, { id: `${id}-m1`, role: 'assistant', text: 'Lead is idle. ', at: now() }],
        permissions: [],
        has_more: false,
        cursor: null,
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache': 'no-cache', connection: 'keep-alive' })
      res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`)
      req.on('close', () => res.end())
      return undefined
    }
    const ocGet = /^\/api\/opencode\/sessions\/([A-Za-z0-9_-]+)$/.exec(p)
    if (ocGet) return json(res, { session_id: ocGet[1], server: 'local', title: 'lead', cwd: '/fixtures', state: 'idle', messages: [], permissions: [] })
    return json(res, { detail: 'fixture: not routed' }, 404)
  }
  if (p.startsWith('/__fixture/')) {
    if (p === '/__fixture/emit') {
      const target = url.searchParams.get('target') || ''
      return json(res, { ok: true, target, chunks: emit(target, Number(url.searchParams.get('n') || 1)) })
    }
    if (p === '/__fixture/state') {
      return json(res, Object.fromEntries([...streams].map(([k, v]) => [k, { chunks: v.chunks, clients: v.clients.size, messages: v.messages.length }])))
    }
    if (p === '/__fixture/needs-you') {
      const target = url.searchParams.get('target') || ''
      if (target) needsYou.add(decodeURIComponent(target))
      else needsYou.clear()
      return json(res, { ok: true, needs_you: [...needsYou] })
    }
    if (p === '/__fixture/reset') {
      for (const s of streams.values()) for (const c of s.clients) c.end()
      streams.clear()
      return json(res, { ok: true })
    }
    return json(res, { detail: 'unknown control endpoint' }, 404)
  }
  return serveStatic(res, p)
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fixture server on http://127.0.0.1:${PORT} serving ${DIST}`)
})
