/**
 * Unmocked Track B outcome-return gate: real Beads + real dx-beads-strategy +
 * real Amaryl backend + real browser UI (zero mocked API routes).
 *
 *   node web/e2e/outcomeReturn.e2e.mjs
 *     env: SHOTS_DIR                     write review PNGs here
 *          OUTCOME_RETURN_REQUIRE_REAL=1 fail instead of skipping when the real stack is absent
 *          OUTCOME_RETURN_KEEP=1         keep the scratch workspace for inspection
 *
 * CI's web-e2e job has Node/Chromium only (no Python/amaryl/bd/bdx/dx-beads-strategy),
 * so this spec skips cleanly with an explicit message when the real-stack prerequisites
 * are missing. Real hosts set OUTCOME_RETURN_REQUIRE_REAL=1 to make missing prerequisites
 * a failure. Tool discovery uses BD_BIN/BDX_BIN/DX_BEADS_STRATEGY_BIN/DX_AGENT_SKILLS_ROOT/PYTHON
 * or PATH; the scratch Beads repo and Amaryl state live under ROOT/.agent-scratch/outcome-return-*.
 *
 * The Strategy workspace slot, derived project title, collaborator roles/agents/displays/
 * harnesses and reader ids are discovered at runtime from the real
 * dx-beads-strategy provision/voices/collaborator --json commands, so this spec carries
 * no environment-specific names.
 *
 * Falsifying assertions:
 *   1. Lead self-close on an outcome_acceptance-gated Bead is refused, and a lead-authored
 *      ACCEPTED verdict is rejected as an invalid verdict (self-acceptance never clears the gate).
 *   2. Negative acceptance returns to Executing and emits zero founder Inbox items:
 *      v12 verdicts are ACCEPTED|FAILED|UNVERIFIED|DECISION_NEEDED (there is no REJECTED
 *      state), so literal REJECTED is refused as invalid_verdict/verifying, FAILED returns
 *      the lifecycle to executing, close stays refused, and Amaryl's /api/board and
 *      /api/strategy/workspaces carry zero accepted outcomes.
 *   3. ACCEPTED from the execution :agy (with root_revision/served_build/evidence_read/
 *      falsifier_checked/verdict_version bindings) clears the gate, closes the Bead,
 *      writes exactly one STRATEGY_OUTCOME_ACCEPTED record with strategic implications, and
 *      surfaces exactly one High-priority Inbox card (with three independent read states:
 *      founder reviewed, first sorted collaborator review_later, second collaborator unread).
 *   4. Clicking [Open Strategy discussion] restores
 *      #/w/strategy?project=<slot>&topic=...&outcome=... with both collaborator panes and
 *      the accepted outcome focused in the third (companion) pane, carrying the same three
 *      independent read states and populated strategic implications. The whole browser flow
 *      is GET-only: zero POSTs, zero /assess or /state calls, empty session panes, and the
 *      explicit assessment copy "Independent assessment has not been requested."
 *   5. A follow-up reader ack (second sorted collaborator unread -> reviewed) updates the
 *      Inbox card, outcome pane and companion rail while preserving all four
 *      STRATEGY_OUTCOME_ACK records.
 *
 * Review PNGs (one per viewport, captured on the restored Strategy workspace before the
 * follow-up reader ack):
 *   outcome-return-3440x1440.png, outcome-return-1440x900.png, outcome-return-390x844.png
 */
import { chromium } from 'playwright'
import { spawn, spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureBundle } from '../ensure-bundle.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error('FAIL ' + msg)
}
const log = (msg) => console.log('  ok ' + msg)
const check = (name, ok, detail) => {
  if (ok) log(name)
  else fail(name + (detail ? ' — ' + detail : ''))
  return Boolean(ok)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function preparePlaywrightEnv() {
  const pkgPath = path.join(ROOT, 'web/node_modules/playwright-core/browsers.json')
  if (!existsSync(pkgPath)) return
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const wanted = (pkg.browsers || []).filter((b) => ['chromium', 'chromium-headless-shell', 'ffmpeg'].includes(b.name))
  const cacheRoot = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/worker-tools/ms-playwright'
  if (!existsSync(cacheRoot)) return
  const entries = readdirSync(cacheRoot)
  const dirFor = (b) => (b.name === 'chromium-headless-shell' ? 'chromium_headless_shell-' + b.revision : b.name + '-' + b.revision)
  if (wanted.every((b) => existsSync(path.join(cacheRoot, dirFor(b))))) return
  const scratch = path.join(ROOT, '.agent-scratch', 'ms-playwright')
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

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolve(port))
    })
  })

function resolveExecutable(value, fallbackName, extraDirs = []) {
  const candidates = []
  if (value) candidates.push(value)
  if (fallbackName) candidates.push(fallbackName)
  const resolved = []
  for (const cand of candidates) {
    if (!cand) continue
    if (cand.includes('/') || cand.includes('\\')) resolved.push(cand)
    else {
      for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        if (dir) resolved.push(path.join(dir, cand))
      }
    }
  }
  for (const dir of extraDirs) {
    if (dir && fallbackName) resolved.push(path.join(dir, fallbackName))
  }
  for (const cand of resolved) {
    try {
      accessSync(cand, constants.X_OK)
      return path.resolve(cand)
    } catch {
      /* keep looking */
    }
  }
  return ''
}

function pythonImports(py, libDir) {
  const r = spawnSync(
    py,
    [
      '-c',
      'import sys; sys.path.insert(0, sys.argv[1]); import fastapi, uvicorn, amaryl.web.server, delivery_reconcile; print("ok")',
      libDir,
    ],
    { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 30000 },
  )
  const output = ((r.stdout || '') + (r.stderr || '')).trim()
  return {
    ok: r.status === 0 && /\bok\b/.test(r.stdout || ''),
    detail: r.error ? r.error.message : output.split('\n').slice(-2).join(' | '),
  }
}

// --- real-stack prerequisite discovery -------------------------------------

const envRoots = [process.env.DX_AGENT_SKILLS_ROOT, process.env.AGENT_SKILLS_ROOT].filter(Boolean)
const extraSkillDirs = []
for (const root of envRoots) {
  extraSkillDirs.push(path.join(root, 'scripts'), root)
}
for (const envValue of [process.env.BDX_BIN, process.env.DX_BEADS_STRATEGY_BDX, process.env.DX_BEADS_STRATEGY_BIN]) {
  if (envValue && (envValue.includes('/') || envValue.includes('\\'))) extraSkillDirs.push(path.dirname(envValue))
}
const bd = resolveExecutable(process.env.BD_BIN, 'bd')
const bdx = resolveExecutable(process.env.BDX_BIN || process.env.DX_BEADS_STRATEGY_BDX, 'bdx', extraSkillDirs)
const strategyBin = resolveExecutable(process.env.DX_BEADS_STRATEGY_BIN, 'dx-beads-strategy', [
  ...(bdx ? [path.dirname(bdx)] : []),
  ...extraSkillDirs,
])
const git = resolveExecutable('', 'git')

const libCandidates = []
for (const root of envRoots) libCandidates.push(path.join(root, 'scripts', 'lib'), path.join(root, 'lib'))
if (bdx) libCandidates.push(path.join(path.dirname(bdx), 'lib'))
if (strategyBin) libCandidates.push(path.join(path.dirname(strategyBin), 'lib'))
const libDir = libCandidates.find((dir) => existsSync(path.join(dir, 'delivery_reconcile.py'))) || ''

const pythonCandidates = []
if (process.env.PYTHON) {
  const resolved = resolveExecutable(process.env.PYTHON, '')
  if (resolved) pythonCandidates.push(resolved)
  else if (process.env.PYTHON.includes('/')) pythonCandidates.push(process.env.PYTHON)
}
const venvPython = path.join(ROOT, '.venv', 'bin', 'python')
if (existsSync(venvPython)) pythonCandidates.push(venvPython)
const pathPython = resolveExecutable('', 'python3')
if (pathPython) pythonCandidates.push(pathPython)

let python = ''
let pythonReason = ''
if (libDir) {
  for (const cand of pythonCandidates) {
    const result = pythonImports(cand, libDir)
    if (result.ok) {
      python = cand
      break
    }
    pythonReason = result.detail || 'python import check failed'
  }
} else {
  pythonReason = 'outcome helper lib directory not found'
}

const missingPrereqs = []
if (!bd) missingPrereqs.push('bd (BD_BIN or PATH)')
if (!bdx) missingPrereqs.push('bdx (BDX_BIN/DX_BEADS_STRATEGY_BDX or PATH)')
if (!strategyBin) missingPrereqs.push('dx-beads-strategy (DX_BEADS_STRATEGY_BIN or PATH)')
if (!libDir) missingPrereqs.push('helper scripts/lib/delivery_reconcile.py (DX_AGENT_SKILLS_ROOT or sibling of bdx)')
if (!python) missingPrereqs.push('Python with amaryl.web.server + fastapi + uvicorn + delivery_reconcile (' + (pythonReason || 'not found') + ')')
if (!git) missingPrereqs.push('git')

