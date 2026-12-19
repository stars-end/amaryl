import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_SESSIONS,
  POLL_MS,
  TAIL_LIMIT,
  bundleFromTail,
  sourcesToRead,
  tailSources,
} from '../src/inbox/inboxTailsModel.ts'
import type { ReviewTarget } from '../src/types.ts'

const target = (over: Partial<ReviewTarget> & { target_name: string }): ReviewTarget => ({
  window_label: over.target_name.split(':')[0],
  block_id: over.target_name,
  app: 'opencode',
  state: 'idle',
  delivery_mode: 'opencode-http',
  ...over,
})

describe('inbox session tails (Discussions & Artifacts feed)', () => {
  it('reads the lead sessions in target order, agy by target name and OpenCode by session id', () => {
    const sources = tailSources([
      target({ target_name: 'lumen-park:oc', session_id: 'ses_lp', session_title: 'lumen-park lead', session_url: '/session/ses_lp' }),
      target({ target_name: 'lumen-park:agy', delivery_mode: 'agy-acp', app: 'antigravity' }),
    ])
    assert.deepEqual(
      sources.map((s) => [s.targetName, s.harness, s.sessionId, s.repo, s.label]),
      [
        ['lumen-park:oc', 'opencode', 'ses_lp', 'lumen-park', 'lumen-park lead', '/session/ses_lp'],
        ['lumen-park:agy', 'agy', 'lumen-park:agy', 'lumen-park', 'lumen-park'],
      ].map((row) => row.slice(0, 5)),
    )
    assert.equal(sources[0]?.sessionUrl, '/session/ses_lp')
  })

  it('skips targets with no session to read, dedupes by target, and caps the list', () => {
    const many = Array.from({ length: MAX_SESSIONS + 3 }, (_, i) => target({ target_name: `r${i}:oc`, session_id: `s${i}` }))
    const sources = tailSources([
      target({ target_name: 'bare:oc' }),
      target({ target_name: 'r0:cf', delivery_mode: 'cf-harness', session_id: 'ses_cf' }),
      ...many,
      many[0]!,
    ])
    assert.equal(sources.length, MAX_SESSIONS)
    assert.equal(sources[0]?.targetName, 'r0:oc')
    assert.equal(new Set(sources.map((s) => s.targetName)).size, MAX_SESSIONS)
  })

  it('re-reads everything on a poll and only new or changed sessions in between', () => {
    const a = tailSources([target({ target_name: 'a:oc', session_id: 'sa', updated_at: 't1' })])[0]!
    const b = tailSources([target({ target_name: 'b:oc', session_id: 'sb', updated_at: 't1' })])[0]!
    const prev = new Map([[a.targetName, a.stamp]])
    assert.deepEqual(sourcesToRead(prev, [a, b], false), [b], 'an unchanged session is not re-read between polls')
    const changedA = { ...a, stamp: `${a.stamp}x` }
    assert.deepEqual(sourcesToRead(prev, [changedA, b], false), [changedA, b], 'a session whose output changed is re-read')
    assert.deepEqual(sourcesToRead(prev, [a, b], true), [a, b], 'a poll re-reads every session')
    assert.equal(POLL_MS, 30_000)
    assert.equal(TAIL_LIMIT, 30)
  })

  it('turns a tail payload into a session bundle the model can read widgets from', () => {
    const source = tailSources([target({ target_name: 'a:agy', delivery_mode: 'agy-acp' })])[0]!
    const bundle = bundleFromTail(source, { updated_at: '2026-01-01T00:00:00Z', messages: [{ id: 'm1', role: 'assistant', text: 'x' }] })
    assert.equal(bundle.targetName, 'a:agy')
    assert.equal(bundle.updatedAt, '2026-01-01T00:00:00Z')
    assert.equal(bundle.messages.length, 1)
    assert.deepEqual(bundleFromTail(source, {}).messages, [], 'a payload without messages yields an empty tail')
  })
})
