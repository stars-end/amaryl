import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { parseHash, routeHash } from '../src/app/route.ts'

const webRoot = fileURLToPath(new URL('..', import.meta.url))

describe('Strategy route parsing and serialization', () => {
  it('defaults bare #/strategy to the strategy destination with no explicit section', () => {
    assert.deepEqual(parseHash('#/strategy'), { name: 'strategy' })
    assert.deepEqual(parseHash('#/strategy/'), { name: 'strategy' })
    assert.deepEqual(parseHash('#/strategy?x=1'), { name: 'strategy' })
  })

  it('parses each explicit section and the topic path directly', () => {
    assert.deepEqual(parseHash('#/strategy/overview'), { name: 'strategy', section: 'overview' })
    assert.deepEqual(parseHash('#/strategy/discussions'), { name: 'strategy', section: 'discussions' })
    assert.deepEqual(parseHash('#/strategy/discussions/topic-1'), {
      name: 'strategy',
      section: 'discussions',
      topicId: 'topic-1',
    })
    assert.deepEqual(parseHash('#/strategy/discussions/topic%20one'), {
      name: 'strategy',
      section: 'discussions',
      topicId: 'topic one',
    })
    assert.deepEqual(parseHash('#/strategy/decisions'), { name: 'strategy', section: 'decisions' })
    assert.deepEqual(parseHash('#/strategy/research'), { name: 'strategy', section: 'research' })
  })

  it('falls back to Overview for unknown strategy subpaths instead of guessing a section', () => {
    assert.deepEqual(parseHash('#/strategy/nope'), { name: 'strategy' })
    assert.deepEqual(parseHash('#/strategy/discussions/a/extra'), {
      name: 'strategy',
      section: 'discussions',
      topicId: 'a',
    })
  })

  it('round-trips every strategy URL through routeHash', () => {
    assert.equal(routeHash({ name: 'strategy' }), '#/strategy')
    assert.equal(routeHash({ name: 'strategy', section: 'overview' }), '#/strategy/overview')
    assert.equal(routeHash({ name: 'strategy', section: 'discussions' }), '#/strategy/discussions')
    assert.equal(
      routeHash({ name: 'strategy', section: 'discussions', topicId: 'topic one' }),
      '#/strategy/discussions/topic%20one',
    )
    assert.equal(routeHash({ name: 'strategy', section: 'decisions' }), '#/strategy/decisions')
    assert.equal(routeHash({ name: 'strategy', section: 'research' }), '#/strategy/research')

    for (const hash of [
      '#/strategy',
      '#/strategy/overview',
      '#/strategy/discussions',
      '#/strategy/discussions/fx-dest-topic-alpha',
      '#/strategy/decisions',
      '#/strategy/research',
    ]) {
      assert.equal(routeHash(parseHash(hash)), hash)
    }
  })

  it('declares /strategy in the routes manifest', () => {
    const manifest = JSON.parse(readFileSync(`${webRoot}/src/routes.manifest.json`, 'utf8')) as { routes?: string[] }
    const routes = manifest.routes || []
    assert.ok(routes.includes('/strategy'), `routes manifest missing /strategy: ${JSON.stringify(manifest)}`)
  })
})