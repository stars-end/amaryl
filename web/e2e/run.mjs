/**
 * `npm run e2e`: start the synthetic fixture backend, run the behavioural
 * gates (Sessions stability, pane chrome / toolbar, the left sidebar, its
 * simplified summary-first rail and its 48px collapsed strip, colour schemes, the per-viewport-tier layout profiles, the phone layout (no slots, full-screen
 * session, sessions sheet, tab bar, one-line placeholder), the per-column
 * session dropdown, Model Evals, the sidebar Model quality (24h) card,
 * then Fleet -> Shipping Speed, then the Antigravity account switcher in Fleet ->
 * Usage & Quotas (never in Settings), then read-only Decision Artifacts, then the
 * bound Needs Decision answers (the exact `[bindings]` body for a param
 * picker and an approval matrix, on Home and in the rail), then the Needs
 * Decision triage polish (keepDraft across refreshes, the sticky phone
 * stepper, the 5s undo toast for Defer / Not needed only, and typed units),
 * then the Hold options and the post-answer outcome (defer and stop options
 * marked as holds in words, a hold never worded as an approval, and the
 * answer's toast naming the outcome: unblocked, still blocked by a named item, or held,
 * while the board stays on the next card and the answered one keeps its strip),
 * then the session widgets in the inbox reading pane and the Right Rail Stage, then
 * ordered-list numbering in session panes, then the artifact gallery, its series
 * version stepper, and its
 * full-window carousel with Pick and its viewer's Annotate mode, the draft-only
 * bridge from sandboxed HTML frames (`window.amaryl.sendDraft`), then the guided
 * code review viewer (#/review) and its verdict gate (Approve / Send feedback, the
 * fail-closed Approve gate, the passkey path for a linked Red Zone gate), then
 * opening a stored review artifact from the gallery (#/review?artifact=<id>), then
 * Open review from an Inbox item and from a PR link (the review each one matches, and
 * no action when none does), then the transcript actions in session panes (Export Session as
 * Markdown / JSON with nothing internal in the file, Quote-to-Reply into the composer, and
 * Previous / Next prompt by shortcut and button), then the Rex terminal pane's composer submit (one request
 * carries a multiline message and its Enter, the pane reports the path the server took, a
 * refused send keeps the draft, and the pane has no horizontal overflow at 3440x1440,
 * 1440x900 and 390x844), then the Session Media gallery (lazy pages of a session's images,
 * screenshots, plots, video and documents, its clean fallback when the server has no media
 * index, and click-to-lightbox Mermaid diagrams and inline images in a reply), then read-only
 * strategy homes in Issues (three domain cards with honest desktop resume guidance, retained
 * closed/deferred topics, linked decisions via the existing detail, the Strategy only filter,
 * refresh discovery, and empty/duplicate/ambiguous/unavailable states), then the read-only
 * Strategy destination (#/strategy routes, sidebar/tab-bar/palette/chord navigation, overview
 * pairing states, read-only checks and screenshots), then multi-window workspaces
 * (two windows sharing storage and one SSE stream with deduped notifications and no
 * focus theft, palette window actions, live config save/reorder/move/placeholder
 * banner with measured timings, kind-guard 403 refusal UX, and screenshots), against
 * the built `amaryl/web_dist`, stop the backend.
 *
 *   env: SHOTS_DIR   write the review PNGs here (CI artifact), default: none
 *        EVALS_SHOTS_DIR   write Model Evals review PNGs here (CI artifact), default: none
 *        SHARD=<i>/<n>   run only the specs at positions i, i+n, i+2n... (CI runs
 *        the gates as parallel shards); unset runs every spec
 *   args: --only <a,b,...>  run just the named specs (names with or without
 *        `.e2e.mjs`); an unknown name fails loudly instead of silently skipping
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureBundle } from '../ensure-bundle.mjs'
import { shard } from '../shard.mjs'

ensureBundle() // the bundle is generated, not committed
const HERE = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.FIXTURE_PORT || 8799)
const BASE = `http://127.0.0.1:${PORT}`
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

// On worker VMs the installed Playwright revision can differ from the cached
// browser directory. Map the expected revision onto the cached one before any
// spec spawns, so every child (including specs without their own mapping)
// inherits a working PLAYWRIGHT_BROWSERS_PATH. A no-op on CI, where the cache
// either matches or is absent.
function preparePlaywrightEnv() {
  const pkgPath = path.join(HERE, '../node_modules/playwright-core/browsers.json')
  if (!existsSync(pkgPath)) return
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const wanted = (pkg.browsers || []).filter((b) => ['chromium', 'chromium-headless-shell', 'ffmpeg'].includes(b.name))
  const cacheRoot = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/worker-tools/ms-playwright'
  if (!existsSync(cacheRoot)) return
  const entries = readdirSync(cacheRoot)
  const dirFor = (b) => (b.name === 'chromium-headless-shell' ? 'chromium_headless_shell-' + b.revision : b.name + '-' + b.revision)
  if (wanted.every((b) => existsSync(path.join(cacheRoot, dirFor(b))))) return
  const scratch = path.join(path.resolve(HERE, '../..'), '.agent-scratch', 'ms-playwright')
  mkdirSync(scratch, { recursive: true })
  for (const b of wanted) {
    const prefix = b.name === 'chromium-headless-shell' ? 'chromium_headless_shell' : b.name
    const target = entries.find((name) => name.startsWith(prefix + '-'))
    if (!target) continue
    const link = path.join(scratch, dirFor(b))
    if (!existsSync(link)) {
      try {
        symlinkSync(path.join(cacheRoot, target), link)
      } catch {
        /* ignore */
      }
    }
  }
  process.env.PLAYWRIGHT_BROWSERS_PATH = scratch
}
preparePlaywrightEnv()

