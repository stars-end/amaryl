/**
 * `#/artifacts`: the route that opens the per-repo artifact gallery, and its
 * two optional parameters.
 *
 *   #/artifacts                     every repo
 *   #/artifacts?repo=<slug>         one repo
 *   #/artifacts?repo=<slug>&a=<id>  one repo, with that artifact open in the viewer
 *
 * The artifact id is opaque content-addressed hex; the route only carries it.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseHash, routeHash } from '../src/app/route.ts'

describe('artifacts route', () => {
  it('parses the bare path to every repo, with nothing open', () => {
    assert.deepEqual(parseHash('#/artifacts'), { name: 'artifacts' })
    assert.deepEqual(parseHash('#/artifacts/'), { name: 'artifacts' })
  })

  it('reads the repo filter from the query', () => {
    assert.deepEqual(parseHash('#/artifacts?repo=lumen-park'), { name: 'artifacts', repo: 'lumen-park' })
    // An empty or blank repo is "every repo", not a filter for a repo named "".
    assert.deepEqual(parseHash('#/artifacts?repo='), { name: 'artifacts' })
    assert.deepEqual(parseHash('#/artifacts?repo=%20%20'), { name: 'artifacts' })
    assert.deepEqual(parseHash('#/artifacts?repo=a.b_c-1'), { name: 'artifacts', repo: 'a.b_c-1' })
  })

  it('reads the open artifact id, with or without a repo', () => {
    const id = 'a'.repeat(64)
    assert.deepEqual(parseHash(`#/artifacts?a=${id}`), { name: 'artifacts', artifactId: id })
    assert.deepEqual(parseHash(`#/artifacts?repo=lumen-park&a=${id}`), { name: 'artifacts', repo: 'lumen-park', artifactId: id })
  })

  it('ignores a blank artifact id', () => {
    assert.deepEqual(parseHash('#/artifacts?repo=lumen-park&a='), { name: 'artifacts', repo: 'lumen-park' })
  })

  it('round-trips through routeHash', () => {
    const id = 'b'.repeat(64)
    const cases = [
      { name: 'artifacts' },
      { name: 'artifacts', repo: 'lumen-park' },
      { name: 'artifacts', repo: 'lumen-park', artifactId: id },
      { name: 'artifacts', artifactId: id },
    ] as const
    for (const route of cases) {
      const hash = routeHash(route)
      assert.deepEqual(parseHash(hash), route, `${hash} must round-trip`)
    }
  })

  it('writes the canonical, shortest hash', () => {
    assert.equal(routeHash({ name: 'artifacts' }), '#/artifacts')
    assert.equal(routeHash({ name: 'artifacts', repo: 'lumen-park' }), '#/artifacts?repo=lumen-park')
    assert.equal(
      routeHash({ name: 'artifacts', repo: 'lumen-park', artifactId: 'c'.repeat(64) }),
      `#/artifacts?repo=lumen-park&a=${'c'.repeat(64)}`,
    )
    assert.equal(routeHash({ name: 'artifacts', artifactId: 'd'.repeat(64) }), `#/artifacts?a=${'d'.repeat(64)}`)
    // A blank repo or id is not written at all.
    assert.equal(routeHash({ name: 'artifacts', repo: '' }), '#/artifacts')
    assert.equal(routeHash({ name: 'artifacts', artifactId: '' }), '#/artifacts')
    // A repo with a character the query must escape still round-trips.
    const odd = { name: 'artifacts', repo: 'team.project_one-2' } as const
    assert.equal(parseHash(routeHash(odd)).repo, odd.repo)
  })

  it('does not disturb the neighbouring routes, and keeps a deeper path on the gallery', () => {
    assert.deepEqual(parseHash('#/'), { name: 'home' })
    assert.deepEqual(parseHash('#/artifactsfoo'), { name: 'home' })
    // A segment under #/artifacts has no meaning yet. Dropping to Home would be a dead
    // end for a pasted link; the gallery is where the founder meant to be.
    assert.deepEqual(parseHash('#/artifacts/stuff'), { name: 'artifacts' })
  })
})