if (missingPrereqs.length > 0) {
  const message = missingPrereqs.join('; ')
  if (process.env.OUTCOME_RETURN_REQUIRE_REAL === '1') {
    console.error('FAIL outcome-return: real-stack prerequisites missing: ' + message)
    process.exit(1)
  }
  console.log(
    'SKIP outcome-return: real-stack prerequisites missing (' +
      message +
      '); set OUTCOME_RETURN_REQUIRE_REAL=1 to require the unmocked stack',
  )
  process.exit(0)
}

preparePlaywrightEnv()
ensureBundle({ python })

// --- scratch workspace + real Beads lifecycle ------------------------------

let scratchBase = ''
let runDir = ''
let stateDir = ''
let baseEnv = process.env
let serverChild = null
let serverExited = null
let serverLog = ''
let baseUrl = ''
let token = ''
let tokenFile = ''
let configPath = ''
let beadId = ''
let specSha = ''
let topicId = ''
let outcomeKey = ''
let provisionResult = null
let slot = ''
let slotTitle = ''
let collaborators = []
let roleA = ''
let roleB = ''
let expectedReadStates = {}
const implicationsText = 'Expand the verified outcome return flow to every Strategy workspace.'
const requestedText = 'outcome accepted'
const deliveredText = 'delivered outcome'
const evidenceText = 'outcome-spec.md'
const falsifierText = 'stale inbox row after acceptance'
const expectedHref = () =>
  '#/w/strategy?' + new URLSearchParams({ project: slot, topic: topicId, outcome: beadId }).toString()

function runCmd(file, args, opts = {}) {
  const cwd = opts.cwd || runDir || ROOT
  const env = opts.env || baseEnv
  const res = spawnSync(file, args, {
    cwd,
    env,
    input: opts.input,
    encoding: 'utf8',
    timeout: opts.timeout || 180000,
    maxBuffer: 64 * 1024 * 1024,
  })
  const stdout = res.stdout || ''
  const stderr = res.stderr || ''
  const output = stdout + stderr
  if (res.error) {
    throw new Error('command error: ' + path.basename(file) + ' ' + args.slice(0, 3).join(' ') + ': ' + res.error.message)
  }
  if (!opts.allowFail && res.status !== 0) {
    throw new Error(
      'command failed (exit ' +
        res.status +
        '): ' +
        path.basename(file) +
        ' ' +
        args.slice(0, 5).join(' ') +
        '\n' +
        output.slice(-5000),
    )
  }
  return { status: res.status, signal: res.signal, stdout, stderr, output }
}

function parseJsonOutput(text, label) {
  const raw = String(text || '').trim()
  if (!raw) throw new Error('empty JSON output from ' + label)
  try {
    return JSON.parse(raw)
  } catch {
    /* fall through to embedded JSON */
  }
  const starts = [raw.indexOf('{'), raw.indexOf('[')].filter((i) => i >= 0)
  if (starts.length) {
    const start = Math.min(...starts)
    const end = Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']'))
    if (end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1))
      } catch {
        /* fall through */
      }
    }
  }
  throw new Error('could not parse JSON from ' + label + ': ' + raw.slice(0, 1200))
}

function runJson(file, args, opts = {}) {
  const res = runCmd(file, args, opts)
  const label = path.basename(file) + ' ' + args.slice(0, 3).join(' ')
  return parseJsonOutput(res.stdout, label)
}

function showBead(id) {
  const parsed = runJson(bdx, ['show', id, '--json'], { cwd: runDir })
  const row = Array.isArray(parsed) ? parsed[0] : parsed
  if (!row || typeof row !== 'object') throw new Error('bdx show returned no row for ' + id)
  return row
}

function beadComments(id) {
  const parsed = runJson(bdx, ['comments', id, '--json'], { cwd: runDir })
  if (Array.isArray(parsed)) return parsed
  if (parsed && Array.isArray(parsed.comments)) return parsed.comments
  return []
}

function addBeadComment(id, text) {
  return runCmd(bdx, ['comments', 'add', id, '-f', '-'], { cwd: runDir, input: text })
}

const PY_LIFECYCLE = `
import json, sys
sys.path.insert(0, sys.argv[1])
import delivery_reconcile as dr
data = json.load(sys.stdin)
row = data["row"]
comments = data["comments"]
out = {
    "lifecycle": dr.outcome_lifecycle_state(row, comments, repo_root=data["repo_root"], bdx=data["bdx"]),
    "gate": dr.outcome_acceptance_gate(row, comments, repo_root=data["repo_root"], bdx=data["bdx"]),
}
print(json.dumps(out))
`

function lifecycleAndGate(id) {
  const row = showBead(id)
  const comments = beadComments(id)
  const res = runCmd(python, ['-c', PY_LIFECYCLE, libDir], {
    cwd: ROOT,
    env: baseEnv,
    input: JSON.stringify({ row, comments, repo_root: runDir, bdx }),
  })
  const parsed = parseJsonOutput(res.stdout, 'delivery_reconcile lifecycle check')
  return { row, comments, lifecycle: parsed.lifecycle, gate: parsed.gate }
}

function sameGate(actual, expected) {
  return JSON.stringify(actual || []) === JSON.stringify(expected)
}

function harnessTarget(harness) {
  if (harness === 'opencode') return { target: 'opencode', aliases: ['opencode'], label: 'OpenCode' }
  if (harness === 'antigravity-agy') return { target: 'agy', aliases: ['agy'], label: 'Antigravity' }
  throw new Error('unsupported collaborator harness: ' + harness)
}

function collaboratorForTarget(target) {
  return collaborators.find((c) => harnessTarget(c.harness).target === target) || null
}

function deriveSlotTitle(value) {
  return String(value || '')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

const readerStatesFor = (readerBState) => ({
  founder: 'reviewed',
  [roleA]: 'review_later',
  [roleB]: readerBState,
})

function sameReadStates(actual, expected = expectedReadStates) {
  const norm = (obj) => Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [String(k).toLowerCase(), v]))
  return JSON.stringify(Object.entries(norm(actual)).sort()) === JSON.stringify(Object.entries(norm(expected)).sort())
}

function readerStateMap(readers) {
  return Object.fromEntries((readers || []).map((r) => [String(r.reader || '').toLowerCase(), r.state]))
}

function sameReaderStates(readers, expected) {
  return (
    JSON.stringify(Object.entries(readerStateMap(readers)).sort()) ===
    JSON.stringify(Object.entries(expected).sort())
  )
}

function includesImplication(value) {
  if (Array.isArray(value)) return value.includes(implicationsText)
  return String(value || '').includes(implicationsText)
}

function markerComments(comments, marker) {
  const re = new RegExp('\\b' + marker + '\\b', 'i')
  return (comments || []).filter((c) => re.test(String(c && c.text ? c.text : '')))
}

