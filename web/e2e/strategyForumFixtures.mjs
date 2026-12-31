/**
 * Synthetic fixture harness for the Stage 5 strategy-forum E2E acceptance gate.
 *
 * Wraps the existing synthetic fixture server (web/e2e/fixture-server.mjs) behind
 * a local reverse proxy so the gate can layer a few forum-specific synthetic
 * projections on top without changing the shared fixture server:
 *
 *   - GET /api/strategy/overview    adds the replaced_by successor on role-alpha's
 *                                   replaced conversation (so the history line renders).
 *   - GET /api/strategy/index       optionally appends the accepted promoted finding
 *                                   XD-FX-PROMOTED after POST /__forum/promote.
 *   - GET /api/strategy/topics/fx-dest-topic-shared
 *                                   serves a six-role shared forum topic with five
 *                                   contributions and a synthesis through #4; after
 *                                   POST /__forum/reconnect it adds zeta's sixth
 *                                   contribution and clears the reply obligation.
 *   - GET /api/workspaces + POST /api/workspaces/reload|undo
 *                                   serves a declarative config snapshot whose
 *                                   research-lab panels move/undo (and the built-in
 *                                   strategy panel order changes) with revision
 *                                   ws-forum-1 / ws-forum-2 and 409 stale handling.
 *
 * Everything else (SSE, board, queue, deliveries, kind-guard, static bundle) is
 * forwarded to the upstream fixture server unchanged. All data is synthetic.
 *
 * Standalone: node web/e2e/strategyForumFixtures.mjs (env WEB_DIST, FIXTURE_URL)
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_SERVER = path.join(HERE, 'fixture-server.mjs')
const DEFAULT_WEB_DIST = path.resolve(HERE, '../../amaryl/web_dist')

export const FORUM_TOPIC_ID = 'fx-dest-topic-shared'
export const FORUM_TOPIC_AT = '2030-06-01T00:00:00.000Z'
export const FORUM_ROLE_KEYS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']
export const FORUM_ROLE_NAMES = FORUM_ROLE_KEYS.map((key) => key[0].toUpperCase() + key.slice(1) + ' Lead')
export const FORUM_PROMOTED_ID = 'XD-FX-PROMOTED'
export const FORUM_BASELINE_REVISION = 'ws-forum-1'
export const FORUM_MOVED_REVISION = 'ws-forum-2'

export const FORUM_SENTINEL_TOKENS = [
  'ses_fixture_forum_must_not_render',
  'fixture-forum-root-ref-must-not-render',
  'transcript-fixture-forum-must-not-render',
  '/var/fixture/forum-private',
  'ses_fixture_dest_focus_must_not_render',
  'fixture_dest_focus_must_not_render',
  'ses_fixture_dest_participant_must_not_render',
  'ses_fixture_dest_topic_must_not_render',
  'fixture-dest-root-ref-must-not-render',
  'fixture-dest-binding-alias-must-not-render',
  'fixture-related-token',
  '/var/fixture/secret',
  '/private/fixture/private',
  'STRATEGY_BINDING',
  'ses_fixture_collab_must_not_render',
  'fixture-collab-root-ref-must-not-render',
  'transcript-fixture-collab-must-not-render',
  '/var/fixture/collab-secret',
]

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolve(port))
    })
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(new URL('/api/health', baseUrl))
      if (res.ok) return await res.json().catch(() => ({}))
    } catch (err) {
      lastError = err
    }
    await sleep(100)
  }
  throw new Error('fixture upstream did not become healthy: ' + (lastError?.message || 'timeout'))
}

function sendJson(res, body, status = 200) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(payload)),
  })
  res.end(payload)
}

async function readRequestBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function readJsonBody(req) {
  const raw = await readRequestBody(req)
  if (!raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

const roleCap = (key) => key[0].toUpperCase() + key.slice(1)

const emptyRequest = () => ({ rounds: [], invitations: [], pending: [], missing_first_takes: [] })

function forumHome(key) {
  const cap = roleCap(key)
  return {
    id: 'fx-dest-home-' + key,
    title: 'Domain ' + cap + ' home',
    domain: 'domain-' + key,
    slot: key,
    status: key === 'beta' ? 'deferred' : 'open',
  }
}

function forumParticipant(key, reconnected) {
  const cap = roleCap(key)
  const index = FORUM_ROLE_KEYS.indexOf(key)
  const counterpart = 'role-' + FORUM_ROLE_KEYS[(index + 1) % FORUM_ROLE_KEYS.length]
  const binding = {
    slot: key + '-slot',
    revision: 3,
    state: 'live',
    alias: 'fixture-forum-binding-alias-must-not-render',
    role: 'role-' + key,
    agent: 'agent-' + key,
    harness: 'harness-' + key,
    host: 'host-' + key,
    app: 'app-' + key,
    is_fork: false,
    at: FORUM_TOPIC_AT,
    stale: false,
  }
  const isOfflineZeta = key === 'zeta' && !reconnected
  const latestCapture = isOfflineZeta
    ? null
    : {
        role: 'role-' + key,
        model: 'model-' + key + (key === 'zeta' ? '-follow' : '-first'),
        round_key: key === 'zeta' ? 'round-shared-2' : 'round-shared-1',
        take: key === 'zeta' ? 'followup' : 'first',
        provenance: key === 'zeta' ? 'relayed' : 'direct',
        relayed_from: key === 'zeta' ? 'role-epsilon' : null,
        created_at: FORUM_TOPIC_AT,
        summary:
          key === 'zeta'
            ? 'Zeta contribution: confirmed the shared rollback check after reconnect.'
            : cap + ' latest capture',
      }
  return {
    role: 'role-' + key,
    display: cap + ' Lead',
    agent: 'agent-' + key,
    slot: key + '-slot',
    harness: 'harness-' + key,
    host: 'host-' + key,
    apps: ['app-' + key],
    counterpart_role: counterpart,
    bound: true,
    ambiguous: false,
    binding,
    bindings: [binding],
    membership: isOfflineZeta ? 'offline' : 'joined',
    state: isOfflineZeta ? 'offline' : 'live',
    stale: false,
    latest_capture: latestCapture,
    retained_viewpoint: isOfflineZeta
      ? null
      : {
          summary: cap + ' retained viewpoint',
          position: 'agree',
          model: 'model-' + key,
          role: 'role-' + key,
          updated_at: FORUM_TOPIC_AT,
        },
    last_contribution: isOfflineZeta
      ? null
      : {
          summary:
            key === 'zeta'
              ? 'Zeta contribution: confirmed the shared rollback check after reconnect.'
              : cap + ' contributed evidence',
          at: FORUM_TOPIC_AT,
          role: 'role-' + key,
          actor: 'actor-' + key,
          model: 'model-' + key,
          round_key: key === 'zeta' ? 'round-shared-2' : 'round-shared-1',
          take: key === 'zeta' ? 'followup' : 'first',
          provenance: key === 'zeta' ? 'relayed' : 'direct',
          relayed_from: key === 'zeta' ? 'role-epsilon' : null,
        },
    open_request: emptyRequest(),
    preference: { status: 'recorded', state: 'prefers', summary: 'Option for ' + key, updated_at: FORUM_TOPIC_AT },
    revision: reconnected ? 6 : 5,
    checkpoint: 4,
    comment_revision: reconnected ? 6 : 5,
    root_ref: 'fixture-forum-root-ref-must-not-render',
    session_id: 'ses_fixture_forum_must_not_render',
  }
}

function forumCapture(id, key, commentRevision, summary, extra = {}) {
  const cap = roleCap(key)
  return {
    capture_key: 'fx-forum-cap-' + id,
    role: 'role-' + key,
    display: cap + ' Lead',
    actor: 'actor-' + key,
    model: 'model-' + key + '-first',
    client: 'client-' + key,
    round_key: 'round-shared-1',
    take: 'first',
    provenance: 'direct',
    relayed_from: null,
    position: 'agree',
    summary,
    created_at: FORUM_TOPIC_AT,
    comment_revision: commentRevision,
    binding_revision: null,
    legacy: false,
    attribution_missing: false,
    attributed: true,
    malformed: false,
    evidence: ['Shared rollback evidence ' + key],
    ...extra,
  }
}

export function buildSharedForumTopic(since, reconnected) {
  const revision = reconnected ? 6 : 5
  const captures = [
    forumCapture('alpha', 'alpha', 1, 'Alpha contribution: keep the shared rollback check before rollout.'),
    forumCapture('beta', 'beta', 2, 'Beta contribution: cost the rollback check before committing.', {
      position: 'amend',
    }),
    forumCapture('gamma', 'gamma', 3, 'Gamma contribution: add an evidence line for the rollback check.'),
    forumCapture('delta', 'delta', 4, 'Delta contribution: verify rollback ownership before rollout.'),
    forumCapture('epsilon', 'epsilon', 5, 'Epsilon contribution: check rollback timing with the shared forum.', {
      position: 'amend',
      take: 'followup',
      provenance: 'relayed',
      relayed_from: 'role-delta',
      round_key: 'round-shared-2',
      model: 'model-epsilon-follow',
    }),
  ]
  if (reconnected) {
    captures.push(
      forumCapture('zeta', 'zeta', 6, 'Zeta contribution: confirmed the shared rollback check after reconnect.', {
        take: 'followup',
        provenance: 'relayed',
        relayed_from: 'role-epsilon',
        round_key: 'round-shared-2',
        model: 'model-zeta-follow',
      }),
    )
  }
  const synthesis = {
    synthesis_key: 'fx-forum-syn-shared-1',
    summary: 'Prior forum synthesis: alpha through epsilon agree on the shared rollback check (through comment #4).',
    through: 4,
    coverage: 'Covers comments through #4',
    actor: 'actor-alpha',
    model: 'model-alpha-synth',
    role: 'role-alpha',
    created_at: FORUM_TOPIC_AT,
    revision: 1,
    comment_revision: 4,
    provenance: 'direct',
    relayed_from: null,
    legacy: false,
    attribution_missing: false,
    attributed: true,
    malformed: false,
    evidence: ['Shared rollback evidence alpha', 'Shared rollback evidence beta'],
    open_questions: ['What remains open for the shared rollback check?'],
    uncertainties: [],
    implications: ['Shared rollback implication: keep the rollback check before rollout.'],
  }
  const obligations = reconnected
    ? []
    : [
        {
          role: 'role-zeta',
          topic: FORUM_TOPIC_ID,
          kind: 'reply',
          summary: 'Zeta still owes a reply on the shared question.',
          question: 'What remains open for the shared rollback check?',
          outstanding: true,
          deadline: '2030-06-05',
        },
      ]
  const roleStates = FORUM_ROLE_KEYS.map((key) => {
    const offline = key === 'zeta' && !reconnected
    const captureRevision = FORUM_ROLE_KEYS.indexOf(key) + 1
    const memberRevision = key === 'zeta' ? (reconnected ? 6 : null) : captureRevision
    return {
      role: 'role-' + key,
      display: roleCap(key) + ' Lead',
      slot: key + '-slot',
      agent: 'agent-' + key,
      harness: 'harness-' + key,
      state: offline ? 'offline' : 'live',
      joined: !offline,
      has_reply: !offline,
      joined_no_answer: false,
      owed_reply: offline,
      outstanding: offline,
      membership: {
        state: offline ? 'offline' : 'joined',
        role: 'role-' + key,
        topic: FORUM_TOPIC_ID,
        checkpoint: 4,
        revision: memberRevision,
      },
      obligations: offline ? obligations : [],
    }
  })
  const sinceIsNumber = typeof since === 'number'
  const capturesSince = sinceIsNumber ? captures.filter((item) => item.comment_revision > since) : []
  const synthesesSince = sinceIsNumber ? [synthesis].filter((item) => item.comment_revision > since) : []
  const deltas = captures.filter((item) => item.comment_revision > 4)
  const forum = {
    available: true,
    observed_at: FORUM_TOPIC_AT,
    schema: 'strategy-forum-projection-v1',
    checkpoint: sinceIsNumber ? since : null,
    explicit_checkpoint: sinceIsNumber ? since : null,
    original_question: 'What should the shared forum agree on before rollout?',
    current_synthesis: synthesis,
    synthesis,
    through_revision: 4,
    revisions_since_checkpoint: sinceIsNumber ? ['Revision ' + revision + ' recorded after checkpoint ' + since + '.'] : [],
    captures_since_checkpoint: capturesSince,
    syntheses_since_checkpoint: synthesesSince,
    dissent: captures.filter((item) => item.position !== 'agree'),
    calls_for_evidence: [],
    unanswered_obligations: obligations,
    missing_roles: [],
    missing_slots: [],
    role_states: roleStates,
    authoritative_decisions: [],
    decision_references: [],
    authority_references: [],
    linked_outcomes: [],
    implementation_outcomes: [],
    experiment_outcomes: [],
    post_synthesis_changes: revision > 4,
    late_corrections: [],
    cursor: {
      status: sinceIsNumber ? 'caught-up' : 'current',
      action: sinceIsNumber ? 'catchup' : 'refresh',
      requested_checkpoint: sinceIsNumber ? since : null,
      effective_checkpoint: sinceIsNumber ? since : null,
      revision,
      stale: false,
      recovered: false,
    },
    cursor_status: sinceIsNumber ? 'caught-up' : 'current',
    state_hash: 'hash-fx-dest-topic-shared-' + revision,
    zero_inference: true,
    read_only: true,
    live_chat_enabled: true,
    session_id: 'ses_fixture_forum_must_not_render',
    root_ref: 'fixture-forum-root-ref-must-not-render',
    transcript: 'transcript-fixture-forum-must-not-render',
    locator: '/var/fixture/forum-private',
  }
  const round = {
    round_key: 'round-shared-1',
    mode: 'first-pass',
    participants: FORUM_ROLE_KEYS.map((key) => 'role-' + key),
    evidence: ['Shared rollback evidence alpha'],
    question: 'What should the shared forum agree on before rollout?',
    summary: 'Shared six-role round marker.',
    revision: 1,
    actor: 'actor-alpha',
    model: 'model-alpha-synth',
    at: FORUM_TOPIC_AT,
    first_takes: captures.filter((item) => item.comment_revision <= 4),
    first_take_roles: ['role-alpha', 'role-beta', 'role-gamma', 'role-delta'],
    missing_first_takes: reconnected ? [] : ['role-zeta'],
    relayed: true,
    complete: reconnected,
  }
  return {
    available: true,
    observed_at: FORUM_TOPIC_AT,
    issue_id: FORUM_TOPIC_ID,
    title: 'Shared discussion topic — six-role forum',
    alias: 'fx-forum-alias-shared',
    domain: 'domain-alpha',
    revision,
    since_revision: sinceIsNumber ? since : null,
    status: 'open',
    synthesis,
    current_synthesis: synthesis,
    syntheses: [synthesis],
    captures,
    deltas,
    uncovered_deltas: deltas,
    later_deltas: deltas,
    new_captures: capturesSince,
    new_syntheses: synthesesSince,
    dissent: captures.filter((item) => item.position !== 'agree'),
    open_questions: ['What remains open for the shared rollback check?'],
    uncertainties: [],
    evidence: ['Shared rollback evidence alpha', 'Shared rollback evidence beta'],
    version_history: [
      {
        version: 1,
        revision: 4,
        at: FORUM_TOPIC_AT,
        summary: 'Shared rollback synthesis recorded through comment #4.',
        actor: 'actor-alpha',
        model: 'model-alpha-synth',
      },
    ],
    homes: [forumHome('alpha'), forumHome('beta')],
    home_slots: ['alpha', 'beta'],
    participants: FORUM_ROLE_KEYS.map((key) => forumParticipant(key, reconnected)),
    rounds: [round],
    memberships: FORUM_ROLE_KEYS.filter((key) => reconnected || key !== 'zeta').map((key) => 'role-' + key + ' (joined)'),
    invitations: [],
    invitation_state: 'none',
    approval: null,
    approval_asserted: false,
    session_id: 'ses_fixture_forum_must_not_render',
    root_ref: 'fixture-forum-root-ref-must-not-render',
    transcript: 'transcript-fixture-forum-must-not-render',
    locator: '/var/fixture/forum-private',
    forum,
  }
}

function promotedDecisionEntry() {
  return {
    id: FORUM_PROMOTED_ID,
    anchor: 'xd-fx-promoted',
    title: 'Promoted finding — synthetic ad-hoc chat',
    status: 'accepted',
    source: {
      label: 'Synthetic promoted finding',
      href: 'https://example.com/strategy/findings/fx-promoted',
      version: 'v1',
      reference: 'fixture-promoted-ref',
    },
    what_it_decides: 'Promoted finding excerpt: keep the rollback test before rollout.',
    what_it_proposes: '',
    evidence: ['Synthetic promotion evidence'],
    unknowns: [],
    status_change_rule: 'Revisit when the synthetic evidence changes.',
    reference_bead: null,
    domains: [
      {
        domain: 'domain-alpha',
        disposition: 'adopted',
        pinned_evidence: 'Synthetic promotion evidence',
        owner: 'fixture-owner-alpha',
        owner_reference: 'fixture-ref-alpha',
        smallest_independent_test: 'rollback test',
      },
    ],
  }
}

function normalizeBaselineSnapshot(raw) {
  const snapshot = JSON.parse(JSON.stringify(raw || {}))
  snapshot.ok = snapshot.ok !== false
  snapshot.revision = FORUM_BASELINE_REVISION
  snapshot.history_depth = 0
  snapshot.last_reload_ms = 0
  snapshot.last_reload_at = ''
  delete snapshot.undone
  delete snapshot.undone_persisted
  delete snapshot.warning
  return snapshot
}

function buildMovedSnapshot(baseline) {
  const snapshot = JSON.parse(JSON.stringify(baseline))
  snapshot.revision = FORUM_MOVED_REVISION
  snapshot.history_depth = 1
  const researchLab = snapshot.workspaces?.['research-lab']
  if (researchLab && Array.isArray(researchLab.panels)) {
    researchLab.panels = researchLab.panels.map((panel) => {
      if (panel.id === 'lab-overview') return { ...panel, order: 1 }
      if (panel.id === 'lab-research') return { ...panel, order: 0 }
      return panel
    })
  }
  const strategy = snapshot.workspaces?.strategy
  if (strategy && Array.isArray(strategy.panels)) {
    const movedOrder = {
      'strategy-decisions': 0,
      'strategy-overview': 1,
      'strategy-discussions': 2,
      'strategy-research': 3,
    }
    strategy.panels = strategy.panels.map((panel) =>
      Object.prototype.hasOwnProperty.call(movedOrder, panel.id) ? { ...panel, order: movedOrder[panel.id] } : panel,
    )
  }
  return snapshot
}

function panelOrder(snapshot, workspaceId) {
  const workspace = snapshot?.workspaces?.[workspaceId]
  if (!workspace || !Array.isArray(workspace.panels)) return []
  return [...workspace.panels]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.id).localeCompare(String(b.id)))
    .map((panel) => panel.id)
}

/**
 * Start the synthetic strategy-forum fixture proxy. If `upstreamUrl` is omitted a
 * private fixture-server child process is spawned on a free port. If supplied,
 * that server is used as the upstream and the same overlay/control routes apply.
 */
