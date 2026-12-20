/**
 * Binding gate for the Visual Artifacts Slice A API (/api/artifacts) against the
 * synthetic fixture backend (e2e/fixture-server.mjs). Backend-only slice: no UI.
 *
 *   node e2e/artifacts.e2e.mjs     (env: FIXTURE_URL)
 *
 * Gates:
 *   1. a PNG under the configured `.amaryl-artifacts` worktree root ingests over
 *      POST /api/artifacts and returns the manifest shape;
 *   2. list and detail return that manifest;
 *   3. the stored file fetches byte-exact with image/png, inline disposition and
 *      CSP sandbox;
 *   4. every ingest/list/detail/fetch/error response carries
 *      Referrer-Policy: no-referrer and X-Content-Type-Options: nosniff;
 *   5. paths outside the configured `.amaryl-artifacts` root are refused (403).
 */
import { createHash } from 'node:crypto'
import { request } from 'playwright'
import { ARTIFACT_FIXTURE_PATH, ARTIFACT_FIXTURE_PNG } from './artifactFixture.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const EXPECTED_MANIFEST_KEYS = 'createdAt,files,id,ownerHarness,ownerTarget,repo,status,title,widgets'
const EXPECTED_FILE_KEYS = 'bytes,kind,mime,name,path,sha256'

const checkSecurityHeaders = (headers, label) => {
  if (headers['referrer-policy'] !== 'no-referrer') fail(`${label}: Referrer-Policy is "${headers['referrer-policy']}"`)
  if (headers['x-content-type-options'] !== 'nosniff') fail(`${label}: X-Content-Type-Options is "${headers['x-content-type-options']}"`)
}