async function setupScratch() {
  // The real delivery_reconcile guard resolves a git outcome_spec.ref in the
  // cwd checkout only when its directory basename matches the repo name, so
  // keep the scratch git repo in a child directory named "amaryl".
  scratchBase = path.join(ROOT, '.agent-scratch', 'outcome-return-' + process.pid + '-' + Date.now())
  runDir = path.join(scratchBase, 'amaryl')
  mkdirSync(runDir, { recursive: true })
  stateDir = path.join(runDir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const pathParts = [path.dirname(bdx), path.dirname(bd), path.dirname(strategyBin), process.env.PATH || '']
  // Strip ambient Beads/Amaryl configuration before any scratch command so bd init
  // and bd create can never escape into a shared or live store.
  const sanitizedEnv = { ...process.env }
  for (const key of [
    'BEADS_DIR',
    'BD_ACTOR',
    'BDX_BOARD_TOKEN',
    'AMARYL_BEADS_DIR',
    'AMARYL_BD_BIN',
    'AMARYL_CONFIG',
    'AMARYL_STATE_DIR',
    'AMARYL_STRATEGY_HELPER_CMD',
  ]) {
    delete sanitizedEnv[key]
  }
  const scratchBeadsDir = path.join(runDir, '.beads')
  baseEnv = {
    ...sanitizedEnv,
    PATH: pathParts.filter(Boolean).join(path.delimiter),
    BD_BIN: bd,
    BDX_BIN: bdx,
    DX_BEADS_STRATEGY_BDX: bdx,
    DX_BEADS_STRATEGY_BIN: strategyBin,
    BEADS_DIR: scratchBeadsDir,
    BDX_BEADS_DIR: scratchBeadsDir,
    BEADS_DOLT_SERVER_HOST: '',
    BEADS_DOLT_SERVER_PORT: '',
    BEADS_ACTOR: 'e2e-actor',
    BD_NON_INTERACTIVE: '1',
  }

  runCmd(git, ['init', '-q', '.'], { cwd: runDir })
  runCmd(bd, ['init', '--prefix', 'bd'], { cwd: runDir })
  writeFileSync(
    path.join(runDir, evidenceText),
    [
      '# Outcome spec for the outcome-return e2e suite',
      '',
      'Outcome: a negative acceptance returns the Bead to Executing with zero founder',
      'Inbox items; an execution :agy ACCEPTED verdict records one outcome and surfaces',
      'one High-priority Inbox card that opens the original Strategy workspace.',
      '',
      'Falsifier: ' + falsifierText + '.',
      '',
    ].join('\n'),
  )
  runCmd(git, ['add', evidenceText], { cwd: runDir })
  runCmd(git, ['-c', 'user.email=e2e@example.com', '-c', 'user.name=e2e', 'commit', '-q', '-m', 'spec'], {
    cwd: runDir,
  })
  specSha = runCmd(git, ['rev-parse', 'HEAD'], { cwd: runDir }).stdout.trim()
  if (!/^[0-9a-f]{40}$/.test(specSha)) throw new Error('unexpected spec commit SHA: ' + specSha)

  const metadata = {
    outcome_acceptance: { mode: 'atdd', owner: 'amaryl:agy', level: 'outcome' },
    outcome_spec: {
      kind: 'atdd',
      ref: 'example/amaryl@' + specSha + ':' + evidenceText,
      supporting_refs: [],
      falsifier: falsifierText,
    },
  }
  const created = runJson(
    bd,
    ['create', '--title', 'Gated work', '--type', 'task', '--metadata', JSON.stringify(metadata), '--json'],
    { cwd: runDir },
  )
  beadId = String(created.id || (Array.isArray(created) ? created[0]?.id : '') || '').trim()
  if (!beadId) throw new Error('bd create returned no Bead id: ' + JSON.stringify(created).slice(0, 500))
  log('scratch: real Beads repo with gated Bead ' + beadId + ' (spec commit ' + specSha.slice(0, 12) + ')')
}

function discoverStrategyContext() {
  provisionResult = runJson(strategyBin, ['provision', '--json'], { cwd: runDir })
  const homes = provisionResult && typeof provisionResult.homes === 'object' ? provisionResult.homes : {}
  const slots = Object.keys(homes).sort()
  if (!slots.length) throw new Error('dx-beads-strategy provision returned no Strategy homes')
  slot = slots[0]
  slotTitle = deriveSlotTitle(slot)

  const voices = runJson(strategyBin, ['voices', '--json'], { cwd: runDir })
  const slotRoles = (Array.isArray(voices && voices.roles) ? voices.roles : [])
    .filter((entry) => entry && entry.slot === slot)
    .sort((a, b) => String(a.role || '').localeCompare(String(b.role || '')))
  if (slotRoles.length !== 2) {
    throw new Error('expected 2 Strategy roles for slot ' + slot + ', got ' + slotRoles.length)
  }

  collaborators = slotRoles.map((entry) => {
    const role = String(entry.role || '').trim()
    if (!role) throw new Error('Strategy role entry has no role id: ' + JSON.stringify(entry))
    const detail = runJson(strategyBin, ['collaborator', role, '--json'], { cwd: runDir })
    const collaborator = {
      role: String(detail.role || '').trim(),
      agent: String(detail.agent || '').trim(),
      display: String(detail.display || '').trim(),
      harness: String(detail.harness || '').trim(),
      slot: String(detail.slot || '').trim(),
    }
    if (
      collaborator.role !== role ||
      !collaborator.agent ||
      !collaborator.display ||
      collaborator.slot !== slot
    ) {
      throw new Error('collaborator detail mismatch for ' + role + ': ' + JSON.stringify(detail).slice(0, 600))
    }
    harnessTarget(collaborator.harness)
    return collaborator
  })
  collaborators.sort((a, b) => a.role.localeCompare(b.role))
  roleA = collaborators[0].role
  roleB = collaborators[1].role
  expectedReadStates = readerStatesFor('unread')
  log(
    'discovered Strategy slot ' +
      slot +
      ' (' +
      slotTitle +
      ') with collaborators ' +
      collaborators.map((c) => c.role + '/' + c.agent + '/' + c.harness).join(', '),
  )
}

function buildConfig() {
  const toml = (value) => JSON.stringify(String(value))
  const lines = [
    '[board]',
    'title = "Outcome Return E2E"',
    '',
    '[beads]',
    'bd_bin = ' + toml(bd),
    'beads_dir = ' + toml(path.join(runDir, '.beads')),
    '',
    '[rex]',
    'state_dir = ' + toml(stateDir),
    '',
    '[web]',
    'local_only = true',
    'local_token_file = ' + toml(path.join(stateDir, 'local-token')),
    '',
    '[workspaces.' + slot + ']',
    'title = ' + toml(slotTitle),
    'kind = "strategy"',
    'order = 0',
    '',
    '[[workspaces.' + slot + '.panels]]',
    'id = "strategy-overview"',
    'kind = "strategy-overview"',
    'title = "Overview"',
    'order = 0',
    '',
  ]
  for (const collaborator of collaborators) {
    const harness = harnessTarget(collaborator.harness)
    lines.push(
      '[participants.' + collaborator.agent + ']',
      'kind = "strategy"',
      'display = ' + toml(collaborator.display),
      'role = "analyst"',
      'target = ' + toml(harness.target),
      'aliases = [' + harness.aliases.map(toml).join(', ') + ']',
      '',
    )
  }
  return lines.join('\n')
}

async function startServer() {
  const port = await freePort()
  baseUrl = 'http://127.0.0.1:' + port
  tokenFile = path.join(stateDir, 'local-token')
  configPath = path.join(runDir, 'config.toml')
  writeFileSync(configPath, buildConfig())
  const serverEnv = {
    ...baseEnv,
    BEADS_DIR: path.join(runDir, '.beads'),
    BDX_BEADS_DIR: path.join(runDir, '.beads'),
    AMARYL_BD_BIN: bd,
    AMARYL_BEADS_DIR: path.join(runDir, '.beads'),
    AMARYL_STATE_DIR: stateDir,
    AMARYL_WEB_LOCAL_ONLY: '1',
    AMARYL_WEB_LOCAL_TOKEN_FILE: tokenFile,
    AMARYL_CONFIG: configPath,
  }
  serverChild = spawn(
    python,
    ['-m', 'amaryl.cli', 'web', '--local-only', '--port', String(port), '--config', configPath],
    { cwd: ROOT, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  serverChild.stdout.on('data', (chunk) => {
    serverLog += chunk.toString()
    if (serverLog.length > 50000) serverLog = serverLog.slice(-50000)
  })
  serverChild.stderr.on('data', (chunk) => {
    serverLog += chunk.toString()
    if (serverLog.length > 50000) serverLog = serverLog.slice(-50000)
  })
  serverChild.on('exit', (code, signal) => {
    serverExited = { code, signal }
  })

  const deadline = Date.now() + 90000
  let last = ''
  while (Date.now() < deadline) {
    if (serverExited) {
      throw new Error(
        'Amaryl server exited before ready: ' + JSON.stringify(serverExited) + '\n' + serverLog.slice(-4000),
      )
    }
    let candidate = ''
    try {
      candidate = readFileSync(tokenFile, 'utf8').trim()
    } catch {
      /* token not written yet */
    }
    if (candidate) {
      try {
        const res = await fetch(baseUrl + '/api/health', {
          headers: { Authorization: 'Bearer ' + candidate },
          signal: AbortSignal.timeout(5000),
        })
        if (res.ok) {
          const body = await res.json().catch(() => null)
          if (body && body.ok !== false) {
            token = candidate
            log('real Amaryl server ready on ' + baseUrl + ' (local-only bearer bootstrap)')
            return
          }
          last = 'health ok=false: ' + JSON.stringify(body).slice(0, 300)
        } else {
          last = 'health HTTP ' + res.status
        }
      } catch (err) {
        last = err && err.message ? err.message : String(err)
      }
    } else {
      last = 'local token file not written yet'
    }
    await sleep(200)
  }
  throw new Error('Amaryl server did not become ready: ' + last + '\n' + serverLog.slice(-4000))
}

async function stopServer() {
  if (!serverChild) return
  const child = serverChild
  serverChild = null
  if (child.exitCode !== null) return
  try {
    child.kill('SIGTERM')
  } catch {
    /* ignore */
  }
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5000)])
  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(2000)])
  }
}

async function api(pathname, opts = {}) {
  const method = opts.method || 'GET'
  const headers = { Authorization: 'Bearer ' + token }
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(baseUrl + pathname, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(180000),
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* keep text */
  }
  return { status: res.status, ok: res.ok, json, text }
}

async function refresh() {
  const res = await api('/api/refresh', { method: 'POST' })
  if (!res.ok || !res.json || res.json.ok !== true) {
    throw new Error('POST /api/refresh failed: HTTP ' + res.status + ' ' + res.text.slice(0, 600))
  }
  return res.json
}

async function assertZeroAcceptedOutcomes(tag) {
  const board = await api('/api/board')
  const workspaces = await api('/api/strategy/workspaces')
  const boardRows = board.json && Array.isArray(board.json.high_priority_outcomes) ? board.json.high_priority_outcomes : []
  const workspaceRows =
    workspaces.json && Array.isArray(workspaces.json.accepted_outcomes) ? workspaces.json.accepted_outcomes : []
  check(
    tag + ': /api/board carries zero founder Inbox outcome rows',
    board.ok && boardRows.length === 0,
    JSON.stringify({ status: board.status, rows: boardRows.map((r) => r.bead || r.outcome_key) }),
  )
  check(
    tag + ': /api/strategy/workspaces carries zero accepted outcomes',
    workspaces.ok && workspaceRows.length === 0,
    JSON.stringify({ status: workspaces.status, rows: workspaceRows.map((r) => r.bead || r.outcome_key) }),
  )
}