export async function startStrategyForumFixtures(options = {}) {
  const webDist = options.webDist || process.env.WEB_DIST || DEFAULT_WEB_DIST
  let upstreamUrl = options.upstreamUrl || process.env.FIXTURE_URL || ''
  let child = null
  let childStderr = ''
  if (!upstreamUrl) {
    const port = await freePort()
    child = spawn(process.execPath, [FIXTURE_SERVER], {
      env: { ...process.env, FIXTURE_PORT: String(port), WEB_DIST: webDist },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', () => {})
    child.stderr.on('data', (chunk) => {
      childStderr += String(chunk)
    })
    upstreamUrl = 'http://127.0.0.1:' + port
    try {
      await waitForHealth(upstreamUrl, 20000)
    } catch (err) {
      try {
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
      throw new Error(err.message + (childStderr ? ' — ' + childStderr.slice(0, 500) : ''))
    }
  } else {
    upstreamUrl = upstreamUrl.replace(/\/$/, '')
    await waitForHealth(upstreamUrl, 15000)
  }

  const overlay = {
    promoted: false,
    reconnected: false,
    moved: false,
    undone: false,
    undonePersisted: false,
    lastReloadMs: 0,
    lastReloadAt: '',
  }
  let baseline = null
  let movedSnapshot = null
  const stats = {
    responseSentinels: {},
    controlCalls: [],
  }

  const recordSentinels = (endpoint, payload) => {
    let text = ''
    try {
      text = typeof payload === 'string' ? payload : JSON.stringify(payload)
    } catch {
      return
    }
    const bucket = stats.responseSentinels[endpoint] || (stats.responseSentinels[endpoint] = {})
    for (const token of FORUM_SENTINEL_TOKENS) {
      const count = text.split(token).length - 1
      if (count > 0) bucket[token] = (bucket[token] || 0) + count
    }
  }

  const fetchUpstreamJson = async (pathname, init = {}) => {
    const res = await fetch(new URL(pathname, upstreamUrl), init)
    const text = await res.text()
    let data = null
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
    return { status: res.status, data, text }
  }

  const resetOverlay = async () => {
    overlay.promoted = false
    overlay.reconnected = false
    overlay.moved = false
    overlay.undone = false
    overlay.undonePersisted = false
    overlay.lastReloadMs = 0
    overlay.lastReloadAt = ''
    await fetchUpstreamJson('/__fixture/reset', { method: 'POST' })
    await fetchUpstreamJson('/__fixture/strategy-destination?mode=populated', { method: 'POST' })
    await fetchUpstreamJson('/__fixture/workspaces?action=configure', { method: 'POST' })
    const snapshot = await fetchUpstreamJson('/api/workspaces')
    baseline = normalizeBaselineSnapshot(snapshot.data || {})
    movedSnapshot = buildMovedSnapshot(baseline)
    stats.responseSentinels = {}
    return {
      ok: true,
      revision: FORUM_BASELINE_REVISION,
      researchLabPanels: panelOrder(baseline, 'research-lab'),
      strategyPanels: panelOrder(baseline, 'strategy'),
    }
  }

  const currentSnapshot = (extra = {}) => {
    if (!baseline) return null
    const base = overlay.moved ? movedSnapshot : baseline
    const snapshot = JSON.parse(JSON.stringify(base))
    snapshot.observed_at = new Date().toISOString()
    snapshot.last_reload_ms = overlay.lastReloadMs
    snapshot.last_reload_at = overlay.lastReloadAt
    if (overlay.undone) {
      snapshot.undone = true
      snapshot.undone_persisted = overlay.undonePersisted
    } else {
      delete snapshot.undone
      delete snapshot.undone_persisted
    }
    if (overlay.moved) snapshot.history_depth = 1
    else snapshot.history_depth = 0
    return Object.assign(snapshot, extra)
  }

  const effectiveRevision = () => (overlay.moved ? FORUM_MOVED_REVISION : FORUM_BASELINE_REVISION)

  const handleWorkspaceAction = async (req, res, action) => {
    const body = await readJsonBody(req)
    const url = new URL(req.url, 'http://fixture.local')
    const expected = String(body?.expected_revision || url.searchParams.get('expected_revision') || '').trim()
    const currentRevision = effectiveRevision()
    const current = currentSnapshot()
    if (expected && expected !== currentRevision) {
      sendJson(
        res,
        {
          ok: false,
          error: 'stale_revision',
          message: 'Workspace config changed since this view loaded. Refresh and try again.',
          expected_revision: expected,
          current_revision: currentRevision,
          workspaces: current,
        },
        409,
      )
      return
    }
    if (action === 'reload') {
      overlay.lastReloadMs = 1.2
      overlay.lastReloadAt = new Date().toISOString()
      sendJson(res, currentSnapshot())
      return
    }
    if (overlay.moved) {
      overlay.moved = false
      overlay.undone = true
      overlay.undonePersisted = true
      sendJson(res, currentSnapshot())
      return
    }
    overlay.undone = false
    overlay.undonePersisted = false
    sendJson(res, {
      ...currentSnapshot(),
      undone: false,
      undone_persisted: false,
      warning: 'No previous valid workspace config to undo.',
    })
  }

  const forward = (req, res) => {
    const parsed = new URL(req.url, 'http://fixture.local')
    const safePath = parsed.pathname.split('/').map((seg) => encodeURIComponent(seg)).join('/')
    const safeQuery = parsed.search
      ? '?' +
        parsed.search
          .slice(1)
          .split('&')
          .map((pair) => pair.split('=').map((part) => encodeURIComponent(part)).join('='))
          .join('&')
      : ''
    const target = new URL(safePath + safeQuery, upstreamUrl)
    const client = target.protocol === 'https:' ? https : null
    const headers = { ...req.headers, host: target.host }
    const requestFn = client ? client.request : (awaitImportHttp()).request
    const proxyReq = requestFn(target, { method: req.method, headers }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers)
      proxyRes.pipe(res)
    })
    proxyReq.on('error', (err) => {
      if (!res.headersSent) sendJson(res, { detail: 'fixture upstream error: ' + err.message }, 502)
      else res.destroy()
    })
    res.on('close', () => {
      if (!res.writableEnded) proxyReq.destroy()
    })
    req.pipe(proxyReq)
  }

  let httpModule = null
  const awaitImportHttp = () => httpModule
  httpModule = await import('node:http')

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://fixture.local')
      const pathname = url.pathname

      if (pathname.startsWith('/__forum/')) {
        if (pathname === '/__forum/state') {
          sendJson(res, {
            promoted: overlay.promoted,
            reconnected: overlay.reconnected,
            moved: overlay.moved,
            revision: effectiveRevision(),
            researchLabPanels: panelOrder(currentSnapshot() || {}, 'research-lab'),
            strategyPanels: panelOrder(currentSnapshot() || {}, 'strategy'),
            stats,
          })
          return
        }
        if (req.method !== 'POST') {
          sendJson(res, { detail: 'Method Not Allowed' }, 405)
          return
        }
        stats.controlCalls.push(pathname + url.search)
        if (pathname === '/__forum/reset') {
          sendJson(res, await resetOverlay())
          return
        }
        if (pathname === '/__forum/configure') {
          await fetchUpstreamJson('/__fixture/workspaces?action=configure', { method: 'POST' })
          sendJson(res, { ok: true })
          return
        }
        if (pathname === '/__forum/promote') {
          overlay.promoted = true
          sendJson(res, { ok: true, promoted: true })
          return
        }
        if (pathname === '/__forum/reconnect') {
          overlay.reconnected = true
          sendJson(res, { ok: true, reconnected: true })
          return
        }
        if (pathname === '/__forum/strategy-move') {
          const action = String(url.searchParams.get('action') || 'status')
          if (action === 'move') {
            overlay.moved = true
            overlay.undone = false
            overlay.undonePersisted = false
          } else if (action === 'undo') {
            overlay.moved = false
            overlay.undone = true
            overlay.undonePersisted = true
          } else if (action === 'reset') {
            overlay.moved = false
            overlay.undone = false
            overlay.undonePersisted = false
          }
          sendJson(res, {
            ok: true,
            moved: overlay.moved,
            revision: effectiveRevision(),
            researchLabPanels: panelOrder(currentSnapshot() || {}, 'research-lab'),
          })
          return
        }
        sendJson(res, { detail: 'Not found' }, 404)
        return
      }

      if (pathname === '/api/strategy/overview' && req.method === 'GET') {
        const upstream = await fetchUpstreamJson('/api/strategy/overview')
        if (upstream.status >= 400 || !upstream.data) {
          sendJson(res, upstream.data || { detail: 'overview unavailable' }, upstream.status || 502)
          return
        }
        const data = upstream.data
        const collaborator = Array.isArray(data.collaborators)
          ? data.collaborators.find((item) => item && item.role === 'role-alpha')
          : null
        if (collaborator) {
          if (Array.isArray(collaborator.replaced_conversations) && collaborator.replaced_conversations.length) {
            collaborator.replaced_conversations[0].replaced_by = {
              app: 'Desktop',
              profile: 'profile-alpha',
              alias: 'alias-alpha',
            }
          }
          if (Array.isArray(collaborator.conversation_history) && collaborator.conversation_history.length) {
            collaborator.conversation_history[0].replaced_by = {
              app: 'Desktop',
              profile: 'profile-alpha',
              alias: 'alias-alpha',
            }
          }
        }
        recordSentinels('/api/strategy/overview', data)
        sendJson(res, data)
        return
      }

      if (pathname === '/api/strategy/index' && req.method === 'GET') {
        const upstream = await fetchUpstreamJson('/api/strategy/index')
        if (upstream.status >= 400 || !upstream.data) {
          sendJson(res, upstream.data || { detail: 'index unavailable' }, upstream.status || 502)
          return
        }
        const data = upstream.data
        if (overlay.promoted && data.available === true) {
          const entries = Array.isArray(data.entries) ? data.entries : []
          if (!entries.some((entry) => entry && entry.id === FORUM_PROMOTED_ID)) {
            entries.push(promotedDecisionEntry())
          }
          data.entries = entries
        }
        recordSentinels('/api/strategy/index', data)
        sendJson(res, data)
        return
      }

      if (pathname === '/api/strategy/topics/' + FORUM_TOPIC_ID && req.method === 'GET') {
        const sinceRaw = url.searchParams.get('since_revision')
        let since = null
        if (sinceRaw != null) {
          if (!/^\d+$/.test(sinceRaw)) {
            sendJson(res, { detail: 'Invalid since_revision' }, 422)
            return
          }
          since = Number(sinceRaw)
        }
        const payload = buildSharedForumTopic(since, overlay.reconnected)
        recordSentinels('/api/strategy/topics/' + FORUM_TOPIC_ID, payload)
        sendJson(res, payload)
        return
      }

      if (pathname === '/api/workspaces' && req.method === 'GET' && baseline) {
        sendJson(res, currentSnapshot())
        return
      }
      if (pathname === '/api/workspaces/reload' && req.method === 'POST' && baseline) {
        await handleWorkspaceAction(req, res, 'reload')
        return
      }
      if (pathname === '/api/workspaces/undo' && req.method === 'POST' && baseline) {
        await handleWorkspaceAction(req, res, 'undo')
        return
      }

      forward(req, res)
    } catch (err) {
      if (!res.headersSent) sendJson(res, { detail: 'fixture proxy error: ' + err.message }, 500)
      else res.destroy()
    }
  })

  const proxyPort = await freePort()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(proxyPort, '127.0.0.1', resolve)
  })
  const baseUrl = 'http://127.0.0.1:' + proxyPort

  const control = async (pathname, body) => {
    const res = await fetch(baseUrl + pathname, {
      method: 'POST',
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    })
    const data = await res.json().catch(() => ({}))
    return { status: res.status, data }
  }

  const getState = async () => {
    const res = await fetch(baseUrl + '/__forum/state')
    return res.json()
  }

  const close = async () => {
    await new Promise((resolve) => {
      try {
        server.close(() => resolve())
      } catch {
        resolve()
      }
      if (typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections()
        } catch {
          /* ignore */
        }
      }
    })
    if (child) {
      await new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          resolve()
        }
        child.once('exit', finish)
        try {
          child.kill('SIGTERM')
        } catch {
          finish()
        }
        setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            /* ignore */
          }
          finish()
        }, 1500)
      })
    }
  }

  return {
    baseUrl,
    upstreamUrl,
    control,
    getState,
    close,
    stats,
    reset: () => resetOverlay(),
    topicId: FORUM_TOPIC_ID,
    promotedId: FORUM_PROMOTED_ID,
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  const fixtures = await startStrategyForumFixtures({ webDist: process.env.WEB_DIST || DEFAULT_WEB_DIST })
  console.log('strategy-forum fixtures listening on ' + fixtures.baseUrl + ' (upstream ' + fixtures.upstreamUrl + ')')
  const shutdown = async () => {
    await fixtures.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
