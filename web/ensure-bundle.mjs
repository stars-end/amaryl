/**
 * Make sure `amaryl/web_dist` exists before a harness serves it. The bundle is
 * generated (never committed), so smoke/e2e build it when absent instead of
 * expecting it checked in. Exits with a clear message when Node is unavailable
 * or the build fails.
 *
 *   import { ensureBundle } from '../ensure-bundle.mjs'
 *   await ensureBundle()
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const DIST = path.join(ROOT, 'amaryl', 'web_dist')

/** A bundle is present when index.html and sw.js exist and carry a real build stamp. */
export function bundleIsBuilt(dist = DIST) {
  const index = path.join(dist, 'index.html')
  const sw = path.join(dist, 'sw.js')
  if (!existsSync(index) || !existsSync(sw)) return false
  const text = readFileSync(index, 'utf8') + readFileSync(sw, 'utf8')
  return !text.includes('__AMARYL_BUILD__')
}

/** Build the bundle with `python scripts/build_web.py` if it is not built yet. */
export function ensureBundle(opts = {}) {
  const dist = opts.dist || DIST
  if (!opts.force && bundleIsBuilt(dist)) return 'present'
  const py = opts.python || process.env.PYTHON || 'python3'
  const r = spawnSync(py, [path.join(ROOT, 'scripts', 'build_web.py')], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  })
  if (r.error || r.status !== 0) {
    console.error(`web bundle not built: ${dist} (python scripts/build_web.py failed: ${r.error || r.status})`)
    process.exit(2)
  }
  return 'built'
}