async function runLifecycleAssertions() {
  const initial = lifecycleAndGate(beadId)
  check(
    '1: gated Bead starts codified with only missing_verdict blocking close',
    initial.lifecycle === 'codified' &&
      initial.row.status === 'open' &&
      sameGate(initial.gate, ['outcome_acceptance:missing_verdict']),
    JSON.stringify({ lifecycle: initial.lifecycle, status: initial.row.status, gate: initial.gate }),
  )

  const closeBefore = runCmd(bdx, ['close', beadId, '--reason', 'done'], { cwd: runDir, allowFail: true })
  check(
    '1a: lead close before acceptance is refused with missing_verdict',
    closeBefore.status !== 0 &&
      closeBefore.output.includes('reason=unaccepted-outcome') &&
      closeBefore.output.includes('outcome_acceptance:missing_verdict'),
    JSON.stringify({ status: closeBefore.status, output: closeBefore.output.slice(0, 800) }),
  )
  const updateBefore = runCmd(bdx, ['update', beadId, '--status', 'closed'], { cwd: runDir, allowFail: true })
  const afterUpdate = showBead(beadId)
  check(
    '1a: lead update --status closed is refused and the Bead stays open',
    updateBefore.status !== 0 && afterUpdate.status === 'open',
    JSON.stringify({ status: updateBefore.status, bead: afterUpdate.status, output: updateBefore.output.slice(0, 800) }),
  )

  const revBeforeSelf = String(showBead(beadId).revision ?? '').trim()
  if (!revBeforeSelf) throw new Error('Bead row has no revision before self-acceptance')
  addBeadComment(
    beadId,
    [
      'OUTCOME_ACCEPTANCE bead=' +
        beadId +
        ' verdict=ACCEPTED mode=atdd acceptor=lead-example root_revision=' +
        revBeforeSelf +
        ' served_build=' +
        specSha +
        ' evidence_read=' +
        evidenceText +
        ' falsifier_checked="' +
        falsifierText +
        '" verdict_version=1',
      'findings: lead self-acceptance must be refused',
      '',
    ].join('\n'),
  )
  await sleep(1100)
  const selfAccepted = lifecycleAndGate(beadId)
  check(
    '1b: lead-authored ACCEPTED verdict is invalid_verdict (self-acceptance rejected)',
    selfAccepted.lifecycle === 'verifying' &&
      sameGate(selfAccepted.gate, ['outcome_acceptance:invalid_verdict']) &&
      selfAccepted.row.status === 'open',
    JSON.stringify({ lifecycle: selfAccepted.lifecycle, gate: selfAccepted.gate, status: selfAccepted.row.status }),
  )
  const closeSelf = runCmd(bdx, ['close', beadId, '--reason', 'done'], { cwd: runDir, allowFail: true })
  check(
    '1b: lead self-close with a self-authored verdict is still refused',
    closeSelf.status !== 0 && closeSelf.output.includes('outcome_acceptance:invalid_verdict'),
    JSON.stringify({ status: closeSelf.status, output: closeSelf.output.slice(0, 800) }),
  )

  addBeadComment(
    beadId,
    [
      'OUTCOME_ACCEPTANCE bead=' +
        beadId +
        ' verdict=REJECTED mode=atdd acceptor=amaryl:agy',
      'findings: literal REJECTED is not a v12 contract verdict',
      '',
    ].join('\n'),
  )
  await sleep(1100)
  const rejected = lifecycleAndGate(beadId)
  check(
    '2a: literal REJECTED is refused as invalid_verdict (no silent REJECTED state)',
    rejected.lifecycle === 'verifying' &&
      sameGate(rejected.gate, ['outcome_acceptance:invalid_verdict']) &&
      rejected.row.status === 'open',
    JSON.stringify({ lifecycle: rejected.lifecycle, gate: rejected.gate, status: rejected.row.status }),
  )
  const closeRejected = runCmd(bdx, ['close', beadId, '--reason', 'done'], { cwd: runDir, allowFail: true })
  check(
    '2a: close stays refused after literal REJECTED',
    closeRejected.status !== 0 && closeRejected.output.includes('outcome_acceptance:invalid_verdict'),
    JSON.stringify({ status: closeRejected.status, output: closeRejected.output.slice(0, 800) }),
  )

  addBeadComment(
    beadId,
    [
      'OUTCOME_ACCEPTANCE bead=' +
        beadId +
        ' verdict=FAILED mode=atdd acceptor=amaryl:agy',
      'findings: negative acceptance returns to executing',
      '',
    ].join('\n'),
  )
  await sleep(1100)
  const failed = lifecycleAndGate(beadId)
  check(
    '2b: FAILED negative acceptance returns the lifecycle to executing',
    failed.lifecycle === 'executing' &&
      sameGate(failed.gate, ['outcome_acceptance:failed']) &&
      failed.row.status === 'open',
    JSON.stringify({ lifecycle: failed.lifecycle, gate: failed.gate, status: failed.row.status }),
  )
  const closeFailed = runCmd(bdx, ['close', beadId, '--reason', 'done'], { cwd: runDir, allowFail: true })
  check(
    '2b: close stays refused after FAILED negative acceptance',
    closeFailed.status !== 0 && closeFailed.output.includes('outcome_acceptance:failed'),
    JSON.stringify({ status: closeFailed.status, output: closeFailed.output.slice(0, 800) }),
  )

  await refresh()
  await assertZeroAcceptedOutcomes('2: negative acceptance')

  const revBeforeAccepted = String(showBead(beadId).revision ?? '').trim()
  if (!revBeforeAccepted) throw new Error('Bead row has no revision before acceptance')
  addBeadComment(
    beadId,
    [
      'OUTCOME_ACCEPTANCE bead=' +
        beadId +
        ' verdict=ACCEPTED mode=atdd acceptor=amaryl:agy root_revision=' +
        revBeforeAccepted +
        ' served_build=' +
        specSha +
        ' evidence_read=' +
        evidenceText +
        ' falsifier_checked="' +
        falsifierText +
        '" verdict_version=1',
      'findings: accepted by execution agy',
      '',
    ].join('\n'),
  )
  await sleep(1100)
  const accepted = lifecycleAndGate(beadId)
  check(
    '3: execution :agy ACCEPTED clears the gate (lifecycle accepted, gate [])',
    accepted.lifecycle === 'accepted' && sameGate(accepted.gate, []),
    JSON.stringify({ lifecycle: accepted.lifecycle, gate: accepted.gate, status: accepted.row.status }),
  )
  const closeAccepted = runCmd(bdx, ['close', beadId, '--reason', 'done'], { cwd: runDir, allowFail: true })
  const closed = lifecycleAndGate(beadId)
  // Closing advances the Bead revision, so the verdict bound to the pre-close
  // revision can read as stale_revision afterwards; Amaryl projects the closed
  // Bead as lifecycle_state "closed" from bead_status. Accept either revision
  // behavior as long as the close is clean and no other gate reason appears.
  const closedLifecycleOk =
    closed.lifecycle === 'accepted' ||
    (closed.lifecycle === 'verifying' && sameGate(closed.gate, ['outcome_acceptance:stale_revision']))
  check(
    '3: accepted Bead closes cleanly and is projected closed',
    closeAccepted.status === 0 && closed.row.status === 'closed' && closedLifecycleOk,
    JSON.stringify({
      closeStatus: closeAccepted.status,
      bead: closed.row.status,
      lifecycle: closed.lifecycle,
      gate: closed.gate,
      output: closeAccepted.output.slice(0, 400),
    }),
  )
}

