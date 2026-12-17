/**
 * `npm run e2e`: start the synthetic fixture backend, run the Sessions
 * behavioural gate against the built `amaryl/web_dist`, stop the backend.
 *
 *   env: SHOTS_DIR   write the review PNGs here (CI artifact), default: none
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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

const run = spawn(process.execPath, [path.join(HERE, 'sessions.e2e.mjs')], {
  env: { ...process.env, FIXTURE_URL: BASE, ...(SHOTS ? { SHOTS_DIR: SHOTS } : {}) },
  stdio: 'inherit',
})

const code = await new Promise((resolve) => run.on('exit', (c) => resolve(c ?? 1)))
server.kill()
process.exit(code)
