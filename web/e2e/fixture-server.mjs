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
 * Home's Unified Priority Inbox reads three more things here: the product
 * scopes carry real tracks plus a second product (the Briefings rows), each
 * repo's lead session tail carries the server-attached `widgets[]` of its
 * latest assistant message (the Discussions & Artifacts rows), and
 * `POST /api/scopes/<repo>/refresh` re-dates one brief (Refresh brief).
 * Needs Decision v1.1: the gate rows carry the server's flat
 * order fields (`effective_priority`, `repo_rank`, `risk`, `revision`), one is
 * `withdraw_requested`, and `POST /api/question` appends a `FENG_QUESTION`
 * comment and bumps the revision without ever resolving the gate.
 * Needs Decision v1.2: synthetic `POST /api/auth/challenge` (demo bypass),
 * `POST /api/defer`, `POST /api/park` and `POST /api/effectiveness/label`
 * record their writes for the undo-window and Not needed gates.
 *
 * Control endpoints for the test:
 *   POST /__fixture/emit?target=<name>&n=<count>   stream N more chunks into an agy pane
 *   POST /__fixture/schedules-changed?target=<name>  push `schedules_changed` on that agy session's event stream, as the real daemon does when it moves a native schedule into the durable store or cancels one
 *   GET  /__fixture/state                          what the server has streamed so far
 *   GET  /__fixture/frames?artifact=<id>           paused-frame PNGs stored beside an artifact
 *   GET  /__fixture/triage                         recorded Defer/Park, Not needed and challenge writes
 *   POST /__fixture/reset                          clear streamed state (and switch the bound gates off)
 *   POST /__fixture/series                         reset the artifact store to the gallery fixtures plus three revisions of one artifact series
 *   POST /__fixture/workers?mix=<default|healthy|recent|stalled|empty|pool>[&opencode=down][&pool=split]  pick the worker mix the rail gates run against (`opencode=down` serves the watchdog's "OpenCode isn't responding" verdict; `pool=split` adds a reachable and an unreachable configured pool host)
 *   POST /__fixture/needs-you?target=<name>        mark a target as needs-you (no target: clear all)
 *   POST /__fixture/bound-gates[&on=0]             switch the two gates whose card carries an interactive binding artifact (a param picker with a slider, an approval matrix) into the Needs Decision list
 *   POST /__fixture/hold-gate[&on=0]              switch on the Hold gate, whose three options state an intent (resume, defer, stop) with the deferred one recommended; its rows carry `option_details[].intent` as the real queue does
 *   POST /__fixture/hold-answer {"body": "..."}   move the Hold gate to WAITING with that answer and push `queue_changed`, as the real poller does after a write, so the answered card stays reachable by deep link
 *   POST /__fixture/review?fixture=<valid|invalid|notFound|prPassing|prStale|prFailing|prPending|prUnknown|prUngated> pick the guided review fixture served on `/api/review` (`notFound` answers 404); the `pr*` fixtures also give it a pull request, whose live status `/api/review/pr-status` serves with it
 *   POST /__fixture/agy-accounts[&active=<id>&spare=1&fail=1]  switch the synthetic Antigravity multi-account fixtures on (off through `/__fixture/reset`): `/api/usage` and `/api/agy/accounts` then carry them with `active` active, `spare=1` adds a signed-out third account, and `fail=1` makes `POST /api/agy/account` answer 500 so the switcher's error state can be gated
 *   POST /__fixture/capacity[&off=1]        give two board leads the three lead-capacity counts (coding workers, PRs in CI or the merge queue, deferred holds) and /api/usage a pool with 5 free slots (off through `/__fixture/reset`): the sidebar's Worker stats must show each count under its own label beside the slot row
 *   POST /__fixture/rex-terminal[&method=submit|send-enter][&fail=1][&conflict=1][&state=idle|working|blocked|permission|exited][&pid=<n>]   turn one lead's agy target into a plain Rex terminal pane (no `agy-acp` route, so the pane is the live terminal) and serve its synthetic screen with its live state/pid/identity; `/api/pane-input` then records each send (including the pre-paste guard fields `expected_state`/`expected_pid`/`expected_identity`) and answers with that `method` (the path the real server reports: `submit` is one atomic call, `send-enter` the two-step fallback), a 409 conflict when a guard field no longer matches the live pane, or a 400 with `fail=1`, or a 409 conflict with `conflict=1` (all off through `/__fixture/reset`). GET /__fixture/rex-terminal reads the recorded sends back.
 *   POST /__fixture/soft-alerts[&degraded=0]       add (or clear) a synthetic active soft alert whose source is unavailable, pushing `queue_changed` (off through `/__fixture/reset`)
 *   POST /__fixture/away-gate[&on=0]               add (or clear) a synthetic Needs Decision ask while the tab is away, pushing `queue_changed` (off through `/__fixture/reset`)
 *   POST /__fixture/transcript[&off=1]        give the OpenCode lead `ses_orchid_bay` a five-prompt transcript (off through `/__fixture/reset`), so prompt navigation and Quote-to-Reply have several turns to act on
 *   POST /__fixture/lead-display[&off=1]        give two board leads a `display_name` (the `[web.leads.<slug>] display_name` fixtures; off through `/__fixture/reset`): the UI then labels them with it while every route, filter and target keeps the canonical slug
 *   POST /__fixture/session-insights[&xray=1&thinking=1&quota=1&widgets=1 | &off=1]  decorate the synthetic lumen-park sessions with upstream OpenCode context stats (plus an agy usage fallback), thinking display titles/updates, an ACP -32003 quota error, and a raw-fence widget turn (off through `/__fixture/reset`)
 *   POST /__fixture/session-media[&mode=<paged|404|503>&kinds=<all|image>|off=1]  switch the Session Media fixtures on (off through `/__fixture/reset`; `kinds=image` is an images-only index): the `sable-ridge` OpenCode lead's reply then carries a Mermaid diagram and an inline image, and its asset index serves two pages (24 + 9 rows) whose bytes the content route answers; `404` / `503` make the index an `available: false` page with that status, as Amaryl's proxy answers an OpenCode server with no media index. GET /__fixture/session-media-hits lists the asset bytes served since the switch.
 *   POST /__fixture/strategy-destination[&mode=<populated|unknown|mismatch|stale|unbound|unavailable|empty>][&off=1]  switch the read-only Strategy destination fixture on (off through `/__fixture/reset`): `/api/strategy/overview` then serves three synthetic homes (domain-alpha/beta/gamma) and six permanent participants with pairing states, historical authorship and preference caveats; the modes cover unknown, mismatch, stale, unbound, unavailable and empty overviews
 *   POST /__fixture/strategy[&mode=<default|empty|ambiguous|unavailable>][&new=1|&later=1|&mismatch=1|&live=1][&bump=1][&slow=<id>&delay=<ms>][&fail=<id>][&off=1]  switch the synthetic strategy fixture on (off through `/__fixture/reset`): /api/board carries three synthetic strategy homes, retained topics (including closed and deferred records), a shared discussion linked to all three homes, and related decision links are served from /api/detail; `new=1` adds a new deferred contribution for the refresh gate, `later=1` adds a later discussion comment for the in-topic refresh gate, `mismatch=1` adds a synthesis whose THROUGH exceeds the prior comments, `live=1` puts the shared topic in all_issues with a stable revision timestamp and `bump=1` advances it and broadcasts `board_changed`, `slow=<id>&delay=<ms>` delays one detail read, `fail=<id>` makes one detail read answer 500, and the other modes cover empty, duplicate/ambiguous and unavailable states
 *   GET /api/workspaces + POST /api/workspaces/reload|undo  declarative workspace config fixture: two built-ins (execution, strategy); POST /__fixture/workspaces?action=<reset|configure|reorder|move|invalid|fix> adds five synthetic custom workspaces (seven total, with shortcuts and groups), reorders groups/panels, moves a panel between groups, simulates an invalid save with a placeholder banner, or fixes it; undo/reload honour expected_revision and answer 409 when stale
 *   POST /__fixture/kind-guard[&off=1]  make /api/deliver and /api/focus-session answer 403 with a strategy-target refusal message, so the execution kind-guard UX can be gated (off through /__fixture/reset or ?off=1)
 *   POST /__fixture/session-event  broadcast one `session_event` SSE (source, target_name, label, session_id, kind, summary, at, turn_id) to every /api/events subscriber, for the two-window notification dedupe gate
 */
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureBundle } from '../ensure-bundle.mjs'
import { accountFixture, activeGroups } from './agyAccountFixture.mjs'
import { RAW_FENCE_MESSAGE, RAW_FENCE_USER } from './widgetFixtures.mjs'
import {
  ARTIFACT_ANNOTATE_FIXTURE_PATH,
  ARTIFACT_ANNOTATE_PNG,
  ARTIFACT_DIAGRAM_FIXTURE_PATHS,
  ARTIFACT_FIXTURE_PATH,
  ARTIFACT_FIXTURE_PNG,
  ARTIFACT_FIXTURE_TEXT_PATHS,
  ARTIFACT_SERIES_FIXTURES,
  ARTIFACT_VIDEO_FIXTURE_PATH,
  ARTIFACT_VIDEO_SECOND_FIXTURE_PATH,
  ARTIFACT_VIDEO_WEBM,
} from './artifactFixture.mjs'
import {
  REVIEW_ARTIFACT_BODY,
  REVIEW_ARTIFACT_PATH,
  REVIEW_PR,
  REVIEW_PR_ARTIFACT_BODY,
  REVIEW_PR_ARTIFACT_PATH,
  REVIEW_VERDICT_FIXTURES,
  reviewPayload,
  reviewPrStatus,
} from './reviewFixture.mjs'

/** The synthetic stored review files, by the path an agent publishes them from. */
const REVIEW_ARTIFACT_SOURCES = {
  [REVIEW_ARTIFACT_PATH]: { body: REVIEW_ARTIFACT_BODY },
  [REVIEW_PR_ARTIFACT_PATH]: { body: REVIEW_PR_ARTIFACT_BODY },
}

/**
 * The PR a stored review file is about, `{repo, number}`, or null. Mirrors the real
 * store: the ref is read from the file's own validated bytes and recorded on its file
 * record, never taken from the request, and only these two fields (a PR link carries
 * no head).
 */
function reviewFilePr(body) {
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(body).toString('utf8'))
  } catch {
    return null
  }
  const pr = parsed?.pr
  const repo = typeof pr?.repo === 'string' ? pr.repo : ''
  const number = typeof pr?.number === 'number' && Number.isInteger(pr.number) && pr.number > 0 ? pr.number : 0
  return /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repo) && number > 0 ? { repo, number } : null
}

const PORT = Number(process.env.FIXTURE_PORT || 8799)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIST = process.env.WEB_DIST || path.resolve(HERE, '../../amaryl/web_dist')
if (!process.env.WEB_DIST) ensureBundle({ dist: DIST }) // the bundle is generated, not committed

/** Made-up repos, in configured order. Each has one OpenCode lead and one native agy buddy. */
export const REPOS = ['lumen-park', 'quill-ferry', 'orchid-bay', 'sable-ridge']

/** Minutes before "now" for a worker's last update; also stands in for its runtime. */
const agoMin = (m) => new Date(Date.now() - m * 60_000).toISOString()

/**
 * Made-up workers per repo, shaped like the payload the backend serves:
 * running ones with host + updated_at, one that needs you, two finished.
 * Timestamps are computed per request so a long-lived fixture server (one
 * process per CI shard) never ages a healthy worker into `stalled`.
 */
export function workerFixtures() {
  return {
    'lumen-park': [
      { session_id: 'w_lp_1', bead: 'fx-201', title: 'worker fx-201', active: true, session_url: '/session/w_lp_1', updated_at: agoMin(47), worker_host: 'lab-1', worker_backend: 'opencode', provider_wait: true },
      { session_id: 'w_lp_2', bead: 'fx-202', title: 'worker fx-202', active: false, session_url: '/session/w_lp_2', updated_at: agoMin(310), worker_state: 'exited' },
    ],
    'quill-ferry': [
      { session_id: 'w_qf_1', bead: 'fx-211', title: 'worker fx-211', active: true, session_url: '/session/w_qf_1', updated_at: agoMin(12), worker_host: 'lab-1', worker_backend: 'opencode', running_tests: true },
      { session_id: 'w_qf_2', bead: 'fx-212', title: 'worker fx-212', active: true, session_url: '/session/w_qf_2', updated_at: agoMin(133), worker_host: 'lab-2', worker_backend: 'opencode', investigating: true },
      { session_id: 'w_qf_3', bead: 'fx-213', title: 'worker fx-213', active: true, needs_attention: 'permission', waiting_on: 'ci', session_url: '/session/w_qf_3', updated_at: agoMin(5), worker_host: 'lab-2', worker_backend: 'opencode' },
    ],
    'orchid-bay': [
      { session_id: 'w_ob_1', bead: 'fx-221', title: 'worker fx-221', active: true, session_url: '/session/w_ob_1', updated_at: agoMin(26), last_progress_at: agoMin(1), worker_host: 'lab-3', worker_backend: 'opencode' },
      { session_id: 'w_ob_2', bead: 'fx-222', title: 'worker fx-222', active: false, session_url: '/session/w_ob_2', updated_at: agoMin(1900), worker_state: 'failed' },
    ],
    'sable-ridge': [
      { session_id: 'w_sr_1', bead: 'fx-231', title: 'worker fx-231', active: true, needs_attention: 'question', session_url: '/session/w_sr_1', updated_at: agoMin(9), worker_host: 'lab-3', worker_backend: 'opencode' },
    ],
  }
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
  'fx-241': 'Approve fixture rollout',
  'fx-242': 'Unblock fixture migration',
  'fx-243': 'Ship fixture health probe',
  'fx-244': 'Merge fixture retry path',
}

const now = () => new Date().toISOString()

/** Canonical work lanes for the Issues view: lane keys stay canonical, leads carry any display_name. */
const fixtureLanes = [
  {
    lane: 'lumen-park',
    in_flight: [{ why: 'fixture', at: agoMin(20), issue: { id: 'fx-201', title: ISSUE_TITLES['fx-201'], status: 'in_progress', priority: 2 } }],
    stuck: [
      { why: 'waiting on you', at: null, issue: { id: 'fx-241', title: ISSUE_TITLES['fx-241'], status: 'blocked', priority: 1, needs_founder: true } },
    ],
    shipped: [],
  },
  {
    lane: 'quill-ferry',
    in_flight: [{ why: 'fixture', at: agoMin(30), issue: { id: 'fx-211', title: ISSUE_TITLES['fx-211'], status: 'in_progress', priority: 1 } }],
    stuck: [
      { why: 'blocked on dependency', at: agoMin(25), issue: { id: 'fx-242', title: ISSUE_TITLES['fx-242'], status: 'blocked', priority: 2 } },
      { why: 'ci failing', at: agoMin(15), issue: { id: 'fx-244', title: ISSUE_TITLES['fx-244'], status: 'review', priority: 2, pr_number: 43, pr_url: 'https://example.com/fixtures/pr/43' } },
    ],
    shipped: [],
  },
  {
    lane: 'orchid-bay',
    in_flight: [{ why: 'fixture', at: agoMin(40), issue: { id: 'fx-212', title: ISSUE_TITLES['fx-212'], status: 'in_progress', priority: 1 } }],
    stuck: [],
    shipped: [
      { why: 'merged', at: agoMin(60), issue: { id: 'fx-243', title: ISSUE_TITLES['fx-243'], status: 'closed', priority: 1 } },
    ],
  },
]

/**
 * Fleet -> Shipping Speed: the same synthetic schema_version-1 snapshot the packaged `--demo`
 * mode serves (amaryl/fixtures/demo_shipping_speed.json), so the e2e, the smoke and the pytest
 * all exercise one fixture. `window` selects the rollup; the three windows are all in the file.
 */
const speedSnapshot = JSON.parse(readFileSync(path.resolve(HERE, '../../amaryl/fixtures/demo_shipping_speed.json'), 'utf8'))
const SPEED_WINDOWS = new Set(['24h', '72h', '7d'])

function shippingSpeed(url) {
  const window = url.searchParams.get('window') || '24h'
  if (!SPEED_WINDOWS.has(window)) return { status: 400, body: { detail: 'window must be one of 24h, 72h, 7d' } }
  return { status: 200, body: { available: true, reason: null, window, snapshot: speedSnapshot, window_rollup: speedSnapshot.windows[window] } }
}

/**
 * Worker mix for the simplified-rail gate, set through `/__fixture/workers?mix=<name>`:
 *   default  as declared above (five running: three healthy, one permission, one question; two finished)
 *   healthy  the same five running, none needing attention
 *   recent   the same five running, plus seven finished (gates the Recent cap)
 *   stalled  the same five running, plus one stalled worker that needs no input
 *   empty    no worker at all (gates the rail's empty state)
 *   pool     nine active workers (three on the reachable synthetic pool-a) and no exceptions
 */
let workerMix = 'default'
/** '' = no configured pool hosts in /api/review-targets; 'split' = pool-a reachable, pool-b unreachable. */
let poolHostsMode = ''
/** Served as `opencode: 'down'` (the real backend's watchdog verdict) until the next mix pick. */
let opencodeDown = false
/** Synthetic first user message in every OpenCode session's live SSE snapshot (tests can vary it). */
let opencodeSnapshotText = 'Fixture lead conversation. '
/**
 * Session media fixtures (the Session Media gallery gate). 'off' leaves `ses_sable_ridge` on the
 * plain lead tail; 'paged' gives that session a reply with a Mermaid diagram and an inline image
 * plus a two-page asset index (24 + 6 rows, one cursor) whose bytes the content route serves;
 * '404' / '503' answer the index route the way Amaryl's proxy does when the OpenCode server has
 * no asset index (an `available: false` page carrying the upstream status).
 */
let sessionMediaMode = 'off'
/** When 'image', the index carries only its image rows: a session that produced no video or documents. */
let sessionMediaKinds = 'all'
const SESSION_MEDIA_SESSION = 'ses_sable_ridge'
/** A 4x4 opaque teal PNG, generated here (no binary fixture on disk). */
const MEDIA_TILE_PNG = (() => {
  const zlib = { deflateSync }
  const w = 48
  const h = 36
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 3 + 1)] = 0
    for (let x = 0; x < w; x += 1) {
      const o = y * (w * 3 + 1) + 1 + x * 3
      raw[o] = 30 + Math.round((x / w) * 120)
      raw[o + 1] = 120 + Math.round((y / h) * 100)
      raw[o + 2] = 170
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc32 = (buf) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
})()
const MEDIA_INLINE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" rx="10" fill="#f4e3c1"/><circle cx="40" cy="40" r="22" fill="#2b6777"/><rect x="72" y="24" width="36" height="32" rx="6" fill="#c05746"/></svg>'
/**
 * The session-media reply: the lead's tail once the fixture is switched on, given by both the
 * SSE snapshot frame (what the pane paints from) and the messages page (its reload path).
 */
function sessionMediaReply(id) {
  return [
    { id: `${id}-m0`, role: 'user', text: 'Sketch the checkout flow and show me the hero shot. ' },
    {
      id: `${id}-m1`,
      role: 'assistant',
      text: [
        'Here is the checkout flow.',
        '',
        '```mermaid',
        'flowchart LR',
        '  Cart --> Checkout --> Paid',
        '```',
        '',
        'And the hero shot it produced:',
        '',
        `![Hero shot](${sessionMediaContentUrl('blob_plot_01')})`,
      ].join('\n'),
    },
  ]
}
/** The session-media tail with its message times (`at` for the SSE frame, `created_at` for the page), or null. */
function sessionMediaTail(id, timeKey) {
  if (sessionMediaMode === 'off' || id !== SESSION_MEDIA_SESSION) return null
  return sessionMediaReply(id).map((m, i) => ({ ...m, [timeKey]: i === 0 ? agoMin(120) : agoMin(60) }))
}
/** The synthetic index rows: 30 images, then 2 documents and 1 video (so a filter has something to hide). */
function sessionMediaAssets() {
  const out = []
  for (let i = 0; i < 30; i += 1) {
    out.push({
      id: `media_img_${String(i + 1).padStart(2, '0')}`,
      type: 'image',
      source: i % 3 === 0 ? 'user' : 'tool',
      mime: 'image/png',
      name: `plot-${String(i + 1).padStart(2, '0')}.png`,
      blobID: `blob_plot_${String(i + 1).padStart(2, '0')}`,
      messageID: `${SESSION_MEDIA_SESSION}-m1`,
      time: { created: Date.now() - (30 - i) * 60_000 },
      bytes: 2048 + i * 97,
      size: { width: i % 2 ? 480 : 1200, height: i % 2 ? 320 : 675 },
    })
  }
  out.push(
    {
      id: 'media_doc_01',
      type: 'document',
      source: 'generated',
      mime: 'application/pdf',
      name: 'checkout-flow-spec.pdf',
      blobID: 'blob_doc_01',
      messageID: `${SESSION_MEDIA_SESSION}-m1`,
      time: { created: Date.now() - 90_000 },
      bytes: 182_000,
    },
    {
      id: 'media_doc_02',
      type: 'document',
      source: 'written',
      mime: null,
      name: 'notes/named-only.md',
      blobID: null,
      messageID: null,
      time: null,
      bytes: null,
    },
    {
      id: 'media_vid_01',
      type: 'video',
      source: 'generated',
      mime: 'video/mp4',
      name: 'checkout-walkthrough.mp4',
      blobID: 'blob_vid_01',
      messageID: `${SESSION_MEDIA_SESSION}-m1`,
      time: { created: Date.now() - 120_000 },
      bytes: 4_200_000,
      size: { width: 1920, height: 1080 },
      durationMs: 65000,
    },
  )
  return out
}
/** Every asset-bytes request the content route has served, for the lazy-paging gate. */
const mediaContentHits = []
/** The proxied blob route the gallery and the inline image load their bytes from. */
const sessionMediaContentUrl = (blob) => `/api/opencode/sessions/${SESSION_MEDIA_SESSION}/assets/${blob}/content`

function workersFor(repo, fixtures = workerFixtures()) {
  const base = fixtures[repo] ?? []
  if (workerMix === 'empty') return []
  if (workerMix === 'healthy') return base.map((w) => ({ ...w, needs_attention: '' }))
  if (workerMix === 'pool') {
    const healthy = base.map((w) => ({ ...w, needs_attention: '' }))
    if (repo !== 'lumen-park') return healthy
    return healthy.concat(
      Array.from({ length: 3 }, (_, i) => ({
        session_id: `w_pool_${i}`,
        bead: `fx-5${i}1`,
        title: `worker fx-5${i}1`,
        active: true,
        session_url: `/session/w_pool_${i}`,
        updated_at: agoMin(60 + i * 5),
        worker_host: 'pool-a',
        worker_backend: 'colab',
        remote: true,
        repo: 'lumen-park',
      })),
    )
  }
  if (workerMix === 'recent' && repo === 'orchid-bay') {
    return base.concat(
      Array.from({ length: 7 }, (_, i) => ({
        session_id: `w_rc_${i}`,
        bead: `fx-3${i}1`,
        title: `worker fx-3${i}1`,
        active: false,
        session_url: `/session/w_rc_${i}`,
        updated_at: agoMin(400 + i * 30),
        worker_state: i % 2 ? 'exited' : 'done',
      })),
    )
  }
  if (workerMix === 'stalled' && repo === 'orchid-bay') {
    return base.concat([{ session_id: 'w_st_1', bead: 'fx-401', title: 'worker fx-401', active: true, session_url: '/session/w_st_1', updated_at: agoMin(240), worker_state: 'stalled', worker_host: 'lab-3' }])
  }
  return base
}

/** Targets marked needs-you through the control endpoint (cleared by /__fixture/needs-you with no target). */
const needsYou = new Set()

/**
 * "Need more information" replies (Needs Decision v1.1), keyed by Bead id, in the shape the real
 * server returns from `/api/detail`: `POST /api/question` appends one `FENG_QUESTION` comment
 * to the gate and to the Bead it blocks, and bumps the gate's `comment_count`/`revision`
 * (`updated_at#<count>`) without ever resolving it. Cleared by `/__fixture/reset`.
 */
const commentsById = new Map()

/**
 * Synthetic triage writes for the Needs Decision v1.2 gates: Defer/Park,
 * Not needed labels, and the demo-bypass challenge that signs them. Recorded in
 * memory so a test can prove nothing was written during the 5s undo window and
 * exactly one write landed after it. Cleared by `/__fixture/reset`; read back
 * through `GET /__fixture/triage`.
 */
const triageWrites = { defer: [], park: [], not_needed: [], challenges: [] }

/** The fixture pull request's link, from the `{repo, number}` the review fixtures name it by. */
const PR_URL = `https://github.com/${REVIEW_PR.repo}/pull/${REVIEW_PR.number}`

/**
 * The shipped Bead's own thread: its delivery comment names the pull request, as a real
 * shipped Bead's does. The issue detail extracts the PR link from it, which is where the
 * Open review e2e matches a PR link to the stored review of that PR.
 */
function shippedPrComments(id) {
  if (id !== 'fx-shipped-1') return []
  return [{ id: 'c-fx-shipped-1-pr', author: 'fixture-lead', author_label: 'Fixture lead', created_at: agoMin(14), text: `Merged in ${PR_URL}` }]
}

/** Whether the bound (Group C) gates are in the Needs Decision list; on through `/__fixture/bound-gates`. */
let boundGatesOn = false

/**
 * Whether the Hold gate is in the Needs Decision list; on through `/__fixture/hold-gate`.
 * Its three listed options state an intent: one resumes the work, one defers it and one
 * stops it, and the DEFERRED one is the recommendation. That is the case the Hold style
 * exists for: a recommended option that pauses work must never read as an approval.
 */
let holdGateOn = false

/**
 * The Hold gate's in-memory answer, set by `POST /__fixture/hold-answer` with the body the
 * card wrote: it moves the row to WAITING the way the real poller's optimistic mark does,
 * so the answered card (and the outcome strip on it) stays reachable by its deep link.
 * Cleared by `/__fixture/reset`.
 */
let holdGateAnswer = null

/** Which guided review fixture `/api/review` serves: `valid`, `invalid`, `notFound`, or a verdict fixture. */
let reviewFixture = 'valid'

/**
 * Whether the OpenCode lead `orchid-bay` serves its long multi-prompt transcript (five user
 * turns, each followed by an assistant reply with a quotable passage), on through
 * `/__fixture/transcript` and off through `/__fixture/reset`. Every other OpenCode session
 * keeps the two-message tail, so the specs that count messages there are untouched.
 */
let longTranscriptOn = false

/** The long OpenCode transcript: enough user turns to hop between, and distinct quotable passages. */
function longOpenCodeMessages(id) {
  const passages = [
    'Read paths stay on the primary until the replica catches up.',
    'The index build is reversible: drop it and the old plan returns.',
    'Queue depth is the signal to watch, not CPU.',
    'Cut over during the lowest-traffic window and keep the old config for a day.',
    'The final check is a row count on both sides before anything is switched off.',
  ]
  // Each reply carries a few filler lines so the five turns overflow a 1440px-tall feed:
  // prompt navigation only has work to do once the transcript scrolls.
  const filler = (i) =>
    Array.from({ length: 6 }, (_, k) => `Detail ${k + 1} of reply ${i + 1}: nothing changes for the reader until the step is done.`).join('\n\n')
  const messages = []
  for (let i = 0; i < passages.length; i += 1) {
    messages.push({ id: `${id}-u${i}`, role: 'user', text: `Prompt number ${i + 1}: what is the next step?`, created_at: agoMin(300 - i * 30) })
    messages.push({
      id: `${id}-a${i}`,
      role: 'assistant',
      text: `Reply ${i + 1}. ${passages[i]}\n\n${filler(i)}`,
      created_at: agoMin(295 - i * 30),
    })
  }
  return messages
}

/**
 * Every gate row the fixture knows, in the list's flat order: the base gates, then the bound
 * ones while they are switched on. One list, so the queue, the detail lookup and the question
 * writer can never disagree about which gates exist.
 */
const allGates = () => [
  ...queueGates,
  ...(boundGatesOn ? boundGates : []),
  ...(holdGateOn ? [answeredHoldGate()] : []),
  ...(uxFixture.awayGate ? [awayGate] : []),
]

/** The blocked Bead a gate's question mirrors onto, or none. */
const blockedIdOf = (id) => {
  const gate = allGates().find((i) => i.id === id)
  return gate?.blocked_work?.[0]?.id || ''
}

/** The live gate row: the static fixture plus whatever comments were posted since. */
function gateWithComments(id) {
  const gate = allGates().find((i) => i.id === id)
  if (!gate) return undefined
  const count = commentsById.get(id)?.length || 0
  return count === 0 ? gate : { ...gate, comment_count: count, revision: `${gate.updated_at}#${count}` }
}

/** Open `/api/events` streams, so a write can push `queue_changed` the way the real server does. */
const sseClients = new Set()

/** The queue as served right now: static fixture rows plus their posted comments. */
const liveQueue = () => ({
  ...queue,
  items: allGates().map((g) => withLeadDisplayQueue(gateWithComments(g.id))),
  counts: { needs_you: allGates().filter((g) => g.needs_you).length },
  alerts: [...queueAlerts, ...(uxFixture.degradedAlert ? [uxDegradedAlert] : [])],
})

