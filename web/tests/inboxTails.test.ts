import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_SESSIONS,
  POLL_MS,
  TAIL_LIMIT,
  bundleFromTail,
  forgetDeparted,
  reconcileBundles,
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

  it('never asks for the tail of an agy peer that has no ACP session to read', () => {
    // An agy app without an ACP session (a send-only peer): its snapshot is a 404,
    // so it must not be requested at all, on the first read or on any poll.
    const unreadable: ReviewTarget[] = [
      target({ target_name: 'demo-b:agy', delivery_mode: 'rex-send-idle', app: 'antigravity', session_id: null }),
      target({ target_name: 'demo-b:oc', delivery_mode: 'opencode-http', app: 'opencode', session_id: undefined }),
    ]
    assert.deepEqual(tailSources(unreadable), [])
    assert.deepEqual(sourcesToRead(new Map(), tailSources(unreadable), true), [], 'a poll re-reads nothing for them either')
    // A real ACP target and a pooled OpenCode worker target are both readable.
    assert.deepEqual(
      tailSources([
        target({ target_name: 'demo-a:agy', delivery_mode: 'agy-acp', app: 'antigravity' }),
        target({ target_name: 'pool:oc', delivery_mode: 'opencode-pool', app: 'opencode', session_id: 'ses_pool' }),
      ]).map((s) => [s.targetName, s.harness, s.sessionId]),
      [
        ['demo-a:agy', 'agy', 'demo-a:agy'],
        ['pool:oc', 'opencode', 'ses_pool'],
      ],
    )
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

  it('forgets a departed session, so one that returns is read again rather than skipped', () => {
    const a = tailSources([target({ target_name: 'a:oc', session_id: 'sa', updated_at: 't1' })])[0]!
    const b = tailSources([target({ target_name: 'b:oc', session_id: 'sb', updated_at: 't1' })])[0]!
    const stamps = new Map([[a.targetName, a.stamp], [b.targetName, b.stamp]])
    // a leaves: its stamp is forgotten, b's is kept, and nothing is read.
    assert.deepEqual(sourcesToRead(forgetDeparted(stamps, [b]), [b], false), [], 'the session that stays is not re-read')
    assert.deepEqual([...stamps.keys()], ['b:oc'])
    // a is back with an unchanged stamp: it is read again, b is not.
    assert.deepEqual(sourcesToRead(forgetDeparted(stamps, [a, b]), [a, b], false), [a], 'only the returning session is read')
  })

  it('keeps the bundles in target order and drops the ones that left, reusing the array when nothing moved', () => {
    const a = tailSources([target({ target_name: 'a:oc', session_id: 'sa' })])[0]!
    const b = tailSources([target({ target_name: 'b:oc', session_id: 'sb' })])[0]!
    const c = tailSources([target({ target_name: 'c:oc', session_id: 'sc' })])[0]!
    const bundle = (s: typeof a) => bundleFromTail(s, { messages: [{ id: 'm', role: 'assistant', text: 'x' }] })
    const bundles = [bundle(a), bundle(b), bundle(c)]
    assert.equal(reconcileBundles(bundles, [a, b, c]), bundles, 'nothing moved: the same array, so nothing re-renders')
    assert.deepEqual(reconcileBundles(bundles, [c, a]).map((x) => x.targetName), ['c:oc', 'a:oc'], 'reordered and pruned')
    assert.deepEqual(reconcileBundles(bundles, []).map((x) => x.targetName), [], 'no sessions, no bundles')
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