async function runStrategyProducerAssertions() {
  check(
    '4: dx-beads-strategy provision succeeds',
    provisionResult && provisionResult.status === 'ok' && Boolean(slot),
    JSON.stringify(provisionResult).slice(0, 600),
  )
  check(
    '4: runtime discovery finds two collaborators for the selected Strategy slot',
    collaborators.length === 2 &&
      collaborators.every(
        (c) => c.slot === slot && c.role && c.agent && c.display && ['opencode', 'antigravity-agy'].includes(c.harness),
      ),
    JSON.stringify({ slot, title: slotTitle, collaborators }),
  )

  const topic = runJson(
    strategyBin,
    ['topic', 'Outcome return e2e', '--alias', 'outcome-return-e2e', '--domain', slot, '--home', slot, '--json'],
    { cwd: runDir },
  )
  topicId = String(topic.id || topic.topic || topic.topic_id || '').trim()
  check(
    '4: topic created in the discovered Strategy home',
    topic.status === 'created' && Boolean(topicId),
    JSON.stringify({ slot, topic }).slice(0, 800),
  )

  const record = runJson(
    strategyBin,
    [
      'record-outcome',
      'outcome-return-e2e',
      '--bead',
      beadId,
      '--mode',
      'atdd',
      '--acceptor',
      'amaryl:agy',
      '--build',
      specSha,
      '--requested',
      requestedText,
      '--delivered',
      deliveredText,
      '--evidence',
      evidenceText,
      '--implications',
      implicationsText,
      '--json',
    ],
    { cwd: runDir },
  )
  outcomeKey = String(record.outcome_key || record.key || '').trim()
  check(
    '4: record-outcome returns one recorded, zero-inference outcome',
    record.status === 'recorded' &&
      Boolean(outcomeKey) &&
      record.bead === beadId &&
      record.mode === 'atdd' &&
      record.acceptor === 'amaryl:agy' &&
      record.build === specSha &&
      record.requested === requestedText &&
      record.delivered === deliveredText &&
      includesImplication(record.implications) &&
      record.inference === 'none' &&
      record.zero_inference === true &&
      record.auto_assess === false,
    JSON.stringify(record).slice(0, 1000),
  )

  const commentsAfterRecord = beadComments(topicId)
  const acceptedMarkers = markerComments(commentsAfterRecord, 'STRATEGY_OUTCOME_ACCEPTED')
  const acceptedText = acceptedMarkers.map((c) => String(c.text || '')).join('\n')
  check(
    '4: exactly one STRATEGY_OUTCOME_ACCEPTED record with the real bindings',
    acceptedMarkers.length === 1 &&
      acceptedText.includes('OUTCOME_KEY: ' + outcomeKey) &&
      acceptedText.includes('BEAD: ' + beadId) &&
      acceptedText.includes('MODE: atdd') &&
      acceptedText.includes('ACCEPTOR: amaryl:agy') &&
      acceptedText.includes('BUILD: ' + specSha) &&
      acceptedText.includes('IMPLICATIONS: ' + implicationsText),
    JSON.stringify({ count: acceptedMarkers.length, text: acceptedText.slice(0, 900) }),
  )

  const acks = [
    ['founder', 'reviewed'],
    [roleA, 'review_later'],
    [roleB, 'unread'],
  ]
  for (const [reader, state] of acks) {
    const ack = runJson(
      strategyBin,
      [
        'outcome-ack',
        'outcome-return-e2e',
        '--outcome-key',
        outcomeKey,
        '--reader',
        reader,
        '--state',
        state,
        '--json',
      ],
      { cwd: runDir },
    )
    check(
      '4: outcome-ack ' + reader + '=' + state + ' is zero-inference and work_state unchanged',
      ack.status === 'acked' &&
        ack.inference === 'none' &&
        ack.zero_inference === true &&
        ack.work_state === 'unchanged',
      JSON.stringify(ack).slice(0, 700),
    )
  }
  const commentsAfterAcks = beadComments(topicId)
  const ackMarkers = markerComments(commentsAfterAcks, 'STRATEGY_OUTCOME_ACK')
  check(
    '4: three independent reader ACK records exist (founder plus both collaborators)',
    ackMarkers.length === 3,
    JSON.stringify(ackMarkers.map((c) => String(c.text || '').split('\n').filter((l) => l.startsWith('READER:') || l.startsWith('STATE:')))),
  )

  await refresh()
  let board = null
  let workspaces = null
  let boardRow = null
  let workspaceRow = null
  for (let attempt = 0; attempt < 40; attempt += 1) {
    board = await api('/api/board')
    workspaces = await api('/api/strategy/workspaces')
    const boardRows = board.json && Array.isArray(board.json.high_priority_outcomes) ? board.json.high_priority_outcomes : []
    const workspaceRows =
      workspaces.json && Array.isArray(workspaces.json.accepted_outcomes) ? workspaces.json.accepted_outcomes : []
    boardRow = boardRows.find((row) => row.bead === beadId) || null
    workspaceRow = workspaceRows.find((row) => row.bead === beadId) || null
    if (boardRows.length === 1 && workspaceRows.length === 1 && boardRow && workspaceRow) break
    await sleep(250)
  }
  const boardRows = board.json && Array.isArray(board.json.high_priority_outcomes) ? board.json.high_priority_outcomes : []
  const workspaceRows =
    workspaces.json && Array.isArray(workspaces.json.accepted_outcomes) ? workspaces.json.accepted_outcomes : []
  check(
    '3: /api/board surfaces exactly one High-priority outcome row',
    board.ok && boardRows.length === 1 && Boolean(boardRow),
    JSON.stringify({ status: board.status, count: boardRows.length, beads: boardRows.map((r) => r.bead) }),
  )
  if (boardRow) {
    const evidence = Array.isArray(boardRow.evidence) ? boardRow.evidence : []
    check(
      '3: board outcome row carries the accepted bindings and High tier',
      boardRow.outcome_key === outcomeKey &&
        boardRow.key === outcomeKey &&
        boardRow.bead === beadId &&
        boardRow.mode === 'atdd' &&
        boardRow.acceptor === 'amaryl:agy' &&
        boardRow.build === specSha &&
        boardRow.requested === requestedText &&
        boardRow.delivered === deliveredText &&
        evidence.includes(evidenceText) &&
        boardRow.auto_assess === false &&
        includesImplication(boardRow.implications) &&
        boardRow.project === slot &&
        boardRow.topic === topicId &&
        boardRow.lifecycle_state === 'closed' &&
        boardRow.bead_status === 'closed' &&
        boardRow.bead_missing === false &&
        boardRow.priority === 'high' &&
        boardRow.tier === 'high' &&
        boardRow.red_zone === false &&
        String(boardRow.title || '').includes('Accepted outcome: atdd') &&
        String(boardRow.title || '').includes(beadId),
      JSON.stringify(boardRow).slice(0, 1400),
    )
    check(
      '3: board row has three independent read states (founder reviewed, first collaborator review_later, second collaborator unread)',
      sameReadStates(boardRow.read_states),
      JSON.stringify(boardRow.read_states),
    )
  }
  check(
    '3: /api/strategy/workspaces carries the same one accepted outcome',
    workspaces.ok && workspaces.json && workspaces.json.ok === true && workspaceRows.length === 1 && Boolean(workspaceRow),
    JSON.stringify({ status: workspaces.status, ok: workspaces.json?.ok, count: workspaceRows.length }),
  )
  if (workspaces.json) {
    const projects = Array.isArray(workspaces.json.projects) ? workspaces.json.projects : []
    const clients = Array.isArray(workspaces.json.clients) ? workspaces.json.clients : []
    const project = projects.find((p) => p.id === slot)
    const opencodeCollab = collaboratorForTarget('opencode')
    const agyCollab = collaboratorForTarget('agy')
    const opencode = clients.find((c) => c.id === 'opencode')
    const agy = clients.find((c) => c.id === 'agy')
    check(
      '3: strategy workspace restores the discovered project with both collaborator clients',
      workspaces.json.selected_project === slot &&
        Boolean(project) &&
        project.label === slotTitle &&
        project.selected === true &&
        Boolean(opencodeCollab) &&
        Boolean(agyCollab) &&
        Boolean(opencode) &&
        opencode.label === 'OpenCode' &&
        opencode.display === opencodeCollab.display &&
        opencode.participant === opencodeCollab.agent &&
        opencode.capability === 'paired' &&
        Boolean(agy) &&
        agy.label === 'Antigravity' &&
        agy.display === agyCollab.display &&
        agy.participant === agyCollab.agent &&
        agy.capability === 'paired',
      JSON.stringify({ selected: workspaces.json.selected_project, project, clients, collaborators }),
    )
  }
  if (workspaceRow) {
    const evidence = Array.isArray(workspaceRow.evidence) ? workspaceRow.evidence : []
    check(
      '3: workspace outcome row matches the board outcome and independent read states',
      workspaceRow.outcome_key === outcomeKey &&
        workspaceRow.bead === beadId &&
        workspaceRow.mode === 'atdd' &&
        workspaceRow.acceptor === 'amaryl:agy' &&
        workspaceRow.build === specSha &&
        workspaceRow.requested === requestedText &&
        workspaceRow.delivered === deliveredText &&
        evidence.includes(evidenceText) &&
        workspaceRow.auto_assess === false &&
        includesImplication(workspaceRow.implications) &&
        workspaceRow.project === slot &&
        workspaceRow.topic === topicId &&
        workspaceRow.lifecycle_state === 'closed' &&
        workspaceRow.bead_status === 'closed' &&
        workspaceRow.priority === 'high' &&
        sameReadStates(workspaceRow.read_states),
      JSON.stringify(workspaceRow).slice(0, 1400),
    )
  }
}

// --- browser: Inbox -> restored Strategy workspace --------------------------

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
  await page.waitForTimeout(150)
}

async function paneVisibility(page) {
  return page.evaluate(() => {
    const vis = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return false
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
    }
    const headerText = (sel) => {
      const el = document.querySelector(sel + ' header h2')
      return el ? (el.textContent || '').trim() : ''
    }
    return {
      opencode: vis('[data-testid="strategy-opencode-pane"]'),
      agy: vis('[data-testid="strategy-agy-pane"]'),
      opencodeEmpty: vis('[data-testid="strategy-opencode-empty"]'),
      agyEmpty: vis('[data-testid="strategy-agy-empty"]'),
      opencodeHeader: headerText('[data-testid="strategy-opencode-pane"]'),
      agyHeader: headerText('[data-testid="strategy-agy-pane"]'),
      switcher: vis('[data-testid="strategy-pane-switcher"]'),
      shared: vis('[data-testid="strategy-shared-pane"]'),
    }
  })
}

