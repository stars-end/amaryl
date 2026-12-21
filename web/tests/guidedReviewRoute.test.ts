/**
 * `#/review`: the guided code review viewer's route.
 *
 * `?artifact=<id>` names one stored `*.review.json` artifact to load; a blank
 * parameter reads as absent, so the bare route keeps reading `/api/review`.
 * A deeper path under #/review still lands on the viewer rather than dropping
 * a pasted link on Home, and neighbouring routes are untouched.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseHash, routeHash } from '../src/app/route.ts'

describe('guided review route', () => {
  it('parses #/review and its trailing slash to the review viewer', () => {
    assert.deepEqual(parseHash('#/review'), { name: 'review' })
    assert.deepEqual(parseHash('#/review/'), { name: 'review' })
    assert.deepEqual(parseHash('#/review?anything=1'), { name: 'review' })
  })

  it('round-trips through routeHash', () => {
    const route = { name: 'review' } as const
    const hash = routeHash(route)
    assert.equal(hash, '#/review')
    assert.deepEqual(parseHash(hash), route)
  })

  it('reads ?artifact=<id> and round-trips it through routeHash', () => {
    const id = 'ab12'.repeat(16)
    assert.deepEqual(parseHash(`#/review?artifact=${id}`), { name: 'review', artifactId: id })
    const route = { name: 'review', artifactId: id } as const
    assert.equal(routeHash(route), `#/review?artifact=${id}`)
    assert.deepEqual(parseHash(routeHash(route)), route)
    // A blank parameter is absent, and the id is trimmed like the other route params.
    assert.deepEqual(parseHash('#/review?artifact='), { name: 'review' })
    assert.deepEqual(parseHash(`#/review?artifact=%20${id}%20`), { name: 'review', artifactId: id })
  })

  it('keeps a deeper path on the review viewer', () => {
    assert.deepEqual(parseHash('#/review/src/app.ts'), { name: 'review' })
    assert.deepEqual(parseHash('#/review/src/app.ts?artifact=abc'), { name: 'review', artifactId: 'abc' })
  })

  it('does not disturb neighbouring routes or match a longer word', () => {
    assert.deepEqual(parseHash('#/'), { name: 'home' })
    assert.deepEqual(parseHash('#/reviews'), { name: 'home' })
    assert.deepEqual(parseHash('#/artifacts'), { name: 'artifacts' })
    assert.deepEqual(parseHash('#/issues'), { name: 'issues', filter: 'active' })
  })

  it('lists /review in the routes manifest', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../src/routes.manifest.json', import.meta.url), 'utf8'),
    ) as { routes: string[] }
    assert.ok(manifest.routes.includes('/review'), `manifest routes: ${manifest.routes.join(', ')}`)
  })

  it('keeps #/review reachable by URL but out of the command palette', () => {
    const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
    assert.doesNotMatch(app, /view:review/)
    assert.match(app, /route\.name === 'review'/)
    assert.match(app, /<ReviewView\b/)
    assert.match(app, /artifactId=\{route\.artifactId\}/)
  })
})
