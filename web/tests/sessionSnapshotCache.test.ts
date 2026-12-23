import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  SNAPSHOT_CACHE_LIMIT,
  clampSnapshotCacheLimit,
  pruneSnapshotRecords,
  sanitizeSessionSnapshotForCache,
  sessionSnapshotKey,
  type SnapshotCacheRecord,
} from '../src/sessions/sessionSnapshotCache.ts'
import type { OpenCodeSessionSnapshot } from '../src/types.ts'

function snapshot(overrides: Partial<OpenCodeSessionSnapshot> = {}): OpenCodeSessionSnapshot {
  return {
    session_id: 'ses_cache_1',
    server: 'local',
    title: 'Cached lead',
    cwd: '/fixtures',
    state: 'idle',
    model: 'demo/model',
    tokens: {
      used: 12,
      input: 10,
      output: 2,
      reasoning: 0,
      cache: { read: 0, write: 0 },
      size: 1000,
    },
    updated_at: '2026-12-09T20:00:00Z',
    messages: [
      { id: 'm1', role: 'user', text: 'Hello', at: '2026-12-09T19:59:00Z' },
      {
        id: 'm2',
        role: 'assistant',
        text: 'Hi',
        at: '2026-12-09T19:59:30Z',
        tool_calls: [
          {
            id: 't1',
            title: 'Run',
            kind: 'execute',
            status: 'done',
            input: { command: 'ls', api_key: 'sk-secret', password: 'hunter2' },
          },
        ],
      },
      { id: 'opt-123', role: 'user', text: 'pending', optimistic: true },
    ],
    permissions: [
      {
        id: 'p1',
        session_id: 'ses_cache_1',
        action: 'execute',
        resources: [],
        message: 'Allow?',
        metadata: { Authorization: 'Bearer secret-token', command: 'ls' },
      },
    ],
    has_more: false,
    cursor: null,
    ...overrides,
  }
}

describe('session snapshot cache sanitization', () => {
  it('stores only whitelisted session fields and strips credential-shaped keys recursively', () => {
    const raw = {
      ...snapshot(),
      authorization: 'Bearer top-secret',
      password: 'hunter2',
      password_ref: '/fixtures/.secret-ref',
      worker_credentials: { token: 'abc' },
      permissions: [
        {
          id: 'p1',
          session_id: 'ses_cache_1',
          action: 'execute',
          resources: [],
          message: 'Allow?',
          command: 'ls',
          metadata: {
            Authorization: 'Bearer nested-secret',
            authorization: 'Bearer lower-secret',
            password: 'nested-password',
            secret: 'shh',
            token: 'tok',
            'set-cookie': 'session=abc',
            api_key: 'key',
            apiKey: 'key2',
            command: 'ls',
            headers: { cookie: 'c=1', accept: 'application/json' },
          },
        },
      ],
    }
    const clean = sanitizeSessionSnapshotForCache(raw)
    assert.ok(clean)
    assert.equal(clean.session_id, 'ses_cache_1')
    assert.equal(clean.tokens?.used, 12)
    assert.equal('authorization' in clean, false)
    assert.equal('password' in clean, false)
    assert.equal('password_ref' in clean, false)
    assert.equal('worker_credentials' in clean, false)
    const meta = clean.permissions[0]?.metadata as Record<string, unknown>
    assert.equal(meta.command, 'ls')
    assert.deepEqual(meta.headers, { accept: 'application/json' })
    for (const secretKey of ['Authorization', 'authorization', 'password', 'secret', 'token', 'set-cookie', 'api_key', 'apiKey']) {
      assert.equal(secretKey in meta, false, secretKey)
    }
    const toolInput = clean.messages[1]?.tool_calls?.[0]?.input as Record<string, unknown>
    assert.equal(toolInput.command, 'ls')
    assert.equal('api_key' in toolInput, false)
    assert.equal('password' in toolInput, false)
  })

  it('drops optimistic messages and rejects malformed snapshots', () => {
    const clean = sanitizeSessionSnapshotForCache(snapshot())
    assert.ok(clean)
    assert.deepEqual(clean.messages.map((m) => m.id), ['m1', 'm2'])
    assert.equal(sanitizeSessionSnapshotForCache(null), null)
    assert.equal(sanitizeSessionSnapshotForCache({ title: 'no id' }), null)
    assert.equal(sanitizeSessionSnapshotForCache({ session_id: '   ' }), null)
  })

  it('normalizes cache keys and keeps the limit in the 20-30 session range', () => {
    assert.equal(sessionSnapshotKey('ses_1', ''), 'ses_1:local')
    assert.equal(sessionSnapshotKey(' ses_1 ', 'pool-1'), 'ses_1:pool-1')
    assert.equal(SNAPSHOT_CACHE_LIMIT, 24)
    assert.equal(clampSnapshotCacheLimit(1), 20)
    assert.equal(clampSnapshotCacheLimit(100), 30)
    assert.equal(clampSnapshotCacheLimit(Number.NaN), 24)
  })
})

describe('session snapshot cache bounds and eviction', () => {
  const record = (i: number, savedAt: number): SnapshotCacheRecord => ({
    key: `ses_${i}:local`,
    session_id: `ses_${i}`,
    server: 'local',
    saved_at: savedAt,
    snapshot: snapshot({ session_id: `ses_${i}` }),
  })

  it('evicts the oldest entries beyond the 24-session bound', () => {
    const rows = Array.from({ length: 30 }, (_, i) => record(i, 1000 + i))
    const { kept, evictedKeys } = pruneSnapshotRecords(rows)
    assert.equal(SNAPSHOT_CACHE_LIMIT, 24)
    assert.equal(kept.length, 24)
    assert.equal(evictedKeys.length, 6)
    assert.deepEqual(
      evictedKeys,
      rows.slice(0, 6).map((r) => r.key),
    )
    assert.deepEqual(
      kept.map((r) => r.key),
      rows.slice(6).map((r) => r.key),
    )
    assert.equal(rows.length, 30, 'input is not mutated')
  })

  it('keeps the just-written entry on a saved_at tie', () => {
    const rows = Array.from({ length: 24 }, (_, i) => record(i, 1000))
    rows.push(record(99, 1000))
    const { kept, evictedKeys } = pruneSnapshotRecords(rows, 24, 'ses_99:local')
    assert.equal(kept.length, 24)
    assert.ok(kept.some((r) => r.key === 'ses_99:local'))
    assert.equal(evictedKeys.length, 1)
    assert.notEqual(evictedKeys[0], 'ses_99:local')
  })

  it('supports an explicit smaller test bound without dropping below one', () => {
    const rows = [record(1, 10), record(2, 20), record(3, 30)]
    const pruned = pruneSnapshotRecords(rows, 2)
    assert.deepEqual(pruned.kept.map((r) => r.key), ['ses_2:local', 'ses_3:local'])
    assert.deepEqual(pruned.evictedKeys, ['ses_1:local'])
    assert.equal(pruneSnapshotRecords(rows, 0).kept.length, 1)
  })
})