async function runViewport(browser, vp) {
  const tag = 'viewport ' + vp.width + 'x' + vp.height
  const opencodeCollab = collaboratorForTarget('opencode')
  const agyCollab = collaboratorForTarget('agy')
  const opencodeHarness = harnessTarget(opencodeCollab.harness)
  const agyHarness = harnessTarget(agyCollab.harness)
  const ctx = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: 1,
  })
  try {
    const page = await ctx.newPage()
    const errors = []
    const requests = []
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push('console: ' + m.text())
    })
    page.on('request', (req) => {
      try {
        const url = new URL(req.url())
        if (url.origin === baseUrl) {
          requests.push({ method: req.method().toUpperCase(), path: url.pathname + url.search })
        }
      } catch {
        /* ignore malformed URL */
      }
    })

    const bootstrap = await page.goto(baseUrl + '/?token=' + encodeURIComponent(token), {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    })
    check(
      tag + ': local token bootstrap lands in the app without leaving the token in the URL',
      Boolean(bootstrap) && bootstrap.status() === 200 && !page.url().includes('token='),
      JSON.stringify({ status: bootstrap ? bootstrap.status() : null, url: page.url().split('?')[0] }),
    )

    const highSection = page.locator('main [data-testid="inbox-outcomes-high"]')
    await highSection.waitFor({ state: 'visible', timeout: 60000 })
    const rows = highSection.locator('[data-testid="inbox-outcome-row"]')
    await rows.first().waitFor({ state: 'visible', timeout: 60000 })
    const rowCount = await rows.count()
    check(tag + ': exactly one High-priority Inbox card for the accepted outcome', rowCount === 1, 'rows=' + rowCount)
    const rowFacts = await rows.first().evaluate((el) => ({
      key: el.getAttribute('data-key'),
      outcomeKey: el.getAttribute('data-outcome-key'),
      bead: el.getAttribute('data-bead'),
      priority: el.getAttribute('data-priority'),
      tier: el.getAttribute('data-tier'),
      text: el.innerText,
      unread: Array.from(el.querySelectorAll('[data-testid="inbox-outcome-reader-badge"]')).map((badge) => ({
        reader: badge.getAttribute('data-reader'),
        title: badge.getAttribute('title') || '',
        text: (badge.textContent || '').trim(),
      })),
    }))
    check(
      tag + ': Inbox card carries the accepted outcome key, bead and High tier',
      rowFacts.key === 'outcome:' + outcomeKey &&
        rowFacts.outcomeKey === outcomeKey &&
        rowFacts.bead === beadId &&
        rowFacts.priority === 'high' &&
        rowFacts.tier === 'high',
      JSON.stringify(rowFacts),
    )
    check(
      tag + ': Inbox card title names the accepted ATDD outcome and bead',
      rowFacts.text.includes('Accepted outcome: atdd') && rowFacts.text.includes(beadId) && rowFacts.text.includes('High'),
      rowFacts.text,
    )
    check(
      tag + ': Inbox card shows only the unread collaborator (founder and other collaborator states stay independent)',
      rowFacts.unread.length === 1 &&
        rowFacts.unread[0].reader === roleB &&
        rowFacts.unread[0].title.includes(roleB + ' has not read this outcome'),
      JSON.stringify({ roleB, unread: rowFacts.unread }),
    )

    await rows.first().locator('button').first().click()
    const pane = page.locator('main [data-testid="outcome-pane"]')
    await pane.waitFor({ state: 'visible', timeout: 30000 })
    await settle(page)
    const paneFacts = await pane.evaluate((el) => {
      const q = (sel) => el.querySelector(sel)
      const txt = (sel) => (q(sel)?.textContent || '').trim()
      return {
        key: el.getAttribute('data-key'),
        outcomeKey: el.getAttribute('data-outcome-key'),
        priority: el.getAttribute('data-priority'),
        tier: txt('[data-testid="outcome-tier-badge"]'),
        mode: txt('[data-testid="outcome-mode"]'),
        bead: txt('[data-testid="outcome-bead"]'),
        founderState: q('[data-testid="outcome-founder-state"]')?.getAttribute('data-state') || '',
        founderText: txt('[data-testid="outcome-founder-state"]'),
        readers: Array.from(el.querySelectorAll('[data-testid="outcome-reader-badge"]')).map((badge) => ({
          reader: badge.getAttribute('data-reader'),
          state: badge.getAttribute('data-state'),
          text: (badge.textContent || '').trim(),
        })),
        acceptor: txt('[data-testid="outcome-acceptor"]'),
        build: txt('[data-testid="outcome-build"]'),
        lifecycle: txt('[data-testid="outcome-lifecycle"]'),
        requested: (q('[data-testid="outcome-requested"] p')?.textContent || '').trim(),
        delivered: (q('[data-testid="outcome-delivered"] p')?.textContent || '').trim(),
        implications: (q('[data-testid="outcome-implications"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
        openHref: q('[data-testid="outcome-open-strategy"]')?.getAttribute('href') || '',
        notice: txt('[data-testid="outcome-notice"]'),
        error: txt('[data-testid="outcome-error"]'),
        hasAssessButton: Boolean(q('[data-testid="outcome-ask-assessment"]')),
      }
    })
    check(
      tag + ': Inbox reading pane shows the High-priority accepted outcome card',
      paneFacts.key === 'outcome:' + outcomeKey &&
        paneFacts.outcomeKey === outcomeKey &&
        paneFacts.priority === 'high' &&
        paneFacts.tier === 'High priority' &&
        paneFacts.bead === beadId &&
        paneFacts.mode.toLowerCase() === 'atdd',
      JSON.stringify(paneFacts),
    )
    check(
      tag + ': Inbox pane shows the accepted bindings (acceptor, build, closed lifecycle)',
      paneFacts.acceptor === 'amaryl:agy' &&
        paneFacts.build === specSha &&
        paneFacts.lifecycle === 'closed' &&
        paneFacts.requested === requestedText &&
        paneFacts.delivered === deliveredText,
      JSON.stringify({
        acceptor: paneFacts.acceptor,
        build: paneFacts.build,
        lifecycle: paneFacts.lifecycle,
        requested: paneFacts.requested,
        delivered: paneFacts.delivered,
      }),
    )
    check(
      tag + ': Inbox pane shows three independent read states (founder and both collaborators)',
      paneFacts.founderState === 'reviewed' &&
        paneFacts.founderText === 'Founder · reviewed' &&
        paneFacts.readers.length === 2 &&
        sameReaderStates(paneFacts.readers, { [roleA]: 'review_later', [roleB]: 'unread' }),
      JSON.stringify({ founder: paneFacts.founderState, founderText: paneFacts.founderText, readers: paneFacts.readers }),
    )
    check(
      tag + ': Inbox pane shows the recorded strategic implications',
      includesImplication(paneFacts.implications) &&
        !paneFacts.implications.includes('No strategic implications recorded.'),
      paneFacts.implications,
    )
    check(
      tag + ': [Open Strategy discussion] points at the original project/topic/outcome deep link',
      paneFacts.openHref === expectedHref(),
      JSON.stringify({ href: paneFacts.openHref, expected: expectedHref() }),
    )
    check(
      tag + ': Inbox pane makes assessment explicit-only (no notice/error, no silent inference)',
      paneFacts.hasAssessButton && paneFacts.notice === '' && paneFacts.error === '',
      JSON.stringify({ hasAssessButton: paneFacts.hasAssessButton, notice: paneFacts.notice, error: paneFacts.error }),
    )

    await pane.locator('[data-testid="outcome-open-strategy"]').click()
    await page.locator('[data-testid="strategy-view"]').waitFor({ state: 'visible', timeout: 60000 })
    if (vp.width < 1024) {
      await page.locator('[data-testid="strategy-shared-pane"]').waitFor({ state: 'visible', timeout: 30000 })
    }
    const rail = page.locator('[data-testid="strategy-companion-rail"]')
    await rail.waitFor({ state: 'visible', timeout: 60000 })
    await page
      .locator('[data-testid="strategy-companion-outcome"][data-focused="true"]')
      .waitFor({ state: 'visible', timeout: 60000 })
    await settle(page)

    const hash = await page.evaluate(() => window.location.hash)
    const hashQuery = new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '')
    check(
      tag + ': Open Strategy discussion restores the original Strategy workspace deep link',
      hash === expectedHref() &&
        hashQuery.get('project') === slot &&
        hashQuery.get('topic') === topicId &&
        hashQuery.get('outcome') === beadId,
      JSON.stringify({ hash, expected: expectedHref() }),
    )

    const railFacts = await rail.evaluate((el) => {
      const q = (root, sel) => root.querySelector(sel)
      const rows = Array.from(el.querySelectorAll('[data-testid="strategy-companion-outcome"]')).map((row) => ({
        outcomeKey: row.getAttribute('data-outcome-key'),
        bead: row.getAttribute('data-bead'),
        priority: row.getAttribute('data-priority'),
        focused: row.getAttribute('data-focused'),
        selected: row.getAttribute('data-selected'),
        tier: (q(row, '[data-testid="strategy-companion-outcome-tier"]')?.textContent || '').trim(),
        title: (q(row, '[data-testid="strategy-companion-outcome-title"]')?.textContent || '').trim(),
        founderState: q(row, '[data-testid="strategy-companion-outcome-founder-state"]')?.getAttribute('data-state') || '',
        founderText: (q(row, '[data-testid="strategy-companion-outcome-founder-state"]')?.textContent || '').trim(),
        readers: Array.from(row.querySelectorAll('[data-testid="strategy-companion-outcome-reader"]')).map((badge) => ({
          reader: badge.getAttribute('data-reader'),
          state: badge.getAttribute('data-state'),
          text: (badge.textContent || '').trim(),
        })),
        detail: Boolean(q(row, '[data-testid="strategy-companion-outcome-detail"]')),
        requested: (q(row, '[data-testid="strategy-companion-outcome-requested"] p')?.textContent || '').trim(),
        delivered: (q(row, '[data-testid="strategy-companion-outcome-delivered"] p')?.textContent || '').trim(),
        implications: (q(row, '[data-testid="strategy-companion-outcome-implications"]')?.textContent || '')
          .replace(/\s+/g, ' ')
          .trim(),
        acceptance: (q(row, '[data-testid="strategy-companion-outcome-acceptance"]')?.textContent || '')
          .replace(/\s+/g, ' ')
          .trim(),
        assessment: (q(row, '[data-testid="strategy-companion-outcome-assessment"]')?.textContent || '').trim(),
        notice: (q(row, '[data-testid="strategy-companion-outcome-notice"]')?.textContent || '').trim(),
        error: (q(row, '[data-testid="strategy-companion-outcome-error"]')?.textContent || '').trim(),
      }))
      return {
        collapsed: el.getAttribute('data-collapsed'),
        activeTab: el.getAttribute('data-active-tab'),
        tabs: Array.from(el.querySelectorAll('[data-testid^="strategy-companion-tab-"]')).map((tab) => ({
          testid: tab.getAttribute('data-testid'),
          selected: tab.getAttribute('aria-selected'),
          text: (tab.textContent || '').replace(/\s+/g, ' ').trim(),
        })),
        count: (q(el, '[data-testid="strategy-companion-outcomes-count"]')?.textContent || '').trim(),
        rows,
      }
    })
    const decisionsTab = railFacts.tabs.find((t) => t.testid === 'strategy-companion-tab-decisions')
    const discussionsTab = railFacts.tabs.find((t) => t.testid === 'strategy-companion-tab-discussions')
    check(
      tag + ': restored Strategy workspace opens the expanded Decisions rail',
      railFacts.collapsed === 'false' &&
        railFacts.activeTab === 'decisions' &&
        decisionsTab?.selected === 'true' &&
        discussionsTab?.selected === 'false',
      JSON.stringify({ collapsed: railFacts.collapsed, activeTab: railFacts.activeTab, tabs: railFacts.tabs }),
    )
    check(
      tag + ': third pane carries exactly one focused accepted outcome',
      railFacts.count === '1' &&
        railFacts.rows.length === 1 &&
        railFacts.rows[0].outcomeKey === outcomeKey &&
        railFacts.rows[0].bead === beadId &&
        railFacts.rows[0].priority === 'high' &&
        railFacts.rows[0].focused === 'true' &&
        railFacts.rows[0].selected === 'true' &&
        railFacts.rows[0].tier === 'High priority' &&
        railFacts.rows[0].title.toLowerCase().includes('accepted outcome: atdd') &&
        railFacts.rows[0].title.includes(beadId),
      JSON.stringify(railFacts.rows).slice(0, 1200),
    )
    const railRow = railFacts.rows[0] || { readers: [] }
    check(
      tag + ': third pane shows three independent read states (founder reviewed, first collaborator review_later, second collaborator unread)',
      railRow.founderState === 'reviewed' &&
        railRow.founderText === 'Founder · reviewed' &&
        (railRow.readers || []).length === 2 &&
        sameReaderStates(railRow.readers, { [roleA]: 'review_later', [roleB]: 'unread' }),
      JSON.stringify({ founder: railRow.founderState, readers: railRow.readers }),
    )
    check(
      tag + ': third pane renders the accepted outcome detail and zero silent assessment',
      railRow.detail === true &&
        railRow.requested === requestedText &&
        railRow.delivered === deliveredText &&
        railRow.acceptance.includes('Acceptor: amaryl:agy') &&
        railRow.acceptance.includes('Build: ' + specSha) &&
        railRow.acceptance.includes('Lifecycle: closed') &&
        railRow.assessment === 'Independent assessment has not been requested.' &&
        railRow.notice === '' &&
        railRow.error === '',
      JSON.stringify({
        detail: railRow.detail,
        requested: railRow.requested,
        delivered: railRow.delivered,
        acceptance: railRow.acceptance,
        assessment: railRow.assessment,
        notice: railRow.notice,
        error: railRow.error,
      }),
    )
    check(
      tag + ': third pane shows the recorded strategic implications',
      includesImplication(railRow.implications) &&
        !String(railRow.implications || '').includes('No strategic implications recorded.'),
      railRow.implications,
    )

    if (vp.width >= 1024) {
      const panes = await paneVisibility(page)
      check(
        tag + ': restored Strategy workspace shows both collaborator panes side by side',
        panes.opencode &&
          panes.agy &&
          panes.opencodeHeader.includes(opencodeCollab.display) &&
          panes.opencodeHeader.includes(opencodeHarness.label) &&
          panes.agyHeader.includes(agyCollab.display) &&
          panes.agyHeader.includes(agyHarness.label) &&
          !panes.switcher,
        JSON.stringify(panes),
      )
      check(
        tag + ': empty collaborator session panes prove zero silent inference turns',
        panes.opencodeEmpty && panes.agyEmpty,
        JSON.stringify(panes),
      )
    } else {
      const shared = await paneVisibility(page)
      check(
        tag + ': narrow outcome deep link opens the Shared pane with the companion rail',
        shared.shared && !shared.opencode && !shared.agy,
        JSON.stringify(shared),
      )
      const switcher = page.locator('[data-testid="strategy-pane-switcher"]')
      const opencodeBtn = page.locator('[data-testid="strategy-pane-opencode"]')
      const agyBtn = page.locator('[data-testid="strategy-pane-agy"]')
      const sharedBtn = page.locator('[data-testid="strategy-pane-shared"]')
      const btnTexts = {
        opencode: (await opencodeBtn.innerText()).trim(),
        agy: (await agyBtn.innerText()).trim(),
        shared: (await sharedBtn.innerText()).trim(),
      }
      check(
        tag + ': narrow switcher offers both collaborator panes and Shared',
        (await switcher.isVisible()) &&
          btnTexts.opencode.includes(opencodeCollab.display) &&
          btnTexts.opencode.includes(opencodeHarness.label) &&
          btnTexts.agy.includes(agyCollab.display) &&
          btnTexts.agy.includes(agyHarness.label) &&
          btnTexts.shared === 'Shared',
        JSON.stringify(btnTexts),
      )
      await opencodeBtn.click()
      await page.locator('[data-testid="strategy-opencode-pane"]').waitFor({ state: 'visible', timeout: 15000 })
      const afterOpen = await paneVisibility(page)
      check(
        tag + ': narrow switcher shows the empty OpenCode pane',
        afterOpen.opencode && afterOpen.opencodeEmpty && !afterOpen.shared,
        JSON.stringify(afterOpen),
      )
      await agyBtn.click()
      await page.locator('[data-testid="strategy-agy-pane"]').waitFor({ state: 'visible', timeout: 15000 })
      const afterAgy = await paneVisibility(page)
      check(
        tag + ': narrow switcher shows the empty Antigravity pane',
        afterAgy.agy && afterAgy.agyEmpty && !afterAgy.opencode,
        JSON.stringify(afterAgy),
      )
      await sharedBtn.click()
      await page.locator('[data-testid="strategy-shared-pane"]').waitFor({ state: 'visible', timeout: 15000 })
      await page.locator('[data-testid="strategy-companion-outcome"]').waitFor({ state: 'visible', timeout: 15000 })
      await settle(page)
    }

    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
      width: window.innerWidth,
    }))
    check(
      tag + ': zero horizontal overflow on the restored Strategy workspace',
      overflow.doc <= overflow.width + 1 && overflow.body <= overflow.width + 1,
      JSON.stringify(overflow),
    )

    if (SHOTS) {
      const file = path.join(SHOTS, 'outcome-return-' + vp.width + 'x' + vp.height + '.png')
      await page.screenshot({ path: file, fullPage: false })
      const png = readFileSync(file)
      const signature = png.length >= 24 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47
      const width = signature ? png.readUInt32BE(16) : 0
      const height = signature ? png.readUInt32BE(20) : 0
      check(
        tag + ': wrote a populated review PNG at the viewport dimensions',
        signature && width === vp.width && height === vp.height && statSync(file).size > 5000,
        JSON.stringify({ file, bytes: png.length, width, height }),
      )
    }

    const apiRequests = requests.filter((r) => r.path.startsWith('/api/'))
    const nonGet = apiRequests.filter((r) => !['GET', 'HEAD', 'OPTIONS'].includes(r.method))
    const assessOrState = apiRequests.filter(
      (r) => /\/outcomes\/[^/]+\/(assess|state|ack)(?:\?|$)/.test(r.path) || /\/assess(?:\?|$)/.test(r.path),
    )
    check(
      tag + ': Inbox -> restored Strategy workspace is GET-only (zero non-GET API requests)',
      nonGet.length === 0,
      JSON.stringify(nonGet),
    )
    check(
      tag + ': zero /assess or /state calls (no silent inference turns)',
      assessOrState.length === 0,
      JSON.stringify(assessOrState),
    )
    check(tag + ': no browser console or page errors', errors.length === 0, errors.slice(0, 5).join(' | '))
  } finally {
    await ctx.close().catch(() => {})
  }
}