const server = spawn(process.execPath, [path.join(HERE, 'fixture-server.mjs')], {
  env: { ...process.env, FIXTURE_PORT: String(PORT) },
  stdio: ['ignore', 'inherit', 'inherit'],
})

let healthy = false
for (let i = 0; i < 50 && !healthy; i += 1) {
  await new Promise((r) => setTimeout(r, 200))
  try {
    healthy = (await fetch(`${BASE}/api/health`)).ok
  } catch {
    /* not up yet */
  }
}
if (!healthy) {
  console.error('fixture server did not start')
  server.kill()
  process.exit(2)
}

let code = 0
// Order matters for the CI shards, which take every n-th spec: the two slow
// gates (schemes ~75s, sessionSwitcher ~100s) sit next to each other so they
// land in different shards instead of stacking up in one.
const SPECS = [
  'sessions.e2e.mjs', 'paneChrome.e2e.mjs', 'sidebar.e2e.mjs', 'sidebarCollapse.e2e.mjs',
  'sidebarSimplify.e2e.mjs',
  'workerCount.e2e.mjs',
  'schemes.e2e.mjs', 'sessionSwitcher.e2e.mjs',
  'layoutProfiles.e2e.mjs', 'laptopRules.e2e.mjs', 'founderTimezone.e2e.mjs',
  'evals.e2e.mjs', 'modelQuality.e2e.mjs', 'fleetSpeed.e2e.mjs',
  'agyAccountSwitcher.e2e.mjs',
  'phoneLayout.e2e.mjs',
  'unifiedInbox.e2e.mjs',
  'inboxAlerts.e2e.mjs',
  'inboxPriority.e2e.mjs',
  'schedules.e2e.mjs',
  'markdownLists.e2e.mjs',
  'settings.e2e.mjs',
  'decisionArtifacts.e2e.mjs',
  'boundAnswer.e2e.mjs',
  'decisionTriage.e2e.mjs',
  'widgets.e2e.mjs',
  'artifacts.e2e.mjs',
  'artifactsGallery.e2e.mjs',
  'artifactsSeries.e2e.mjs',
  'artifactCarousel.e2e.mjs',
  'artifactsAnnotate.e2e.mjs',
  'artifactsErrors.e2e.mjs',
  'artifactsDiagram.e2e.mjs',
  'artifactsVideo.e2e.mjs',
  'guidedReview.e2e.mjs',
  'reviewArtifact.e2e.mjs',
  'openReview.e2e.mjs',
  'reviewVerdict.e2e.mjs',
  // Appended last so every earlier spec keeps its CI shard (the shards take every n-th spec).
  'leadDisplayName.e2e.mjs',
  'artifactsDraft.e2e.mjs',
  'fleetUsageMagpie.e2e.mjs',
  'fleetUsageDraining.e2e.mjs',
  'fleetUsageRoutingPools.e2e.mjs',
  'inboxArtifacts.e2e.mjs',
  'artifactAlerts.e2e.mjs',
  'fleetUsageAgyQuotaRows.e2e.mjs',
  'leadCapacity.e2e.mjs',
  'holdOptions.e2e.mjs',
  'fleetUsageLoginsPrivacy.e2e.mjs',
  'offlineCache.e2e.mjs',
  'rexFleetPairing.e2e.mjs',
  'sessionInsights.e2e.mjs',
  'rexTerminalSubmit.e2e.mjs',
  'voiceComposer.e2e.mjs',
  'paletteHoverPreview.e2e.mjs',
  'transcriptActions.e2e.mjs',
  // Appended last so every earlier spec keeps its CI shard (the shards take every n-th spec).
  'sessionMediaGallery.e2e.mjs',
  'sessionWidgets.e2e.mjs',
  // UX upgrades: send-then-next triage, durable Rex drafts, away banner/degraded-source strip.
  'rexDraft.e2e.mjs',
  'needsNext.e2e.mjs',
  'awayBanner.e2e.mjs',
  'strategyHomes.e2e.mjs',
  // Appended last so every earlier spec keeps its CI shard.
  'workObligations.e2e.mjs',
  'strategyDestination.e2e.mjs',
  // Appended last so every earlier spec keeps its CI shard.
  'workspaces.e2e.mjs',
  // Appended last so every earlier spec keeps its CI shard.
  'strategyRailNarrow.e2e.mjs',
  // Appended last so every earlier spec keeps its CI shard.
  'strategySidebar.e2e.mjs',
  // Appended last so every earlier spec keeps its CI shard.
  'pairedStrategy.e2e.mjs',
  // Appended last so every earlier spec keeps its CI shard.
  'strategyForum.e2e.mjs',
  'outcomeReturn.e2e.mjs',
]
function selectedSpecs(argv) {
  const flag = argv.findIndex((a) => a === '--only' || a.startsWith('--only='))
  if (flag === -1) return shard(SPECS)
  const raw = argv[flag].includes('=')
    ? argv[flag].slice(argv[flag].indexOf('=') + 1)
    : argv[flag + 1] || ''
  const names = raw.split(',').map((s) => s.trim()).filter(Boolean)
  if (!names.length) {
    console.error('--only needs a comma-separated list of spec names')
    process.exit(2)
  }
  const wanted = names.map((name) => (name.endsWith('.e2e.mjs') ? name : `${name}.e2e.mjs`))
  const unknown = wanted.filter((name) => !SPECS.includes(name))
  if (unknown.length) {
    console.error(`unknown spec(s) for --only: ${unknown.join(', ')}`)
    process.exit(2)
  }
  const keep = new Set(wanted)
  return SPECS.filter((spec) => keep.has(spec))
}

for (const spec of selectedSpecs(process.argv.slice(2))) {
  console.log(`\n== ${spec} ==`)
  const run = spawn(process.execPath, [path.join(HERE, spec)], {
    env: { ...process.env, FIXTURE_URL: BASE, ...(SHOTS ? { SHOTS_DIR: SHOTS } : {}) },
    stdio: 'inherit',
  })
  const c = await new Promise((resolve) => run.on('exit', (r) => resolve(r ?? 1)))
  if (c !== 0) code = c
}
server.kill()
process.exit(code)