function broadcastQueue() {
  const payload = `event: queue_changed\ndata: ${JSON.stringify(liveQueue())}\n\n`
  for (const res of sseClients) res.write(payload)
}

/** Push one `session_event` to every open /api/events stream (two-window notification gate). */
function broadcastSessionEvent(event) {
  const payload = `event: session_event\ndata: ${JSON.stringify(event)}\n\n`
  for (const res of sseClients) res.write(payload)
}

function targets() {
  const out = []
  const workerFixturesByRepo = workerFixtures()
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
      ...(workerFixturesByRepo[repo] ? { workers: workersFor(repo, workerFixturesByRepo) } : {}),
    })
    out.push({
      target_name: `${repo}:agy`,
      window_label: repo,
      block_id: `acp-${repo}`,
      app: 'antigravity',
      state: 'idle',
      // The Rex terminal fixture's pane is the live terminal itself: no ACP conversation route.
      ...(rexTerminal.on && `${repo}:agy` === rexTerminal.target ? { delivery_mode: 'rex-send-idle' } : { delivery_mode: 'agy-acp' }),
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

/** Read a JSON request body (small fixture payloads only). */
const readJson = (req) =>
  new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })

/** Strict browser headers the real /api/artifacts routes attach to every response. */
const ARTIFACT_SECURITY_HEADERS = {
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
}

/**
 * Synthetic Visual Artifacts Slice A store: mirrors the real backend's immutable
 * manifest + copied file contract. Only the configured `.amaryl-artifacts`
 * synthetic path resolves; nothing else is read.
 */
const artifactsById = new Map()
/** Paused-frame PNGs stored beside an artifact: artifactId -> Map(frameFile -> Buffer). */
const artifactFramesById = new Map()
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')

const artifactJson = (res, body, status = 200) => {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'private, no-store',
    ...ARTIFACT_SECURITY_HEADERS,
  })
  res.end(JSON.stringify(body))
}

function readSyntheticArtifactSource(rawPath) {
  const text = String(rawPath || '').replace(/\\/g, '/')
  if (!text || text.startsWith('/') || text.includes('..') || !text.includes('/.amaryl-artifacts/')) return null
  if (text === ARTIFACT_FIXTURE_PATH) {
    return {
      name: path.posix.basename(text),
      body: ARTIFACT_FIXTURE_PNG,
      kind: 'png',
      mime: 'image/png',
    }
  }
  if (text === ARTIFACT_ANNOTATE_FIXTURE_PATH) {
    return {
      name: path.posix.basename(text),
      body: ARTIFACT_ANNOTATE_PNG,
      kind: 'png',
      mime: 'image/png',
    }
  }
  if (text === ARTIFACT_VIDEO_FIXTURE_PATH || text === ARTIFACT_VIDEO_SECOND_FIXTURE_PATH) {
    return {
      name: path.posix.basename(text),
      body: ARTIFACT_VIDEO_WEBM,
      kind: 'webm',
      mime: 'video/webm',
    }
  }
  // The gallery's text fixtures (an HTML prototype, a Markdown spec), by configured path.
  for (const fixture of Object.values(ARTIFACT_FIXTURE_TEXT_PATHS)) {
    if (text === fixture.path) return { name: path.posix.basename(text), body: fixture.body, kind: fixture.kind, mime: fixture.mime }
  }
  // Editable `.diagram.json` fixtures (valid, hostile and oversized), by configured path.
  for (const fixture of Object.values(ARTIFACT_DIAGRAM_FIXTURE_PATHS)) {
    if (text === fixture.path) return { name: path.posix.basename(text), body: fixture.body, kind: fixture.kind, mime: fixture.mime }
  }
  // The artifact series revisions (HTML prototype + Markdown notes), by configured path.
  for (const version of ARTIFACT_SERIES_FIXTURES) {
    for (const fixture of version.files) {
      if (text === fixture.path) return { name: path.posix.basename(text), body: fixture.body, kind: fixture.kind, mime: fixture.mime }
    }
  }
  // The synthetic `*.review.json` artifacts the review e2es publish.
  const review = REVIEW_ARTIFACT_SOURCES[text]
  if (review) return { name: path.posix.basename(text), body: review.body, kind: 'reviewjson', mime: 'application/json' }
  return null
}

/**
 * Seed the artifact gallery for the e2e specs, in place (no HTTP): three artifacts across
 * one synthetic repo, ingested exactly as an agent would. `createdAt` is fixed and distinct
 * per artifact so "newest first" is deterministic rather than tied on one wall-clock second.
 */
function seedGalleryFixtures() {
  // Two synthetic repos, so the gallery's per-repo filter has something to filter: the
  // screen and spec in one, the prototype in the other.
  const seeds = [
    {
      at: '2026-06-01T12:00:00Z',
      body: { repo: 'harbor-lane', title: 'Checkout flow prototype', ownerTarget: 'harbor-lane:oc', ownerHarness: 'opencode', files: ['worktrees/harbor-lane/.amaryl-artifacts/checkout-flow.html'] },
    },
    {
      at: '2026-06-02T09:30:00Z',
      body: { repo: 'lumen-park', title: 'Order confirmation screen', ownerTarget: 'lumen-park:oc', ownerHarness: 'opencode', files: [ARTIFACT_FIXTURE_PATH] },
    },
    {
      at: '2026-06-03T18:00:00Z',
      body: { repo: 'lumen-park', title: 'Pricing spec', ownerTarget: 'lumen-park:oc', ownerHarness: 'opencode', files: ['worktrees/lumen-park/.amaryl-artifacts/pricing-spec.md'] },
    },
  ]
  for (const seed of seeds) {
    const out = ingestFixtureArtifact(seed.body)
    if (out.status !== 200) continue
    const manifest = { ...out.body, createdAt: seed.at }
    artifactsById.set(manifest.id, { manifest, files: artifactsById.get(manifest.id).files })
  }
}

/**
 * Seed three revisions of one artifact series into the existing gallery fixtures, in
 * place (no HTTP). Each revision is its own immutable manifest, exactly as an agent
 * ingesting the next version produces: the server lists all of them, and only the
 * gallery collapses them into one row. The gallery's own reset stays untouched.
 */
function seedSeriesFixtures() {
  for (const version of ARTIFACT_SERIES_FIXTURES) {
    const out = ingestFixtureArtifact({
      repo: 'lumen-park',
      title: version.title,
      ownerTarget: 'lumen-park:oc',
      ownerHarness: 'opencode',
      files: version.files.map((fixture) => fixture.path),
    })
    if (out.status !== 200) continue
    const manifest = { ...out.body, createdAt: version.createdAt }
    artifactsById.set(manifest.id, { manifest, files: artifactsById.get(manifest.id).files })
  }
}

function ingestFixtureArtifact(body) {
  const repo = String(body?.repo || '').trim()
  if (!/^[a-z0-9][a-z0-9-]*$/.test(repo)) return { status: 400, body: { detail: 'Invalid repository slug' } }
  const rawFiles = Array.isArray(body?.files) ? body.files : typeof body?.files === 'string' ? [body.files] : []
  if (!rawFiles.length) return { status: 400, body: { detail: 'At least one artifact file is required' } }
  const sources = []
  for (const entry of rawFiles) {
    const rawPath = typeof entry === 'string' ? entry : entry?.path
    const source = readSyntheticArtifactSource(rawPath)
    if (!source) return { status: 403, body: { detail: 'Path is outside configured artifact roots' } }
    sources.push(source)
  }
  const fileRecords = sources.map((source) => ({
    name: source.name,
    path: `files/${sha256Hex(source.body)}`,
    kind: source.kind,
    mime: source.mime,
    bytes: source.body.length,
    sha256: sha256Hex(source.body),
  }))
  // A review's PR, on the file record of the listing, as the real store records it. Not part of
  // the id seed below: the id is the id of the artifact's content alone.
  const filePrs = sources.map((source) => (source.kind === 'reviewjson' ? reviewFilePr(source.body) : null))
  const title = String(body?.title || sources[0].name).trim()
  const ownerTarget = String(body?.ownerTarget || body?.owner_target || '').trim()
  const ownerHarness = String(body?.ownerHarness || body?.owner_harness || '').trim()
  const status = String(body?.status || 'ready').trim()
  const widgets = Array.isArray(body?.widgets) ? body.widgets : []
  const seed = JSON.stringify({ repo, title, ownerTarget, ownerHarness, status, files: fileRecords, widgets })
  const id = sha256Hex(Buffer.from(seed))
  const existing = artifactsById.get(id)
  if (existing) return { status: 200, body: existing.manifest }
  const createdAt = now().replace(/\.\d{3}Z$/, 'Z')
  const withPr = fileRecords.map((record, i) => (filePrs[i] ? { ...record, pr: filePrs[i] } : record))
  const manifest = { id, repo, ownerTarget, ownerHarness, title, createdAt, status, files: withPr, widgets }
  artifactsById.set(id, { manifest, files: new Map(fileRecords.map((record, i) => [record.name, sources[i].body])) })
  return { status: 200, body: manifest }
}

/** Parse one `bytes=` Range header against a body of `total` bytes. */
function parseFixtureRange(header, total) {
  if (header === undefined || header === null || !String(header).trim()) return { span: null }
  const raw = String(header).trim()
  const m = /^bytes=(\d*)-(\d*)$/.exec(raw)
  if (!m || total <= 0 || (m[1] === '' && m[2] === '')) return { invalid: true }
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true }
    return { span: [Math.max(0, total - suffix), total - 1] }
  }
  const start = Number(m[1])
  const end = m[2] === '' ? total - 1 : Number(m[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= total || end < start) return { invalid: true }
  return { span: [start, Math.min(end, total - 1)] }
}

function serveArtifactFile(req, res, artifactId, fileName) {
  const stored = artifactsById.get(artifactId)
  if (!stored) return artifactJson(res, { detail: 'Artifact not found' }, 404)
  const record = stored.manifest.files.find((file) => file.name === fileName || file.sha256 === fileName)
  const body = record ? stored.files.get(record.name) : null
  if (!record || !body) return artifactJson(res, { detail: 'Artifact file not found' }, 404)
  const safeName = record.name.replace(/"/g, "'")
  const baseHeaders = {
    'content-type': record.mime,
    'content-disposition': `inline; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(record.name)}`,
    'content-security-policy': "sandbox; default-src 'none'",
    'cache-control': 'private, no-store',
    'accept-ranges': 'bytes',
    ...ARTIFACT_SECURITY_HEADERS,
  }
  const parsed = parseFixtureRange(req.headers.range, body.length)
  if (parsed.invalid) {
    res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${body.length}`, 'content-length': '0' })
    res.end()
    return
  }
  if (parsed.span) {
    const [start, end] = parsed.span
    const chunk = body.subarray(start, end + 1)
    res.writeHead(206, {
      ...baseHeaders,
      'content-range': `bytes ${start}-${end}/${body.length}`,
      'content-length': String(chunk.length),
    })
    res.end(chunk)
    return
  }
  res.writeHead(200, { ...baseHeaders, 'content-length': String(body.length) })
  res.end(body)
}

/** Read a raw request body, stopping with `tooLarge` once it exceeds `cap` bytes. */
const readRawBody = (req, cap) =>
  new Promise((resolve) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      if (tooLarge) return
      size += chunk.length
      if (size > cap) {
        tooLarge = true
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve({ body: Buffer.concat(chunks), tooLarge }))
    req.on('error', () => resolve({ body: Buffer.concat(chunks), tooLarge }))
  })

/** Store a paused-frame PNG beside one artifact, content-addressed by sha256. */
async function handleArtifactFrameUpload(req, res, artifactId) {
  if (!artifactsById.has(artifactId)) return artifactJson(res, { detail: 'Artifact not found' }, 404)
  const mediaType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
  if (mediaType !== 'image/png') return artifactJson(res, { detail: 'Frame uploads must be image/png' }, 415)
  const cap = 2 * 1024 * 1024
  const { body, tooLarge } = await readRawBody(req, cap)
  if (tooLarge) return artifactJson(res, { detail: 'Frame exceeds the 2 MB cap' }, 413)
  if (!body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return artifactJson(res, { detail: 'Frame is not a PNG image' }, 415)
  }
  const sha256 = sha256Hex(body)
  const frameFile = `${sha256}.png`
  let frames = artifactFramesById.get(artifactId)
  if (!frames) {
    frames = new Map()
    artifactFramesById.set(artifactId, frames)
  }
  if (!frames.has(frameFile)) frames.set(frameFile, Buffer.from(body))
  return artifactJson(res, { frameFile, sha256, bytes: body.length })
}

// --- Streaming agy fixtures ----------------------------------------------------

const SEED_TEXT = 'Here is the plan for this step. '
const streams = new Map() // target -> { messages, chunks, clients:Set<res> }

/**
 * Synthetic Session Insights fixtures, off until `/__fixture/session-insights` switches them on
 * and cleared by `/__fixture/reset`:
 *   xray      upstream OpenCode context stats + an agy usage/message fallback
 *   thinking  thinking display titles/updates on the last assistant turn
 *   quota     an ACP -32003 / provider.quota error on the lumen-park agy session
 * Only the synthetic lumen-park lead/buddy is decorated, so every other spec keeps its fixture.
 */
const sessionInsights = { xray: false, thinking: false, quota: false, widgets: false }
const INSIGHT_TARGET_AGY = 'lumen-park:agy'
const INSIGHT_SESSION_OC = 'ses_lumen_park'
const INSIGHT_THINKING_TITLE = 'Tracing the fixture session route'
const INSIGHT_THINKING_UPDATE = 'Reading the fixture snapshot'
const INSIGHT_THINKING_UPDATES = ['Mapping the fixture route', 'Reading the fixture snapshot']
const INSIGHT_THOUGHTS = 'Step one: inspect the fixture ledger.\nStep two: confirm the fixture route.'

function withThinking(messages) {
  let decorated = false
  const out = messages.map((m) => ({ ...m }))
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i].role === 'assistant') {
      out[i] = {
        ...out[i],
        thoughts: INSIGHT_THOUGHTS,
        thinking_title: INSIGHT_THINKING_TITLE,
        thinking_update: INSIGHT_THINKING_UPDATE,
        thinking_updates: [...INSIGHT_THINKING_UPDATES],
      }
      decorated = true
      break
    }
  }
  if (!decorated) {
    out.push({
      id: 'insight-assistant',
      role: 'assistant',
      text: '',
      at: now(),
      thoughts: INSIGHT_THOUGHTS,
      thinking_title: INSIGHT_THINKING_TITLE,
      thinking_update: INSIGHT_THINKING_UPDATE,
      thinking_updates: [...INSIGHT_THINKING_UPDATES],
    })
  }
  return out
}

function agyInsightMessages(messages) {
  const out = messages.map((m) => ({ ...m }))
  let assistantTurn = 0
  for (const m of out) {
    if (m.role !== 'assistant') continue
    assistantTurn += 1
    m.tokens = {
      used: 26000 + assistantTurn * 4200,
      input: 22000 + assistantTurn * 3000,
      output: 1200 + assistantTurn * 100,
      reasoning: 500,
      cache: { read: assistantTurn >= 8 ? 2000 : 1000 + assistantTurn * 1800, write: 1200 },
    }
    if (assistantTurn === 2) {
      m.tools = [{
        id: 'fx-insight-tool',
        title: 'Read fixture routes',
        kind: 'read',
        status: 'completed',
        input: 'routes',
        output: 'fixture route map',
        summary: 'Fixture route map',
        diffs: [],
      }]
    }
    if (assistantTurn === 4) m.images = [{ mimeType: 'image/png' }]
  }
  out.unshift({ id: 'fx-insight-system', role: 'system', text: 'Synthetic fixture system instructions.', at: now() })
  out.push({ id: 'fx-insight-compaction', role: 'system', source: 'compaction', text: 'Context compacted', at: now() })
  return out
}

/**
 * Append the raw-fence widget turn (widgetFixtures.mjs) to a transcript: an assistant
 * reply whose text still carries its `amaryl-widget` fences, with the validated ones in
 * `widgets[]` and the rejected one only in `widget_rejections[]`, exactly as the server
 * attaches them. The id is prefixed per session so two fixtures never share a message id.
 */
function withRawWidgetFences(messages, prefix) {
  const out = messages.map((m) => ({ ...m }))
  out.push({ ...RAW_FENCE_USER, id: `${prefix}-${RAW_FENCE_USER.id}`, at: agoMin(12) })
  out.push({ ...RAW_FENCE_MESSAGE, id: `${prefix}-${RAW_FENCE_MESSAGE.id}`, at: agoMin(10) })
  return out
}

function decorateAgySnapshot(snap) {
  if (!sessionInsights.xray && !sessionInsights.thinking && !sessionInsights.quota && !sessionInsights.widgets) return snap
  if (snap.target_name !== INSIGHT_TARGET_AGY) return snap
  const out = { ...snap }
  let messages = snap.messages
  if (sessionInsights.widgets) messages = withRawWidgetFences(messages, 'agy')
  if (sessionInsights.xray) {
    out.usage = { used: 82000, size: 128000 }
    messages = agyInsightMessages(messages)
  }
  if (sessionInsights.thinking) {
    out.state = 'working'
    messages = withThinking(messages)
  }
  if (sessionInsights.quota) {
    out.state = 'error'
    out.error = 'ACP RPC error -32003: provider.quota exhausted'
    out.quota_exhausted = true
  }
  if (messages !== snap.messages) {
    out.messages = messages
    out.total_messages = messages.length
  }
  return out
}

function decorateOpenCodeSnapshot(snap) {
  if (!sessionInsights.xray && !sessionInsights.thinking && !sessionInsights.quota && !sessionInsights.widgets) return snap
  if (snap.session_id !== INSIGHT_SESSION_OC) return snap
  const out = { ...snap }
  if (sessionInsights.widgets) out.messages = withRawWidgetFences(snap.messages, 'oc')
  if (sessionInsights.xray) {
    out.model = 'fixture-model'
    out.cost = 0.42
    out.tokens = {
      used: 128000,
      input: 104000,
      output: 18000,
      reasoning: 6000,
      cache: { read: 30000, write: 5000 },
      size: 200000,
    }
    out.context_stats = {
      used: 128000,
      size: 200000,
      sources: { system: 14000, tools: 31000, messages: 66000, cache: 15000, media: 2000 },
      compactions: 2,
      turns: [
        { turn: 1, tokens: 42000, cache_read: 30000, cache_write: 2000 },
        { turn: 2, tokens: 68000, cache_read: 9000, cache_write: 2500 },
        { turn: 3, tokens: 84000, cache_read: 20000, cache_write: 3000 },
        { turn: 4, tokens: 128000, cache_read: 4000, cache_write: 5000 },
      ],
      cache_busts: 2,
      origin: 'upstream',
    }
  }
  if (sessionInsights.thinking) {
    out.state = 'working'
    out.messages = withThinking(snap.messages)
  }
  if (sessionInsights.quota) {
    out.state = 'error'
    out.error = 'ACP RPC error -32003: provider.quota exhausted'
    out.quota_exhausted = true
  }
  return out
}

/**
 * A synthetic conversation for the ordered-list numbering gate: a multi-line
 * numbered user prompt, an assistant list interrupted by a paragraph, and
 * nested bullets/continuations/fenced code inside a list starting at 4.
 */
function orderedListMessages(target) {
  return [
    {
      id: `${target}-m0`,
      role: 'user',
      text: '1. foo\n2. Alerts\nline2\n3. bar',
      at: now(),
    },
    {
      id: `${target}-m1`,
      role: 'assistant',
      text: [
        '1. First step',
        '2. Second step',
        '',
        'Interrupting paragraph between steps.',
        '',
        '3. Third step',
        '',
        '```ts',
        'const answer = 42',
        '```',
        '',
        '4. Fourth step',
      ].join('\n'),
      at: now(),
    },
    {
      id: `${target}-m2`,
      role: 'assistant',
      text: [
        '4. Starts at four',
        '   continuation detail',
        '   - nested bullet',
        '   - second bullet',
        '   ```sh',
        '   npm test',
        '   ```',
        '5. Continues at five',
      ].join('\n'),
      at: now(),
    },
  ]
}