async function runReaderAckCorrection(browser) {
  const tag = 'reader-ack follow-up'
  const ack = runJson(
    strategyBin,
    [
      'outcome-ack',
      'outcome-return-e2e',
      '--outcome-key',
      outcomeKey,
      '--reader',
      roleB,
      '--state',
      'reviewed',
      '--json',
    ],
    { cwd: runDir },
  )
  check(
    tag + ': second collaborator ack unread -> reviewed is accepted',
    ack.status === 'acked' &&
      ack.previous_state === 'unread' &&
      ack.reader === roleB &&
      ack.state === 'reviewed' &&
      ack.inference === 'none' &&
      ack.zero_inference === true &&
      ack.work_state === 'unchanged',
    JSON.stringify(ack).slice(0, 800),
  )

  const comments = beadComments(topicId)
  const ackMarkers = markerComments(comments, 'STRATEGY_OUTCOME_ACK')
  const pairs = ackMarkers.map((c) => {
    const text = String(c.text || '')
    const reader = ((text.match(/^READER:\s*(.+)$/m) || [])[1] || '').trim().toLowerCase()
    const state = ((text.match(/^STATE:\s*(.+)$/m) || [])[1] || '').trim().toLowerCase()
    return reader + '=' + state
  })
  const expectedPairs = ['founder=reviewed', roleA + '=review_later', roleB + '=unread', roleB + '=reviewed'].sort()
  check(
    tag + ': all four STRATEGY_OUTCOME_ACK markers are preserved',
    ackMarkers.length === 4 && JSON.stringify([...pairs].sort()) === JSON.stringify(expectedPairs),
    JSON.stringify({ count: ackMarkers.length, pairs }),
  )

  expectedReadStates = readerStatesFor('reviewed')
  await refresh()
  let board = null
  let workspaces = null
  let boardRow = null
  let workspaceRow = null
  for (let attempt = 0; attempt < 40; attempt += 1) {
    board = await api('/api/board')
    workspaces = await api('/api/strategy/workspaces')
    const boardRows = board.json && Array.isArray(board.json.high_priority_outcomes) ? board.json.high_priority_outcomes : []
    const workspaceRows =
      workspaces.json && Array.isArray(workspaces.json.accepted_outcomes) ? workspaces.json.accepted_outcomes : []
    boardRow = boardRows.find((row) => row.bead === beadId) || null
    workspaceRow = workspaceRows.find((row) => row.bead === beadId) || null
    if (boardRow && workspaceRow && sameReadStates(boardRow.read_states) && sameReadStates(workspaceRow.read_states)) break
    await sleep(250)
  }
  check(
    tag + ': /api/board read_states update to second collaborator reviewed',
    Boolean(boardRow) && sameReadStates(boardRow.read_states),
    JSON.stringify({ expected: expectedReadStates, actual: boardRow && boardRow.read_states }),
  )
  check(
    tag + ': /api/strategy/workspaces read_states update to second collaborator reviewed',
    Boolean(workspaceRow) && sameReadStates(workspaceRow.read_states),
    JSON.stringify({ expected: expectedReadStates, actual: workspaceRow && workspaceRow.read_states }),
  )

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  try {
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push('console: ' + m.text())
    })
    await page.goto(baseUrl + '/?token=' + encodeURIComponent(token), {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    })
    const highSection = page.locator('main [data-testid="inbox-outcomes-high"]')
    await highSection.waitFor({ state: 'visible', timeout: 60000 })
    const rows = highSection.locator('[data-testid="inbox-outcome-row"]')
    await rows.first().waitFor({ state: 'visible', timeout: 60000 })
    const unreadBadges = await rows.first().locator('[data-testid="inbox-outcome-reader-badge"]').count()
    check(
      tag + ': Inbox card shows zero unread reader badges after correction',
      unreadBadges === 0,
      'badges=' + unreadBadges,
    )

    await rows.first().locator('button').first().click()
    const pane = page.locator('main [data-testid="outcome-pane"]')
    await pane.waitFor({ state: 'visible', timeout: 30000 })
    await settle(page)
    const paneFacts = await pane.evaluate((el) => {
      const q = (sel) => el.querySelector(sel)
      return {
        founderState: q('[data-testid="outcome-founder-state"]')?.getAttribute('data-state') || '',
        readers: Array.from(el.querySelectorAll('[data-testid="outcome-reader-badge"]')).map((badge) => ({
          reader: badge.getAttribute('data-reader'),
          state: badge.getAttribute('data-state'),
        })),
      }
    })
    check(
      tag + ': outcome pane shows founder reviewed, first collaborator review_later, second collaborator reviewed',
      paneFacts.founderState === 'reviewed' &&
        sameReaderStates(paneFacts.readers, { [roleA]: 'review_later', [roleB]: 'reviewed' }),
      JSON.stringify(paneFacts),
    )

    await pane.locator('[data-testid="outcome-open-strategy"]').click()
    await page.locator('[data-testid="strategy-view"]').waitFor({ state: 'visible', timeout: 60000 })
    const rail = page.locator('[data-testid="strategy-companion-rail"]')
    await rail.waitFor({ state: 'visible', timeout: 60000 })
    await page
      .locator('[data-testid="strategy-companion-outcome"][data-focused="true"]')
      .waitFor({ state: 'visible', timeout: 60000 })
    await settle(page)
    const railFacts = await rail.evaluate((el) => {
      const row = el.querySelector('[data-testid="strategy-companion-outcome"]')
      if (!row) return { founderState: '', readers: [] }
      return {
        founderState:
          row.querySelector('[data-testid="strategy-companion-outcome-founder-state"]')?.getAttribute('data-state') || '',
        readers: Array.from(row.querySelectorAll('[data-testid="strategy-companion-outcome-reader"]')).map((badge) => ({
          reader: badge.getAttribute('data-reader'),
          state: badge.getAttribute('data-state'),
        })),
      }
    })
    check(
      tag + ': companion rail shows the updated three independent read states',
      railFacts.founderState === 'reviewed' &&
        sameReaderStates(railFacts.readers, { [roleA]: 'review_later', [roleB]: 'reviewed' }),
      JSON.stringify(railFacts),
    )
    check(
      tag + ': no browser console or page errors after reader-ack correction',
      errors.length === 0,
      errors.slice(0, 5).join(' | '),
    )
  } finally {
    await ctx.close().catch(() => {})
  }
}

