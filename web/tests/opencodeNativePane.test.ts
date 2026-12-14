import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import {
  appendOptimisticOpenCodeMessage,
  applyOpenCodeDeltaEvents,
  prependEarlierOpenCodeMessages,
  reconcileOpenCodeSnapshot,
  removeOptimisticOpenCodeMessage,
} from '../src/hooks/opencodeStreamState.ts'
import type { OpenCodeSessionSnapshot } from '../src/types.ts'

function makeSnapshot(overrides: Partial<OpenCodeSessionSnapshot> = {}): OpenCodeSessionSnapshot {
  return {
    session_id: 'ses_lead_1',
    server: 'local',
    title: 'Lead work',
    cwd: '/tmp/work',
    state: 'idle',
    model: 'anthropic/claude-opus-4-6',
    cost: 0.04,
    tokens: {
      used: 5000,
      input: 4000,
      output: 800,
      reasoning: 200,
      cache: { read: 0, write: 0 },
      size: 200000,
    },
    updated_at: '2026-12-09T20:00:00Z',
    messages: [
      {
        id: 'm1',
        role: 'user',
        text: 'Inspect tests',
        at: '2026-12-09T20:00:00Z',
      },
      {
        id: 'm2',
        role: 'assistant',
        text: 'Done inspecting.',
        reasoning: 'Read suite carefully.',
        tool_calls: [
          {
            id: 'tc1',
            title: 'Read test file',
            kind: 'read',
            status: 'completed',
            summary: 'ok',
            diffs: [],
          },
        ],
        at: '2026-12-09T20:00:05Z',
      },
    ],
    permissions: [],
    has_more: true,
    cursor: 'cur_1',
    ...overrides,
  }
}