const api = await request.newContext({ baseURL: BASE })
try {
  // 1. Ingest the configured `.amaryl-artifacts` PNG fixture.
  const ingest = await api.post('/api/artifacts', {
    data: {
      repo: 'lumen-park',
      title: 'Fixture artifact screenshot',
      ownerTarget: 'lumen-park:oc',
      ownerHarness: 'opencode',
      files: [ARTIFACT_FIXTURE_PATH],
      widgets: [{ kind: 'table', title: 'Fixture', columns: [{ label: 'A' }], rows: [['1']] }],
    },
  })
  if (ingest.status() !== 200) fail(`ingest: status ${ingest.status()} (${await ingest.text()})`)
  checkSecurityHeaders(ingest.headers(), 'ingest')
  const manifest = await ingest.json()

  if (Object.keys(manifest).sort().join(',') !== EXPECTED_MANIFEST_KEYS) {
    fail(`ingest: manifest keys are "${Object.keys(manifest).sort().join(',')}"`)
  }
  if (!/^[0-9a-f]{64}$/.test(String(manifest.id || ''))) fail(`ingest: id is not opaque content-addressed hex (${manifest.id})`)
  if (manifest.repo !== 'lumen-park') fail(`ingest: repo is "${manifest.repo}"`)
  if (manifest.ownerTarget !== 'lumen-park:oc' || manifest.ownerHarness !== 'opencode') fail('ingest: owner fields were not preserved')
  if (manifest.title !== 'Fixture artifact screenshot') fail(`ingest: title is "${manifest.title}"`)
  if (!String(manifest.createdAt || '').endsWith('Z')) fail(`ingest: createdAt is "${manifest.createdAt}"`)
  if (!manifest.status) fail('ingest: status is empty')
  if (!Array.isArray(manifest.widgets) || manifest.widgets[0]?.kind !== 'table') fail('ingest: widgets were not preserved')

  const expectedSha = createHash('sha256').update(ARTIFACT_FIXTURE_PNG).digest('hex')
  const file = manifest.files?.[0]
  if (!file) {
    fail('ingest: manifest carries no file')
  } else {
    if (Object.keys(file).sort().join(',') !== EXPECTED_FILE_KEYS) fail(`ingest: file keys are "${Object.keys(file).sort().join(',')}"`)
    if (file.name !== 'fixture-shot.png') fail(`ingest: file name is "${file.name}"`)
    if (file.kind !== 'png' || file.mime !== 'image/png') fail(`ingest: file type is ${file.kind}/${file.mime}`)
    if (file.bytes !== ARTIFACT_FIXTURE_PNG.length) fail(`ingest: bytes is ${file.bytes}, expected ${ARTIFACT_FIXTURE_PNG.length}`)
    if (file.sha256 !== expectedSha) fail(`ingest: sha256 is "${file.sha256}"`)
    if (!String(file.path || '').startsWith('files/')) fail(`ingest: file path is "${file.path}"`)
  }
  log(`ingest: ${manifest.id?.slice(0, 12)}… ${file?.kind}/${file?.mime} ${file?.bytes}B`)

  // 2. List and detail return the same manifest, with the headers.
  const list = await api.get('/api/artifacts', { params: { repo: 'lumen-park' } })
  if (list.status() !== 200) fail(`list: status ${list.status()}`)
  checkSecurityHeaders(list.headers(), 'list')
  const listed = await list.json()
  const found = (listed.artifacts || []).find((item) => item.id === manifest.id)
  if (!found) fail('list: ingested artifact is missing from the repo listing')
  else if (JSON.stringify(found) !== JSON.stringify(manifest)) fail('list: manifest differs from the ingest response')

  const detail = await api.get(`/api/artifacts/${manifest.id}`)
  if (detail.status() !== 200) fail(`detail: status ${detail.status()}`)
  checkSecurityHeaders(detail.headers(), 'detail')
  if (JSON.stringify(await detail.json()) !== JSON.stringify(manifest)) fail('detail: manifest differs from the ingest response')
  log(`list+detail: repo filter found ${manifest.id?.slice(0, 12)}…`)

  // 3. File fetch is byte-exact and never executable.
  const fetched = await api.get(`/api/artifacts/${manifest.id}/files/fixture-shot.png`)
  if (fetched.status() !== 200) fail(`fetch: status ${fetched.status()} (${await fetched.text()})`)
  checkSecurityHeaders(fetched.headers(), 'fetch')
  const fetchHeaders = fetched.headers()
  if (String(fetchHeaders['content-type'] || '').split(';')[0] !== 'image/png') fail(`fetch: content-type is "${fetchHeaders['content-type']}"`)
  if (!String(fetchHeaders['content-disposition'] || '').startsWith('inline')) fail(`fetch: content-disposition is "${fetchHeaders['content-disposition']}"`)
  if (!String(fetchHeaders['content-security-policy'] || '').toLowerCase().includes('sandbox')) fail('fetch: CSP sandbox header is missing')
  const body = await fetched.body()
  if (!Buffer.from(body).equals(ARTIFACT_FIXTURE_PNG)) fail('fetch: bytes differ from the ingested fixture PNG')
  if (createHash('sha256').update(body).digest('hex') !== file?.sha256) fail('fetch: body sha256 does not match the manifest')

  const alias = await api.get(`/api/artifacts/${manifest.id}/file/fixture-shot.png`)
  if (alias.status() !== 200) fail(`fetch alias: status ${alias.status()}`)
  checkSecurityHeaders(alias.headers(), 'fetch alias')
  if (!Buffer.from(await alias.body()).equals(ARTIFACT_FIXTURE_PNG)) fail('fetch alias: bytes differ from the ingested fixture PNG')
  log('fetch: PNG bytes match, image/png inline, CSP sandbox, strict headers')

  // 5. Paths outside the configured `.amaryl-artifacts` root are refused.
  for (const badPath of ['outside/secret.png', 'worktrees/lumen-park/.amaryl-artifacts/../secret.png']) {
    const denied = await api.post('/api/artifacts', {
      data: { repo: 'lumen-park', title: 'Denied', files: [badPath] },
    })
    if (denied.status() !== 403) fail(`denied "${badPath}": status ${denied.status()}, expected 403`)
    checkSecurityHeaders(denied.headers(), `denied "${badPath}"`)
  }
  const missing = await api.get('/api/artifacts/' + 'f'.repeat(64))
  if (missing.status() !== 404) fail(`missing detail: status ${missing.status()}, expected 404`)
  checkSecurityHeaders(missing.headers(), 'missing detail')
  log('denials: outside/traversal 403, missing 404, headers on errors')
} finally {
  await api.dispose()
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('artifacts e2e: all gates green')