// --- run -------------------------------------------------------------------

let browser = null
try {
  await setupScratch()
  discoverStrategyContext()
  await startServer()
  await runLifecycleAssertions()
  await runStrategyProducerAssertions()

  browser = await chromium.launch()
  const viewports = [
    { width: 1440, height: 900 },
    { width: 3440, height: 1440 },
    { width: 390, height: 844 },
  ]
  for (const vp of viewports) {
    try {
      await runViewport(browser, vp)
    } catch (err) {
      fail('viewport ' + vp.width + 'x' + vp.height + ': ' + (err && err.message ? err.message : String(err)))
    }
  }
  await runReaderAckCorrection(browser)
} catch (err) {
  fail('unexpected: ' + (err && err.stack ? err.stack : String(err)))
} finally {
  if (browser) await browser.close().catch(() => {})
  await stopServer()
  if (scratchBase || runDir) {
    if (process.env.OUTCOME_RETURN_KEEP === '1') {
      console.log('kept scratch workspace: ' + (scratchBase || runDir))
    } else {
      try {
        rmSync(scratchBase || runDir, { recursive: true, force: true })
      } catch {
        /* ignore cleanup errors */
      }
    }
  }
}

if (failures.length) {
  console.error('\noutcome-return: ' + failures.length + ' failure(s)')
  process.exitCode = 1
} else {
  console.log('\noutcome-return: real Beads + dx-beads-strategy + Amaryl + browser passed' + (SHOTS ? ' (PNGs in ' + SHOTS + ')' : ''))
}
