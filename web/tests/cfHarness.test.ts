import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  CF_HARNESS_PROTOCOL_PREFIX,
  applyCfHarnessEvent,
  applyCfHarnessSnapshot,
  buildCfHarnessRunGroups,
  formatCfMetricsPill,
  isCfHarnessUrl,
  mergeCfHarnessEvents,
  parseCfHarnessTarget,
  resolveCfHarnessPaneUrl,
} from '../src/hooks/cfHarnessState.ts'
import type { CfHarnessEvent, CfHarnessSnapshot } from '../src/types.ts'

describe('CF_HARNESS_PREFIX routing and native pane protocol (bd-894jh.9)', () => {
  it('exports CF_HARNESS_PREFIX from ConversationDeck and wires targetPaneUrl in model.ts', () => {
    const deckSrc = readFileSync(fileURLToPath(new URL('../src/components/ConversationDeck.tsx', import.meta.url)), 'utf-8')
    const deckStateSrc = readFileSync(fileURLToPath(new URL('../src/components/conversationDeckState.ts', import.meta.url)), 'utf-8')
    const modelSrc = readFileSync(fileURLToPath(new URL('../src/sessions/model.ts', import.meta.url)), 'utf-8')

    assert.match(deckSrc, /export const CF_HARNESS_PREFIX = 'cf-harness:\/\/'/)
    assert.match(deckStateSrc, /'cf-harness:\/\/'/)
    assert.match(deckSrc, /<CfHarnessPane/)
    assert.match(modelSrc, /target\.delivery_mode === 'cf-harness'/)
    assert.match(modelSrc, /\$\{CF_HARNESS_PREFIX\}\$\{encodeURIComponent\(target\.target_name\)\}/)
  })

  it('resolves and parses cf-harness:// pane URLs safely with URI encoding', () => {
    assert.equal(CF_HARNESS_PROTOCOL_PREFIX, 'cf-harness://')
    const url = resolveCfHarnessPaneUrl({
      target_name: 'lumen-park:cf',
      delivery_mode: 'cf-harness',
    })
    assert.equal(url, 'cf-harness://lumen-park%3Acf')
    assert.equal(isCfHarnessUrl(url), true)
    assert.equal(parseCfHarnessTarget(url), 'lumen-park:cf')

    assert.equal(
      resolveCfHarnessPaneUrl({ target_name: 'lead-a', delivery_mode: 'agy-acp' }),
      null,
    )
    assert.equal(isCfHarnessUrl('agy-acp://lead-a'), false)
    assert.equal(parseCfHarnessTarget('https://example.com'), null)
  })
})