describe('OpenCode native pane stream reconciliation & contracts (bd-894jh.5)', () => {
  it('preserves object references for unchanged turns and reconciles optimistic sends cleanly', () => {
    const snap = makeSnapshot()
    const freshCopy = makeSnapshot()
    const reconciled = reconcileOpenCodeSnapshot(snap, freshCopy)
    assert.equal(reconciled, snap)

    const withOpt = appendOptimisticOpenCodeMessage(snap, {
      id: 'opt-1',
      role: 'user',
      text: 'Run pytest now',
      source: 'web',
    })
    assert.ok(withOpt)
    assert.equal(withOpt.state, 'working')
    assert.equal(withOpt.messages.length, 3)

    // Rollback preserves history & prior idle state
    const rolledBack = removeOptimisticOpenCodeMessage(withOpt, 'opt-1', 'idle')
    assert.ok(rolledBack)
    assert.equal(rolledBack.messages.length, 2)
    assert.equal(rolledBack.state, 'idle')
  })

  it('applies SSE text, reasoning, tool, usage, state, and permission deltas without mutating prior turns', () => {
    const base = makeSnapshot()
    const afterOpt = appendOptimisticOpenCodeMessage(base, {
      id: 'opt-2',
      role: 'user',
      text: 'Apply fix',
      source: 'web',
    })!

    const next = applyOpenCodeDeltaEvents(afterOpt, [
      {
        type: 'user_message',
        payload: { message: { id: 'u2', role: 'user', text: 'Apply fix', source: 'web' }, state: 'working' },
      },
      { type: 'thought_delta', payload: { message_id: 'a2', text: 'Checking line 10.' } },
      {
        type: 'tool_call',
        payload: { message_id: 'a2', tool: { id: 'tc2', name: 'edit', title: 'Edit app.py', kind: 'edit', status: 'in_progress' } },
      },
      {
        type: 'tool_call_update',
        payload: {
          message_id: 'a2',
          tool: {
            id: 'tc2',
            name: 'edit',
            title: 'Edit app.py',
            kind: 'edit',
            status: 'completed',
            diffs: [{ path: 'app.py', oldText: 'a', newText: 'b' }],
          },
        },
      },
      { type: 'text_delta', payload: { message_id: 'a2', text: 'Fixed app.py.' } },
      {
        type: 'permission_asked',
        payload: {
          permission: {
            id: 'perm_1',
            session_id: 'ses_lead_1',
            action: 'bash',
            resources: ['pytest -q'],
            message: 'Run unit tests',
          },
        },
      },
      {
        type: 'usage_update',
        payload: { cost: 0.09, tokens: { used: 7200, input: 5000, output: 1200, reasoning: 1000, cache: { read: 0, write: 0 }, size: 200000 } },
      },
      { type: 'state_update', payload: { state: 'idle', message_id: 'a2', at: '2026-12-09T20:01:00Z' } },
    ])!

    // Earlier turns untouched by reference!
    assert.equal(next.messages[0], base.messages[0])
    assert.equal(next.messages[1], base.messages[1])
    assert.equal(next.messages.length, 4)
    assert.equal(next.messages[2].id, 'u2')
    assert.equal(next.messages[3].id, 'a2')
    assert.equal(next.messages[3].text, 'Fixed app.py.')
    assert.equal(next.messages[3].reasoning, 'Checking line 10.')
    assert.equal(next.messages[3].tool_calls?.[0]?.status, 'completed')
    assert.equal(next.messages[3].tool_calls?.[0]?.diffs?.[0]?.newText, 'b')
    assert.equal(next.permissions.length, 1)
    assert.equal(next.permissions[0].id, 'perm_1')
    assert.equal(next.cost, 0.09)
    assert.equal(next.state, 'idle')

    const afterReply = applyOpenCodeDeltaEvents(next, [
      { type: 'permission_replied', payload: { request_id: 'perm_1', reply: 'once' } },
    ])!
    assert.equal(afterReply.permissions.length, 0)
  })

  it('prepends cursor-paginated earlier OpenCode messages without duplicating IDs', () => {
    const cur = makeSnapshot()
    const older = makeSnapshot({
      has_more: false,
      cursor: null,
      messages: [
        { id: 'm0', role: 'user', text: 'Earlier ask', at: '2026-12-09T19:55:00Z' },
        { id: 'm1', role: 'user', text: 'Inspect tests', at: '2026-12-09T20:00:00Z' },
      ],
    })
    const merged = prependEarlierOpenCodeMessages(cur, older)!
    assert.deepEqual(
      merged.messages.map((m) => m.id),
      ['m0', 'm1', 'm2'],
    )
    assert.equal(merged.has_more, false)
    assert.equal(merged.cursor, null)
  })

  it('wires WebAuthn signing, zero-iframe routing, and permission banner without iframe fallback', () => {
    const srcRoot = path.resolve(import.meta.dirname, '../src')
    const apiSrc = readFileSync(path.join(srcRoot, 'api.ts'), 'utf8')
    const paneSrc = readFileSync(path.join(srcRoot, 'components/OpenCodeSessionPane.tsx'), 'utf8')
    const deckSrc = readFileSync(path.join(srcRoot, 'components/ConversationDeck.tsx'), 'utf8')

    assert.match(apiSrc, /signWriteChallenge\('opencode_prompt'/)
    assert.match(apiSrc, /signWriteChallenge\('opencode_abort'/)
    assert.match(apiSrc, /signWriteChallenge\('opencode_permission'/)

    assert.match(paneSrc, /data-testid="opencode-native-pane"/)
    assert.match(paneSrc, /data-testid="oc-permission-banner"/)
    assert.match(paneSrc, /composerKind="opencode"/)
    assert.equal(paneSrc.includes('oc-toggle-iframe'), false)
    assert.equal(paneSrc.includes('onOpenIframe'), false)
    assert.equal(paneSrc.includes('Open in OpenCode'), false)

    assert.match(deckSrc, /parseOpenCodeSessionUrl\(tab\.url\)/)
    assert.match(deckSrc, /<OpenCodeSessionPane/)
    assert.equal(deckSrc.includes('<iframe'), false)
  })
})