function streamFor(target) {
  let s = streams.get(target)
  if (!s) {
    const messages =
      target === 'sable-ridge:agy'
        ? orderedListMessages(target)
        : Array.from({ length: 24 }, (_, i) => ({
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
  return decorateAgySnapshot({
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
  })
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
  closed: [
    {
      id: 'fx-shipped-1',
      title: 'Shipped: Retry fixture sync',
      priority: 1,
      closed_at: agoMin(15),
      age: '15m',
    },
  ],
  activity: [
    {
      id: 'fx-act-1',
      time: agoMin(25),
      created_at: agoMin(25),
      author_display: 'Fixture lead',
      author_lead: 'lumen-park:oc',
      issue_lead: 'lumen-park:oc',
      issue_id: 'fx-201',
      kind: 'closed',
      detail: 'Fixture gate merge completed: PR #412',
    },
  ],
  all_issues: Object.entries(ISSUE_TITLES).map(([id, title]) => ({ id, title, status: 'in_progress', priority: 1 })),
  lanes: [],
  // The board reports the configured founder timezone; the UI renders it (never UTC).
  internals: { version: 'fixture', timezone: 'America/Los_Angeles' },
  as_of: now(),
}

const queueGates = [
  // Needs Decision v1.1: the server computes the flat Needs Decision order and the
  // client consumes it. The fixture rows carry exactly the fields `rexapi.queue_items`
  // emits: effective_priority, repo_rank, risk (a badge, never a rank), tag,
  // withdraw_requested, comment_count and revision (`updated_at#<comment_count>`).
  // The list is NOT in priority order on purpose: a P0 regular ask must outrank the
  // Red Zone P2 ask even though the Red Zone one has waited longest.
  {
    id: 'fx-gate-red',
    section: 'NEEDS YOU',
    needs_you: true,
    title: 'Ship the retry patch behind a flag?',
    subtitle: 'lumen-park · permission',
    detail: 'P2',
    age: '6h',
    wait_since: agoMin(360),
    created_at: agoMin(360),
    updated_at: agoMin(20),
    effective_priority: 2,
    repo_rank: 0,
    risk: 'red_zone',
    tag: 'Red Zone',
    withdraw_requested: false,
    comment_count: 0,
    revision: `${agoMin(20)}#0`,
    repo: 'lumen-park',
    lead: 'lumen-park:oc',
    // Unassigned blocked Bead: resolved from its metadata.owner_session to the pinned lead.
    owner_label: 'lumen-park',
    urgency: 'blocking_active',
    ask_kind: 'permission',
    ask_source: 'structured',
    ask: 'Ship the retry patch behind a flag?',
    ask_headline: 'Ship the retry patch behind a flag?',
    ask_title: 'Retry patch flag',
    ask_context: 'The fixture sync failed twice in a row. Roll out the retry patch behind a flag to limit blast radius.',
    rec: 'Ship behind flag',
    rec_index: 0,
    rec_why: 'Small blast radius and immediately reversible.',
    options: ['Ship behind flag', 'Hold', 'Revert'],
    evidence: ['PR #412', 'Fixture run log'],
    red_zone: 'Touches production fixture spend',
    decision_context: { target_env: 'production', reversibility: 'reversible', ci: 'passing', pr: '#412', pr_additions: 84, pr_deletions: 19, pr_files: 6 },
    created_by: 'worker:ses_lumen_worker:fx-201',
    blocked_work: [{
      id: 'fx-201',
      title: 'Tighten fixture search ranking',
      status: 'in_progress',
      priority: 2,
      assignee: null,
      metadata: { owner_session: 'ses_lumen_park' },
    }],
    priority: 2,
  },
  {
    id: 'fx-gate-p0',
    section: 'NEEDS YOU',
    needs_you: true,
    title: 'Cut over the read replica?',
    subtitle: 'quill-ferry · question',
    detail: 'P0',
    age: '2h',
    wait_since: agoMin(120),
    created_at: agoMin(120),
    updated_at: agoMin(25),
    effective_priority: 0,
    repo_rank: 0,
    risk: '',
    tag: 'blocks 2',
    withdraw_requested: false,
    comment_count: 0,
    revision: `${agoMin(25)}#0`,
    repo: 'quill-ferry',
    lead: 'quill-ferry:oc',
    owner_label: 'quill-ferry owner',
    urgency: 'blocking_active',
    ask_kind: 'question',
    ask_source: 'structured',
    ask: 'Cut over the read replica?',
    ask_headline: 'Cut over the read replica?',
    ask_context: 'Two fixture workers are blocked on the read path while the primary catches up.',
    rec: 'Cut over to the replica',
    rec_index: 0,
    rec_why: 'Unblocks both workers and the fixture lag is under a minute.',
    options: ['Cut over to the replica', 'Wait for primary'],
    evidence: ['Fixture lag log'],
    blocked_work: [
      { id: 'fx-211', title: 'Retry the fixture sync once', status: 'in_progress', priority: 0 },
      { id: 'fx-212', title: 'Trim unused fixture styles', status: 'in_progress', priority: 1 },
    ],
    priority: 0,
  },
  {
    id: 'fx-gate-other',
    section: 'NEEDS YOU',
    needs_you: true,
    title: 'Rename the feature flag?',
    subtitle: 'orchid-bay · question',
    detail: 'P1',
    age: '40m',
    wait_since: agoMin(40),
    created_at: agoMin(40),
    updated_at: agoMin(10),
    effective_priority: 1,
    repo_rank: 1,
    risk: '',
    tag: '',
    withdraw_requested: false,
    comment_count: 0,
    revision: `${agoMin(10)}#0`,
    repo: 'orchid-bay',
    lead: 'orchid-bay:oc',
    owner_label: 'orchid-bay owner',
    ask_kind: 'question',
    ask_source: 'structured',
    ask: 'Rename the feature flag?',
    ask_headline: 'Rename the feature flag?',
    ask_context: 'The old flag name no longer describes the fixture surface.',
    rec: 'Keep the current flag name',
    rec_index: 0,
    rec_why: 'No functional change; avoids touching the fixture dashboard.',
    options: ['Keep the current flag name', 'Rename it'],
    evidence: ['Flag usage note'],
    artifact_count: 9,
    has_live_artifacts: true,
    has_interactive_binding: false,
    priority: 1,
  },
  // A lead asked to withdraw this ask. The gate stays open (a lead cannot close it);
  // the client collapses it into the "Withdrawn by owner" strip.
  {
    id: 'fx-gate-withdrawn',
    section: 'NEEDS YOU',
    needs_you: true,
    title: 'Retire the legacy import path?',
    subtitle: 'sable-ridge · question',
    detail: 'P1',
    age: '3h',
    wait_since: agoMin(180),
    created_at: agoMin(180),
    updated_at: agoMin(90),
    effective_priority: 1,
    repo_rank: 2,
    risk: '',
    tag: '',
    withdraw_requested: true,
    comment_count: 0,
    revision: `${agoMin(90)}#0`,
    repo: 'sable-ridge',
    lead: 'sable-ridge:oc',
    owner_label: 'sable-ridge owner',
    ask_kind: 'question',
    ask_source: 'structured',
    ask: 'Retire the legacy import path?',
    ask_headline: 'Retire the legacy import path?',
    ask_context: 'The lead asked to withdraw this ask while the import path is re-planned.',
    rec: 'Keep it for now',
    rec_index: 0,
    rec_why: 'The re-plan may still need the path.',
    options: ['Keep it for now', 'Retire it'],
    evidence: ['Import usage note'],
    priority: 1,
  },
  {
    id: 'fx-gate-answered',
    section: 'WAITING',
    needs_you: false,
    title: 'Close out the fixture audit?',
    subtitle: 'sable-ridge · question',
    detail: 'Synthetic answered fixture gate.',
    age: '1d',
    wait_since: agoMin(1440),
    created_at: agoMin(1440),
    updated_at: agoMin(60),
    tag: '',
    repo: 'sable-ridge',
    lead: 'sable-ridge:oc',
    ask_kind: 'question',
    ask_source: 'structured',
    ask: 'Close out the fixture audit?',
    ask_headline: 'Close out the fixture audit?',
    answer: 'Close it out.',
    answered_at: agoMin(60),
    delivery: { state: 'delivered', at: agoMin(60), target: 'sable-ridge:oc', lead: 'sable-ridge:oc', session: 'ses_sable_ridge', detail: 'Delivered to fixture lead.' },
  },
]

/** The Hold gate as served right now: still asking, or WAITING once `holdGateAnswer` is set. */
const answeredHoldGate = () =>
  holdGateAnswer
    ? {
        ...holdGate,
        needs_you: false,
        section: 'WAITING',
        answer: holdGateAnswer,
        answered_at: now(),
        delivery: { state: 'sending', at: now(), target: holdGate.id, lead: '', session: '', detail: 'Saving decision…' },
      }
    : holdGate

/**
 * The Hold gate: three listed options that each state an intent, and the recommendation is
 * the one that DEFERS the work. Opt-in through `POST /__fixture/hold-gate` (off through
 * `/__fixture/reset`), so every spec that asserts the exact Needs Decision list still runs
 * against the plain fixture. `option_details` carries the per-option `intent` exactly as the
 * real `rexapi.queue_items` emits it from the Bead's contract. Invented repo, lead and ids.
 */
const holdGate = {
  id: 'fx-gate-hold',
  section: 'NEEDS YOU',
  needs_you: true,
  title: 'Retire the fixture search index?',
  subtitle: 'fern-cove · question',
  detail: 'P1',
  age: '1h',
  wait_since: agoMin(70),
  created_at: agoMin(70),
  updated_at: agoMin(15),
  effective_priority: 1,
  repo_rank: 0,
  risk: '',
  tag: 'blocks 1',
  withdraw_requested: false,
  comment_count: 0,
  revision: `${agoMin(15)}#0`,
  repo: 'fern-cove',
  lead: 'fern-cove:oc',
  owner_label: 'fern-cove',
  urgency: 'blocking_active',
  // A permission ask is consequential, so a send goes through the passkey confirm dialog:
  // that dialog is where a hold must be worded as a hold most of all.
  ask_kind: 'permission',
  ask_source: 'structured',
  ask: 'Retire the fixture search index?',
  ask_headline: 'Retire the fixture search index?',
  ask_context: 'The fixture search index is read by one worker. Retiring it frees the slot but pauses the worker that still reads it.',
  rec: 'Wait for the last reader',
  rec_index: 1,
  rec_why: 'One worker still reads the index; retiring it now pauses that work.',
  options: ['Retire the index now', 'Wait for the last reader', 'Keep the index for good'],
  option_details: [
    { label: 'Retire the index now', consequence: 'Frees the slot today', tags: ['fast'], intent: 'resume' },
    { label: 'Wait for the last reader', consequence: 'Delays retiring the index by two days', tags: ['delay'], intent: 'defer' },
    { label: 'Keep the index for good', consequence: 'Ends the retirement plan', tags: ['final'], intent: 'stop' },
  ],
  option_intents: { 'Retire the index now': 'resume', 'Wait for the last reader': 'defer', 'Keep the index for good': 'stop' },
  evidence: ['Fixture reader log'],
  blocked_work: [{ id: 'fx-301', title: 'Repoint the fixture reader', status: 'in_progress', priority: 1 }],
  priority: 1,
}

/**
 * Gates whose card carries an interactive binding artifact (Needs Decision v1.2, Group C).
 * Opt-in through `POST /__fixture/bound-gates` and off again with `/__fixture/reset`: the
 * inbox gates that assert the exact Needs Decision list run against the plain fixture.
 *
 * The server's validator keeps at most ONE interactive binding artifact per card (a second
 * is dropped with a warning), so a real card carries either a param picker or an approval
 * matrix. The two gates mirror that exactly: one slider gate and one matrix gate. Both are
 * Red Zone, so a bound answer goes through the passkey confirm dialog. `bind_options` names
 * an exact `options[]` label, as the validator requires.
 */
const boundGates = [
  {
    id: 'fx-gate-bind-slider',
    section: 'NEEDS YOU',
    needs_you: true,
    title: 'Raise the fixture spend cap?',
    subtitle: 'lumen-park · permission',
    detail: 'P2',
    age: '2h',
    wait_since: agoMin(130),
    created_at: agoMin(130),
    updated_at: agoMin(30),
    effective_priority: 2,
    repo_rank: 0,
    risk: 'red_zone',
    tag: 'Red Zone',
    withdraw_requested: false,
    comment_count: 0,
    revision: `${agoMin(30)}#0`,
    repo: 'lumen-park',
    lead: 'lumen-park:oc',
    owner_label: 'lumen-park',
    urgency: 'blocking_active',
    ask_kind: 'permission',
    ask_source: 'structured',
    ask: 'Raise the fixture spend cap?',
    ask_headline: 'Raise the fixture spend cap?',
    ask_title: 'Fixture spend cap',
    ask_context: 'The fixture workers idled out twice last week. Raising the cap keeps them running.',
    rec: 'Raise the cap',
    rec_index: 0,
    rec_why: 'Reversible, and the idle-outs cost more than the raise.',
    options: ['Raise the cap', 'Hold the cap', 'Defer'],
    evidence: ['Fixture spend log'],
    red_zone: 'Touches production fixture spend',
    decision_context: { target_env: 'production', reversibility: 'reversible', ci: 'passing', pr: '#418', pr_additions: 31, pr_deletions: 4, pr_files: 2 },
    blocked_work: [{ id: 'fx-241', title: 'Keep the fixture workers warm', status: 'in_progress', priority: 2, assignee: null, metadata: { owner_session: 'ses_lumen_park' } }],
    artifact_count: 1,
    has_live_artifacts: false,
    has_interactive_binding: true,
    priority: 2,
  },
  {
    id: 'fx-gate-bind-matrix',
    section: 'NEEDS YOU',
    needs_you: true,
    title: 'Cut over the fixture signing key?',
    subtitle: 'quill-ferry · permission',
    detail: 'P2',
    age: '1h',
    wait_since: agoMin(70),
    created_at: agoMin(70),
    updated_at: agoMin(15),
    effective_priority: 2,
    repo_rank: 1,
    risk: 'red_zone',
    tag: 'Red Zone',
    withdraw_requested: false,
    comment_count: 0,
    revision: `${agoMin(15)}#0`,
    repo: 'quill-ferry',
    lead: 'quill-ferry:oc',
    owner_label: 'quill-ferry owner',
    urgency: 'blocking_active',
    ask_kind: 'permission',
    ask_source: 'structured',
    ask: 'Cut over the fixture signing key?',
    ask_headline: 'Cut over the fixture signing key?',
    ask_title: 'Fixture signing key',
    ask_context: 'The old fixture signing key expires at the end of the month. Cut over before it does.',
    rec: 'Cut over the key',
    rec_index: 0,
    rec_why: 'The old key expires soon and the new one is already staged.',
    options: ['Cut over the key', 'Keep the old key'],
    evidence: ['Key rotation note'],
    red_zone: 'Signs every fixture artifact',
    decision_context: { target_env: 'production', reversibility: 'not_reversible', ci: 'passing', pr: '#420', pr_additions: 12, pr_deletions: 12, pr_files: 4 },
    blocked_work: [{ id: 'fx-251', title: 'Re-sign the fixture artifacts', status: 'in_progress', priority: 2, assignee: null, metadata: { owner_session: 'ses_quill_ferry' } }],
    artifact_count: 1,
    has_live_artifacts: false,
    has_interactive_binding: true,
    priority: 2,
  },
]

// Decision Artifact v1 synthetic view for fx-gate-other (Needs Decision v1.2).
// Mirrors a validated + locally hydrated `GET /api/detail/<id>` `decision_view`:
// an invalid layout would stay client-side fallback-free, while live refs carry
// explicit `as_of` or `unavailable` reasons.
const decisionArtifactsFixture = [
  {
    id: 'fx-compare',
    kind: 'compare',
    title: 'Retry path: before and after',
    columns: [{ label: 'Before' }, { label: 'After' }],
    rows: [
      { label: 'Attempts', left: 'single request', right: '3-step backoff' },
      { label: 'Blast radius', left: 'all traffic', right: 'flagged cohort' },
    ],
    highlight_diff: true,
  },
  {
    id: 'fx-evals',
    kind: 'live_evals',
    title: 'Model quality · 24h',
    window: '24h',
  },
  {
    id: 'fx-table',
    kind: 'table',
    title: 'Fixture smoke runs',
    columns: [{ label: 'Suite' }, { label: 'Duration', align: 'right' }],
    rows: [
      ['zebra', 42],
      ['alpha', 9],
      ['middle', 18],
    ],
    sortable: true,
  },
  {
    id: 'fx-gallery',
    kind: 'gallery',
    title: 'Console before and after',
    items: [
      { src: 'https://example.com/fixture/before.png', caption: 'Before: single request', role: 'before' },
      { src: 'https://example.com/fixture/after.png', caption: 'After: flagged retry', role: 'after' },
    ],
    compare_slider: true,
  },
  {
    id: 'fx-kpi',
    kind: 'kpi_strip',
    title: 'Cut-over pulse',
    items: [
      { label: 'Deploy cost', value: 1840.5, unit: 'usd', delta: '-4.2% vs last', tone: 'live' },
      { label: 'Error rate', value: 0.35, unit: 'percent', delta: '+0.1 pt', tone: 'attn' },
      { label: 'Smoke runs', value: 48, unit: 'count', delta: 'steady', tone: 'neutral', detail: 'last 24h' },
      { label: 'p95 latency', value: 1500, unit: 'duration_ms', delta: '+300 ms', tone: 'risk' },
      { label: 'Rollout', value: 'staged', delta: 'waiting' },
      { label: 'Coverage', value: 91.2, unit: 'percent', delta: '+1.4 pt', tone: 'live', detail: 'unit + e2e' },
    ],
  },
  {
    id: 'fx-chart-bar',
    kind: 'chart',
    title: 'Weekly deploy cost',
    chart_type: 'bar',
    unit: 'usd',
    labels: ['Week 1', 'Week 2', 'Week 3', 'Week 4'],
    series: [
      { name: 'Plan', values: [420, 380, 410, 390], tone: 'muted' },
      { name: 'Actual', values: [450, 365, null, 470], tone: 'live' },
    ],
    reference_line: { value: 400, label: 'Budget' },
  },
  {
    id: 'fx-chart-line',
    kind: 'chart',
    title: 'Queue depth during cut-over',
    chart_type: 'line',
    unit: 'count',
    labels: ['Monday morning', 'Tuesday morning', 'Wednesday morning', 'Thursday morning', 'Friday morning'],
    series: [{ name: 'Queue depth', values: [12, 18, null, 9, 14], tone: 'risk' }],
    reference_line: { value: 10, label: 'Alert threshold' },
  },
  {
    id: 'fx-diff-unified',
    kind: 'diff',
    title: 'Retry policy',
    path: 'src/retry.py',
    language: 'python',
    mode: 'unified',
    hunks: [
      {
        header: '@@ -1,4 +1,5 @@',
        lines: [
          { op: 'ctx', text: 'def retry(attempt):' },
          { op: 'del', text: '    return attempt' },
          { op: 'add', text: '    payload = "<script>alert(1)</script>"' },
          { op: 'add', text: '    return min(attempt, 3)' },
        ],
      },
    ],
  },
  {
    id: 'fx-diff-before-after',
    kind: 'diff',
    title: 'Retry config',
    path: 'config/retry.json',
    language: 'json',
    mode: 'before_after',
    before: '{\n  "attempts": 1,\n  "backoff": "none"\n}',
    after: '{\n  "attempts": 3,\n  "backoff": "exponential"\n}',
  },
  {
    id: 'fx-diff-long',
    kind: 'diff',
    title: 'Long lines',
    path: 'src/long-lines.ts',
    language: 'js',
    mode: 'unified',
    hunks: [
      {
        header: '@@ -10,3 +10,3 @@',
        lines: [
          { op: 'ctx', text: `const fixture = "${'lorem-ipsum-dolor-sit-amet-'.repeat(12)}end"` },
          { op: 'del', text: `const legacy = "${'a'.repeat(160)}"` },
          { op: 'add', text: `const next = "${'b'.repeat(220)}"` },
        ],
      },
    ],
  },
  {
    id: 'fx-diff-collapsed',
    kind: 'diff',
    title: 'Collapsed diff',
    path: 'src/rows.ts',
    language: 'plain',
    mode: 'unified',
    hunks: [
      {
        header: '@@ -1,30 +1,30 @@',
        lines: Array.from({ length: 30 }, (_, i) => ({
          op: i === 10 ? 'del' : i === 11 ? 'add' : 'ctx',
          text: `line ${String(i + 1).padStart(2, '0')}: fixture context`,
        })),
      },
    ],
  },
  {
    id: 'fx-checklist-statuses',
    kind: 'checklist',
    title: 'Release checks',
    items: [
      { label: 'Unit tests pass', status: 'done', note: '412 passed in 3.1s' },
      { label: 'Integration suite queued', status: 'pending' },
      { label: 'Waiting on security sign-off', status: 'blocked', note: 'Owner review pending' },
      { label: 'Canary rollout', status: 'failed', note: 'Replica lag peaked at 4.2s' },
      { label: 'Docs refresh', status: 'skipped' },
    ],
  },
  {
    id: 'fx-checklist-long',
    kind: 'checklist',
    title: 'Long item text',
    items: [
      {
        label:
          'Verify the fixture replica cut-over drains every queued write before the primary takes traffic again and confirm the dashboard stays readable',
        status: 'done',
        note:
          'Note text that also runs long enough to wrap cleanly across several lines inside the checklist card without spilling past the border or widening the reading pane in any viewport.',
      },
      {
        label: `Confirm long-token-${'x'.repeat(100)} wraps`,
        status: 'pending',
      },
    ],
  },
  {
    id: 'fx-checklist-thirty',
    kind: 'checklist',
    title: 'Thirty checks',
    items: Array.from({ length: 30 }, (_, i) => ({
      label: `Pre-flight check ${String(i + 1).padStart(2, '0')}: confirm fixture service ${i + 1}`,
      status: ['done', 'pending', 'blocked', 'failed', 'skipped'][i % 5],
      ...(i % 5 === 3 ? { note: `Blocked fixture detail ${i + 1}` } : {}),
    })),
  },
  {
    id: 'fx-diagram',
    kind: 'diagram',
    title: 'Retry flow',
    source: 'flowchart LR\n  Flag[Feature flag] --> Retry[Retry with backoff] --> Confirm[Confirm delivery]',
  },
  {
    id: 'fx-pool',
    kind: 'live_pool',
    title: 'Worker pool',
    scope: 'all',
  },
  {
    id: 'fx-quota',
    kind: 'live_quota',
    title: 'Gateway quota',
    providers: ['claude', 'openai'],
  },
  {
    id: 'fx-quota-notices',
    kind: 'live_quota',
    title: 'Gateway lockouts',
    providers: ['openai'],
  },
  {
    id: 'fx-shipping',
    kind: 'live_shipping',
    title: 'Shipping speed · 24h',
    repo: 'helios',
  },
]

const decisionLayoutFixture = {
  catalog_version: 'decision-card-layout.v1',
  root: 'root',
  elements: {
    root: { type: 'Canvas', children: ['row-main', 'row-compare', 'row-media', 'row-opslive'] },
    'row-main': {
      type: 'GridRow',
      columns: 1,
      children: [
        'n-kpi',
        'n-chart-bar',
        'n-chart-line',
        'n-diff-unified',
        'n-diff-before-after',
        'n-diff-long',
        'n-diff-collapsed',
        'n-checklist-statuses',
        'n-checklist-long',
        'n-checklist-thirty',
        'n-quota-notices',
      ],
    },
    'n-kpi': { type: 'Artifact', artifact_ref: 'fx-kpi', span: 1, children: [] },
    'n-chart-bar': { type: 'Artifact', artifact_ref: 'fx-chart-bar', span: 1, children: [] },
    'n-chart-line': { type: 'Artifact', artifact_ref: 'fx-chart-line', span: 1, children: [] },
    'n-diff-unified': { type: 'Artifact', artifact_ref: 'fx-diff-unified', span: 1, children: [] },
    'n-diff-before-after': { type: 'Artifact', artifact_ref: 'fx-diff-before-after', span: 1, children: [] },
    'n-diff-long': { type: 'Artifact', artifact_ref: 'fx-diff-long', span: 1, children: [] },
    'n-diff-collapsed': { type: 'Artifact', artifact_ref: 'fx-diff-collapsed', span: 1, children: [] },
    'n-checklist-statuses': { type: 'Artifact', artifact_ref: 'fx-checklist-statuses', span: 1, children: [] },
    'n-checklist-long': { type: 'Artifact', artifact_ref: 'fx-checklist-long', span: 1, children: [] },
    'n-checklist-thirty': { type: 'Artifact', artifact_ref: 'fx-checklist-thirty', span: 1, children: [] },
    'row-compare': { type: 'GridRow', columns: 2, ratio: '2:1', children: ['n-compare', 'n-evals'] },
    'n-compare': { type: 'Artifact', artifact_ref: 'fx-compare', span: 1, children: [] },
    'n-evals': { type: 'Artifact', artifact_ref: 'fx-evals', span: 1, children: [] },
    'row-media': { type: 'GridRow', columns: 2, ratio: '1:1', children: ['n-table', 'n-gallery'] },
    'n-table': { type: 'Artifact', artifact_ref: 'fx-table', span: 1, children: [] },
    'n-gallery': { type: 'Artifact', artifact_ref: 'fx-gallery', span: 1, children: [] },
    'row-opslive': {
      type: 'GridRow',
      columns: 2,
      ratio: '1:1',
      children: ['n-diagram', 'n-pool', 'n-quota', 'n-shipping'],
    },
    'n-diagram': { type: 'Artifact', artifact_ref: 'fx-diagram', span: 1, children: [] },
    'n-pool': { type: 'Artifact', artifact_ref: 'fx-pool', span: 1, children: [] },
    'n-quota': { type: 'Artifact', artifact_ref: 'fx-quota', span: 1, children: [] },
    'n-shipping': { type: 'Artifact', artifact_ref: 'fx-shipping', span: 1, children: [] },
    'n-quota-notices': { type: 'Artifact', artifact_ref: 'fx-quota-notices', span: 1, children: [] },
  },
}

const decisionViewFixture = {
  layout: decisionLayoutFixture,
  artifacts: decisionArtifactsFixture,
  resolved_live: {
    'fx-evals': {
      status: 'ok',
      as_of: '2026-12-19T12:00:00Z',
      window: '24h',
      demo: true,
      summary: {
        total_calls: 910,
        total_errors: 7,
        error_rate: 0.0077,
        total_beads: 25,
        merged_beads: 23,
        total_cost_usd: 1.84,
      },
      arms: [
        { model: 'provider-a/coder-flash-4', beads: 16, merged: 15, first_pass_pct: 86.7, canary_verdict: 'PASS' },
      ],
    },
    'fx-pool': {
      status: 'ok',
      as_of: '2026-12-19T12:00:00Z',
      scope: 'all',
      cu_balance: 1599.58,
      cu_floor: 100,
      max_vms: 3,
      max_workers_per_host: 4,
      active_count: 1,
      total_active_workers: 2,
      hosts: [
        { name: 'worker-1', slot: 1, backend: 'colab', state: 'ACTIVE', healthy: true, active_workers: 2, max_workers: 4 },
        { name: 'worker-2', slot: 2, backend: 'colab', state: 'STOPPED', healthy: false, active_workers: 0, max_workers: 4 },
      ],
      workers: [
        { session_id: 'demo-local-worker-1', bead_id: 'fx-211', state: 'running', backend: 'local' },
        { session_id: 'demo-colab-worker-1', bead_id: 'fx-212', state: 'running', backend: 'colab', host: 'demo-colab' },
      ],
      counts: { total: 2, running: 2, by_backend: { local: 1, colab: 1 } },
      host: { as_of: '2026-12-19T12:00:00Z', hostname: 'demo-host', memory: { total_gb: 32, used_gb: 10.6, used_pct: 33 } },
    },
    'fx-quota': {
      status: 'unavailable',
      reason: 'quota reader is offline',
    },
    'fx-quota-notices': {
      status: 'ok',
      as_of: '2026-12-19T12:00:00Z',
      providers: [
        {
          id: 'openai',
          label: 'OpenAI',
          primary: true,
          windows: [{ id: '5h', label: '5h', left_pct: 43, resets_at: '2026-12-19T15:00:00Z' }],
        },
      ],
      limit_notices: [
        {
          provider: 'openai',
          model: 'gpt-demo',
          why: 'quota lockout: 429 rate limit',
          status: 'active',
          until: '2026-12-19T15:00:00Z',
        },
      ],
    },
    'fx-shipping': {
      status: 'ok',
      as_of: '2026-12-19T12:00:00Z',
      window: '24h',
      shipping_status: 'red',
      repo: 'helios',
      primitives: {
        waterfall: { status: 'red' },
        ci_burn: { status: 'ok' },
        queue_capacity: { status: 'ok' },
      },
    },
  },
  warnings: [],
}

/**
 * The decision views of the bound gates, each exactly as the server returns a validated card
 * that carries one interactive binding artifact and no layout of its own: the server's own
 * one-column fallback (Canvas -> GridRow -> Artifact), the artifact unchanged, no live refs,
 * and no warnings. The artifacts themselves come from bindingFixture.json, which
 * tests/test_bound_answer_fixture.py runs through the real validator.
 */
const bindingArtifacts = JSON.parse(readFileSync(path.join(HERE, 'bindingFixture.json'), 'utf8'))
const boundDecisionView = (artifactId) => {
  const { _comment, ...artifacts } = bindingArtifacts
  return {
    layout: {
      catalog_version: 'decision-card-layout.v1',
      root: 'root',
      elements: {
        root: { type: 'Canvas', children: ['row'] },
        row: { type: 'GridRow', columns: 1, children: ['a0'] },
        a0: { type: 'Artifact', artifact_ref: artifactId, children: [] },
      },
    },
    artifacts: [artifacts[artifactId]],
    resolved_live: {},
    warnings: [],
  }
}
/** Gate id -> its validated decision view. A gate missing here serves no `decision_view` (a v1.1 card). */
const boundDecisionViews = {
  'fx-gate-bind-slider': boundDecisionView('fx-bind-slider'),
  'fx-gate-bind-matrix': boundDecisionView('fx-bind-matrix'),
}

const uxDegradedAlert = {
  version: 1,
  key: 'fixture:source-degraded',
  severity: 'warn',
  status: 'active',
  source: 'fixture-sync',
  repo: 'lumen-park',
  bead: '',
  summary: 'Fixture source unavailable',
  action: 'Inspect fixture sync',
  created_at: agoMin(5),
  updated_at: agoMin(5),
  resolved_at: null,
  ttl_seconds: 600,
  needs_founder: false,
}

/** Synthetic away-delta gate, switched on through `/__fixture/away-gate`. */
const awayGate = {
  id: 'fx-gate-away',
  section: 'NEEDS YOU',
  needs_you: true,
  title: 'Review the fixture away delta?',
  subtitle: 'lumen-park · question',
  detail: 'P1',
  age: '1m',
  wait_since: agoMin(2),
  created_at: agoMin(2),
  updated_at: agoMin(1),
  effective_priority: 1,
  repo_rank: 0,
  risk: '',
  tag: 'fixture',
  withdraw_requested: false,
  comment_count: 0,
  revision: `${agoMin(1)}#0`,
  repo: 'lumen-park',
  lead: 'lumen-park:oc',
  owner_label: 'lumen-park',
  urgency: 'blocking_active',
  ask_kind: 'question',
  ask_source: 'structured',
  ask: 'Review the fixture away delta?',
  ask_headline: 'Review the fixture away delta?',
  ask_context: 'A synthetic ask that appears while the tab is away.',
  rec: 'Review now',
  rec_index: 0,
  rec_why: 'Synthetic fixture.',
  options: ['Review now', 'Defer'],
  priority: 1,
}
/** Synthetic UX fixtures: degraded-source alert and away-delta gate, cleared by reset. */
const uxFixture = { degradedAlert: false, awayGate: false }

const queueAlerts = [
  {
    version: 1,
    key: 'fixture:queue-depth',
    severity: 'warn',
    status: 'active',
    source: 'fixture',
    repo: 'lumen-park',
    bead: 'fx-gate-red',
    summary: 'Fixture queue depth high',
    action: 'Inspect fixture queue',
    created_at: agoMin(30),
    updated_at: agoMin(30),
    resolved_at: null,
    ttl_seconds: 600,
    needs_founder: false,
  },
]

const queue = {
  queue_source_state: 'complete',
  refresh_seconds: 30,
  items: queueGates,
  counts: { needs_you: queueGates.filter((i) => i.needs_you).length },
  intents: [],
  alerts: queueAlerts,
  as_of: now(),
  title: 'Fixture',
  auth_mode: 'webauthn',
  passkey_enrolled: true,
}

// One synthetic product so Home shows a real product card with a timestamp
// (formatBriefTime of updated_at) that the founder-timezone gate can inspect.
const product = (repo, name, ageSeconds) => ({
  repo,
  product_name: name,
  is_platform: false,
  home_rank: null,
  headline: `Synthetic headline for ${name}`,
  updated_at: new Date(Date.now() - ageSeconds * 1000).toISOString(),
  updated_by: 'fixture',
  summary_age_seconds: ageSeconds,
  summary_stale: false,
  deltas_since_summary: 0,
  dev_sha: '0000000',
  lead_target: `${repo}:lead`,
  agy_target: `${repo}:agy`,
  active_workers_count: 0,
  live_worker_count: 0,
  active_workers: [],
  needs_you_count: 0,
  red_blocked_count: 0,
  muted_blocked_count: 0,
  stale_blocked_hidden_count: 0,
  merged_24h: 0,
  closed_24h: 0,
  shipped_24h_items: [],
  last_ship_at: new Date(0).toISOString(),
  quiet_hours: 0.5,
  is_quiet: false,
  unmapped_active: [],
  tracks: [],
  recently_completed_tracks: [],
  source: 'fixture',
})

/** A track scope row, shaped like `/api/scopes` carries it. */
const track = (id, name, status = 'active', over = {}) => ({
  id,
  name,
  repo: '',
  summary: '',
  epic_ids: [],
  epics: [],
  children: [],
  done: 2,
  total: 4,
  in_progress: 1,
  blocked: status === 'blocked' ? 1 : 0,
  open: 2,
  closed_24h: 0,
  verifying_dev: false,
  status,
  shipped_at: '',
  latest_proof: '',
  next_milestone: '',
  active_workers: [],
  recent_prs: [],
  ...over,
})

const widgetProduct = product('acme/widgets', 'Widgets', 20 * 60)
// Each track carries the issues that are its own, as `/api/scopes` does: a brief's drill-in opens
// Issues scoped to exactly these ids, so they are ids the board's `all_issues` really lists.
widgetProduct.tracks = [
  track('search-ranking', 'Search ranking', 'active', {
    children: [{ id: 'fx-201', title: ISSUE_TITLES['fx-201'], status: 'in_progress' }],
  }),
  track('sync-retry', 'Sync retry', 'blocked', {
    blocked: 2,
    children: [{ id: 'fx-211', title: ISSUE_TITLES['fx-211'], status: 'in_progress' }],
  }),
  track('flag-cleanup', 'Flag cleanup', 'needs_decision'),
]
// Refreshing a brief re-dates it: `updated_at` moves to "now" and the deltas reset.
const briefRefreshes = new Map() // repo -> ISO time of the last refresh

function productWithBrief(repo, name) {
  const base = repo === 'acme/widgets' ? widgetProduct : product(repo, name || repo.split('/')[1] || repo, 3 * 3600)
  const refreshedAt = briefRefreshes.get(repo)
  if (!refreshedAt) return base
  return { ...base, updated_at: refreshedAt, summary_age_seconds: Math.max(0, (Date.now() - Date.parse(refreshedAt)) / 1000), deltas_since_summary: 0 }
}

const scopes = () => ({
  as_of: now(),
  source_state: 'ok',
  scopes_dir: '/fixtures',
  pulse: {},
  products: [
    productWithBrief('acme/widgets'),
    productWithBrief('orchid-bay/ledger'),
    // With the lead display_name fixture on, the renamed lead's product scope carries the
    // server's humanized repo name: the configured display_name must win over it.
    ...(leadDisplayNames.on ? [productWithBrief('lumen-park', 'Lumen Park')] : []),
  ],
})

const usage = {
  as_of: now(),
  unit: 'left',
  gateway: { available: false, gateway_alive: false, version: '', providers: [] },
  agy: { available: false, accounts: [] },
  compute: {
    host: { available: true, label: 'lab-1', memory: { available: false }, cpu: { available: false } },
    // Remote worker slots: 5 of the 8 taken, from the payload only.
    colab: {
      available: true,
      configured: true,
      cu_balance: 1400,
      cu_floor: 200,
      burn_24h: 44.5,
      burn_method: 'cu_delta',
      active_hours_24h: 12,
      active_vms: 2,
      draining_vms: 0,
      stopped_vms: 1,
      max_vms: 4,
      remote_active_workers: 5,
      remote_capacity: 8,
      draining_active_workers: 0,
      draining_capacity: 0,
      max_capacity: 8,
      updated_at: now(),
    },
  },
}

/**
 * Synthetic Antigravity multi-account state, off until `/__fixture/agy-accounts` switches it
 * on: `active` is the active account id, `spare` adds a signed-out third account, and `fail`
 * makes `POST /api/agy/account` answer 500 (the switcher's error state). `/api/usage` carries
 * the accounts too, the way the real usage payload does.
 */
const agyAccounts = { on: false, active: 'primary', spare: false, fail: false }

/**
 * Synthetic `[web.leads.<slug>] display_name` fixtures, off until `/__fixture/lead-display` switches
 * them on: the board's lead rows then carry `display_name`, the way the real serializer emits it
 * for a configured lead. Reset by `/__fixture/reset`.
 */
const leadDisplayNames = { on: false }

/**
 * Lead capacity fixture, off until `/__fixture/capacity` switches it on and cleared by
 * `/__fixture/reset`: the board's lead rows carry the three counts the way the real
 * serializer emits them (coding workers, PRs waiting on CI or the merge queue, deferred
 * holds), and `/api/usage` carries a pool with matching running workers and capacity.
 * The totals are chosen so no two counts are equal and none is zero or one: a strip that
 * folded two counts together, dropped one, or pluralised wrongly cannot pass by accident.
 */
const capacityFixture = { on: false }
/**
 * Synthetic strategy discovery fixture, off until `/__fixture/strategy` switches it on and
 * cleared by `/__fixture/reset`. All ids, titles and domains are made up.
 */
const STRATEGY_SHARED_BASE_AT = '2030-06-01T00:00:00.000Z'
const STRATEGY_SHARED_BUMP_AT = '2030-06-01T00:05:00.000Z'
const strategySharedUpdatedAt = () => (strategyFixture.bumped ? STRATEGY_SHARED_BUMP_AT : STRATEGY_SHARED_BASE_AT)
const strategyFixture = {
  on: false,
  mode: 'default',
  newContribution: false,
  laterContribution: false,
  mismatchSynthesis: false,
  live: false,
  bumped: false,
  slowDetailId: '',
  slowDetailMs: 0,
  failDetailId: '',
}
const STRATEGY_BOUNDARY_METADATA = {
  session_id: 'fixture-meta-session',
  binding: 'op://fixture/shared/meta-binding',
  locator: 'op://fixture/shared/meta-locator',
  root_ref: 'fixture-meta-root-ref',
  token: 'fixture-meta-token',
  secret: 'fixture-meta-secret',
  ref: 'fixture-meta-ref',
  nested: {
    session_id: 'fixture-nested-session',
    token: 'fixture-nested-token',
    root_ref: 'fixture-nested-root',
    safe: 'fixture-nested-safe',
  },
  note: '{"session_id":"fixture-note-session"} token=fixture-note-token',
  safe: 'fixture-safe-value',
  repo: 'fixture-repo-safe',
}
const STRATEGY_DECISION_CLOSED = { id: 'fx-strategy-decision-closed', title: 'Decision — domain alpha rollout', status: 'closed' }
const STRATEGY_DECISION_OPEN = { id: 'fx-strategy-decision-open', title: 'Decision — domain alpha budget', status: 'open' }
/**
 * Rex terminal pane fixture, off until `/__fixture/rex-terminal` switches it on and cleared by
 * `/__fixture/reset`. While on, the first repo's `:agy` target drops its `agy-acp` route so the
 * Sessions deck mounts the live terminal pane for it, `/api/pane-screen/<target>` serves a synthetic
 * screen, and `/api/pane-input/<target>` records every send and answers the way the real server
 * does: `ok` with the `method` it took (`submit`: text and Enter in one call; `send-enter`: the
 * two-step fallback on an older Rex), or `fail` for a refused send.
 */
const rexTerminal = { on: false, method: 'submit', fail: false, conflict: false, target: '', state: 'idle', pid: 4242, sends: [] }
const rexPaneIdentity = () => `acp-${rexTerminal.target.split(':')[0]}:${rexTerminal.pid}`
const REX_TERMINAL_SCREEN =
  '<div style="font-family: monospace; white-space: pre;">' +
  '<div style="display: inline; color: rgb(122, 162, 247); font-weight: bold;">agy (fixture)</div>\n' +
  'Ready for a prompt.\n' +
  '</div>'
/** Per-lead counts; the strip totals them across leads. */
const CAPACITY_LEADS = {
  'lumen-park': { coding_workers: 3, pr_pending: 2, deferred_holds: 1 },
  'orchid-bay': { coding_workers: 1, pr_pending: 1, deferred_holds: 2 },
}
/** 7 of 12 pool slots taken, so 5 are free. */
const CAPACITY_POOL = { remote_active_workers: 7, remote_capacity: 12, max_capacity: 12 }
const CAPACITY_TOTALS = {
  coding: 4,
  prPending: 3,
  deferredHolds: 3,
  free: 5,
}

const strategyIssueRow = (id, title, status, labels, extra = {}) => ({
  id,
  title,
  status,
  human_status: status === 'open' ? 'Open' : status === 'deferred' ? 'Deferred' : status === 'closed' ? 'Closed' : status,
  priority: 2,
  assignee: 'fixture',
  updated_at: now(),
  closed_at: null,
  labels,
  ...extra,
})

const strategyClosedRow = (id, title, labels, extra = {}) => ({
  id,
  title,
  status: 'closed',
  human_status: 'Closed',
  priority: 2,
  assignee: '',
  updated_at: agoMin(60 * 24 * 30),
  closed_at: agoMin(60 * 24 * 30),
  labels,
  ...extra,
})

/** Synthetic strategy records for the current mode, in the board's real array shapes. */
const strategyBoardExtra = () => {
  const mode = strategyFixture.mode
  if (mode === 'empty') return { allIssues: [], closed: [], deferred: [], strategy: [] }
  if (mode === 'ambiguous') {
    return {
      allIssues: [],
      closed: [],
      deferred: [],
      strategy: [
        strategyIssueRow('fx-strategy-home-alpha-one', 'Strategy home — domain alpha (one)', 'open', ['strategy-home', 'domain-alpha']),
        strategyIssueRow('fx-strategy-home-alpha-two', 'Strategy home — domain alpha (two)', 'open', ['strategy-home', 'domain-alpha']),
        strategyIssueRow('fx-strategy-home-ambiguous', 'Strategy home — ambiguous labels', 'open', ['strategy-home', 'domain-a', 'domain-b']),
        strategyIssueRow('fx-strategy-home-unknown', 'Strategy home — no domain', 'open', ['strategy-home']),
        strategyIssueRow('fx-strategy-topic-alpha-open', 'Retained topic — domain alpha', 'open', ['strategy-topic', 'domain-alpha']),
      ],
    }
  }
  if (mode === 'unavailable') {
    return {
      allIssues: [],
      closed: [],
      deferred: [],
      strategy: [
        strategyIssueRow('fx-strategy-home-alpha', 'Strategy home — domain alpha', 'open', ['strategy-home', 'strategy-unavailable', 'domain-alpha']),
        strategyIssueRow('fx-strategy-home-beta', 'Strategy home — domain beta', 'deferred', ['strategy-home', 'domain-beta']),
        strategyIssueRow('fx-strategy-home-gamma', 'Strategy home — domain gamma', 'open', ['strategy-home', 'domain-gamma']),
        strategyIssueRow('fx-strategy-topic-alpha-open', 'Retained topic — domain alpha', 'open', ['strategy-topic', 'domain-alpha']),
        strategyIssueRow('fx-strategy-topic-beta-deferred', 'Deferred retained topic — domain beta', 'deferred', ['strategy-topic', 'domain-beta']),
      ],
    }
  }
  // Closed strategy homes and closed/deferred retained topics are served only from the
  // durable all-status `strategy` array, proving discovery does not depend on the
  // 24h closed window, all_issues or the deferred list.
  const strategy = [
    strategyClosedRow('fx-strategy-home-alpha', 'Strategy home — domain alpha', ['strategy-home', 'domain-alpha'], { priority: 4 }),
    strategyClosedRow('fx-strategy-home-beta', 'Strategy home — domain beta', ['strategy-home', 'domain-beta'], { priority: 4 }),
    strategyClosedRow('fx-strategy-home-gamma', 'Strategy home — domain gamma', ['strategy-home', 'domain-gamma'], { priority: 4 }),
    strategyIssueRow('fx-strategy-topic-alpha-open', 'Retained topic — domain alpha', 'open', ['strategy-topic', 'domain-alpha']),
    strategyIssueRow('fx-strategy-topic-gamma-open', 'Retained topic — domain gamma', 'open', ['strategy-topic', 'domain-gamma']),
    strategyIssueRow('fx-strategy-topic-beta-opted', 'Opted-out topic — domain beta', 'open', ['strategy-topic', 'strategy-opted-out', 'domain-beta']),
    strategyIssueRow('fx-strategy-topic-unbound', 'Unbound retained topic', 'open', ['strategy-topic']),
    strategyClosedRow('fx-strategy-topic-alpha-closed', 'Closed retained topic — domain alpha', ['strategy-topic', 'domain-alpha']),
    strategyClosedRow('fx-strategy-topic-gamma-archived', 'Archived retained topic — domain gamma', ['strategy-topic', 'strategy-archived', 'domain-gamma']),
    strategyIssueRow('fx-strategy-topic-beta-deferred', 'Deferred retained topic — domain beta', 'deferred', ['strategy-topic', 'domain-beta']),
    strategyIssueRow('fx-strategy-topic-shared', 'Shared strategy discussion — alpha beta gamma', 'open', ['strategy-topic', 'domain-alpha'], strategyFixture.live ? { updated_at: strategySharedUpdatedAt() } : {}),
  ]
  if (strategyFixture.newContribution) {
    strategy.push(
      strategyIssueRow('fx-strategy-topic-alpha-new', 'New retained topic — domain alpha', 'deferred', ['strategy-topic', 'domain-alpha']),
    )
  }
  // One open strategy-labelled row stays in all_issues so the list's Strategy only filter is exercised.
  const allIssues = [
    strategyIssueRow('fx-strategy-topic-alpha-open', 'Retained topic — domain alpha', 'open', ['strategy-topic', 'domain-alpha']),
  ]
  // Live revision fixture: the shared topic is also in all_issues so the board carries its updated_at.
  if (strategyFixture.live) {
    allIssues.push(
      strategyIssueRow(
        'fx-strategy-topic-shared',
        'Shared strategy discussion — alpha beta gamma',
        'open',
        ['strategy-topic', 'domain-alpha'],
        { updated_at: strategySharedUpdatedAt() },
      ),
    )
  }
  return { allIssues, closed: [], deferred: [], strategy }
}

const withStrategyFixture = (board) => {
  if (!strategyFixture.on) return board
  const extra = strategyBoardExtra()
  return {
    ...board,
    all_issues: [...(board.all_issues || []), ...extra.allIssues],
    closed: [...(board.closed || []), ...extra.closed],
    deferred: [...(board.deferred || []), ...extra.deferred],
    strategy: [...(board.strategy || []), ...extra.strategy],
  }
}

/** Chronological shared-discussion comments: captures, binding block, synthesis, post-synthesis and malformed entries. */
const strategySharedComments = () => {
  const comments = [
    {
      id: 'fx-shared-comment-0',
      author: 'fixture',
      author_label: 'Fixture participant ses_fixture_author_session',
      created_at: agoMin(90),
      text: 'Invitation: please join the shared strategy chat when convenient.',
    },
    {
      id: 'fx-shared-comment-1',
      author: 'fixture',
      author_label: 'Fixture alpha contributor',
      created_at: agoMin(85),
      text: [
        'STRATEGY_CAPTURE',
        'CAPTURE_KEY: cap-alpha-agree',
        'ACTOR: fixture-alpha',
        'MODEL: model-fixture-a',
        'POSITION: agree',
        'SUMMARY: Domain alpha agrees with the shared rollout baseline.',
        'EVIDENCE: Evidence note alpha: baseline latency within target.',
        'OPEN_QUESTION: Should the rollout pause during the fixture freeze?',
      ].join('\n'),
    },
    {
      id: 'fx-shared-comment-2',
      author: 'fixture',
      author_label: 'Fixture beta contributor',
      created_at: agoMin(80),
      text: [
        'STRATEGY_CAPTURE',
        'CAPTURE_KEY: cap-beta-amend',
        'ACTOR: fixture-beta',
        'MODEL: model-fixture-b',
        'POSITION: amend',
        'SUMMARY: Domain beta amends the rollout to stage the fixture migration.',
        'EVIDENCE: Evidence note beta: staged migration reduces risk.',
        'EVIDENCE: Evidence note beta: rollback drill passed.',
        'UNCERTAINTY: Staging window depends on fixture capacity (session ses_fixture_capture_session).',
      ].join('\n'),
    },
    {
      id: 'fx-shared-comment-3',
      author: 'fixture',
      author_label: 'Fixture gamma contributor',
      created_at: agoMin(75),
      text: [
        'STRATEGY_CAPTURE',
        'CAPTURE_KEY: cap-gamma-object',
        'ACTOR: fixture-gamma',
        'MODEL: model-fixture-c',
        'POSITION: object',
        'SUMMARY: Domain gamma objects to the shared freeze window.',
        'EVIDENCE: Evidence note gamma: freeze conflicts with scheduled maintenance.',
        'OPEN_QUESTION: Can the freeze move one week later?',
      ].join('\n'),
    },
    {
      id: 'fx-shared-comment-4',
      author: 'fixture',
      author_label: 'Fixture founder',
      created_at: agoMin(70),
      text: [
        'STRATEGY_CAPTURE',
        'CAPTURE_KEY: cap-founder-uncertain',
        'ACTOR: fixture-founder',
        'MODEL: model-fixture-lead',
        'POSITION: uncertain',
        'SUMMARY: Founder wants a reversible rollout with an explicit checkpoint.',
        'FOUNDER_DIRECTION: Prefer a reversible rollout with a checkpoint before the freeze.',
        'OPEN_QUESTION: Which checkpoint proves the rollout is safe?',
      ].join('\n'),
    },
    {
      id: 'fx-shared-comment-5',
      author: 'fixture',
      author_label: 'Fixture binding',
      created_at: agoMin(65),
      text: [
        'STRATEGY_BINDING',
        'SESSION: ses_fixture_shared_binding',
        'LOCATOR: op://fixture/shared/binding',
      ].join('\n'),
    },
    {
      id: 'fx-shared-comment-6',
      author: 'fixture',
      author_label: 'Fixture synthesizer',
      created_at: agoMin(60),
      text: [
        'STRATEGY_SYNTHESIS',
        'SYNTHESIS_KEY: syn-shared-1',
        'ACTOR: fixture-synthesizer',
        'MODEL: model-fixture-synth',
        'THROUGH: 6',
        'SUMMARY: Shared synthesis: adopt a reversible staged rollout with a checkpoint.',
        'EVIDENCE: Synthesis evidence: staged rollout keeps rollback available.',
        'EVIDENCE: Synthesis evidence: checkpoint metrics agreed across domains.',
        'OPEN_QUESTION: Confirm the checkpoint owner?',
      ].join('\n'),
    },
    {
      id: 'fx-shared-comment-7',
      author: 'fixture',
      author_label: 'Fixture alpha contributor',
      created_at: agoMin(50),
      text: [
        'STRATEGY_CAPTURE',
        'CAPTURE_KEY: cap-alpha-post',
        'ACTOR: fixture-alpha',
        'MODEL: model-fixture-a',
        'POSITION: agree',
        'SUMMARY: Domain alpha confirms the checkpoint proposal.',
        'EVIDENCE: Evidence note alpha: checkpoint metrics agreed.',
      ].join('\n'),
    },
    {
      id: 'fx-shared-comment-8',
      author: 'fixture',
      author_label: 'Fixture incomplete contributor',
      created_at: agoMin(40),
      text: [
        'STRATEGY_CAPTURE',
        'CAPTURE_KEY: cap-malformed',
        'ACTOR: fixture-incomplete',
        'SUMMARY: Incomplete contribution missing model and position.',
        'EVIDENCE: Evidence note incomplete: fields are missing.',
      ].join('\n'),
    },
  ]
  if (strategyFixture.laterContribution) {
    comments.push({
      id: 'fx-shared-comment-9',
      author: 'fixture',
      author_label: 'Fixture beta contributor',
      created_at: agoMin(1),
      text: [
        'STRATEGY_CAPTURE',
        'CAPTURE_KEY: cap-refresh-later',
        'ACTOR: fixture-beta',
        'MODEL: model-fixture-b',
        'POSITION: object',
        'SUMMARY: Later contribution surfaced after refresh: domain beta objects to the checkpoint date.',
        'EVIDENCE: Evidence note beta: checkpoint date conflicts with fixture rehearsal.',
        'OPEN_QUESTION: Should the checkpoint move one day earlier?',
      ].join('\n'),
    })
  }
  if (strategyFixture.mismatchSynthesis) {
    comments.push({
      id: 'fx-shared-comment-mismatch',
      author: 'fixture',
      author_label: 'Fixture synthesizer',
      created_at: agoMin(35),
      text: [
        'STRATEGY_SYNTHESIS',
        'SYNTHESIS_KEY: syn-shared-mismatch',
        'ACTOR: fixture-synthesizer',
        'MODEL: model-fixture-synth',
        'THROUGH: 99',
        'SUMMARY: Mismatched synthesis claims coverage beyond the available comments.',
        'EVIDENCE: Synthesis evidence: mismatch must be surfaced, never hidden.',
      ].join('\n'),
    })
  }
  return comments
}

/** Detail payloads for synthetic strategy records: related decisions come from blocks/blocked_by. */
const strategyDetailFor = (id) => {
  if (!strategyFixture.on || strategyFixture.mode === 'empty') return null
  if (strategyFixture.mode === 'unavailable' && id.startsWith('fx-strategy-')) return { unavailable: true }
  const extra = strategyBoardExtra()
  const rows = [...extra.allIssues, ...extra.closed, ...extra.deferred, ...extra.strategy]
  let row = rows.find((r) => r.id === id)
  if (!row && id === STRATEGY_DECISION_CLOSED.id) row = STRATEGY_DECISION_CLOSED
  if (!row && id === STRATEGY_DECISION_OPEN.id) row = STRATEGY_DECISION_OPEN
  if (!row) return null
  const related = {
    'fx-strategy-topic-alpha-open': {
      blocks: [
        { ...STRATEGY_DECISION_CLOSED, dependency_type: 'relates-to' },
        { ...STRATEGY_DECISION_OPEN, dependency_type: 'related' },
        { id: 'fx-201', title: ISSUE_TITLES['fx-201'], status: 'in_progress', dependency_type: 'blocks' },
      ],
      blocked_by: [],
    },
    'fx-strategy-topic-alpha-closed': {
      blocks: [{ ...STRATEGY_DECISION_CLOSED, dependency_type: 'relates-to' }],
      blocked_by: [],
    },
    'fx-strategy-topic-beta-deferred': {
      blocks: [],
      blocked_by: [{ ...STRATEGY_DECISION_OPEN, dependency_type: 'related' }],
    },
    'fx-strategy-topic-gamma-open': {
      blocks: [
        {
          id: 'fx-strategy-home-gamma',
          title: 'Strategy home — domain gamma',
          status: 'closed',
          dependency_type: 'relates-to',
        },
      ],
      blocked_by: [],
    },
    'fx-strategy-topic-shared': {
      blocks: [
        { id: 'fx-strategy-home-alpha', title: 'Strategy home — domain alpha', status: 'closed', dependency_type: 'relates-to' },
        { id: 'fx-strategy-home-beta', title: 'Strategy home — domain beta', status: 'closed', dependency_type: 'related' },
        { id: 'fx-strategy-home-gamma', title: 'Strategy home — domain gamma', status: 'closed', dependency_type: 'relates-to' },
      ],
      blocked_by: [
        {
          id: 'fx-strategy-related-sensitive',
          title: 'Related decision token=fixture-related-token',
          status: 'open',
          dependency_type: 'related',
        },
      ],
    },
  }[id] || { blocks: [], blocked_by: [] }
  const comments =
    id === 'fx-strategy-topic-shared'
      ? strategySharedComments()
      : id === 'fx-strategy-home-gamma'
        ? [
            {
              id: 'fx-gamma-home-capture',
              author: 'fixture',
              author_label: 'Fixture gamma home',
              created_at: agoMin(45),
              text: [
                'STRATEGY_CAPTURE',
                'CAPTURE_KEY: cap-home-gamma',
                'ACTOR: fixture-gamma-home',
                'MODEL: model-fixture-home',
                'POSITION: agree',
                'SUMMARY: Strategy home capture must not open a discussion reader.',
              ].join('\n'),
            },
          ]
        : []
  const sharedBoundary = id === 'fx-strategy-topic-shared'
  return {
    issue: {
      id: row.id,
      title: row.title,
      status: row.status,
      updated_at:
        sharedBoundary && strategyFixture.live ? strategySharedUpdatedAt() : row.updated_at || now(),
      labels: row.labels || [],
      ...(sharedBoundary
        ? {
            assignee: 'fixture-owner ses_fixture_owner_session',
            description:
              'Shared topic notes {"session_id":"fixture-desc-session"} token=fixture-desc-token see https://github.com/example/fixture/pull/12 and /private/fixture/notes.txt Safe description note.',
            metadata: STRATEGY_BOUNDARY_METADATA,
          }
        : {}),
    },
    comments,
    peer_reviews: sharedBoundary
      ? [
          {
            reviewer: 'fixture-reviewer',
            verdict: 'HOLD',
            sha: 'fixture-sha',
            summary: 'fixture-peer-review-raw-summary token=fixture-peer-token',
            blockers: ['fixture-peer-blocker'],
            notes: ['fixture-peer-note'],
            blocker_count: 1,
            created_at: agoMin(30),
          },
        ]
      : [],
    blocked_by: related.blocked_by,
    blocks: related.blocks,
  }
}/**
 * Synthetic read-only Strategy destination fixture, off until
 * `/__fixture/strategy-destination` switches it on and cleared by `/__fixture/reset`.
 * Generic synthetic domains (alpha/beta/gamma), participants, harnesses and hosts only.
 * Modes: populated, unknown, mismatch, stale, unbound, unavailable, empty.
 */
const STRATEGY_DEST_OBSERVED_AT = '2030-06-01T00:00:00.000Z'
const strategyDestinationFixture = { on: false, mode: 'populated', topicMode: 'populated', delta: false, indexMode: 'populated' }
const STRATEGY_DEST_MODES = ['populated', 'unknown', 'mismatch', 'stale', 'unbound', 'unavailable', 'empty']
const STRATEGY_DEST_TOPIC_MODES = ['populated', 'nosynthesis', 'ambiguous', 'unavailable']
const STRATEGY_DEST_INDEX_MODES = ['populated', 'partial', 'empty', 'malformed', 'unavailable', 'unconfigured']
const strategyDestPreference = (status, summary) => ({
  status,
  state: status === 'recorded' ? 'prefers' : 'unknown',
  summary: status === 'recorded' ? summary || null : null,
  updated_at: status === 'recorded' ? STRATEGY_DEST_OBSERVED_AT : null,
})
const strategyDestEmptyRequest = () => ({ rounds: [], invitations: [], pending: [], missing_first_takes: [] })
const strategyDestHome = (key, index, extra = {}) => {
  const title = 'Domain ' + key[0].toUpperCase() + key.slice(1) + ' home'
  return {
    id: 'fx-dest-home-' + key,
    slot: key,
    title,
    status: key === 'beta' ? 'deferred' : 'open',
    updated_at: STRATEGY_DEST_OBSERVED_AT,
    description: title + ' synthetic read-only home.',
    current_focus: 'Current focus for domain-' + key + ' (ses_fixture_dest_focus_must_not_render)',
    direction: 'Evidence-backed direction for domain-' + key,
    evidence_backed_direction: 'Evidence-backed direction for domain-' + key,
    founder_directions: ['Founder direction for domain-' + key],
    open_questions: ['Open question for domain-' + key + '?', { text: 'Evidence gap for domain-' + key }],
    evidence: [
      { summary: 'Evidence for domain-' + key, href: 'https://example.com/strategy/domain-' + key },
      'Second evidence line for domain-' + key,
    ],
    domain: 'domain-' + key,
    linked_topics: [
      {
        id: 'fx-dest-topic-' + key,
        title: 'Discussion topic for domain-' + key,
        alias: 'fx-dest-alias-' + key,
        status: key === 'gamma' ? 'closed' : 'open',
      },
      ...(key === 'alpha' || key === 'beta'
        ? [
            {
              id: 'fx-dest-topic-shared',
              title: 'Shared discussion topic — alpha and beta',
              alias: 'fx-dest-alias-shared',
              status: 'open',
            },
          ]
        : []),
    ],
    related_decisions: [
      { id: 'XD-00' + index, title: 'Decision for domain-' + key, status: 'accepted' },
    ],
    available: true,
    reason: null,
    stale: false,
    state: 'live',
    root_ref: 'fixture-dest-root-ref-must-not-render',
    ...extra,
  }
}
const strategyDestParticipant = (key, counterpart, extra = {}) => {
  const cap = key[0].toUpperCase() + key.slice(1)
  const binding = {
    slot: key + '-slot',
    revision: 3,
    state: 'live',
    alias: 'fixture-dest-binding-alias-must-not-render',
    role: 'role-' + key,
    agent: 'agent-' + key,
    harness: 'harness-' + key,
    host: 'host-' + key,
    app: 'app-' + key,
    is_fork: false,
    at: STRATEGY_DEST_OBSERVED_AT,
    stale: false,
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
    membership: 'joined',
    state: 'live',
    stale: false,
    latest_capture: {
      role: 'role-' + key,
      model: 'model-' + key,
      round_key: 'round-' + key + '-1',
      take: 'first',
      provenance: 'direct',
      created_at: STRATEGY_DEST_OBSERVED_AT,
      summary: cap + ' latest capture',
    },
    retained_viewpoint: {
      summary: cap + ' retained viewpoint',
      position: 'agree',
      model: 'model-' + key,
      role: 'role-' + key,
      updated_at: STRATEGY_DEST_OBSERVED_AT,
    },
    last_contribution: {
      summary: cap + ' contributed evidence',
      at: STRATEGY_DEST_OBSERVED_AT,
      role: 'role-' + key,
      actor: 'actor-' + key,
      model: 'model-' + key,
      round_key: 'round-' + key + '-1',
      take: 'first',
      provenance: 'direct',
    },
    open_request: strategyDestEmptyRequest(),
    preference: strategyDestPreference('recorded', 'Option for ' + key),
    root_ref: 'fixture-dest-root-ref-must-not-render',
    session_id: 'ses_fixture_dest_participant_must_not_render',
    ...extra,
  }
}
const strategyDestUnbound = (key, counterpart) =>
  strategyDestParticipant(key, counterpart, {
    bound: false,
    binding: null,
    bindings: [],
    membership: 'left',
    state: 'unbound',
    stale: false,
    latest_capture: null,
    retained_viewpoint: null,
    last_contribution: null,
    open_request: strategyDestEmptyRequest(),
    preference: strategyDestPreference('not_recorded'),
  })
const strategyDestUnknown = (key, counterpart) =>
  strategyDestParticipant(key, counterpart, {
    bound: false,
    ambiguous: false,
    binding: null,
    bindings: [],
    membership: 'unknown',
    state: 'unknown',
    stale: false,
    latest_capture: null,
    retained_viewpoint: null,
    last_contribution: null,
    open_request: strategyDestEmptyRequest(),
    preference: strategyDestPreference('not_recorded'),
  })
const strategyDestStale = (key, counterpart) =>
  strategyDestParticipant(key, counterpart, {
    binding: { ...strategyDestParticipant(key, counterpart).binding, state: 'stale', stale: true },
    bindings: [{ ...strategyDestParticipant(key, counterpart).binding, state: 'stale', stale: true }],
    membership: 'paused',
    state: 'stale',
    stale: true,
  })
const strategyDestMismatch = (key, counterpart) => {
  const base = strategyDestParticipant(key, counterpart)
  const binding = {
    ...base.binding,
    harness: 'harness-' + key + '-observed',
    host: 'host-' + key + '-observed',
  }
  return {
    ...base,
    binding,
    bindings: [binding],
  }
}
const strategyDestParticipants = (mode) => {
  const pairs = [
    ['alpha', 'role-beta'],
    ['beta', 'role-alpha'],
    ['gamma', 'role-delta'],
    ['delta', 'role-gamma'],
    ['epsilon', 'role-zeta'],
    ['zeta', 'role-epsilon'],
  ]
  if (mode === 'unknown') return pairs.map(([key, counterpart]) => strategyDestUnknown(key, counterpart))
  if (mode === 'mismatch') return pairs.map(([key, counterpart]) => strategyDestMismatch(key, counterpart))
  if (mode === 'stale') return pairs.map(([key, counterpart]) => strategyDestStale(key, counterpart))
  if (mode === 'unbound') return pairs.map(([key, counterpart]) => strategyDestUnbound(key, counterpart))
  const participants = pairs.map(([key, counterpart]) => strategyDestParticipant(key, counterpart))
  const byRole = Object.fromEntries(participants.map((p) => [p.role, p]))
  const alpha = byRole['role-alpha']
  alpha.latest_capture = { ...alpha.latest_capture, model: 'model-alpha-current' }
  alpha.last_contribution = {
    ...alpha.last_contribution,
    summary: 'Alpha historical contribution',
    model: 'model-alpha-history',
    actor: 'actor-alpha-history',
  }
  alpha.retained_viewpoint = {
    ...alpha.retained_viewpoint,
    summary: 'Alpha retained viewpoint',
    model: 'model-alpha-original',
    position: 'agree',
  }
  alpha.open_request = {
    rounds: [
      {
        round_key: 'round-alpha-1',
        mode: 'first-pass',
        pending: ['role-beta'],
        missing_first_takes: ['role-beta'],
      },
    ],
    invitations: [{ role: 'role-beta', state: 'pending' }],
    pending: ['role-beta'],
    missing_first_takes: ['role-beta'],
  }
  alpha.preference = strategyDestPreference('recorded', 'Option A')
  const beta = byRole['role-beta']
  beta.latest_capture = { ...beta.latest_capture, model: 'model-beta-current' }
  beta.last_contribution = {
    ...beta.last_contribution,
    summary: 'Beta relayed follow-up',
    model: 'model-beta-history',
    take: 'followup',
    provenance: 'relayed',
    relayed_from: 'role-alpha',
  }
  beta.retained_viewpoint = {
    ...beta.retained_viewpoint,
    summary: 'Beta retained viewpoint',
    position: 'amend',
    model: 'model-beta-original',
  }
  const betaBinding = {
    ...beta.binding,
    harness: 'harness-beta-observed',
    host: 'host-beta-observed',
  }
  beta.binding = betaBinding
  beta.bindings = [betaBinding]
  beta.preference = strategyDestPreference('unknown')
  const gamma = byRole['role-gamma']
  gamma.latest_capture = { ...gamma.latest_capture, model: 'model-gamma-current' }
  gamma.last_contribution = {
    ...gamma.last_contribution,
    summary: 'Gamma historical note',
    model: 'model-gamma-history',
  }
  gamma.retained_viewpoint = {
    ...gamma.retained_viewpoint,
    summary: 'Gamma retained viewpoint',
    position: 'uncertain',
    model: 'model-gamma-original',
  }
  const gammaBinding = { ...gamma.binding, state: 'stale', stale: true }
  gamma.binding = gammaBinding
  gamma.bindings = [gammaBinding]
  gamma.membership = 'paused'
  gamma.state = 'stale'
  gamma.stale = true
  gamma.preference = strategyDestPreference('recorded', 'Option C')
  const delta = byRole['role-delta']
  delta.bound = false
  delta.binding = null
  delta.bindings = []
  delta.membership = 'left'
  delta.state = 'unbound'
  delta.latest_capture = null
  delta.retained_viewpoint = null
  delta.last_contribution = null
  delta.preference = strategyDestPreference('not_recorded')
  const epsilon = byRole['role-epsilon']
  epsilon.bound = false
  epsilon.binding = null
  epsilon.bindings = []
  epsilon.membership = 'unknown'
  epsilon.state = 'unknown'
  epsilon.latest_capture = null
  epsilon.retained_viewpoint = null
  epsilon.last_contribution = null
  epsilon.preference = strategyDestPreference('unknown')
  const zeta = byRole['role-zeta']
  const secondBinding = { ...zeta.binding, slot: 'zeta-slot-2', state: 'ambiguous' }
  zeta.binding = { ...zeta.binding, state: 'ambiguous' }
  zeta.bindings = [zeta.binding, secondBinding]
  zeta.ambiguous = true
  zeta.state = 'ambiguous'
  zeta.preference = strategyDestPreference('recorded', 'Option D')
  return participants
}
const strategyDestCollaborators = () => [
  {
    role: 'role-alpha',
    display: 'Alpha Lead',
    slot: 'alpha',
    agent: 'agent-alpha',
    harness: 'harness-alpha',
    available: true,
    capability: 'board-only',
    capability_reason: 'Harness supports board readback only; continue in the native Desktop app.',
    state: 'bound',
    handoff: {
      label: 'Continue in native Desktop app',
      instructions:
        'Read-only here. Continue this strategy conversation in your native Desktop app through the Beads strategy forum; Amaryl does not host a live strategy chat for this harness.',
    },
    current_conversation: {
      conversation_key: 'fx-dest-conv-alpha-current',
      app: 'Desktop',
      profile: 'profile-alpha',
      alias: 'alias-alpha',
      state: 'active',
      status: 'open',
      actor: 'actor-alpha',
      created_at: STRATEGY_DEST_TOPIC_AT,
      binding_revision: 2,
      comment_revision: 3,
      is_current: true,
    },
    conversation_history: [
      {
        conversation_key: 'fx-dest-conv-alpha-old',
        app: 'Desktop',
        profile: 'profile-alpha',
        alias: 'alias-alpha-old',
        state: 'replaced',
        status: 'closed',
        is_fork: true,
        replaced_by: { app: 'Desktop', profile: 'profile-alpha', alias: 'alias-alpha' },
      },
    ],
    replaced_conversations: [
      {
        conversation_key: 'fx-dest-conv-alpha-old',
        app: 'Desktop',
        profile: 'profile-alpha',
        alias: 'alias-alpha-old',
        state: 'replaced',
        status: 'closed',
        is_fork: true,
      },
    ],
    positions: [
      {
        target: 'fx-dest-topic-alpha',
        target_title: 'Discussion topic for domain-alpha',
        role: 'role-alpha',
        summary: 'Alpha collaborator position: test the rollback path before rollout.',
        open_question: 'Which alpha constraint matters most?',
        call_for_evidence: 'Rollback test evidence',
        uncertainty: 'Cost range unverified',
        position: 'agree',
        take: 'first',
        provenance: 'direct',
        round_key: 'round-alpha-1',
        created_at: STRATEGY_DEST_TOPIC_AT,
        evidence: ['Alpha evidence one'],
        authority_references: ['XD-101'],
      },
    ],
    evidence: ['Alpha evidence one'],
    open_obligations: [
      {
        role: 'role-beta',
        topic: 'fx-dest-topic-alpha',
        kind: 'reply',
        summary: 'Beta still owes a reply on rollback cost.',
        outstanding: true,
        deadline: '2030-06-05',
      },
    ],
    open_questions: ['Should the rollback path be tested?'],
    history_count: 1,
    replaced_count: 1,
    live_chat_enabled: true,
    session_id: 'ses_fixture_collab_must_not_render',
    root_ref: 'fixture-collab-root-ref-must-not-render',
    transcript: 'transcript-fixture-collab-must-not-render',
    locator: '/var/fixture/collab-secret',
  },
  {
    role: 'role-beta',
    display: 'Beta Lead',
    slot: 'beta',
    agent: 'agent-beta',
    harness: 'harness-beta',
    available: true,
    capability: 'board-only',
    capability_reason: 'Harness supports board readback only; continue in the native Desktop app.',
    state: 'bound',
    handoff: {
      label: 'Continue in native Desktop app',
      instructions:
        'Read-only here. Continue this strategy conversation in your native Desktop app through the Beads strategy forum; Amaryl does not host a live strategy chat for this harness.',
    },
    current_conversation: {
      conversation_key: 'fx-dest-conv-beta-current',
      app: 'Desktop',
      profile: 'profile-beta',
      alias: 'alias-beta',
      state: 'active',
      status: 'open',
      actor: 'actor-beta',
      created_at: STRATEGY_DEST_TOPIC_AT,
      binding_revision: 2,
      comment_revision: 2,
      is_current: true,
    },
    conversation_history: [],
    replaced_conversations: [],
    positions: [
      {
        target: 'fx-dest-topic-alpha',
        target_title: 'Discussion topic for domain-alpha',
        role: 'role-beta',
        summary: 'Beta collaborator position: object on cost grounds pending rollback test.',
        open_question: 'Should the rollback path be tested?',
        position: 'object',
        take: 'first',
        provenance: 'guest',
        guest: true,
        round_key: 'round-alpha-1',
        created_at: STRATEGY_DEST_TOPIC_AT,
        evidence: ['Beta evidence one'],
        authority_references: [],
      },
    ],
    evidence: ['Beta evidence one'],
    open_obligations: [],
    open_questions: ['Should the rollback path be tested?'],
    history_count: 0,
    replaced_count: 0,
    live_chat_enabled: true,
    session_id: 'ses_fixture_collab_must_not_render',
    root_ref: 'fixture-collab-root-ref-must-not-render',
    transcript: 'transcript-fixture-collab-must-not-render',
    locator: '/var/fixture/collab-secret',
  },
  {
    role: 'role-gamma',
    display: 'Gamma Lead',
    slot: 'gamma',
    agent: 'agent-gamma',
    harness: 'harness-gamma',
    available: false,
    capability: 'unavailable',
    capability_reason: 'helper_failed',
    reason: 'helper_failed',
    state: 'unavailable',
    handoff: {
      label: 'Capability unavailable',
      instructions:
        'Collaborator capability is unavailable because the strategy helper did not return a collaborator projection.',
    },
    current_conversation: null,
    conversation_history: [],
    replaced_conversations: [],
    positions: [],
    evidence: [],
    open_obligations: [],
    open_questions: [],
    history_count: 0,
    replaced_count: 0,
    live_chat_enabled: true,
    session_id: 'ses_fixture_collab_must_not_render',
    root_ref: 'fixture-collab-root-ref-must-not-render',
    transcript: 'transcript-fixture-collab-must-not-render',
    locator: '/var/fixture/collab-secret',
  },
]
const strategyDestinationOverview = () => {
  if (!strategyDestinationFixture.on) {
    return { available: false, reason: 'helper_unconfigured', observed_at: STRATEGY_DEST_OBSERVED_AT }
  }
  const mode = strategyDestinationFixture.mode
  if (mode === 'unavailable') {
    return { available: false, reason: 'helper_unavailable', observed_at: STRATEGY_DEST_OBSERVED_AT }
  }
  if (mode === 'empty') {
    return { available: true, observed_at: STRATEGY_DEST_OBSERVED_AT, homes: [], participants: [] }
  }
  const homeState = mode === 'unknown' ? 'unknown' : mode === 'stale' ? 'stale' : 'live'
  const homes =
    mode === 'populated'
      ? [
          strategyDestHome('alpha', 1),
          strategyDestHome('beta', 2),
          strategyDestHome('gamma', 3, { state: 'stale', stale: true }),
        ]
      : [
          strategyDestHome('alpha', 1, { state: homeState, stale: mode === 'stale' }),
          strategyDestHome('beta', 2, { state: homeState, stale: mode === 'stale' }),
          strategyDestHome('gamma', 3, { state: homeState, stale: mode === 'stale' }),
        ]
  return {
    available: true,
    observed_at: STRATEGY_DEST_OBSERVED_AT,
    homes,
    participants: strategyDestParticipants(mode),
    collaborators: mode === 'populated' ? strategyDestCollaborators() : [],
  }
}
const STRATEGY_DEST_TOPIC_AT = STRATEGY_DEST_OBSERVED_AT
const strategyDestTopicHome = (key) => ({
  id: 'fx-dest-home-' + key,
  title: 'Domain ' + key[0].toUpperCase() + key.slice(1) + ' home',
  domain: 'domain-' + key,
  slot: key,
  status: key === 'beta' ? 'deferred' : 'open',
})
const strategyDestTopicParticipant = (key, counterpart, extra = {}) => ({
  ...strategyDestParticipant(key, counterpart),
  revision: 2,
  checkpoint: 1,
  comment_revision: 2,
  ...extra,
})
const strategyDestCapture = (id, key, extra = {}) => ({
  capture_key: 'fx-dest-cap-' + id,
  role: 'role-' + key,
  display: key[0].toUpperCase() + key.slice(1) + ' Lead',
  actor: 'actor-' + key,
  model: 'model-' + key + '-first',
  client: 'client-' + key,
  round_key: 'round-' + key + '-1',
  take: 'first',
  provenance: 'direct',
  relayed_from: null,
  position: 'agree',
  summary: 'Synthetic contribution ' + id + ' for domain-' + key + '.',
  created_at: STRATEGY_DEST_TOPIC_AT,
  comment_revision: 1,
  binding_revision: null,
  legacy: false,
  attribution_missing: false,
  attributed: true,
  malformed: false,
  evidence: [],
  ...extra,
})
const strategyDestSynthesis = (id, key, extra = {}) => ({
  synthesis_key: 'fx-dest-syn-' + id,
  summary: 'Synthetic synthesis ' + id + ' for domain-' + key + '.',
  through: 2,
  coverage: 'Covers comments through #2',
  actor: 'actor-' + key,
  model: 'model-' + key + '-synth',
  role: 'role-' + key,
  created_at: STRATEGY_DEST_TOPIC_AT,
  revision: 1,
  comment_revision: 1,
  provenance: 'direct',
  relayed_from: null,
  legacy: false,
  attribution_missing: false,
  attributed: true,
  malformed: false,
  evidence: [],
  open_questions: [],
  uncertainties: [],
  implications: [],
  ...extra,
})
const strategyDestRound = (id, key, extra = {}) => ({
  round_key: 'round-' + id,
  mode: 'first-pass',
  participants: ['role-' + key],
  evidence: [],
  question: 'Synthetic question ' + id + ' for domain-' + key + '?',
  summary: 'Synthetic round marker ' + id + '.',
  revision: 1,
  actor: 'actor-' + key,
  model: 'model-' + key + '-synth',
  at: STRATEGY_DEST_TOPIC_AT,
  first_takes: [],
  first_take_roles: [],
  missing_first_takes: [],
  relayed: false,
  complete: true,
  ...extra,
})
const strategyDestTopicFixtures = () => {
  const alphaFirstAlpha = strategyDestCapture('alpha-first-alpha', 'alpha', {
    summary:
      'Alpha first take: independent position on the alpha question. Note ses_fixture_dest_topic_must_not_render /var/fixture/secret',
    comment_revision: 1,
    evidence: ['Alpha evidence one'],
    open_question: 'Which alpha constraint matters most?',
  })
  const alphaFirstBeta = strategyDestCapture('alpha-first-beta', 'beta', {
    actor: 'guest-beta',
    model: 'model-beta-first',
    take: 'first',
    provenance: 'guest',
    guest: true,
    position: 'object',
    summary: 'Beta first take: objects to the alpha rollout on cost grounds (guest note).',
    comment_revision: 2,
    evidence: ['Beta evidence one'],
    uncertainty: 'Cost range unverified',
  })
  const alphaFollowupBeta = strategyDestCapture('alpha-followup-beta', 'beta', {
    actor: 'actor-beta',
    model: 'model-beta-follow',
    round_key: 'round-alpha-2',
    take: 'followup',
    provenance: 'relayed',
    relayed_from: 'role-alpha',
    position: 'amend',
    summary: 'Beta informed follow-up after alpha relay: amend the rollout with a rollback test.',
    comment_revision: 3,
    evidence: ['Alpha evidence one'],
    open_question: 'Should the rollback path be tested?',
  })
  const alphaDelta = strategyDestCapture('alpha-delta', 'alpha', {
    model: 'model-alpha-follow',
    round_key: 'round-alpha-2',
    take: 'followup',
    provenance: 'direct',
    position: 'agree',
    summary: 'Alpha follow-up after checkpoint: accepts the rollback test.',
    comment_revision: 4,
    evidence: ['Alpha delta evidence'],
  })
  const alphaStandalone = strategyDestCapture('alpha-standalone', 'alpha', {
    role: '',
    display: '',
    actor: 'actor-standalone',
    model: 'model-standalone',
    position: 'agree',
    take: 'first',
    summary: 'Alpha standalone contribution attributed only by author actor-standalone.',
    comment_revision: 3,
    evidence: ['Standalone evidence'],
  })
  const alphaSyn1 = strategyDestSynthesis('alpha-1', 'alpha', {
    summary: 'Initial alpha synthesis from first takes.',
    through: 2,
    coverage: 'Covers comments through #2',
    revision: 1,
    comment_revision: 1,
    evidence: ['Alpha evidence one'],
    open_question: 'Which alpha constraint matters most?',
    implications: ['Initial alpha implication'],
  })
  const alphaSyn2 = strategyDestSynthesis('alpha-2', 'alpha', {
    summary: 'Updated alpha synthesis: first takes diverge on cost and a rollback test is open.',
    through: 3,
    coverage: 'Covers comments through #3',
    revision: 2,
    comment_revision: 3,
    evidence: ['Alpha evidence one', 'Beta evidence one'],
    open_questions: ['Should the rollback path be tested?'],
    implications: ['Rollback test is the next implication for domain alpha'],
  })
  const alphaRound1 = strategyDestRound('alpha-1', 'alpha', {
    mode: 'first-pass',
    participants: ['role-alpha', 'role-beta'],
    question: 'Should domain alpha roll out first?',
    summary: 'First-pass round collected independent takes.',
    revision: 1,
    first_takes: [alphaFirstAlpha, alphaFirstBeta],
    first_take_roles: ['role-alpha', 'role-beta'],
    missing_first_takes: [],
    relayed: false,
    complete: true,
  })
  const alphaRound2 = strategyDestRound('alpha-2', 'alpha', {
    mode: 'followup',
    participants: ['role-alpha', 'role-beta'],
    question: 'What should the rollback test cover?',
    summary: 'Informed follow-up round after relay.',
    revision: 2,
    actor: 'actor-beta',
    model: 'model-beta-follow',
    first_takes: [],
    first_take_roles: [],
    missing_first_takes: [],
    relayed: true,
    complete: false,
  })

  const betaFirstBeta = strategyDestCapture('beta-first-beta', 'beta', {
    summary: 'Beta first take: independent position on the beta question.',
    comment_revision: 1,
    evidence: ['Beta shared evidence'],
    open_question: 'Which beta budget line is fixed?',
  })
  const betaFollowupBeta = strategyDestCapture('beta-followup-beta', 'beta', {
    actor: 'actor-beta',
    model: 'model-beta-follow',
    round_key: 'round-beta-2',
    take: 'followup',
    provenance: 'relayed',
    relayed_from: 'role-gamma',
    position: 'agree',
    summary: 'Beta informed follow-up after gamma relay.',
    comment_revision: 2,
    evidence: ['Beta shared evidence'],
    uncertainty: 'Beta timing uncertain',
  })
  const betaSyn = strategyDestSynthesis('beta-1', 'beta', {
    summary: 'Beta synthesis: one first take received, one participant missing.',
    through: 1,
    coverage: 'Covers comments through #1',
    revision: 1,
    comment_revision: 1,
    evidence: ['Beta shared evidence'],
    open_questions: ['What does delta add?'],
    implications: ['Delta missing first take blocks beta synthesis'],
  })
  const betaRound = strategyDestRound('beta-1', 'beta', {
    mode: 'first-pass',
    participants: ['role-beta', 'role-delta'],
    question: 'Should domain beta adopt the shared option?',
    summary: 'Beta first-pass round with a missing first take.',
    revision: 1,
    first_takes: [betaFirstBeta],
    first_take_roles: ['role-beta'],
    missing_first_takes: ['role-delta'],
    relayed: false,
    complete: false,
  })

  const gammaFirstGamma = strategyDestCapture('gamma-first-gamma', 'gamma', {
    summary: 'Gamma first take: independent position on the gamma question.',
    comment_revision: 1,
    evidence: ['Gamma evidence one'],
    open_question: 'Which gamma risk is accepted?',
  })
  const gammaFirstZeta = strategyDestCapture('gamma-first-zeta', 'zeta', {
    actor: 'actor-zeta',
    model: 'model-zeta-first',
    position: 'uncertain',
    summary: 'Gamma zeta first take: uncertain about gamma sequencing.',
    comment_revision: 2,
    evidence: ['Gamma evidence two'],
    uncertainty: 'Sequencing risk',
  })
  const gammaSyn = strategyDestSynthesis('gamma-1', 'gamma', {
    summary: 'Gamma synthesis: first takes agree on sequencing with one uncertainty.',
    through: 2,
    coverage: 'Covers comments through #2',
    revision: 1,
    comment_revision: 2,
    evidence: ['Gamma evidence one', 'Gamma evidence two'],
    open_question: 'Which gamma risk is accepted?',
    implications: ['Gamma sequencing implication'],
  })
  const gammaRound = strategyDestRound('gamma-1', 'gamma', {
    mode: 'first-pass',
    participants: ['role-gamma', 'role-zeta'],
    question: 'Should domain gamma sequence the change?',
    summary: 'Gamma first-pass round complete.',
    revision: 1,
    first_takes: [gammaFirstGamma, gammaFirstZeta],
    first_take_roles: ['role-gamma', 'role-zeta'],
    missing_first_takes: [],
    relayed: false,
    complete: true,
  })

  const sharedFirstAlpha = strategyDestCapture('shared-first-alpha', 'alpha', {
    summary: 'Shared first take alpha: independent position on the shared question.',
    comment_revision: 1,
    evidence: ['Shared evidence alpha'],
  })
  const sharedFirstBeta = strategyDestCapture('shared-first-beta', 'beta', {
    summary: 'Shared first take beta: independent position on the shared question.',
    comment_revision: 2,
    evidence: ['Shared evidence beta'],
  })
  const sharedFollowupAlpha = strategyDestCapture('shared-followup-alpha', 'alpha', {
    model: 'model-alpha-follow',
    round_key: 'round-shared-2',
    take: 'followup',
    provenance: 'relayed',
    relayed_from: 'role-beta',
    position: 'amend',
    summary: 'Shared follow-up alpha after beta relay: amend the shared option.',
    comment_revision: 3,
    evidence: ['Shared evidence beta'],
  })
  const sharedSyn = strategyDestSynthesis('shared-1', 'alpha', {
    summary: 'Shared synthesis: both first takes agree and a follow-up amends the shared option.',
    through: 2,
    coverage: 'Covers comments through #2',
    revision: 1,
    comment_revision: 3,
    evidence: ['Shared evidence alpha', 'Shared evidence beta'],
    implications: ['Shared implication for alpha and beta'],
  })
  const sharedRound = strategyDestRound('shared-1', 'alpha', {
    mode: 'first-pass',
    participants: ['role-alpha', 'role-beta'],
    question: 'What should alpha and beta share?',
    summary: 'Shared first-pass round complete.',
    revision: 1,
    first_takes: [sharedFirstAlpha, sharedFirstBeta],
    first_take_roles: ['role-alpha', 'role-beta'],
    missing_first_takes: [],
    relayed: false,
    complete: true,
  })

  const delta = strategyDestinationFixture.delta
  const alphaCaptures = delta
    ? [alphaFirstAlpha, alphaFirstBeta, alphaFollowupBeta, alphaStandalone, alphaDelta]
    : [alphaFirstAlpha, alphaFirstBeta, alphaFollowupBeta, alphaStandalone]
  const alphaLater = delta ? [alphaFollowupBeta, alphaDelta] : [alphaFollowupBeta]
  const alphaRevision = delta ? 4 : 3

  return {
    'fx-dest-topic-alpha': {
      available: true,
      observed_at: STRATEGY_DEST_TOPIC_AT,
      issue_id: 'fx-dest-topic-alpha',
      title: 'Discussion topic for domain-alpha',
      alias: 'fx-dest-alias-alpha',
      domain: 'domain-alpha',
      revision: alphaRevision,
      since_revision: null,
      status: 'open',
      synthesis: alphaSyn2,
      current_synthesis: alphaSyn2,
      syntheses: [alphaSyn1, alphaSyn2],
      captures: alphaCaptures,
      deltas: alphaLater,
      uncovered_deltas: alphaLater,
      later_deltas: alphaLater,
      new_captures: [],
      new_syntheses: [],
      dissent: [alphaFirstBeta, alphaFollowupBeta],
      open_questions: ['Which alpha constraint matters most?', 'Should the rollback path be tested?'],
      uncertainties: ['Cost range unverified'],
      evidence: ['Alpha evidence one', 'Beta evidence one'],
      version_history: [
        { version: 1, revision: 1, at: STRATEGY_DEST_TOPIC_AT, summary: 'First alpha synthesis version recorded.', actor: 'actor-alpha', model: 'model-alpha-synth' },
        { version: 2, revision: 3, at: STRATEGY_DEST_TOPIC_AT, summary: 'Second alpha synthesis version recorded.', actor: 'actor-alpha', model: 'model-alpha-synth' },
      ],
      homes: [strategyDestTopicHome('alpha')],
      home_slots: ['alpha'],
      participants: [
        strategyDestTopicParticipant('alpha', 'role-beta', { revision: alphaRevision, checkpoint: 2, comment_revision: alphaRevision }),
        strategyDestTopicParticipant('beta', 'role-alpha', { revision: alphaRevision, checkpoint: 2, comment_revision: alphaRevision }),
      ],
      rounds: [alphaRound1, alphaRound2],
      memberships: ['role-alpha (joined)', 'role-beta (joined)'],
      invitations: ['role-beta (accepted)'],
      invitation_state: 'accepted',
      approval: null,
      approval_asserted: false,
      session_id: 'ses_fixture_dest_topic_must_not_render',
      root_ref: 'fixture-dest-topic-root-ref-must-not-render',
    },
    'fx-dest-topic-beta': {
      available: true,
      observed_at: STRATEGY_DEST_TOPIC_AT,
      issue_id: 'fx-dest-topic-beta',
      title: 'Discussion topic for domain-beta',
      alias: 'fx-dest-alias-beta',
      domain: 'domain-beta',
      revision: 2,
      since_revision: null,
      status: 'open',
      synthesis: betaSyn,
      current_synthesis: betaSyn,
      syntheses: [betaSyn],
      captures: [betaFirstBeta, betaFollowupBeta],
      deltas: [betaFollowupBeta],
      uncovered_deltas: [betaFollowupBeta],
      later_deltas: [betaFollowupBeta],
      new_captures: [],
      new_syntheses: [],
      dissent: [],
      open_questions: ['Which beta budget line is fixed?', 'What does delta add?'],
      uncertainties: ['Beta timing uncertain'],
      evidence: ['Beta shared evidence'],
      version_history: [
        { version: 1, revision: 1, at: STRATEGY_DEST_TOPIC_AT, summary: 'Beta synthesis version recorded.', actor: 'actor-beta', model: 'model-beta-synth' },
      ],
      homes: [strategyDestTopicHome('beta')],
      home_slots: ['beta'],
      participants: [
        strategyDestTopicParticipant('beta', 'role-alpha', { revision: 2, checkpoint: 1, comment_revision: 2 }),
        strategyDestTopicParticipant('delta', 'role-gamma', { revision: 2, checkpoint: 1, comment_revision: 1 }),
      ],
      rounds: [betaRound],
      memberships: ['role-beta (joined)', 'role-delta (paused)'],
      invitations: ['role-delta (pending)'],
      invitation_state: 'pending',
      approval: null,
      approval_asserted: false,
    },
    'fx-dest-topic-gamma': {
      available: true,
      observed_at: STRATEGY_DEST_TOPIC_AT,
      issue_id: 'fx-dest-topic-gamma',
      title: 'Discussion topic for domain-gamma',
      alias: 'fx-dest-alias-gamma',
      domain: 'domain-gamma',
      revision: 2,
      since_revision: null,
      status: 'closed',
      dispatch: false,
      synthesis: gammaSyn,
      current_synthesis: gammaSyn,
      syntheses: [gammaSyn],
      captures: [gammaFirstGamma, gammaFirstZeta],
      deltas: [],
      uncovered_deltas: [],
      later_deltas: [],
      new_captures: [],
      new_syntheses: [],
      dissent: [gammaFirstZeta],
      open_questions: ['Which gamma risk is accepted?'],
      uncertainties: ['Sequencing risk'],
      evidence: ['Gamma evidence one', 'Gamma evidence two'],
      version_history: [
        { version: 1, revision: 2, at: STRATEGY_DEST_TOPIC_AT, summary: 'Gamma synthesis version recorded.', actor: 'actor-gamma', model: 'model-gamma-synth' },
      ],
      homes: [strategyDestTopicHome('gamma')],
      home_slots: ['gamma'],
      participants: [
        strategyDestTopicParticipant('gamma', 'role-delta', { revision: 2, checkpoint: 1, comment_revision: 2 }),
        strategyDestTopicParticipant('zeta', 'role-epsilon', { revision: 2, checkpoint: 1, comment_revision: 2 }),
      ],
      rounds: [gammaRound],
      memberships: ['role-gamma (joined)', 'role-zeta (joined)'],
      invitations: [],
      invitation_state: 'none',
      approval: null,
      approval_asserted: false,
    },
    'fx-dest-topic-shared': {
      available: true,
      observed_at: STRATEGY_DEST_TOPIC_AT,
      issue_id: 'fx-dest-topic-shared',
      title: 'Shared discussion topic — alpha and beta',
      alias: 'fx-dest-alias-shared',
      domain: 'domain-alpha, domain-beta',
      revision: 3,
      since_revision: null,
      status: 'open',
      synthesis: sharedSyn,
      current_synthesis: sharedSyn,
      syntheses: [sharedSyn],
      captures: [sharedFirstAlpha, sharedFirstBeta, sharedFollowupAlpha],
      deltas: [sharedFollowupAlpha],
      uncovered_deltas: [sharedFollowupAlpha],
      later_deltas: [sharedFollowupAlpha],
      new_captures: [],
      new_syntheses: [],
      dissent: [sharedFollowupAlpha],
      open_questions: ['What should alpha and beta share?'],
      uncertainties: [],
      evidence: ['Shared evidence alpha', 'Shared evidence beta'],
      version_history: [
        { version: 1, revision: 3, at: STRATEGY_DEST_TOPIC_AT, summary: 'Shared synthesis version recorded.', actor: 'actor-alpha', model: 'model-alpha-synth' },
      ],
      homes: [strategyDestTopicHome('alpha'), strategyDestTopicHome('beta')],
      home_slots: ['alpha', 'beta'],
      participants: [
        strategyDestTopicParticipant('alpha', 'role-beta', { revision: 3, checkpoint: 2, comment_revision: 3 }),
        strategyDestTopicParticipant('beta', 'role-alpha', { revision: 3, checkpoint: 2, comment_revision: 3 }),
      ],
      rounds: [sharedRound],
      memberships: ['role-alpha (joined)', 'role-beta (joined)'],
      invitations: [],
      invitation_state: 'none',
      approval: null,
      approval_asserted: false,
    },
  }
}
const strategyDestinationIndexEntries = () => [
  {
    id: 'XD-101',
    anchor: 'xd-101',
    title: 'Decision — domain alpha rollout',
    status: 'accepted',
    source: {
      label: 'Fixture decision record',
      href: 'https://example.com/decisions/XD-101',
      version: 'v2',
      reference: 'fixture-ref-101',
    },
    what_it_decides: 'Accept the domain alpha rollout with a rollback test.',
    what_it_proposes: '',
    evidence: ['Alpha evidence one', 'Alpha evidence two'],
    unknowns: ['Cost range unverified'],
    status_change_rule: 'Revisit when evidence changes.',
    reference_bead: 'fx-rec-101.',
    domains: [
      {
        domain: 'domain-alpha',
        disposition: 'adopted',
        pinned_evidence: 'Alpha evidence one',
        owner: 'fixture-owner-alpha',
        owner_reference: 'fixture-ref-alpha',
        smallest_independent_test: 'rollback test',
      },
      {
        domain: 'domain-beta',
        disposition: 'adapted',
        pinned_evidence: 'Beta evidence one',
        owner: 'fixture-owner-beta',
        owner_reference: 'fixture-ref-beta',
        smallest_independent_test: 'beta smoke test',
      },
      {
        domain: 'domain-delta',
        disposition: 'rejected',
        pinned_evidence: 'Delta evidence one',
        owner: 'fixture-owner-delta',
        owner_reference: 'fixture-ref-delta',
        smallest_independent_test: 'delta negative test',
      },
      {
        domain: 'domain-epsilon',
        disposition: 'not applicable',
        pinned_evidence: '',
        owner: '',
        owner_reference: '',
        smallest_independent_test: '',
      },
      {
        domain: 'domain-zeta',
        disposition: 'unknown',
        pinned_evidence: '',
        owner: '',
        owner_reference: 'fixture-ref-zeta',
        smallest_independent_test: 'unknown disposition test',
      },
    ],
  },
  {
    id: 'XD-103',
    anchor: 'xd-103',
    title: 'Decision — domain gamma old rollout',
    status: 'superseded',
    source: {
      label: 'Archived decision record',
      href: null,
      version: 'v1',
      reference: 'archive/XD-103.md',
    },
    what_it_decides: 'Old gamma rollout decision kept for history.',
    what_it_proposes: '',
    evidence: ['Gamma historical evidence'],
    unknowns: [],
    status_change_rule: 'Superseded by XD-101.',
    reference_bead: null,
    domains: [
      {
        domain: 'domain-gamma',
        disposition: 'rejected',
        pinned_evidence: 'Gamma historical evidence',
        owner: '',
        owner_reference: 'fixture-ref-gamma-old',
        smallest_independent_test: 'gamma old test',
      },
    ],
  },
  {
    id: 'XD-102',
    anchor: 'xd-102',
    title: 'Proposal — domain beta budget',
    status: 'proposal',
    source: {
      label: 'Fixture proposal record',
      href: 'https://example.com/decisions/XD-102',
      version: 'v1',
      reference: 'fixture-ref-102',
    },
    what_it_decides: '',
    what_it_proposes: 'Propose the domain beta budget line.',
    evidence: ['Beta shared evidence'],
    unknowns: ['Budget line ownership unresolved', 'Timeline unknown'],
    status_change_rule: 'Moves to a decision only after review.',
    reference_bead: 'fx-rec-102',
    domains: [
      {
        domain: 'domain-beta',
        disposition: 'not applicable',
        pinned_evidence: '',
        owner: '',
        owner_reference: '',
        smallest_independent_test: '',
      },
      {
        domain: 'domain-delta',
        disposition: 'adapted',
        pinned_evidence: 'Delta proposal evidence',
        owner: '',
        owner_reference: 'fixture-ref-delta-proposal',
        smallest_independent_test: 'proposal delta test',
      },
    ],
  },
]

const strategyDestinationIndex = () => {
  if (!strategyDestinationFixture.on) {
    return { available: false, reason: 'index_unconfigured', observed_at: STRATEGY_DEST_OBSERVED_AT }
  }
  const indexMode = strategyDestinationFixture.indexMode
  if (indexMode === 'unconfigured') {
    return { available: false, reason: 'index_unconfigured', observed_at: STRATEGY_DEST_OBSERVED_AT }
  }
  if (indexMode === 'unavailable') {
    return { available: false, reason: 'index_unavailable', observed_at: STRATEGY_DEST_OBSERVED_AT }
  }
  if (indexMode === 'malformed') {
    return { available: false, reason: 'index_malformed', observed_at: STRATEGY_DEST_OBSERVED_AT }
  }
  if (indexMode === 'empty') {
    return { available: true, observed_at: STRATEGY_DEST_OBSERVED_AT, warnings: [], entries: [] }
  }
  if (indexMode === 'partial') {
    return {
      available: true,
      observed_at: STRATEGY_DEST_OBSERVED_AT,
      warnings: ['XD-105: missing domains', 'XD-106: relative source kept as plain text'],
      entries: [
        ...strategyDestinationIndexEntries(),
        {
          id: 'XD-105',
          anchor: 'xd-105',
          title: 'Decision — partial domain delta record',
          status: 'accepted',
          source: { label: 'Partial decision record', href: null, version: 'v1', reference: 'notes/XD-105.md' },
          what_it_decides: 'Accept a partial record without per-domain rows.',
          what_it_proposes: '',
          evidence: [],
          unknowns: ['Domain adoption not recorded'],
          status_change_rule: '',
          reference_bead: 'fx-rec-unavailable',
          domains: [],
        },
        {
          title: 'Partial record without id',
          status: 'accepted',
          source: { label: 'Unidentified record', href: null, version: '', reference: '' },
          what_it_decides: 'Kept as recorded without a stable id.',
          evidence: [],
          unknowns: [],
          status_change_rule: '',
          reference_bead: '',
          domains: [
            {
              domain: 'domain-delta',
              disposition: 'not applicable',
              pinned_evidence: '',
              owner_reference: '',
              smallest_independent_test: '',
            },
          ],
        },
        {
          id: 'XD-106',
          anchor: 'xd-106',
          title: 'Decision — relative source record',
          status: 'accepted',
          source: { label: 'Relative record', href: 'docs/relative-106.md', version: 'v1', reference: 'docs/relative-106.md' },
          what_it_decides: 'Keep relative references as plain text.',
          evidence: ['Relative evidence'],
          unknowns: [],
          status_change_rule: 'Revisit after review.',
          reference_bead: '..',
          domains: [
            {
              domain: 'domain-alpha',
              disposition: 'adopted',
              pinned_evidence: 'Relative evidence',
              owner_reference: 'fixture-ref-relative',
              smallest_independent_test: 'relative test',
            },
          ],
        },
        {
          id: 'XD-108',
          anchor: 'xd-108',
          title: 'Decision — invalid trailing-dot reference record',
          status: 'accepted',
          source: { label: 'Invalid reference record', href: null, version: 'v1', reference: 'notes/XD-108.md' },
          what_it_decides: 'Reject trailing-dot reference ids.',
          evidence: [],
          unknowns: [],
          status_change_rule: '',
          reference_bead: 'fx-rec-108..',
          domains: [
            {
              domain: 'domain-alpha',
              disposition: 'adopted',
              pinned_evidence: '',
              owner_reference: '',
              smallest_independent_test: '',
            },
          ],
        },
        {
          id: 'XD-107',
          anchor: 'xd-107',
          title: 'Entry with unrecognized status',
          status: 'deferred',
          source: { label: 'Unrecognized status record', href: null, version: '', reference: '' },
          what_it_decides: '',
          evidence: [],
          unknowns: [],
          status_change_rule: '',
          domains: [],
        },
        'Unstructured partial entry kept as unknown',
      ],
    }
  }
  return {
    available: true,
    observed_at: STRATEGY_DEST_OBSERVED_AT,
    warnings: [],
    entries: strategyDestinationIndexEntries(),
  }
}
const strategyDestForumFor = (payload, since) => {
  const isClosed = payload.status === 'closed'
  const captures = payload.captures || []
  const openQuestions = payload.open_questions || []
  const rounds = payload.rounds || []
  const missingFirstTakes = rounds.flatMap((round) =>
    (round.missing_first_takes || []).map((role) => ({
      role,
      topic: payload.issue_id,
      kind: 'first take',
      summary: `${role} still owes a first take: ${round.question || round.summary}`,
      outstanding: true,
      deadline: null,
    })),
  )
  const obligations = [...missingFirstTakes]
  if (!isClosed) {
    const roles = (payload.participants || []).map((participant) => participant.role).filter(Boolean)
    const owedRole = roles.find((role) => role !== 'role-alpha') || roles[0] || 'role-beta'
    obligations.unshift({
      role: owedRole,
      topic: payload.issue_id,
      kind: 'reply',
      summary: `${owedRole} still owes a reply on the open question.`,
      question: openQuestions[0] || 'What remains open?',
      outstanding: true,
      deadline: '2030-06-05',
    })
  }
  const currentSynthesis = payload.current_synthesis || payload.synthesis || null
  const deltaCaptures = payload.new_captures || []
  const deltaSyntheses = payload.new_syntheses || []
  const hasDelta = typeof since === 'number' && (deltaCaptures.length > 0 || deltaSyntheses.length > 0)
  const lateCorrections =
    payload.issue_id === 'fx-dest-topic-alpha' && typeof payload.revision === 'number' && payload.revision >= 4
      ? [
          {
            key: 'fx-dest-late-alpha-1',
            source: 'comment',
            role: 'role-beta',
            summary: 'Late correction on rollback cost arrived after synthesis.',
            reason: 'arrived after synthesis',
            position: 'amend',
            revision: 4,
          },
        ]
      : []
  const roleStates = (payload.participants || []).map((participant) => ({
    role: participant.role,
    display: participant.display,
    slot: participant.slot || '',
    agent: participant.agent || '',
    harness: participant.harness || '',
    state: participant.state || '',
    joined: true,
    has_reply: participant.role !== obligations[0]?.role,
    owed_reply: participant.role === obligations[0]?.role,
    outstanding: participant.role === obligations[0]?.role,
    membership: {
      state: 'joined',
      role: participant.role,
      topic: payload.issue_id,
      checkpoint: participant.checkpoint ?? null,
      revision: participant.revision ?? null,
    },
  }))
  return {
    available: true,
    observed_at: payload.observed_at || STRATEGY_DEST_TOPIC_AT,
    schema: 'strategy-forum-projection-v1',
    checkpoint: typeof since === 'number' ? since : null,
    explicit_checkpoint: typeof since === 'number' ? since : null,
    original_question: rounds[0]?.question || payload.title,
    current_synthesis: currentSynthesis,
    synthesis: currentSynthesis,
    through_revision: currentSynthesis?.through ?? null,
    revisions_since_checkpoint:
      typeof since === 'number' ? [`Revision ${payload.revision} recorded after checkpoint ${since}.`] : [],
    captures_since_checkpoint: deltaCaptures,
    syntheses_since_checkpoint: deltaSyntheses,
    dissent: payload.dissent || [],
    calls_for_evidence: captures.map((capture) => capture.open_question).filter(Boolean),
    unanswered_obligations: obligations,
    missing_roles: [],
    missing_slots: [],
    role_states: roleStates,
    authoritative_decisions: [
      {
        id: 'XD-101',
        title: 'Alpha rollout authority record',
        status: 'accepted',
        href: 'https://example.com/decisions/XD-101',
        reference: 'fixture-ref-101',
      },
    ],
    decision_references: [],
    authority_references: [
      {
        id: 'XD-102',
        title: 'Alpha follow-up authority reference',
        status: 'accepted',
        href: 'https://example.com/decisions/XD-102',
        reference: 'fixture-ref-102',
      },
    ],
    linked_outcomes: [
      {
        id: 'OUT-101',
        title: 'Alpha rollout outcome',
        status: 'tracking',
        category: 'Implementation outcome',
        href: 'https://example.com/outcomes/OUT-101',
      },
    ],
    implementation_outcomes: [
      {
        id: 'OUT-102',
        title: 'Rollback test experiment',
        status: 'planned',
        category: 'Experiment outcome',
      },
    ],
    experiment_outcomes: [],
    post_synthesis_changes: hasDelta,
    late_corrections: lateCorrections,
    cursor: {
      status: typeof since === 'number' ? 'caught-up' : 'current',
      action: typeof since === 'number' ? 'catchup' : 'refresh',
      requested_checkpoint: typeof since === 'number' ? since : null,
      effective_checkpoint: typeof since === 'number' ? since : null,
      revision: payload.revision ?? null,
      stale: false,
      recovered: false,
    },
    cursor_status: typeof since === 'number' ? 'caught-up' : 'current',
    state_hash: `hash-${payload.issue_id}`,
    zero_inference: true,
    read_only: false,
    live_chat_enabled: true,
    session_id: 'ses_fixture_forum_must_not_render',
    root_ref: 'fixture-forum-root-ref-must-not-render',
    transcript: 'transcript-fixture-forum-must-not-render',
    locator: '/var/fixture/forum-private',
    ...(isClosed ? { decision_status: 'settled', claim: 'decided unanimous consensus' } : {}),
  }
}
const strategyDestinationTopic = (id, since) => {
  if (!strategyDestinationFixture.on || strategyDestinationFixture.topicMode === 'unavailable') {
    return { available: false, reason: 'helper_unavailable', observed_at: STRATEGY_DEST_OBSERVED_AT }
  }
  const fixtures = strategyDestTopicFixtures()
  const topicAliases = {
    'fx-strategy-topic-alpha-open': 'fx-dest-topic-alpha',
    'fx-strategy-topic-shared': 'fx-dest-topic-shared',
    'fx-strategy-topic-beta-deferred': 'fx-dest-topic-beta',
  }
  const base = fixtures[id] || (topicAliases[id] ? fixtures[topicAliases[id]] : null)
  if (!base) return { available: false, reason: 'helper_unavailable', observed_at: STRATEGY_DEST_OBSERVED_AT }
  const payload = JSON.parse(JSON.stringify(base))
  payload.issue_id = id
  if (strategyDestinationFixture.topicMode === 'nosynthesis') {
    payload.synthesis = null
    payload.current_synthesis = null
    payload.syntheses = []
    payload.new_syntheses = []
  }
  if (strategyDestinationFixture.topicMode === 'ambiguous') {
    payload.ambiguous = true
    const role = payload.participants?.[0]?.role || 'role-alpha'
    payload.captures = [
      ...(payload.captures || []),
      {
        capture_key: 'fx-dest-cap-' + id + '-ambiguous',
        role,
        display: (role || '').replace(/^role-/, '').replace(/^./, (c) => c.toUpperCase()) + ' Lead',
        actor: '',
        model: '',
        client: '',
        round_key: '',
        take: 'unknown',
        provenance: 'unknown',
        relayed_from: null,
        position: 'unknown',
        summary: 'Ambiguous contribution with an invalid position.',
        created_at: STRATEGY_DEST_TOPIC_AT,
        comment_revision: null,
        legacy: false,
        attribution_missing: true,
        attributed: false,
        malformed: true,
        evidence: [],
      },
    ]
    if (payload.participants?.length) {
      payload.participants = payload.participants.map((participant, index) =>
        index === 0 ? { ...participant, ambiguous: true, state: 'ambiguous' } : participant,
      )
    }
  }
  const revisionOf = (item) => {
    if (!item || typeof item !== 'object') return null
    if (typeof item.comment_revision === 'number') return item.comment_revision
    if (typeof item.revision === 'number') return item.revision
    return null
  }
  if (typeof since === 'number') {
    payload.since_revision = since
    payload.new_captures = (payload.captures || []).filter((item) => {
      const rev = revisionOf(item)
      return rev != null && rev > since
    })
    payload.new_syntheses = (payload.syntheses || []).filter((item) => {
      const rev = revisionOf(item)
      return rev != null && rev > since
    })
  } else {
    payload.since_revision = null
    payload.new_captures = []
    payload.new_syntheses = []
  }
  payload.forum = strategyDestForumFor(payload, since)
  return payload
}
/** The board as served right now: the base board with any switched-on fixture applied. */
const boardNow = () => {
  if (!capacityFixture.on) return withStrategyFixture(leadDisplayNames.on ? boardWithLeadDisplayNames() : emptyBoard)
  // The real serializer's shape: the three counts, `active_workers` as coding + PR waits, and
  // `paused` on every row. The display-name fixture composes on top of this.
  const base = leadDisplayNames.on ? boardWithLeadDisplayNames() : emptyBoard
  return withStrategyFixture({
    ...base,
    leads: base.leads.map((row) => {
      const counts = CAPACITY_LEADS[row.slug]
      return counts ? { ...row, ...counts, active_workers: counts.coding_workers + counts.pr_pending, paused: false } : { ...row, paused: false }
    }),
  })
}

/** Push the current board over SSE the way the real server does after a write. */
function broadcastBoard() {
  const payload = `event: board_changed\ndata: ${JSON.stringify(boardNow())}\n\n`
  for (const res of sseClients) res.write(payload)
}

/** `/api/usage` with the capacity fixture's pool swapped in, when it is on. */
const usageWithCapacity = (base) =>
  capacityFixture.on
    ? { ...base, compute: { ...base.compute, colab: { ...base.compute.colab, ...CAPACITY_POOL } } }
    : base
/** The answered gate becomes a stuck delivery with a renamed owner while the fixture is on. */
const withLeadDisplayQueue = (gate) => {
  if (!gate) return gate
  let out = gate
  if (leadDisplayNames.on && gate.id === 'fx-gate-answered') {
    out = { ...out, owner_label: 'lumen-park worker' }
  }
  if ((leadDisplayNames.on || kindGuardFixture.on) && out.id === 'fx-gate-answered') {
    out = {
      ...out,
      delivery: { ...(out.delivery || {}), state: 'failed', detail: 'Fixture delivery failed.' },
    }
  }
  return out
}
const boardWithLeadDisplayNames = () => {
  if (!leadDisplayNames.on) return emptyBoard
  const names = { 'lumen-park': 'Lumen Park Studio', 'quill-ferry': 'Quill Ferry' }
  return {
    ...emptyBoard,
    leads: emptyBoard.leads.map((row) => (names[row.slug] ? { ...row, display_name: names[row.slug] } : row)),
    lanes: fixtureLanes,
  }
}
const agyAccountsPayload = () => accountFixture(agyAccounts.active, { withSpare: agyAccounts.spare })
const usageWithAgy = () =>
  agyAccounts.on
    ? { ...usage, agy: { available: true, active_account: agyAccounts.active, groups: activeGroups(agyAccounts.active), accounts: agyAccountsPayload().accounts } }
    : usage

/** Synthetic Model Evals payload: made-up providers, models, repos and paths only. */
const evalSeries = () => {
  const points = []
  for (let i = 0; i < 7; i += 1) {
    const day = `2030-06-${String(9 + i).padStart(2, '0')}`
    points.push({
      bucket: day,
      calls: 40 + i * 5,
      ttft_p50_ms: 1400 + i * 30,
      decode_tps_p50: 130 + i * 2,
      error_rate: 0.01,
    })
  }
  return points
}

const evalTelemetryRow = (provider, model, role, calls, ttft, tps, cost) => ({
  provider,
  model,
  role,
  roles: [role === 'all' ? 'worker' : role],
  calls,
  errors: Math.max(1, Math.round(calls * 0.01)),
  error_rate: 0.01,
  sessions: 12,
  ttft_p50_ms: ttft,
  ttft_p90_ms: ttft * 2.2,
  decode_tps_p50: tps,
  decode_tps_mean: tps - 4,
  cache_hit_pct: 91.4,
  input_tokens: 420000,
  output_tokens: 120000,
  cached_tokens: 2600000,
  cost_usd: cost,
  avg_tokens_per_turn: 18000,
  series: evalSeries(),
})

const evalWorkerRow = (
  model,
  {
    repo = null,
    beads = 14,
    merged = 12,
    firstPass = 83.3,
    verdict = 'PASS',
    churn7d = null,
    churn7dFix = null,
    churn7dFinalized = null,
  } = {},
) => ({
  ...(repo ? { repo } : {}),
  model,
  beads,
  clean_100_beads: Math.max(0, merged - 2),
  dominant_85_beads: 2,
  merged,
  merge_rate: merged / beads,
  first_pass_pct: firstPass,
  substantial_beads: 6,
  substantial_merged: 5,
  substantial_first_pass_pct: 80.0,
  rework_tax_avg: 0.25,
  first_pass_pending: 0,
  ci_fail_rate: 0.08,
  ci_red_runs_total: 1,
  ci_pending: 0,
  regressions_7d: 0,
  regressions_pending: 0,
  churn_3d_pct: null,
  churn_3d_fix_pct: null,
  churn_7d_pct: churn7d,
  churn_7d_fix_pct: churn7dFix,
  churn_3d_finalized_rows: null,
  churn_7d_finalized_rows: churn7dFinalized,
  lead_defect_escape_rate: null,
  ic_drift_call_ratio: null,
  founder_steering_per_10_beads: null,
  lead_hold_catches_total: null,
  companion_hold_catches_total: null,
  post_merge_escape_unknown: null,
  med_merge_s: 900,
  ttft_p50_ms: 1450,
  decode_tps: 152.4,
  cache_hit_pct: 91.2,
  premature_stop_pct: 0.0,
  canary_verdict: verdict,
  graduation_ready: beads >= 15,
})

const evalsFixture = () => {
  const repoAlpha = evalWorkerRow('provider-a/worker-one', {
    repo: 'repo-alpha',
    beads: 10,
    merged: 9,
    churn7d: 9.8,
    churn7dFix: 1.2,
    churn7dFinalized: 9,
  })
  const repoBeta = evalWorkerRow('provider-a/worker-one', {
    repo: 'repo-beta',
    beads: 8,
    merged: 7,
    churn7d: 14.2,
    churn7dFix: 3.1,
    churn7dFinalized: 5,
  })
  const workerA = {
    ...evalWorkerRow('provider-a/worker-one', {
      beads: 18,
      merged: 16,
      firstPass: 88.9,
      churn7d: 11.4,
      churn7dFix: 1.9,
      churn7dFinalized: 14,
    }),
    by_repo: [repoAlpha, repoBeta],
  }
  const workerB = evalWorkerRow('provider-b/worker-two', {
    beads: 12,
    merged: 9,
    firstPass: 75.0,
    verdict: 'WARN',
    churn7d: 22.6,
    churn7dFix: 4.8,
    churn7dFinalized: 9,
  })
  const leadRow = {
    ...evalTelemetryRow('provider-l', 'lead-one', 'lead', 120, 2100, 145.2, 1.25),
    roles: ['lead'],
    overseen_beads: 30,
    overseen_merged: 25,
    overseen_first_pass_pct: 83.3,
    overseen_rework_tax_avg: 0.27,
    churn_7d_pct: 12.8,
    churn_7d_fix_pct: 2.1,
    churn_7d_finalized_rows: 25,
    lead_defect_escape_rate: 0.08,
    ic_drift_call_ratio: 0.06,
    founder_steering_per_10_beads: 1.25,
    lead_hold_catches_total: 3,
    companion_hold_catches_total: 1,
    lead_review_verdicts_total: 15,
    companion_review_verdicts_total: 10,
    lead_hold_rate: 0.2,
    companion_hold_rate: 0.1,
    escaped_beads: 2,
    total_defect_beads: 6,
    merged_beads: 25,
    steered_beads: 3,
    founder_steering_count: 4,
    founder_kickoff_count: 1,
    founder_steering_unknown_merged: false,
    post_merge_escape_unknown: false,
  }
  return {
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    cached: false,
    policy: {
      source_revision: 'fixture-policy-rev-7',
      experimental_arm: 'fixture-arm-b',
      source: 'summary',
      available: true,
    },
    policy_economics: {
      cost_per_accepted_outcome: 2.5,
      accepted_outcomes_per_worker_hour: 1.5,
      total_requests_per_outcome: 4.25,
      inputs: {
        accepted_outcomes: 25,
        total_cost_usd: 62.5,
        worker_cost_usd: 40.0,
        total_requests: 106,
        worker_hours: 16.6667,
        unfinalized: false,
        lead_attribution_ambiguous: false,
      },
      blocked_reason: null,
    },
    sources: {
      ledger: { configured: true, path: '/fixtures/evals-ledger.jsonl', row_count: 30, total_rows: 30 },
      summary: { configured: true, used: true, path: '/fixtures/evals-summary.json', schema_version: 2, generated_at: '2030-06-15T15:00:00Z', fallback_reason: null },
      routing: { configured: true, path: '/fixtures/routing', files_scanned: 7 },
    },
    summary: {
      active_models: 3,
      worker_models: 2,
      lead_models: 1,
      total_calls: 324,
      total_errors: 3,
      error_rate: 0.0093,
      total_beads: 30,
      merged_beads: 25,
      worker_first_pass_pct: 83.3,
      substantial_first_pass_pct: 80.0,
      median_ttft_ms: 1450,
      median_decode_tps: 150.2,
      canary_status: 'PASS',
      total_cost_usd: 1.25,
      first_pass_pending: 0,
    },
    workers: [workerA, workerB],
    workers_by_repo: [repoAlpha, repoBeta],
    leads: [leadRow],
    quality: {
      schema: 'fleet-quality/v1',
      layers: ['churn', 'defects', 'ic_drift', 'steering'],
      window: '7d',
      status: 'ok',
      fleet: {
        churn_7d_pct: 13.2,
        churn_7d_fix_pct: 2.4,
        churn_7d_finalized_rows: 23,
        lead_defect_escape_rate: 0.08,
        ic_drift_call_ratio: 0.06,
        founder_steering_per_10_beads: 1.25,
      },
      by_worker_model: {
        'provider-a/worker-one': { churn_7d_pct: 11.4, churn_7d_fix_pct: 1.9, churn_7d_finalized_rows: 14 },
        'provider-b/worker-two': { churn_7d_pct: 22.6, churn_7d_fix_pct: 4.8, churn_7d_finalized_rows: 9 },
      },
    },
    telemetry: {
      overall: [
        evalTelemetryRow('provider-a', 'worker-one', 'all', 204, 1420, 158.2, 0),
        evalTelemetryRow('provider-b', 'worker-two', 'all', 120, 1710, 121.4, 0),
      ],
      by_role: [
        evalTelemetryRow('provider-a', 'worker-one', 'worker', 204, 1420, 158.2, 0),
        evalTelemetryRow('provider-b', 'worker-two', 'worker', 120, 1710, 121.4, 0),
        leadRow,
      ],
    },
    coverage_banners: [],
    weekly_report: null,
    founder_questions: [],
    founder_questions_cap: 5,
    founder_questions_deferred_count: 0,
    behavioral_findings: {
      schema: 'dx-behavioral-scan/1',
      engine: 'inspect-scout',
      complete: true,
      transcripts: 6,
      findings_total: 8,
      findings_flagged: 1,
      by_scanner: [{ scanner: 'objective_drift', polarity: 'neg', flagged: 1, scanned: 2 }],
      sources: [{ kind: 'opencode_db', available: 6, scanned: 6 }],
      warnings: [],
      validation: { ok: true, cases: 6, mismatch_count: 0 },
    },
    pairing: null,
    coverage: {
      repos_declared: 3,
      repos_covered: 3,
      complete: true,
      pending_unknown: 0,
      repos: [
        { repo: 'repo-alpha', prs: 10, covered: true, pending_unknown: 0, reason: null },
        { repo: 'repo-beta', prs: 8, covered: true, pending_unknown: 0, reason: null },
        { repo: 'repo-gamma', prs: 5, covered: true, pending_unknown: 0, reason: null },
      ],
    },
    projection_warnings: [],
  }
}

/**
 * The sidebar "Model quality (24h)" card's own payload. Telemetry rows name the model the
 * way it is sent upstream (vendor in `provider`, the upstream org still on the model), so
 * the card has to split vendor from concise model. All made up.
 */
const SIDEBAR_MODELS = [
  { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash', calls: 540, firstPass: 54, errorRate: 0.0 },
  { provider: 'sail', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', calls: 410, firstPass: 81, errorRate: 0.002 },
  { provider: 'opencode-go', model: 'deepseek-v4.1-flash', calls: 330, firstPass: 76, errorRate: 0.011 },
  { provider: 'zcode', model: 'GLM-5.4', calls: 250, firstPass: 88, errorRate: 0 },
]

function sidebarEvals() {
  const telemetry = SIDEBAR_MODELS.map((m) => ({
    ...evalTelemetryRow(m.provider, m.model, 'all', m.calls, 1300, 140.4, 0),
    errors: Math.round(m.calls * m.errorRate),
    error_rate: m.errorRate,
  }))
  return {
    ...evalsFixture(),
    window: '24h',
    summary: { ...evalsFixture().summary, active_models: SIDEBAR_MODELS.length, worker_models: SIDEBAR_MODELS.length, lead_models: 0 },
    workers: SIDEBAR_MODELS.map((m) => evalWorkerRow(`${m.provider}/${m.model}`, { beads: 9, merged: 8, firstPass: m.firstPass })),
    workers_by_repo: [],
    leads: [],
    quality: null,
    telemetry: { overall: telemetry, by_role: telemetry.map((t) => ({ ...t, role: 'worker', roles: ['worker'] })) },
  }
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

/** Workspace config fixture: built-ins always present; custom workspaces opt-in via control endpoint. */
const workspaceBuiltins = () => ({
  execution: {
    id: 'execution',
    title: 'Execution',
    kind: 'execution',
    shortcut: '',
    order: 0,
    groups: [],
    panels: [{ id: 'sessions', kind: 'sessions', title: 'Sessions', target: '', group: '', order: 0 }],
  },
  strategy: {
    id: 'strategy',
    title: 'Strategy',
    kind: 'strategy',
    shortcut: '',
    order: 1,
    groups: [],
    panels: [
      { id: 'strategy-overview', kind: 'strategy-overview', title: 'Overview', target: '', group: '', order: 0 },
      { id: 'strategy-discussions', kind: 'strategy-discussions', title: 'Discussions', target: '', group: '', order: 1 },
      { id: 'strategy-decisions', kind: 'strategy-decisions', title: 'Decisions', target: '', group: '', order: 2 },
      { id: 'strategy-research', kind: 'strategy-research', title: 'Research', target: '', group: '', order: 3 },
    ],
  },
})

const defaultWorkspaceFixture = () => ({
  revision: 1,
  workspaces: workspaceBuiltins(),
  workspaceOrder: ['execution', 'strategy'],
  groups: {},
  history: [],
  ok: true,
  stale: false,
  errors: [],
  placeholders: [],
  source: 'config',
  undone: false,
  undonePersisted: false,
  warning: '',
  lastReloadMs: 0,
  lastReloadAt: '',
})

const workspaceFixture = defaultWorkspaceFixture()

/** Kind-guard refusal fixture: makes /api/deliver and /api/focus-session answer 403. */
const kindGuardFixture = { on: false }

function workspaceHistoryEntry() {
  return JSON.parse(JSON.stringify({
    revision: workspaceFixture.revision,
    workspaces: workspaceFixture.workspaces,
    workspaceOrder: workspaceFixture.workspaceOrder,
    groups: workspaceFixture.groups,
  }))
}

// The paired Strategy workspace rides on /api/workspaces so every fixture suite
// mounts the paired view instead of the unavailable fallback. The selected project is
// mutable so a test can prove switching it (which changes agyKey) keeps an open topic
// reader and section in place instead of remounting the paired view.
const strategyWorkspaceFixture = { project: 'domain-alpha' }
const STRATEGY_WORKSPACE_PROJECTS = ['domain-alpha', 'domain-beta', 'domain-gamma']

function workspaceStrategySessionsNow() {
  const selectedProject = strategyWorkspaceFixture.project
  const project = (id, label) => ({
    id,
    label,
    selected: id === selectedProject,
    setups: {},
    preferred: {},
    shortcuts: [],
    authorship: [],
  })
  return {
    ok: true,
    revision: `strategy-fixture-${workspaceFixture.revision}-${selectedProject}`,
    selected_project: selectedProject,
    available: true,
    reason: '',
    no_sync_notice: '',
    omissions: [],
    projects: [
      project('domain-alpha', 'Domain Alpha'),
      project('domain-beta', 'Domain Beta'),
      project('domain-gamma', 'Domain Gamma'),
    ],
    clients: [
      { id: 'opencode', label: 'OpenCode', participant: 'opencode', display: 'OpenCode', app: 'opencode', capability: 'paired' },
      { id: 'agy', label: 'Antigravity', participant: 'agy', display: 'Antigravity', app: 'agy', capability: 'paired' },
    ],
  }
}

function workspaceSnapshotNow() {
  return {
    ok: workspaceFixture.ok,
    source: workspaceFixture.source,
    revision: `ws-fixture-${workspaceFixture.revision}`,
    observed_at: new Date().toISOString(),
    config_path: 'config.toml',
    reload_target_seconds: 5,
    stale: workspaceFixture.stale,
    errors: JSON.parse(JSON.stringify(workspaceFixture.errors)),
    placeholders: JSON.parse(JSON.stringify(workspaceFixture.placeholders)),
    workspaces: JSON.parse(JSON.stringify(workspaceFixture.workspaces)),
    workspace_order: [...workspaceFixture.workspaceOrder],
    groups: JSON.parse(JSON.stringify(workspaceFixture.groups)),
    participants: {},
    targets: {
      'lumen-park:oc': { kind: 'execution' },
      'lumen-park:agy': { kind: 'execution' },
      'sable-ridge:oc': { kind: 'execution' },
    },
    history_depth: workspaceFixture.history.length,
    last_reload_ms: workspaceFixture.lastReloadMs,
    last_reload_at: workspaceFixture.lastReloadAt,
    strategy_sessions: workspaceStrategySessionsNow(),
    ...(workspaceFixture.undone ? { undone: true, undone_persisted: workspaceFixture.undonePersisted } : {}),
    ...(workspaceFixture.warning ? { warning: workspaceFixture.warning } : {}),
  }
}

function pushWorkspaceHistory() {
  if (!workspaceFixture.ok) return
  workspaceFixture.history.push(workspaceHistoryEntry())
  if (workspaceFixture.history.length > 20) workspaceFixture.history = workspaceFixture.history.slice(-20)
}

function configureWorkspaceFixture() {
  const base = workspaceBuiltins()
  workspaceFixture.workspaces = {
    ...base,
    'review-desk': {
      id: 'review-desk',
      title: 'Review Desk',
      kind: 'execution',
      shortcut: 'Alt+7',
      order: 2,
      groups: ['alpha', 'beta'],
      panels: [
        { id: 'sessions', kind: 'sessions', title: 'Sessions', target: '', group: '', order: 0 },
        { id: 'overview', kind: 'strategy-overview', title: 'Overview', target: '', group: 'alpha', order: 0 },
        { id: 'decisions', kind: 'strategy-decisions', title: 'Decisions', target: '', group: 'alpha', order: 1 },
        { id: 'research', kind: 'strategy-research', title: 'Research', target: '', group: 'beta', order: 0 },
      ],
    },
    'ops-desk': {
      id: 'ops-desk',
      title: 'Ops Desk',
      kind: 'strategy',
      shortcut: 'g 8',
      order: 3,
      groups: [],
      panels: [
        { id: 'ops-overview', kind: 'strategy-overview', title: 'Ops Overview', target: '', group: '', order: 0 },
        { id: 'ops-discussions', kind: 'strategy-discussions', title: 'Ops Discussions', target: '', group: '', order: 1 },
      ],
    },
    'research-lab': {
      id: 'research-lab',
      title: 'Research Lab',
      kind: 'strategy',
      shortcut: 'g 9',
      order: 4,
      groups: [],
      panels: [
        { id: 'lab-overview', kind: 'strategy-overview', title: 'Overview', target: '', group: '', order: 0 },
        { id: 'lab-research', kind: 'strategy-research', title: 'Research', target: '', group: '', order: 1 },
      ],
    },
    'review-queue': {
      id: 'review-queue',
      title: 'Review Queue',
      kind: 'execution',
      shortcut: 'Alt+9',
      order: 5,
      groups: [],
      panels: [{ id: 'queue-sessions', kind: 'sessions', title: 'Sessions', target: '', group: '', order: 0 }],
    },
    'ops-notes': {
      id: 'ops-notes',
      title: 'Ops Notes',
      kind: 'strategy',
      shortcut: 'Alt+8',
      order: 6,
      groups: [],
      panels: [{ id: 'notes-overview', kind: 'strategy-overview', title: 'Ops Notes', target: '', group: '', order: 0 }],
    },
  }
  // Seven workspaces in total: the two built-ins plus five config-driven ones.
  workspaceFixture.workspaceOrder = [
    'execution',
    'strategy',
    'review-desk',
    'ops-desk',
    'research-lab',
    'review-queue',
    'ops-notes',
  ]
  workspaceFixture.groups = {
    alpha: { id: 'alpha', title: 'Alpha', order: 1, panels: ['overview', 'decisions'] },
    beta: { id: 'beta', title: 'Beta', order: 2, panels: ['research'] },
  }
  workspaceFixture.ok = true
  workspaceFixture.stale = false
  workspaceFixture.errors = []
  workspaceFixture.placeholders = []
  workspaceFixture.undone = false
  workspaceFixture.undonePersisted = false
  workspaceFixture.warning = ''
  workspaceFixture.revision += 1
}

function resetWorkspaceFixture() {
  Object.assign(workspaceFixture, defaultWorkspaceFixture())
  kindGuardFixture.on = false
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture.local')
  const p = url.pathname
  if (p.startsWith('/api/')) {
    if (p === '/api/artifacts') {
      if (req.method === 'POST') {
        const out = ingestFixtureArtifact(await readJson(req))
        return artifactJson(res, out.body, out.status)
      }
      if (req.method !== 'GET') return artifactJson(res, { detail: 'Method Not Allowed' }, 405)
      const repo = url.searchParams.get('repo') || ''
      const items = [...artifactsById.values()]
        .map((stored) => stored.manifest)
        .filter((manifest) => !repo || manifest.repo === repo)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1))
      return artifactJson(res, { artifacts: items })
    }
    const artifactDetail = /^\/api\/artifacts\/([0-9a-f]{64})$/.exec(p)
    if (artifactDetail) {
      const stored = artifactsById.get(artifactDetail[1])
      if (!stored) return artifactJson(res, { detail: 'Artifact not found' }, 404)
      return artifactJson(res, stored.manifest)
    }
    const artifactFrames = /^\/api\/artifacts\/([0-9a-f]{64})\/frames$/.exec(p)
    if (artifactFrames) {
      if (req.method !== 'POST') return artifactJson(res, { detail: 'Method Not Allowed' }, 405)
      return handleArtifactFrameUpload(req, res, artifactFrames[1])
    }
    const artifactFrameRead = /^\/api\/artifacts\/([0-9a-f]{64})\/frames\/([0-9a-f]{64}\.png)$/.exec(p)
    if (artifactFrameRead) {
      if (req.method !== 'GET') return artifactJson(res, { detail: 'Method Not Allowed' }, 405)
      const body = artifactFramesById.get(artifactFrameRead[1])?.get(artifactFrameRead[2])
      if (!body) return artifactJson(res, { detail: 'Artifact frame not found' }, 404)
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(body.length),
        'content-disposition': `inline; filename="${artifactFrameRead[2]}"`,
        'content-security-policy': "sandbox; default-src 'none'",
        'cache-control': 'private, no-store',
        ...ARTIFACT_SECURITY_HEADERS,
      })
      res.end(body)
      return
    }
    const artifactFile = /^\/api\/artifacts\/([0-9a-f]{64})\/(?:files|file)\/(.+)$/.exec(p)
    if (artifactFile) {
      let fileName = artifactFile[2]
      try {
        fileName = decodeURIComponent(fileName)
      } catch {
        return artifactJson(res, { detail: 'Invalid artifact file name' }, 403)
      }
      if (fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) {
        return artifactJson(res, { detail: 'Invalid artifact file name' }, 403)
      }
      return serveArtifactFile(req, res, artifactFile[1], fileName)
    }
    if (p.startsWith('/api/artifacts/')) return artifactJson(res, { detail: 'Not found' }, 404)
    if (p === '/api/review') {
      if (req.method !== 'GET') return json(res, { detail: 'Method Not Allowed' }, 405)
      const artifactId = url.searchParams.get('artifact') || ''
      if (artifactId) {
        // Mirrors the real route: id validation matches the artifact routes, the payload
        // is the stored review artifact, and `session` comes from the manifest's owner.
        if (artifactId.includes('..') || artifactId.includes('/') || artifactId.includes('\\')) {
          return artifactJson(res, { detail: 'Invalid artifact id' }, 403)
        }
        if (!/^[0-9a-f]{64}$/.test(artifactId)) return artifactJson(res, { detail: 'Artifact not found' }, 404)
        const stored = artifactsById.get(artifactId)
        if (!stored) return artifactJson(res, { detail: 'Artifact not found' }, 404)
        const entry = stored.manifest.files.find((file) => file.kind === 'reviewjson')
        if (!entry) return artifactJson(res, { detail: 'Artifact is not a review' }, 422)
        let parsed
        try {
          parsed = JSON.parse(stored.files.get(entry.name).toString('utf8'))
        } catch {
          return artifactJson(res, { detail: 'Invalid review artifact: malformed JSON' }, 422)
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.guide !== 'object' || typeof parsed.patch !== 'string') {
          return artifactJson(res, { detail: 'Invalid review artifact' }, 422)
        }
        const payload = {
          guide: parsed.guide,
          patch: parsed.patch,
          session: stored.manifest.ownerTarget || '',
          ...(parsed.pr !== undefined ? { pr: parsed.pr } : {}),
          ...(parsed.gate !== undefined ? { gate: parsed.gate } : {}),
        }
        return artifactJson(res, payload)
      }
      const payload = reviewPayload(reviewFixture)
      if (!payload) return json(res, { detail: 'No review loaded' }, 404)
      return json(res, payload)
    }
    // The live PR status for a verdict fixture. Any other fixture has no PR to read, so
    // this answers the real server's fail-closed `unknown` rather than a pass.
    if (p === '/api/review/pr-status') {
      if (req.method !== 'GET') return json(res, { detail: 'Method Not Allowed' }, 405)
      const status = reviewPrStatus(reviewFixture)
      return json(res, status ?? { head_sha: '', ci: 'unknown', failing_count: 0, pending_count: 0 })
    }
    if (p === '/api/workspaces') {
      if (req.method !== 'GET') return json(res, { detail: 'Method Not Allowed' }, 405)
      return json(res, workspaceSnapshotNow())
    }
    if (p === '/api/workspaces/reload' || p === '/api/workspaces/undo') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      const body = await readJson(req)
      const expected = String(body?.expected_revision || url.searchParams.get('expected_revision') || '').trim()
      const current = workspaceSnapshotNow()
      if (expected && expected !== current.revision) {
        return json(res, {
          ok: false,
          error: 'stale_revision',
          message: 'Workspace config changed since this view loaded. Refresh and try again.',
          expected_revision: expected,
          current_revision: current.revision,
          workspaces: current,
        }, 409)
      }
      if (p === '/api/workspaces/reload') {
        workspaceFixture.lastReloadMs = 1.2
        workspaceFixture.lastReloadAt = new Date().toISOString()
        return json(res, workspaceSnapshotNow())
      }
      if (workspaceFixture.history.length === 0) {
        const empty = workspaceSnapshotNow()
        return json(res, { ...empty, undone: false, undone_persisted: false, warning: 'No previous valid workspace config to undo.' })
      }
      const previous = workspaceFixture.history.pop()
      workspaceFixture.revision = previous.revision
      workspaceFixture.workspaces = previous.workspaces
      workspaceFixture.workspaceOrder = previous.workspaceOrder
      workspaceFixture.groups = previous.groups
      workspaceFixture.ok = true
      workspaceFixture.stale = false
      workspaceFixture.errors = []
      workspaceFixture.placeholders = []
      workspaceFixture.undone = true
      workspaceFixture.undonePersisted = true
      workspaceFixture.warning = ''
      workspaceFixture.lastReloadMs = 0
      workspaceFixture.lastReloadAt = ''
      return json(res, workspaceSnapshotNow())
    }
    if (p === '/api/deliver') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      if (kindGuardFixture.on) {
        return json(res, {
          ok: false,
          detail: 'Refused: strategy workspace target cannot be messaged from an execution workspace.',
        }, 403)
      }
      return json(res, { ok: true, delivery: { message: 'Sending your answer again.' } })
    }
    if (p === '/api/focus-session') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      if (kindGuardFixture.on) {
        return json(res, {
          ok: false,
          detail: 'Refused: strategy target cannot be focused from an execution workspace.',
        }, 403)
      }
      return json(res, { ok: true, message: 'Opened in Rex.' })
    }
    if (p === '/api/health') return json(res, { ok: true, version: 'fixture', demo: true, auth_mode: 'webauthn', sidebar })
    if (p === '/api/refresh') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      return json(res, { ok: true })
    }
    if (p === '/api/shipping-speed') {
      const r = shippingSpeed(url)
      return json(res, r.body, r.status)
    }
    // Rex terminal pane (while the fixture is on): the synthetic screen and the recorded sends.
    // The client encodes the ':' of the target name in the path (lumen-park%3Aagy), so match decoded.
    if (rexTerminal.on) {
      const rexPaneRoute = /^\/api\/(pane-screen|pane-input)\/(.+)$/.exec(p)
      if (rexPaneRoute && decodeURIComponent(rexPaneRoute[2]) === rexTerminal.target) {
        if (rexPaneRoute[1] === 'pane-screen') {
          return json(res, {
            target: rexTerminal.target,
            block_id: `acp-${rexTerminal.target.split(':')[0]}`,
            app: 'antigravity',
            state: rexTerminal.state,
            pid: rexTerminal.pid,
            identity: rexPaneIdentity(),
            html: REX_TERMINAL_SCREEN,
          })
        }
        if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
        const body = await readJson(req)
        rexTerminal.sends.push({
          text: String(body?.text ?? ''),
          key: String(body?.key ?? ''),
          press_enter: body?.press_enter !== false,
          expected_state: body?.expected_state ?? null,
          expected_pid: body?.expected_pid ?? null,
          expected_identity: body?.expected_identity ?? null,
        })
        // Pre-paste guard, mirroring the real server: refuse free-text input when the screen
        // the composer was written against no longer matches the live pane.
        if (!body?.key) {
          const liveIdentity = rexPaneIdentity()
          const expectedState = body?.expected_state == null ? '' : String(body.expected_state)
          const expectedPid = body?.expected_pid == null ? null : String(body.expected_pid)
          const expectedIdentity = body?.expected_identity == null ? '' : String(body.expected_identity)
          let conflictType = ''
          let detail = ''
          if (expectedPid !== null && expectedPid !== String(rexTerminal.pid)) {
            conflictType = 'pane_pid_changed'
            detail = 'Fixture: live pane process changed before input was sent.'
          } else if (expectedIdentity && expectedIdentity !== liveIdentity) {
            conflictType = 'pane_identity_changed'
            detail = 'Fixture: live pane identity changed before input was sent.'
          } else if (expectedState && expectedState !== rexTerminal.state) {
            conflictType = 'pane_state_changed'
            detail = 'Fixture: live pane state changed before input was sent.'
          }
          if (conflictType) {
            return json(res, {
              ok: false,
              conflict: true,
              conflict_type: conflictType,
              detail,
              target: rexTerminal.target,
              draft_preserved: true,
              expected_state: expectedState,
              expected_pid: body?.expected_pid ?? null,
              live_state: rexTerminal.state,
              live_pid: rexTerminal.pid,
              expected_identity: expectedIdentity,
              live_identity: liveIdentity,
            }, 409)
          }
        }
        if (rexTerminal.conflict) return json(res, { detail: 'Fixture pane state changed' }, 409)
        if (rexTerminal.fail) return json(res, { ok: false, detail: 'Fixture: Rex send failed' }, 400)
        return json(res, { ok: true, target: rexTerminal.target, method: rexTerminal.method })
      }
    }
    if (p === '/api/review-targets') {
      const payload = { available: true, session: 'fixture', opencode: opencodeDown ? 'down' : 'ok', opencode_restart: false, default_lead: '', pin_command: '', sidebar, targets: targets() }
      if (poolHostsMode === 'split') {
        payload.worker_pool = [
          { name: 'pool-a', backend: 'colab', state: 'ACTIVE', reachable: true },
          { name: 'pool-b', backend: 'colab', state: 'ACTIVE', reachable: false },
        ]
      }
      return json(res, payload)
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache': 'no-cache', connection: 'keep-alive' })
      res.write('retry: 15000\n\n')
      sseClients.add(res)
      req.on('close', () => {
        sseClients.delete(res)
        res.end()
      })
      return undefined
    }
    if (p === '/api/strategy/overview') {
      if (req.method !== 'GET') return json(res, { detail: 'Method Not Allowed' }, 405)
      return json(res, strategyDestinationOverview())
    }
    if (p === '/api/strategy/index') {
      if (req.method !== 'GET') return json(res, { detail: 'Method Not Allowed' }, 405)
      return json(res, strategyDestinationIndex())
    }
    if (p === '/api/strategy/workspaces/select') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      const body = await readJson(req)
      const project = String(body?.project || '').trim()
      if (!STRATEGY_WORKSPACE_PROJECTS.includes(project)) {
        return json(res, { ok: false, detail: `Unknown strategy project ${JSON.stringify(project)}` }, 400)
      }
      const current = workspaceStrategySessionsNow()
      const expected = String(body?.expected_revision || '').trim()
      if (expected && expected !== current.revision) {
        return json(res, {
          ok: false,
          error: 'stale_revision',
          message: 'Strategy workspace changed since this view loaded. Refresh and try again.',
          expected_revision: expected,
          current_revision: current.revision,
          strategy_sessions: current,
        }, 409)
      }
      strategyWorkspaceFixture.project = project
      const next = workspaceStrategySessionsNow()
      return json(res, { ok: true, revision: next.revision, strategy_sessions: next })
    }
    const strategyTopicMatch = /^\/api\/strategy\/topics\/([^/]+)$/.exec(p)
    if (strategyTopicMatch) {
      if (req.method !== 'GET') return json(res, { detail: 'Method Not Allowed' }, 405)
      const topicId = decodeURIComponent(strategyTopicMatch[1])
      const sinceRaw = url.searchParams.get('since_revision')
      let since = null
      if (sinceRaw != null) {
        if (!/^\d+$/.test(sinceRaw)) return json(res, { detail: 'Invalid since_revision' }, 422)
        since = Number(sinceRaw)
      }
      return json(res, strategyDestinationTopic(topicId, since))
    }
    if (p === '/api/board') return json(res, boardNow())
    if (p === '/api/queue') return json(res, liveQueue())
    const detailMatch = /^\/api\/detail\/([^/]+)$/.exec(p)
    if (detailMatch) {
      const id = decodeURIComponent(detailMatch[1])
      if (strategyDestinationFixture.on && id.startsWith('fx-rec-')) {
        if (id === 'fx-rec-unavailable') {
          return json(res, { detail: 'Fixture: linked decision record unavailable' })
        }
        const titles = {
          'fx-rec-101': 'Linked record — domain alpha rollout decision',
          'fx-rec-102': 'Linked record — domain beta budget proposal',
        }
        return json(res, {
          issue: { id, title: titles[id] || id, status: 'closed', updated_at: STRATEGY_DEST_OBSERVED_AT },
          comments: [],
        })
      }
      if (strategyFixture.on && strategyFixture.failDetailId && id === strategyFixture.failDetailId) {
        return json(res, { detail: 'Fixture: detail read failed' }, 500)
      }
      if (
        strategyFixture.on &&
        strategyFixture.slowDetailId &&
        id === strategyFixture.slowDetailId &&
        strategyFixture.slowDetailMs > 0
      ) {
        const waitMs = Math.min(Math.max(Number(strategyFixture.slowDetailMs) || 0, 0), 10000)
        for (let waited = 0; waited < waitMs; waited += 25) {
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }
      const strategyDetail = strategyDetailFor(id)
      if (strategyDetail?.unavailable) return json(res, { detail: 'Fixture: issue detail unavailable' }, 404)
      if (strategyDetail) return json(res, strategyDetail)
      const item = gateWithComments(id)
      // Only the detail endpoint carries the Bead description, so a card that shows it is
      // proof its own detail was fetched (a list row has none). fx-gate-other is never the
      // default selection, which is what makes it the probe for a card that has to fetch for
      // itself. Comments come from the real thread above: a card shows their count.
      const rich = id === 'fx-gate-other'
      // A bound gate's card carries its interactive binding artifact, as a validated
      // v1.2 card's detail does.
      const boundView = boundGatesOn ? boundDecisionViews[id] : undefined
      return json(res, {
        issue: {
          id,
          title: item?.ask_headline || item?.title || id,
          status: item?.needs_you ? 'in_progress' : 'closed',
          updated_at: item?.updated_at || now(),
          ...(rich ? { description: 'Fixture description for fx-gate-other: the gate body that only the detail endpoint carries.' } : {}),
        },
        comments: [...shippedPrComments(id), ...(commentsById.get(id) || [])],
        ask: item || undefined,
        answer: item?.answer ? { id: 'fixture-answer', created_at: item.answered_at || now(), text: item.answer } : null,
        ...(rich ? { decision_view: decisionViewFixture } : {}),
        ...(boundView ? { decision_view: boundView } : {}),
      })
    }
    // "Need more information" (Needs Decision v1.1): a non-consuming reply. The real server writes one
    // FENG_QUESTION comment on the gate and its blocked Bead and leaves the gate open; there is
    // deliberately no `/api/answer` route here, so a reply that tried to resolve a gate would 404
    // and the gate's "nothing was written to /api/answer" check would fail on the request.
    if (p === '/api/question') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      const body = await readJson(req)
      const id = String(body?.issue_id || '')
      const text = String(body?.body || '').trim()
      const gate = allGates().find((i) => i.id === id && i.needs_you)
      if (!gate) return json(res, { ok: false, detail: `unknown open gate ${JSON.stringify(id)}` }, 404)
      if (!text) return json(res, { ok: false, detail: 'Question text cannot be empty.' }, 400)
      // A stale revision (the card opened at an older `updated_at#<count>`) is refused like the real writer.
      const expected = String(body?.expected_updated_at || '').trim()
      const current = gateWithComments(id).revision
      if (expected && expected !== current && expected !== gate.updated_at) {
        return json(res, { ok: false, id, stale_revision: true, current_updated_at: current, resolved: false, gate_open: true,
          message: `${id} changed since you opened it (${expected} → ${current}).` }, 409)
      }
      const stamp = now()
      const comment = { id: `c-fx-${id}-${(commentsById.get(id)?.length || 0) + 1}`, author: 'you', author_label: 'You', created_at: stamp, text: `FENG_QUESTION ${text}` }
      const mirrors = [id, blockedIdOf(id)].filter(Boolean)
      for (const target of [...new Set(mirrors)]) {
        commentsById.set(target, [...(commentsById.get(target) || []), comment])
      }
      // Like the real writer, the queue is refreshed and pushed to every open event stream, so
      // the card's revision (updated_at#<comment_count>) moves without waiting for the next poll.
      broadcastQueue()
      return json(res, {
        ok: true, id, gate_open: true, resolved: false, already_answered: false,
        comment: comment.text, mirrored: [...new Set(mirrors)],
        message: `Question posted to ${id}; the gate stays open.`,
        delivery: { target: id, status: 'started', message: 'delivery started' },
      })
    }
    // Synthetic demo-bypass write challenge for the triage writes below (Defer/Park).
    // A real server asks for the founder's passkey here; the fixture stands in for it
    // and records the request so a test can prove the challenge only happens at send
    // time, after the 5s undo window.
    if (p === '/api/auth/challenge') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      const body = await readJson(req)
      triageWrites.challenges.push({
        action: String(body?.action || ''),
        issue_id: String(body?.issue_id || ''),
        payload_sha256: String(body?.payload_sha256 || ''),
      })
      return json(res, { challenge_id: 'fixture-challenge', demo_bypass: true })
    }
    // Needs Decision v1.2: Defer and Park write endpoints. Recorded, never mutating the
    // fixture queue, so a test can repeat the undo/commit flow against the same gates.
    if (p === '/api/defer' || p === '/api/park') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      const body = await readJson(req)
      const ids = Array.isArray(body?.issue_ids) ? body.issue_ids.map(String) : []
      const id = ids[0] || ''
      if (!allGates().some((g) => g.id === id)) return json(res, { ok: false, detail: `unknown gate ${JSON.stringify(id)}` }, 404)
      const kind = p === '/api/defer' ? 'defer' : 'park'
      triageWrites[kind].push({
        issue_id: id,
        reason: String(body?.reason || ''),
        expected_updated_at: String(body?.expected_updated_at || ''),
        challenge_id: String(body?.challenge_id || ''),
        webauthn: body?.webauthn ?? null,
      })
      return json(res, { ok: true, issue_ids: ids, message: `${kind === 'defer' ? 'Deferred' : 'Parked'} ${id}.` })
    }
    // Needs Decision v1.2: the one-tap Not needed label. Recorded and idempotent.
    if (p === '/api/effectiveness/label') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      const body = await readJson(req)
      const id = String(body?.issue_id || '')
      const label = String(body?.label || '')
      if (!id) return json(res, { ok: false, detail: 'issue_id is required' }, 400)
      if (label !== 'not_needed') return json(res, { ok: false, detail: `unsupported label ${JSON.stringify(label)}` }, 400)
      const duplicate = triageWrites.not_needed.some((w) => w.issue_id === id)
      if (!duplicate) triageWrites.not_needed.push({ issue_id: id, label })
      return json(res, { ok: true, id, label, duplicate })
    }
    if (p === '/api/work') return json(res, leadDisplayNames.on ? { lanes: boardWithLeadDisplayNames().lanes, as_of: now() } : { entries: [], as_of: now() })
    if (p === '/api/scopes') return json(res, scopes())
    const scopeRefresh = /^\/api\/scopes\/([^/]+)\/refresh$/.exec(p)
    if (scopeRefresh) {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      const repo = decodeURIComponent(scopeRefresh[1])
      if (!scopes().products.some((item) => item.repo === repo)) return json(res, { ok: false, repo, reason: 'unknown repo' }, 404)
      briefRefreshes.set(repo, now())
      return json(res, { ok: true, repo })
    }
    if (p === '/api/usage') return json(res, usageWithCapacity(usageWithAgy()))
    if (p === '/api/agy/accounts') return json(res, agyAccounts.on ? agyAccountsPayload() : { ok: true, active_account: '', accounts: [] })
    if (p === '/api/agy/account') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      if (!agyAccounts.on) return json(res, { detail: 'No Antigravity accounts configured' }, 400)
      if (agyAccounts.fail) return json(res, { detail: 'Fixture: account switch refused' }, 500)
      const body = await readJson(req)
      const requested = String(body?.account_id || '')
      if (!requested) return json(res, { detail: 'account_id is required' }, 400)
      agyAccounts.active = requested
      return json(res, { ...agyAccountsPayload(), switched: true, carried_over_targets: [] })
    }
    if (p === '/api/agy/sessions') return json(res, { available: true, sessions: [], workspaces: [] })
    const schedGet = /^\/api\/sessions\/([^/]+)\/schedules$/.exec(p)
    if (schedGet) {
      if (req.method !== 'GET') return json(res, { detail: 'Method Not Allowed' }, 405)
      return json(res, { ok: true, schedules: [] })
    }
    const schedDelete = /^\/api\/schedules\/(\d+)$/.exec(p)
    if (schedDelete) {
      if (req.method !== 'DELETE') return json(res, { detail: 'Method Not Allowed' }, 405)
      return json(res, { ok: true, cancelled: true, id: Number(schedDelete[1]), status: 'cancelled' })
    }
    if (p === '/api/alerts') return json(res, { alerts: [] })
    if (p === '/api/ui-events') return json(res, { ok: true })
    if (p === '/api/ui-telemetry') {
      if (req.method === 'DELETE') return json(res, { ok: true, deleted: 3 })
      return json(res, {
        // The Strategy destination gate asserts zero non-GET requests, so UI telemetry
        // stays off while its fixture is on (it is switched off again by reset).
        enabled: !strategyDestinationFixture.on,
        retention_days: 90,
        route_policy: [],
        overdue: [],
        demo: false,
      })
    }
    if (p === '/api/ui-telemetry/export') {
      return json(res, {
        version: 1,
        exported_at: now(),
        retention_days: 90,
        route_policy: [],
        events: [],
        view_daily: [],
      })
    }
    if (p === '/api/host-status' || p === '/api/fleet-activity') return json(res, {})
    if (p === '/api/rex/pairing') {
      return json(res, {
        available: false,
        ready: false,
        state: 'unavailable',
        warning: 'Rex pairing is unavailable.',
        reason: 'unavailable',
        expires_at: '',
        expires_in_seconds: null,
        deep_link: '',
        qr_payload: '',
        qr_matrix: [],
        qr_error: '',
        checked_at: now(),
      })
    }
    // The voice controls ask this once per app load, on every screen a composer mic or a
    // Listen control mounts on. The fixture has no OpenCode, so like a real install without
    // one it answers "neither endpoint exists" and no voice control is drawn; the voice
    // gate's own page.route mocks answer the available and the refused cases.
    if (p === '/api/audio/capabilities') {
      if (req.method !== 'GET') return json(res, { detail: 'Method Not Allowed' }, 405)
      // Unconfigured, like a real install without OpenCode, and never cached (the real route's header).
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'private, no-store' })
      return res.end(JSON.stringify({ transcription: false, speech: false }))
    }
    if (p === '/api/evals') return json(res, url.searchParams.get('window') === '24h' ? sidebarEvals() : evalsFixture())
    if (p === '/api/push/vapid-key') return json(res, {})
    if (p === '/api/cf-harness/targets') return json(res, { targets: [] })
    const m = /^\/api\/agy\/sessions\/([^/]+)\/events$/.exec(p)
    if (m) {
      const target = decodeURIComponent(m[1])
      const s = streamFor(target)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache': 'no-cache', connection: 'keep-alive' })
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot(target))}\n\n`)
      s.clients.add(res)
      req.on('close', () => {
        s.clients.delete(res)
        res.end()
      })
      return undefined
    }
    const g = /^\/api\/agy\/sessions\/([^/]+)$/.exec(p)
    if (g) return json(res, snapshot(decodeURIComponent(g[1])))
    const h = /^\/api\/agy\/sessions\/([^/]+)\/messages/.exec(p)
    if (h) {
      const s = streamFor(decodeURIComponent(h[1]))
      return json(res, { target_name: decodeURIComponent(h[1]), session_id: 'acp', messages: s.messages.slice(-30), window_offset: 0, end_offset: s.messages.length, total_messages: s.messages.length, has_more: false })
    }
    // Session media: the asset index (paged by `cursor`, 24 rows a page, as the gallery asks) and
    // each asset's bytes. The shapes are Amaryl's proxied ones (normalize_session_assets).
    const ocAssets = /^\/api\/opencode\/sessions\/([A-Za-z0-9_-]+)\/assets$/.exec(p)
    if (ocAssets) {
      const id = ocAssets[1]
      if (sessionMediaMode === 'off') return json(res, { detail: 'fixture: session media is off' }, 404)
      if (sessionMediaMode !== 'paged') {
        return json(res, {
          session_id: id,
          server: 'local',
          assets: [],
          has_more: false,
          cursor: null,
          counts: {},
          available: false,
          status: sessionMediaMode === '503' ? 503 : 404,
        })
      }
      const types = url.searchParams.getAll('type')
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 60, 200))
      const cursor = url.searchParams.get('cursor') || ''
      const rows = sessionMediaKinds === 'image' ? sessionMediaAssets().filter((a) => a.type === 'image') : sessionMediaAssets()
      const all = rows.filter((a) => types.length === 0 || types.includes(a.type))
      const start = cursor ? Number(cursor) : 0
      const pageRows = all.slice(start, start + limit)
      const next = start + pageRows.length
      return json(res, {
        session_id: id,
        server: 'local',
        assets: pageRows.map((a) => ({
          ...a,
          session_id: id,
          // The proxy's shape: the file's name without its folder, and null (not absent) optional fields.
          name: a.name ? a.name.slice(a.name.lastIndexOf('/') + 1) : a.name,
          url: a.blobID ? sessionMediaContentUrl(a.blobID) : null,
          created_at: a.time ? new Date(a.time.created).toISOString() : null,
          width: a.size?.width ?? null,
          height: a.size?.height ?? null,
          duration_ms: a.durationMs ?? null,
        })),
        has_more: next < all.length,
        cursor: next < all.length ? String(next) : null,
        counts: url.searchParams.get('counts')
          ? sessionMediaKinds === 'image' ? { image: 30 } : { image: 30, document: 2, video: 1 }
          : {},
        available: true,
      })
    }
    const ocAssetContent = /^\/api\/opencode\/sessions\/([A-Za-z0-9_-]+)\/assets\/([A-Za-z0-9._:-]+)\/content$/.exec(p)
    if (ocAssetContent) {
      const [, id, blob] = ocAssetContent
      if (sessionMediaMode === 'off' || id !== SESSION_MEDIA_SESSION) return json(res, { detail: 'fixture: not routed' }, 404)
      mediaContentHits.push(blob)
      // The proxy's sandbox, mirrored so the e2e images load under the production header.
      const headers = {
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox; default-src 'none'",
      }
      if (blob === 'blob_inline_hero') {
        res.writeHead(200, { ...headers, 'content-type': 'image/svg+xml' })
        return res.end(MEDIA_INLINE_SVG)
      }
      res.writeHead(200, { ...headers, 'content-type': 'image/png' })
      return res.end(MEDIA_TILE_PNG)
    }
    const oc = /^\/api\/opencode\/sessions\/([A-Za-z0-9_-]+)\/events$/.exec(p)
    if (oc) {
      const id = oc[1]
      const snap = decorateOpenCodeSnapshot({
        session_id: id,
        server: 'local',
        title: `${id} lead`,
        cwd: '/fixtures',
        state: 'idle',
        updated_at: now(),
        messages: longTranscriptOn && id === 'ses_orchid_bay'
          ? longOpenCodeMessages(id)
          : sessionMediaTail(id, 'at') || [
              { id: `${id}-m0`, role: 'user', text: opencodeSnapshotText, at: now() },
              { id: `${id}-m1`, role: 'assistant', text: 'Lead is idle. ', at: now() },
            ],
        permissions: [],
        has_more: false,
        cursor: null,
      })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache': 'no-cache', connection: 'keep-alive' })
      res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`)
      req.on('close', () => res.end())
      return undefined
    }
    // The OpenCode lead tail: `GET .../<id>/messages` (the page the panes and the inbox read)
    // and the bare `GET .../<id>`. `ses_lumen_park` (the lumen-park lead) ends on an assistant
    // message carrying a server-validated `amaryl-widget` block, so Home lists it under
    // Discussions & Artifacts. The widgets here are exactly the published schema examples.
    const ocGet = /^\/api\/opencode\/sessions\/([A-Za-z0-9_-]+)(\/messages)?$/.exec(p)
    if (ocGet) {
      const id = ocGet[1]
      const messages =
        longTranscriptOn && id === 'ses_orchid_bay'
          ? longOpenCodeMessages(id)
          : id === 'ses_lumen_park'
          ? [
              { id: `${id}-m0`, role: 'user', text: 'Compare the read paths before the cutover.', created_at: agoMin(90) },
              {
                id: `${id}-m1`,
                role: 'assistant',
                text: 'Here is the side-by-side, and the choice I would make.',
                created_at: agoMin(65),
                widgets: [
                  {
                    index: 0,
                    widget: {
                      kind: 'choices',
                      title: 'Cut over the read replica?',
                      prompt: 'Pick one; your reply goes to the session as a normal message.',
                      options: [
                        { label: 'Cut over to the replica', detail: 'Unblocks both fixture workers' },
                        { label: 'Wait for primary', detail: 'Zero risk, fixture lag stays' },
                      ],
                    },
                  },
                  {
                    index: 1,
                    widget: {
                      kind: 'compare',
                      title: 'Before and after the index',
                      columns: [{ label: 'Before' }, { label: 'After' }],
                      rows: [
                        { label: 'p95 query', left: '1.2s', right: '0.4s' },
                        { label: 'Rows scanned', left: 410000, right: 1200 },
                        { label: 'Cost', left: null, right: 'unchanged' },
                      ],
                    },
                  },
                  {
                    index: 2,
                    widget: {
                      kind: 'kpi_strip',
                      title: 'Cut-over pulse',
                      items: [
                        { label: 'Deploy cost', value: 1234.5, unit: 'usd', delta: '-8.1% vs last', tone: 'live' },
                        { label: 'Error rate', value: 0.7, unit: 'percent', delta: '+0.2 pt', tone: 'attn' },
                        { label: 'Smoke runs', value: 128, unit: 'count', delta: 'steady', tone: 'neutral', detail: 'last 24h' },
                        { label: 'p95 latency', value: 1500, unit: 'duration_ms', delta: '+300 ms', tone: 'risk' },
                        { label: 'Status', value: 'green', delta: 'all clear' },
                        { label: 'Coverage', value: 87.4, unit: 'percent', delta: '+1.2 pt', tone: 'live', detail: 'unit + e2e' },
                      ],
                    },
                  },
                  {
                    index: 3,
                    widget: {
                      kind: 'chart',
                      title: 'Weekly deploy cost',
                      chart_type: 'bar',
                      unit: 'usd',
                      labels: ['Week 1', 'Week 2', 'Week 3', 'Week 4'],
                      series: [
                        { name: 'Plan', values: [420, 380, 410, 390], tone: 'muted' },
                        { name: 'Actual', values: [450, 365, null, 470], tone: 'live' },
                      ],
                      reference_line: { value: 400, label: 'Budget' },
                    },
                  },
                ],
              },
            ]
          : sessionMediaTail(id, 'created_at') || [
              { id: `${id}-m0`, role: 'user', text: 'Fixture lead conversation. ', created_at: agoMin(120) },
              { id: `${id}-m1`, role: 'assistant', text: 'Lead is idle. ', created_at: agoMin(60) },
            ]
      return json(res, decorateOpenCodeSnapshot({
        session_id: id,
        server: 'local',
        title: `${id} lead`,
        cwd: '/fixtures',
        state: 'idle',
        updated_at: now(),
        messages,
        permissions: [],
        has_more: false,
        cursor: null,
      }))
    }
    return json(res, { detail: 'fixture: not routed' }, 404)
  }
  if (p.startsWith('/__fixture/')) {
    if (p === '/__fixture/emit') {
      const target = url.searchParams.get('target') || ''
      return json(res, { ok: true, target, chunks: emit(target, Number(url.searchParams.get('n') || 1)) })
    }
    if (p === '/__fixture/schedules-changed') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      const target = decodeURIComponent(url.searchParams.get('target') || '')
      const s = streamFor(target)
      // The frame the daemon broadcasts on a session's stream when its durable schedules
      // change. The page refetches on the event itself; the payload is informational.
      for (const res of s.clients) res.write(`event: schedules_changed\ndata: ${JSON.stringify({ target })}\n\n`)
      return json(res, { ok: true, target, clients: s.clients.size })
    }
    if (p === '/__fixture/state') {
      return json(res, Object.fromEntries([...streams].map(([k, v]) => [k, { chunks: v.chunks, clients: v.clients.size, messages: v.messages.length }])))
    }
    if (p === '/__fixture/frames') {
      const artifactId = url.searchParams.get('artifact') || ''
      const frames = artifactFramesById.get(artifactId) || new Map()
      return json(res, {
        frames: [...frames.entries()].map(([frameFile, body]) => ({
          frameFile,
          bytes: body.length,
          sha256: sha256Hex(body),
          base64: body.toString('base64'),
        })),
      })
    }
    if (p === '/__fixture/triage') {
      return json(res, triageWrites)
    }
    if (p === '/__fixture/needs-you') {
      const target = url.searchParams.get('target') || ''
      if (target) needsYou.add(decodeURIComponent(target))
      else needsYou.clear()
      return json(res, { ok: true, needs_you: [...needsYou] })
    }
    if (p === '/__fixture/workers') {
      workerMix = url.searchParams.get('mix') || 'default'
      opencodeDown = url.searchParams.get('opencode') === 'down'
      poolHostsMode = url.searchParams.get('pool') || ''
      return json(res, { ok: true, mix: workerMix, opencode: opencodeDown ? 'down' : 'ok', pool: poolHostsMode })
    }
    // Switch the bound (Group C) gates into the Needs Decision list (`on=1`) or out of it.
    if (p === '/__fixture/bound-gates') {
      boundGatesOn = url.searchParams.get('on') !== '0'
      return json(res, { ok: true, bound_gates: boundGatesOn ? boundGates.map((g) => g.id) : [] })
    }
    if (p === '/__fixture/review') {
      const requested = url.searchParams.get('fixture') || 'valid'
      const known = ['invalid', 'notFound', ...Object.keys(REVIEW_VERDICT_FIXTURES)]
      reviewFixture = known.includes(requested) ? requested : 'valid'
      return json(res, { ok: true, fixture: reviewFixture })
    }
    // Switch the synthetic Antigravity multi-account fixtures on (`off=1` switches them off).
    if (p === '/__fixture/agy-accounts') {
      agyAccounts.on = url.searchParams.get('off') !== '1'
      agyAccounts.active = url.searchParams.get('active') || 'primary'
      agyAccounts.spare = url.searchParams.get('spare') === '1'
      agyAccounts.fail = url.searchParams.get('fail') === '1'
      return json(res, { ok: true, on: agyAccounts.on, active: agyAccounts.active, spare: agyAccounts.spare, fail: agyAccounts.fail })
    }
    if (p === '/__fixture/lead-display') {
      leadDisplayNames.on = url.searchParams.get('off') !== '1'
      return json(res, { ok: true, on: leadDisplayNames.on })
    }
    // Switch the lead capacity fixture on (`off=1` switches it off).
    if (p === '/__fixture/capacity') {
      capacityFixture.on = url.searchParams.get('off') !== '1'
      return json(res, { ok: true, on: capacityFixture.on, totals: CAPACITY_TOTALS })
    }
    if (p === '/__fixture/strategy') {
      if (url.searchParams.get('off') === '1') {
        Object.assign(strategyFixture, {
          on: false,
          mode: 'default',
          newContribution: false,
          laterContribution: false,
          mismatchSynthesis: false,
          live: false,
          bumped: false,
          slowDetailId: '',
          slowDetailMs: 0,
          failDetailId: '',
        })
      } else {
        strategyFixture.on = true
        const requested = url.searchParams.get('mode') || 'default'
        strategyFixture.mode = ['default', 'empty', 'ambiguous', 'unavailable'].includes(requested) ? requested : 'default'
        strategyFixture.newContribution = url.searchParams.get('new') === '1'
        strategyFixture.laterContribution = url.searchParams.get('later') === '1'
        strategyFixture.mismatchSynthesis = url.searchParams.get('mismatch') === '1'
        strategyFixture.live = url.searchParams.get('live') === '1'
        strategyFixture.bumped = url.searchParams.get('bump') === '1'
        strategyFixture.slowDetailId = url.searchParams.get('slow') || ''
        const delay = Number(url.searchParams.get('delay'))
        strategyFixture.slowDetailMs = Number.isFinite(delay) && delay > 0 ? Math.min(delay, 10000) : 0
        strategyFixture.failDetailId = url.searchParams.get('fail') || ''
        if (strategyFixture.live && strategyFixture.bumped) broadcastBoard()
      }
      return json(res, { ok: true, ...strategyFixture })
    }
    if (p === '/__fixture/strategy-destination') {
      strategyWorkspaceFixture.project = 'domain-alpha'
      if (url.searchParams.get('off') === '1') {
        Object.assign(strategyDestinationFixture, { on: false, mode: 'populated', topicMode: 'populated', delta: false, indexMode: 'populated' })
      } else {
        strategyDestinationFixture.on = true
        const requested = url.searchParams.get('mode') || 'populated'
        strategyDestinationFixture.mode = STRATEGY_DEST_MODES.includes(requested) ? requested : 'populated'
        if (url.searchParams.has('topic_mode')) {
          const topicMode = url.searchParams.get('topic_mode') || 'populated'
          strategyDestinationFixture.topicMode = STRATEGY_DEST_TOPIC_MODES.includes(topicMode) ? topicMode : 'populated'
        }
        if (url.searchParams.has('index_mode')) {
          const indexMode = url.searchParams.get('index_mode') || 'populated'
          strategyDestinationFixture.indexMode = STRATEGY_DEST_INDEX_MODES.includes(indexMode) ? indexMode : 'populated'
        }
        if (url.searchParams.has('delta')) strategyDestinationFixture.delta = url.searchParams.get('delta') === '1'
      }
      return json(res, { ok: true, ...strategyDestinationFixture })
    }
    if (p === '/__fixture/rex-terminal') {
      if (req.method === 'GET') {
        return json(res, {
          ...rexTerminal,
          identity: rexTerminal.on ? rexPaneIdentity() : '',
          sends: [...rexTerminal.sends],
        })
      }
      rexTerminal.on = url.searchParams.get('off') !== '1'
      rexTerminal.method = url.searchParams.get('method') === 'send-enter' ? 'send-enter' : 'submit'
      rexTerminal.fail = url.searchParams.get('fail') === '1'
      rexTerminal.conflict = url.searchParams.get('conflict') === '1'
      rexTerminal.target = rexTerminal.on ? `${REPOS[0]}:agy` : ''
      const stateParam = url.searchParams.get('state')
      rexTerminal.state = stateParam && ['idle', 'working', 'blocked', 'permission', 'exited'].includes(stateParam) ? stateParam : 'idle'
      const pidParam = url.searchParams.get('pid')
      rexTerminal.pid = pidParam && /^\d+$/.test(pidParam) ? Number(pidParam) : 4242
      rexTerminal.sends = []
      return json(res, {
        ok: true,
        on: rexTerminal.on,
        target: rexTerminal.target,
        method: rexTerminal.method,
        fail: rexTerminal.fail,
        conflict: rexTerminal.conflict,
        state: rexTerminal.state,
        pid: rexTerminal.pid,
        identity: rexTerminal.on ? rexPaneIdentity() : '',
      })
    }
    if (p === '/__fixture/soft-alerts') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      uxFixture.degradedAlert = url.searchParams.get('degraded') !== '0'
      broadcastQueue()
      return json(res, { ok: true, degraded: uxFixture.degradedAlert })
    }
    if (p === '/__fixture/away-gate') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      uxFixture.awayGate = url.searchParams.get('on') !== '0'
      broadcastQueue()
      return json(res, { ok: true, away_gate: uxFixture.awayGate ? awayGate.id : null })
    }
    if (p === '/__fixture/hold-gate') {
      holdGateOn = url.searchParams.get('on') !== '0'
      return json(res, { ok: true, hold_gate: holdGateOn ? holdGate.id : null })
    }
    if (p === '/__fixture/hold-answer') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      const body = await readJson(req)
      holdGateAnswer = String(body?.body || '')
      // Push the row's move to WAITING the way the real server does after a write.
      broadcastQueue()
      return json(res, { ok: true, answered: holdGate.id })
    }
    // Switch the Session Media fixtures on (`mode=paged|404|503`, `kinds=image` for an images-only
    // index); `off=1` switches them off.
    if (p === '/__fixture/session-media') {
      const off = url.searchParams.get('off') === '1'
      const requested = url.searchParams.get('mode') || 'paged'
      sessionMediaMode = off ? 'off' : ['paged', '404', '503'].includes(requested) ? requested : 'paged'
      sessionMediaKinds = url.searchParams.get('kinds') === 'image' ? 'image' : 'all'
      mediaContentHits.length = 0
      return json(res, { ok: true, mode: sessionMediaMode })
    }
    // The asset bytes the content route has served since the last switch (the lazy-paging gate).
    if (p === '/__fixture/session-media-hits') {
      return json(res, { hits: [...mediaContentHits] })
    }
    if (p === '/__fixture/opencode-snapshot') {
      const text = url.searchParams.get('text')
      opencodeSnapshotText = text && text.trim() ? text : 'Fixture lead conversation. '
      return json(res, { ok: true, text: opencodeSnapshotText })
    }
    if (p === '/__fixture/session-insights') {
      if (url.searchParams.get('off') === '1') {
        Object.assign(sessionInsights, { xray: false, thinking: false, quota: false, widgets: false })
      } else {
        for (const key of ['xray', 'thinking', 'quota', 'widgets']) {
          if (!url.searchParams.has(key)) continue
          const raw = url.searchParams.get(key)
          sessionInsights[key] = raw !== '0' && raw !== 'false'
        }
      }
      return json(res, { ok: true, ...sessionInsights })
    }
    if (p === '/__fixture/transcript') {
      longTranscriptOn = url.searchParams.get('off') !== '1'
      return json(res, { ok: true, on: longTranscriptOn, session: 'ses_orchid_bay', turns: longTranscriptOn ? 5 : 0 })
    }
    if (p === '/__fixture/workspaces') {
      if (req.method !== 'POST') return json(res, workspaceSnapshotNow())
      const body = await readJson(req)
      const action = String(url.searchParams.get('action') || body?.action || 'status')
      if (action === 'reset') {
        Object.assign(workspaceFixture, defaultWorkspaceFixture())
      } else if (action === 'configure') {
        const previous = workspaceFixture.ok ? workspaceHistoryEntry() : null
        configureWorkspaceFixture()
        workspaceFixture.history = previous ? [previous] : []
      } else if (action === 'reorder') {
        if (!workspaceFixture.workspaces['review-desk']) return json(res, { ok: false, detail: 'configure first' }, 400)
        pushWorkspaceHistory()
        const desk = workspaceFixture.workspaces['review-desk']
        desk.groups = ['beta', 'alpha']
        desk.panels = desk.panels.map((panel) =>
          panel.id === 'decisions' ? { ...panel, order: 0 } : panel.id === 'overview' ? { ...panel, order: 1 } : panel,
        )
        workspaceFixture.groups.beta = { ...workspaceFixture.groups.beta, order: 1, panels: ['research'] }
        workspaceFixture.groups.alpha = { ...workspaceFixture.groups.alpha, order: 2, panels: ['decisions', 'overview'] }
        workspaceFixture.revision += 1
      } else if (action === 'move') {
        if (!workspaceFixture.workspaces['review-desk']) return json(res, { ok: false, detail: 'configure first' }, 400)
        pushWorkspaceHistory()
        const desk = workspaceFixture.workspaces['review-desk']
        desk.panels = desk.panels.map((panel) =>
          panel.id === 'overview' ? { ...panel, group: 'beta', order: 1 } : panel,
        )
        workspaceFixture.groups.beta = { ...workspaceFixture.groups.beta, panels: ['research', 'overview'] }
        workspaceFixture.groups.alpha = { ...workspaceFixture.groups.alpha, panels: ['decisions'] }
        workspaceFixture.revision += 1
      } else if (action === 'invalid') {
        if (workspaceFixture.ok) pushWorkspaceHistory()
        workspaceFixture.ok = false
        workspaceFixture.stale = true
        workspaceFixture.errors = [
          { code: 'invalid_workspace_config', message: 'Invalid workspace config: unknown panel kind', path: 'config.toml' },
        ]
        workspaceFixture.placeholders = [
          {
            id: 'config',
            kind: 'config',
            title: 'Workspace config needs attention',
            message: 'Invalid workspace config: unknown panel kind',
            path: 'config.toml',
            action: 'Fix config.toml and reload.',
          },
        ]
        workspaceFixture.undone = false
        workspaceFixture.undonePersisted = false
        workspaceFixture.warning = ''
      } else if (action === 'fix') {
        workspaceFixture.ok = true
        workspaceFixture.stale = false
        workspaceFixture.errors = []
        workspaceFixture.placeholders = []
        workspaceFixture.revision += 1
      } else if (action !== 'status') {
        return json(res, { ok: false, detail: 'unknown workspace fixture action' }, 400)
      }
      return json(res, { ok: true, action, snapshot: workspaceSnapshotNow() })
    }
    if (p === '/__fixture/session-event') {
      if (req.method !== 'POST') return json(res, { detail: 'Method Not Allowed' }, 405)
      const body = await readJson(req)
      const event = {
        source: typeof body?.source === 'string' ? body.source : 'agy',
        target_name: typeof body?.target_name === 'string' ? body.target_name : 'quill-ferry:agy',
        label: typeof body?.label === 'string' ? body.label : 'Quill Ferry',
        session_id: typeof body?.session_id === 'string' ? body.session_id : 'ses_quill_ferry_agy',
        kind: typeof body?.kind === 'string' ? body.kind : 'turn_complete',
        summary: typeof body?.summary === 'string' ? body.summary : 'Fixture turn finished.',
        at: typeof body?.at === 'string' ? body.at : new Date().toISOString(),
        turn_id: typeof body?.turn_id === 'string' ? body.turn_id : `fx-turn-${Date.now()}`,
      }
      broadcastSessionEvent(event)
      return json(res, { ok: true, event })
    }
    if (p === '/__fixture/kind-guard') {
      if (url.searchParams.get('off') === '1') kindGuardFixture.on = false
      else kindGuardFixture.on = url.searchParams.get('on') !== '0'
      return json(res, { ok: true, on: kindGuardFixture.on })
    }
    if (p === '/__fixture/reset') {
      resetWorkspaceFixture()
      longTranscriptOn = false
      workerMix = 'default'
      poolHostsMode = ''
      opencodeDown = false
      opencodeSnapshotText = 'Fixture lead conversation. '
      sessionMediaMode = 'off'
      sessionMediaKinds = 'all'
      mediaContentHits.length = 0
      boundGatesOn = false
      holdGateOn = false
      holdGateAnswer = null
      reviewFixture = 'valid'
      Object.assign(agyAccounts, { on: false, active: 'primary', spare: false, fail: false })
      Object.assign(sessionInsights, { xray: false, thinking: false, quota: false, widgets: false })
      leadDisplayNames.on = false
      capacityFixture.on = false
      Object.assign(strategyFixture, {
        on: false,
        mode: 'default',
        newContribution: false,
        laterContribution: false,
        mismatchSynthesis: false,
        live: false,
        bumped: false,
        slowDetailId: '',
        slowDetailMs: 0,
        failDetailId: '',
      })
      Object.assign(strategyDestinationFixture, { on: false, mode: 'populated', topicMode: 'populated', delta: false, indexMode: 'populated' })
      strategyWorkspaceFixture.project = 'domain-alpha'
      Object.assign(uxFixture, { degradedAlert: false, awayGate: false })
      Object.assign(rexTerminal, { on: false, method: 'submit', fail: false, conflict: false, target: '', state: 'idle', pid: 4242, sends: [] })
      for (const s of streams.values()) for (const c of s.clients) c.end()
      streams.clear()
      commentsById.clear()
      artifactsById.clear()
      artifactFramesById.clear()
      for (const list of Object.values(triageWrites)) list.length = 0
      seedGalleryFixtures()
      return json(res, { ok: true })
    }
    if (p === '/__fixture/series') {
      // A clean gallery plus three revisions of one series, for the version stepper gate.
      artifactsById.clear()
      artifactFramesById.clear()
      seedGalleryFixtures()
      seedSeriesFixtures()
      return json(res, { ok: true })
    }
    return json(res, { detail: 'unknown control endpoint' }, 404)
  }
  return serveStatic(res, p)
})

seedGalleryFixtures()
server.listen(PORT, '127.0.0.1', () => {
  console.log(`fixture server on http://127.0.0.1:${PORT} serving ${DIST}`)
})