describe('cf-harness event merging, run grouping, and shadow-comparison metrics (bd-894jh.9)', () => {
  const baseSnapshot: CfHarnessSnapshot = {
    target_name: 'lumen-park-cf',
    label: 'lumen-park · CF',
    session_id: 'lumen-park-default',
    read_only: true,
    runtime: 'cloudflare-native',
    storage_class: 'plain-durable-object-sqlite-10gb',
    latest_seq: 3,
    active_streams: 0,
    snippets: [
      {
        name: 'inbox-summary',
        description: 'Open asks + PR summary',
        code: 'async ({ beads }) => await beads.getInbox()',
        code_sha256: 'deadbeef1234567890abcdef',
        created_at: '2026-12-06T00:00:00Z',
        updated_at: '2026-12-06T00:00:00Z',
        run_count: 1,
        last_run_at: '2026-12-06T00:01:00Z',
      },
    ],
    recent_runs: [],
    events: [
      {
        seq: 1,
        run_id: 'run-1',
        type: 'run_start',
        payload: { prompt: 'Check open asks', mode: 'llm-codemode' },
        created_at: '2026-12-06T00:00:00Z',
      },
      {
        seq: 2,
        run_id: 'run-1',
        type: 'tool_call',
        payload: { tool_call_id: 'tc-1', tool: 'run_readonly_code' },
        created_at: '2026-12-06T00:00:01Z',
      },
      {
        seq: 3,
        run_id: 'run-1',
        type: 'tool_result',
        payload: {
          tool_call_id: 'tc-1',
          tool: 'run_readonly_code',
          ok: true,
          result: { count: 2 },
          sha256: '11223344556677889900',
          isolate_id: 'codemode:11223344556677889900',
          wall_ms: 42,
        },
        created_at: '2026-12-06T00:00:02Z',
      },
    ],
  }

  it('deduplicates events by seq and preserves history across incremental snapshots', () => {
    const first = applyCfHarnessSnapshot(null, baseSnapshot)
    const ev4: CfHarnessEvent = {
      seq: 4,
      run_id: 'run-1',
      type: 'assistant_message',
      payload: { turn: 1, content: 'Two open asks waiting.' },
      created_at: '2026-12-06T00:00:03Z',
    }
    const afterEv4 = applyCfHarnessEvent(first, ev4)
    assert.ok(afterEv4)
    assert.equal(afterEv4.latest_seq, 4)
    assert.equal(afterEv4.events.length, 4)

    // Duplicate event returns identical reference
    assert.equal(mergeCfHarnessEvents(afterEv4.events, [ev4]), afterEv4.events)

    // Incremental snapshot with after_seq=4 preserves seq 1..4 and appends seq 5..6
    const deltaSnap: CfHarnessSnapshot = {
      ...baseSnapshot,
      latest_seq: 6,
      events: [
        {
          seq: 5,
          run_id: 'run-1',
          type: 'metrics',
          payload: {
            turns: 1,
            tool_calls: 1,
            tokens: 1450,
            wall_ms: 1230,
            host_ram_delta: 0,
            mode: 'llm-codemode',
            isolate_sha256: '11223344556677889900',
          },
          created_at: '2026-12-06T00:00:04Z',
        },
        {
          seq: 6,
          run_id: 'run-1',
          type: 'run_end',
          payload: { status: 'completed', mode: 'llm-codemode' },
          created_at: '2026-12-06T00:00:04Z',
        },
      ],
    }

    const merged = applyCfHarnessSnapshot(afterEv4, deltaSnap)
    assert.equal(merged.latest_seq, 6)
    assert.equal(merged.events.map((e) => e.seq).join(','), '1,2,3,4,5,6')

    const groups = buildCfHarnessRunGroups(merged)
    assert.equal(groups.length, 1)
    assert.equal(groups[0].prompt, 'Check open asks')
    assert.equal(groups[0].status, 'completed')
    assert.equal(groups[0].codeBlocks.length, 1)
    assert.equal(groups[0].codeBlocks[0].ok, true)
    assert.equal(groups[0].codeBlocks[0].wallMs, 42)
    assert.equal(groups[0].assistantMessages[0].content, 'Two open asks waiting.')
    assert.ok(groups[0].metrics)

    const pill = formatCfMetricsPill(groups[0].metrics)
    assert.equal(pill.isZeroToken, false)
    assert.equal(pill.turnsLabel, '1 turn')
    assert.equal(pill.toolCallsLabel, '1 call')
    assert.equal(pill.tokensLabel, '1.5k tok')
    assert.equal(pill.wallLabel, '1.23s')
    assert.equal(pill.ramLabel, '0 RAM')
    assert.equal(pill.shortSha, '1122334455')
  })

  it('builds 0-token cached snippet replay runs with zero-token metrics pill', () => {
    const snap: CfHarnessSnapshot = {
      ...baseSnapshot,
      latest_seq: 13,
      events: [
        {
          seq: 10,
          run_id: 'run-snip',
          type: 'run_start',
          payload: { mode: 'snippet-zero-token', snippet: 'inbox-summary' },
          created_at: '2026-12-06T00:05:00Z',
        },
        {
          seq: 11,
          run_id: 'run-snip',
          type: 'snippet_run',
          payload: {
            name: 'inbox-summary',
            ok: true,
            result: { open_asks: 3 },
            logs: ['fetched inbox'],
            sha256: 'deadbeef1234567890abcdef',
            isolate_id: 'snippet:deadbeef1234567890abcdef',
          },
          created_at: '2026-12-06T00:05:00Z',
        },
        {
          seq: 12,
          run_id: 'run-snip',
          type: 'metrics',
          payload: {
            turns: 0,
            tool_calls: 1,
            tokens: 0,
            wall_ms: 18,
            host_ram_delta: 0,
            mode: 'snippet-zero-token',
            isolate_sha256: 'deadbeef1234567890abcdef',
          },
          created_at: '2026-12-06T00:05:00Z',
        },
        {
          seq: 13,
          run_id: 'run-snip',
          type: 'run_end',
          payload: { status: 'completed', mode: 'snippet-zero-token' },
          created_at: '2026-12-06T00:05:00Z',
        },
      ],
    }

    const groups = buildCfHarnessRunGroups(snap)
    assert.equal(groups.length, 1)
    assert.equal(groups[0].prompt, 'snippet:inbox-summary')
    assert.equal(groups[0].mode, 'snippet-zero-token')
    assert.equal(groups[0].codeBlocks[0].snippetName, 'inbox-summary')
    assert.deepEqual(groups[0].codeBlocks[0].logs, ['fetched inbox'])
    assert.ok(groups[0].metrics)

    const pill = formatCfMetricsPill(groups[0].metrics)
    assert.equal(pill.isZeroToken, true)
    assert.equal(pill.turnsLabel, '0 turns')
    assert.equal(pill.tokensLabel, '0-token')
    assert.equal(pill.wallLabel, '18ms')
    assert.equal(pill.shortSha, 'deadbeef12')
  })
})
