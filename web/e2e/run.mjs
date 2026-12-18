/**
 * `npm run e2e`: start the synthetic fixture backend, run the behavioural
 * gates (Sessions stability, pane chrome / toolbar, the left sidebar and its 48px collapsed strip,
 * colour schemes, the per-viewport-tier layout profiles, the per-column
 * session dropdown, Model Evals, the sidebar Model quality (24h) card,
 * then Fleet -> Shipping Speed) against the
 * built `amaryl/web_dist`, stop the backend.
 *
 *   env: SHOTS_DIR   write the review PNGs here (CI artifact), default: none
 *        EVALS_SHOTS_DIR   write Model Evals review PNGs here (CI artifact), default: none
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureBundle } from '../ensure-bundle.mjs'

ensureBundle() // the bundle is generated, not committed
const HERE = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.FIXTURE_PORT || 8799)
const BASE = `http://127.0.0.1:${PORT}`
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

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
for (const spec of ['sessions.e2e.mjs', 'paneChrome.e2e.mjs', 'sidebar.e2e.mjs', 'sidebarCollapse.e2e.mjs', 'schemes.e2e.mjs', 'layoutProfiles.e2e.mjs', 'laptopRules.e2e.mjs', 'sessionSwitcher.e2e.mjs', 'founderTimezone.e2e.mjs', 'evals.e2e.mjs', 'modelQuality.e2e.mjs', 'fleetSpeed.e2e.mjs']) {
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
