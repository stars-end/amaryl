import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { getCachedLineDiff } from '../src/components/agyDiff.ts'
import {
  groupToolsForDisplay,
  normalizeToolDisplay,
  reconcileMessageTools,
  type ReconciledTool,
} from '../src/components/agyToolFormat.ts'
import {
  MAX_TRANSCRIPT_ITEMS,
  appendOptimisticUserMessage,
  applyDeltaEvents,
  createAgyFrameBatcher,
  prependEarlierMessages,
  reconcileSnapshot,
  removeOptimisticMessage,
  type FlushedBatch,
} from '../src/hooks/agyStreamState.ts'
import {
  DEFAULT_VISIBLE_MESSAGES,
  RESTORE_MAX_FRAMES,
  RESTORE_MAX_MS,
  computeRolledVisibleCount,
  evaluateScrollPosition,
  resolveSessionScrollAction,
  shouldRestoreOnMount,
  restoreNeedsRetry,
} from '../src/hooks/agyScrollState.ts'
import type { AgyMessage, AgySessionSnapshot, AgyToolCall } from '../src/types.ts'

describe('normalizeToolDisplay (bd-5khg4.12)', () => {
  it('strips export PATH and set -euo pipefail preambles into a clean command title', () => {
    const tool: AgyToolCall = {
      id: 't1',
      kind: 'execute',
      status: 'completed',
      title: 'export PATH="$HOME/.local/bin:$PATH"\nset -euo pipefail\ngh pr list --repo org/repo',
    }
    const disp = normalizeToolDisplay(tool)
    assert.equal(disp.category, 'bash')
    assert.equal(disp.verb, 'Shell')
    assert.equal(disp.title, 'gh pr list --repo org/repo')
    assert.equal(disp.wasNormalized, true)
    assert.ok(!disp.title.includes('export PATH'))
    assert.ok(!disp.title.includes('\n'))
  })

  it('summarizes inline python3 heredoc scripts using first descriptive comment or concise label', () => {
    const commented: AgyToolCall = {
      id: 't2',
      kind: 'execute',
      status: 'completed',
      title: "python3 - <<'PY'\nimport os, json\n# Inspect session latencies\nprint('ok')\nPY",
    }
    const d1 = normalizeToolDisplay(commented)
    assert.equal(d1.verb, 'Shell')
    assert.equal(d1.title, 'python3 · Inspect session latencies')

    const plain: AgyToolCall = {
      id: 't3',
      kind: 'execute',
      status: 'completed',
      title: "python3 - <<'PY'\nimport sys\nprint(sys.version)\nPY",
    }
    const d2 = normalizeToolDisplay(plain)
    assert.equal(d2.title, 'python3 script')
  })

  it('strips leading cd, inline env assignments, and shortens deep paths', () => {
    const tool: AgyToolCall = {
      id: 't4',
      kind: 'other',
      status: 'completed',
      title: 'cd /workspace/project && BEADS_ACTOR="worker" rg "foo" /workspace/project/web/src/components/AgySessionPane.tsx 2>&1',
    }
    const disp = normalizeToolDisplay(tool)
    assert.equal(disp.category, 'bash')
    assert.equal(disp.title, 'rg "foo" components/AgySessionPane.tsx')
  })

  it('classifies schedule, read, search, and diff-bearing edit tools cleanly', () => {
    assert.equal(normalizeToolDisplay({ id: 's1', title: 'Run schedule', kind: 'other' }).verb, 'Schedule')
    assert.equal(normalizeToolDisplay({ id: 'r1', title: 'Read src/app.ts', kind: 'read' }).verb, 'Read')
    assert.equal(
      normalizeToolDisplay({
        id: 'e1',
        title: 'Update file',
        diffs: [{ path: 'src/app.ts', oldText: 'a', newText: 'b' }],
      }).verb,
      'Edit',
    )
  })
})

describe('reconcileMessageTools (bd-5khg4.12)', () => {
  it('reconciles stuck running tools when session is idle or a later message arrived', () => {
    const tools: AgyToolCall[] = [
      { id: 't1', title: 'Run schedule', kind: 'other', status: 'in_progress' },
      { id: 't2', title: 'pytest -q', kind: 'execute', status: 'pending' },
      { id: 't3', title: 'Read README.md', kind: 'read', status: 'completed' },
    ]
    const idleReconciled = reconcileMessageTools(tools, {
      isWorking: false,
      isLastMessage: true,
      sessionState: 'idle',
    })
    assert.equal(idleReconciled[0].status, 'background')
    assert.equal(idleReconciled[1].status, 'completed')
    assert.equal(idleReconciled[2].status, 'completed')

    const olderMsgReconciled = reconcileMessageTools(tools, {
      isWorking: true,
      isLastMessage: false,
      sessionState: 'working',
    })
    assert.equal(olderMsgReconciled[0].status, 'background')
    assert.equal(olderMsgReconciled[1].status, 'completed')
  })

  it('keeps genuinely running tool active while working on last message, but reconciles earlier schedule tool', () => {
    const tools: AgyToolCall[] = [
      { id: 't1', title: 'Run schedule', kind: 'other', status: 'in_progress' },
      { id: 't2', title: 'pytest -q', kind: 'execute', status: 'in_progress' },
    ]
    const active = reconcileMessageTools(tools, {
      isWorking: true,
      isLastMessage: true,
      sessionState: 'working',
    })
    assert.equal(active[0].status, 'background')
    assert.equal(active[1].status, 'in_progress')
  })

  it('reconciles to interrupted on error state and preserves references when unchanged', () => {
    const running: AgyToolCall[] = [{ id: 't1', title: 'pytest', status: 'in_progress' }]
    const errored = reconcileMessageTools(running, {
      isWorking: false,
      isLastMessage: true,
      sessionState: 'error',
    })
    assert.equal(errored[0].status, 'interrupted')

    const clean: AgyToolCall[] = [{ id: 't2', title: 'ls', status: 'completed' }]
    const same = reconcileMessageTools(clean, {
      isWorking: false,
      isLastMessage: true,
      sessionState: 'idle',
    })
    assert.equal(same, clean)
  })
})

describe('groupToolsForDisplay (bd-5khg4.12)', () => {
  it('groups 12 consecutive routine tools into one compact summary with category breakdown and duration', () => {
    const tools: ReconciledTool[] = [
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `b${i}`,
        title: `git status ${i}`,
        kind: 'execute',
        status: 'completed',
        duration_ms: 400,
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `r${i}`,
        title: `Read file${i}.ts`,
        kind: 'read',
        status: 'completed',
        duration_ms: 250,
      })),
    ]
    const grouped = groupToolsForDisplay(tools, { groupConsecutive: true })
    assert.equal(grouped.length, 1)
    assert.equal(grouped[0].kind, 'group')
    if (grouped[0].kind === 'group') {
      assert.equal(grouped[0].summary, 'Ran 12 tools')
      assert.equal(grouped[0].meta, '(8 bash, 4 read)')
      assert.equal(grouped[0].durationLabel, '4.2s')
      assert.equal(grouped[0].tools.length, 12)
    }
  })

  it('collapses 600 consecutive tools into 1 group while surfacing diffs, errors, and running tools', () => {
    const tools: ReconciledTool[] = [
      ...Array.from({ length: 300 }, (_, i) => ({
        id: `a${i}`,
        title: `rg pattern ${i}`,
        kind: 'execute',
        status: 'completed',
      })),
      {
        id: 'diff1',
        title: 'Edit app.ts',
        kind: 'edit',
        status: 'completed',
        diffs: [{ path: 'app.ts', oldText: 'old', newText: 'new' }],
      },
      {
        id: 'err1',
        title: 'pytest',
        kind: 'execute',
        status: 'failed',
      },
      ...Array.from({ length: 300 }, (_, i) => ({
        id: `b${i}`,
        title: `Read f${i}.ts`,
        kind: 'read',
        status: 'completed',
      })),
      {
        id: 'live1',
        title: 'npm run build',
        kind: 'execute',
        status: 'in_progress',
      },
    ]

    const grouped = groupToolsForDisplay(tools, { groupConsecutive: true })
    assert.equal(grouped.length, 5)
    assert.equal(grouped[0].kind, 'group')
    assert.equal(grouped[1].kind, 'single')
    assert.equal(grouped[2].kind, 'single')
    assert.equal(grouped[3].kind, 'group')
    assert.equal(grouped[4].kind, 'single')
  })

  it('keeps a single routine tool as single and respects groupConsecutive=false', () => {
    const one: ReconciledTool[] = [{ id: 'x1', title: 'git status', kind: 'execute', status: 'completed' }]
    const resOne = groupToolsForDisplay(one, { groupConsecutive: true })
    assert.equal(resOne.length, 1)
    assert.equal(resOne[0].kind, 'single')

    const many: ReconciledTool[] = [
      { id: 'x1', title: 'git status', kind: 'execute', status: 'completed' },
      { id: 'x2', title: 'git diff', kind: 'execute', status: 'completed' },
    ]
    const ungrouped = groupToolsForDisplay(many, { groupConsecutive: false })
    assert.equal(ungrouped.length, 2)
    assert.equal(ungrouped[0].kind, 'single')
    assert.equal(ungrouped[1].kind, 'single')
  })
})

describe('reconcileSnapshot, applyDeltaEvents, and frame batcher (bd-5khg4.11)', () => {
  function makeSnap(messages: AgyMessage[], state = 'working'): AgySessionSnapshot {
    return {
      target_name: 'demo:agy',
      label: 'Demo',
      session_id: 'sid-1',
      cwd: '/workspace/demo',
      title: 'Perf test',
      adhoc: false,
      state,
      loaded: true,
      messages,
      config_options: [{ id: 'model', name: 'Model', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }] }],
      usage: { used: 1000, size: 100000 },
    }
  }

  it('preserves exact object references for unchanged historical messages, tools, and diffs', () => {
    const messages: AgyMessage[] = Array.from({ length: 160 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `Message body ${i}`,
      tools:
        i % 2 === 1
          ? [
              {
                id: `tool-${i}`,
                title: `Edit file-${i}.ts`,
                status: 'completed',
                diffs: [{ path: `file-${i}.ts`, oldText: 'a\nb\n', newText: 'a\nc\n' }],
              },
            ]
          : undefined,
    }))
    const prev = makeSnap(messages)
    // Simulate a fresh JSON.parse of the entire snapshot where only message 159 streamed new text
    const cloned = JSON.parse(JSON.stringify(prev)) as AgySessionSnapshot
    cloned.messages[159].text += ' streaming chunk'

    const reconciled = reconcileSnapshot(prev, cloned)
    assert.notEqual(reconciled, prev)
    assert.equal(reconciled.usage, prev.usage)
    assert.equal(reconciled.config_options, prev.config_options)
    for (let i = 0; i < 159; i += 1) {
      assert.equal(reconciled.messages[i], prev.messages[i], `message ${i} must preserve reference`)
    }
    assert.notEqual(reconciled.messages[159], prev.messages[159])
    assert.equal(reconciled.messages[159].tools, prev.messages[159].tools)

    // Identical follow-up snapshot returns exact same root reference (zero React re-render)
    const identicalClone = JSON.parse(JSON.stringify(reconciled)) as AgySessionSnapshot
    assert.equal(reconcileSnapshot(reconciled, identicalClone), reconciled)
  })

  it('batches incremental text/tool deltas without mutating older message references', () => {
    const prev = makeSnap([
      { id: 'u1', role: 'user', text: 'hello' },
      { id: 'a1', role: 'assistant', text: 'Working: ', tools: [] },
    ])
    const next = applyDeltaEvents(prev, [
      { type: 'text_delta', payload: { text: 'part 1 ' } },
      { type: 'text_delta', payload: { text: 'part 2' } },
      { type: 'tool_call', payload: { id: 't1', title: 'pytest -q', kind: 'execute', status: 'in_progress' } },
      { type: 'tool_call_update', payload: { id: 't1', status: 'completed', summary: '3 passed' } },
      { type: 'usage_update', payload: { used: 2048, size: 100000 } },
      { type: 'state_update', payload: { state: 'idle' } },
    ])
    assert.ok(next)
    assert.equal(next.messages[0], prev.messages[0])
    assert.equal(next.messages[1].text, 'Working: part 1 part 2')
    assert.equal(next.messages[1].tools?.[0].status, 'completed')
    assert.equal(next.messages[1].tools?.[0].summary, '3 passed')
    assert.equal(next.usage?.used, 2048)
    assert.equal(next.state, 'idle')
  })

  it('tracks loading state transitions in reconcileSnapshot and state_update deltas', () => {
    const initial: AgySessionSnapshot = {
      ...makeSnap([], 'idle'),
      loaded: false,
      loading: true,
      last_preview: 'Cached tail preview',
    }
    const finished: AgySessionSnapshot = {
      ...initial,
      loaded: true,
      loading: false,
    }
    const reconciled = reconcileSnapshot(initial, finished)
    assert.notEqual(reconciled, initial)
    assert.equal(reconciled.loading, false)
    assert.equal(reconciled.loaded, true)

    const updated = applyDeltaEvents(initial, [
      {
        type: 'tool_call',
        payload: {
          message_id: 'm-1',
          tool: { id: 'tc-1', title: 'Read file.ts', kind: 'read', status: 'completed' },
        },
      },
      {
        type: 'state_update',
        payload: { state: 'idle', title: 'Updated title', loading: false, loaded: true },
      },
    ])
    assert.ok(updated)
    assert.equal(updated.title, 'Updated title')
    assert.equal(updated.loading, false)
    assert.equal(updated.loaded, true)
    assert.equal(updated.messages[0].tools?.[0].id, 'tc-1')
  })

  it('coalesces 20 rapid snapshot frames into a single flushed batch', () => {
    let clockMs = 1000
    let nextId = 1
    const frames = new Map<number, () => void>()
    const timers = new Map<number, () => void>()
    const flushes: FlushedBatch[] = []

    const batcher = createAgyFrameBatcher((batch) => flushes.push(batch), {
      minIntervalMs: 50,
      now: () => clockMs,
      scheduleFrame: (cb) => {
        const id = nextId++
        frames.set(id, cb)
        return id
      },
      cancelFrame: (id) => {
        frames.delete(id)
      },
      scheduleTimeout: (cb) => {
        const id = nextId++
        timers.set(id, cb)
        return id
      },
      cancelTimeout: (id) => {
        timers.delete(id)
      },
    })

    for (let i = 1; i <= 20; i += 1) {
      batcher.pushSnapshotRaw(`{"seq":${i}}`)
    }
    assert.equal(frames.size, 1)
    assert.equal(flushes.length, 0)

    // Fire the single scheduled animation frame -> only the 20th snapshot is flushed
    for (const cb of [...frames.values()]) cb()
    frames.clear()
    assert.equal(flushes.length, 1)
    assert.equal(flushes[0].snapshotRaw, '{"seq":20}')

    // Immediate burst 10ms later waits on the 50ms timer before scheduling next rAF
    clockMs += 10
    batcher.pushSnapshotRaw('{"seq":21}')
    batcher.pushSnapshotRaw('{"seq":22}')
    assert.equal(timers.size, 1)
    assert.equal(frames.size, 0)

    clockMs += 40
    for (const cb of [...timers.values()]) cb()
    timers.clear()
    assert.equal(frames.size, 1)
    for (const cb of [...frames.values()]) cb()
    frames.clear()
    assert.equal(flushes.length, 2)
    assert.equal(flushes[1].snapshotRaw, '{"seq":22}')
  })

  it('caches computeLineDiff by diff object identity via getCachedLineDiff', () => {
    const diff = { path: 'a.ts', oldText: 'line1\nline2\n', newText: 'line1\nline2-edited\n' }
    const first = getCachedLineDiff(diff)
    const second = getCachedLineDiff(diff)
    assert.equal(first, second)
    assert.equal(first.added, 1)
    assert.equal(first.removed, 1)
  })
})

describe('Agy auto-scroll, buffer roll-off, and transcript cap (bd-5khg4.14)', () => {
  function makeSnapWithCount(count: number): AgySessionSnapshot {
    const messages: AgyMessage[] = Array.from({ length: count }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `turn ${i}`,
      at: '2026-12-07T18:00:00Z',
    }))
    return {
      target_name: 'demo:agy',
      label: 'Demo',
      session_id: 'sid-cap',
      cwd: '/workspace/demo',
      title: 'Cap test',
      adhoc: false,
      state: 'working',
      loaded: true,
      messages,
      config_options: [],
    }
  }

  it('caps applyDeltaEvents messages at MAX_TRANSCRIPT_ITEMS (400) and updates live timestamps', () => {
    const base = makeSnapWithCount(MAX_TRANSCRIPT_ITEMS)
    const next = applyDeltaEvents(base, [
      {
        type: 'text_delta',
        payload: { message_id: 'm-new-1', text: 'hello ', at: '2026-12-07T20:10:00Z' },
      },
      {
        type: 'text_delta',
        payload: { message_id: 'm-new-1', text: 'world', at: '2026-12-07T20:11:00Z' },
      },
      {
        type: 'state_update',
        payload: { state: 'idle', updated_at: '2026-12-07T20:12:00Z', message_id: 'm-new-1' },
      },
    ])
    assert.ok(next)
    assert.equal(next.messages.length, MAX_TRANSCRIPT_ITEMS)
    assert.equal(next.messages[0].id, 'm-1')
    const tail = next.messages[next.messages.length - 1]
    assert.equal(tail.id, 'm-new-1')
    assert.equal(tail.text, 'hello world')
    assert.equal(tail.at, '2026-12-07T20:12:00Z')
  })

  it('a pane that mounts with a stored scrolled-up position restores it instead of snapping', () => {
    // A moved/swapped pane (session-keyed scroll) keeps its place: never force-scrolled.
    assert.equal(shouldRestoreOnMount({ wasPinned: false, savedScrollTop: 640, snapToBottom: true }), true)
    // Pinned to bottom, or no stored offset: the normal snap applies.
    assert.equal(shouldRestoreOnMount({ wasPinned: true, savedScrollTop: 640, snapToBottom: true }), false)
    assert.equal(shouldRestoreOnMount({ wasPinned: false, savedScrollTop: 0, snapToBottom: true }), false)
    // No snap requested: nothing to override.
    assert.equal(shouldRestoreOnMount({ wasPinned: false, savedScrollTop: 640, snapToBottom: false }), false)
  })

  it('resets stickBottom and snaps on target, reloadKey, session_id, loading->false, and active->true when pinned', () => {
    const base = {
      prevTarget: 'a:agy',
      nextTarget: 'a:agy',
      prevReloadKey: 0,
      nextReloadKey: 0,
      prevSessionId: 's1',
      nextSessionId: 's1',
      prevLoading: false,
      nextLoading: false,
      prevActive: true,
      nextActive: true,
      wasPinned: false,
    }
    assert.deepEqual(resolveSessionScrollAction({ ...base, nextTarget: 'b:agy' }), {
      resetPinned: true,
      snapToBottom: true,
      resetVisibleCount: true,
    })
    assert.deepEqual(resolveSessionScrollAction({ ...base, nextReloadKey: 1 }), {
      resetPinned: true,
      snapToBottom: true,
      resetVisibleCount: true,
    })
    assert.deepEqual(resolveSessionScrollAction({ ...base, nextSessionId: 's2' }), {
      resetPinned: true,
      snapToBottom: true,
      resetVisibleCount: true,
    })
    assert.deepEqual(resolveSessionScrollAction({ ...base, prevLoading: true, nextLoading: false }), {
      resetPinned: true,
      snapToBottom: true,
      resetVisibleCount: false,
    })
    assert.deepEqual(
      resolveSessionScrollAction({ ...base, prevActive: false, nextActive: true, wasPinned: true }),
      { resetPinned: true, snapToBottom: true, resetVisibleCount: false },
    )
    assert.deepEqual(
      resolveSessionScrollAction({ ...base, prevActive: false, nextActive: true, wasPinned: false }),
      { resetPinned: false, snapToBottom: false, resetVisibleCount: false },
    )
  })

  it('guards programmatic scrolls from detaching and toggles jump-to-latest + buffer roll-off on manual scroll', () => {
    // Programmatic layout shift while pinned does NOT detach
    const guarded = evaluateScrollPosition({
      metrics: { scrollHeight: 2400, scrollTop: 1500, clientHeight: 600 },
      wasPinned: true,
      isProgrammatic: true,
    })
    assert.equal(guarded.pinned, true)
    assert.equal(guarded.showJumpLatest, false)

    // User scrolls up manually -> detaches and shows floating "↓ Latest" pill
    const detached = evaluateScrollPosition({
      metrics: { scrollHeight: 2400, scrollTop: 1200, clientHeight: 600 },
      wasPinned: true,
      isProgrammatic: false,
    })
    assert.equal(detached.pinned, false)
    assert.equal(detached.showJumpLatest, true)
    assert.equal(detached.shouldRollOffBuffer, false)

    // User scrolls back within threshold -> re-pins and triggers buffer roll-off
    const returned = evaluateScrollPosition({
      metrics: { scrollHeight: 2400, scrollTop: 1760, clientHeight: 600 },
      wasPinned: false,
      isProgrammatic: false,
    })
    assert.equal(returned.pinned, true)
    assert.equal(returned.showJumpLatest, false)
    assert.equal(returned.shouldRollOffBuffer, true)
  })

  it('a programmatic scroll never re-pins a feed the user scrolled up in (restore clamped by unmeasured rows)', () => {
    // Restore writes scrollTop=400 but the virtualizer has not measured yet, so the browser
    // clamps it to 0 and the scroll event reports "at bottom". That must not re-pin.
    const clamped = evaluateScrollPosition({
      metrics: { scrollHeight: 716, scrollTop: 0, clientHeight: 716 },
      wasPinned: false,
      isProgrammatic: true,
    })
    assert.equal(clamped.pinned, false)
    assert.equal(clamped.showJumpLatest, true)

    // A real user scroll arriving at the bottom does re-pin (unchanged behaviour).
    const user = evaluateScrollPosition({
      metrics: { scrollHeight: 716, scrollTop: 0, clientHeight: 716 },
      wasPinned: false,
      isProgrammatic: false,
    })
    assert.equal(user.pinned, true)
  })

  it('restoreNeedsRetry reports a clamped restore until the feed is tall enough', () => {
    // Collapsed feed: cannot reach 400 yet -> retry
    assert.equal(restoreNeedsRetry({ scrollHeight: 716, scrollTop: 0, clientHeight: 716 }, 400), true)
    // Tall enough but not yet applied -> retry
    assert.equal(restoreNeedsRetry({ scrollHeight: 7869, scrollTop: 0, clientHeight: 716 }, 400), true)
    // Applied -> done
    assert.equal(restoreNeedsRetry({ scrollHeight: 7869, scrollTop: 400, clientHeight: 716 }, 400), false)
    // Nothing to restore / no element -> done
    assert.equal(restoreNeedsRetry({ scrollHeight: 7869, scrollTop: 0, clientHeight: 716 }, 0), false)
    assert.equal(restoreNeedsRetry(null, 400), false)
    assert.ok(RESTORE_MAX_FRAMES > 0 && RESTORE_MAX_MS > 0)
  })

  it('rolls expanded visibleCount back to DEFAULT_VISIBLE_MESSAGES (30) when returning to bottom or streaming while pinned', () => {
    const step1 = computeRolledVisibleCount(DEFAULT_VISIBLE_MESSAGES, 'expand_step', 120)
    assert.equal(step1, 60)
    const all = computeRolledVisibleCount(step1, 'expand_all', 120)
    assert.equal(all, 120)
    assert.equal(computeRolledVisibleCount(all, 'return_to_bottom', 120), DEFAULT_VISIBLE_MESSAGES)
    assert.equal(computeRolledVisibleCount(all, 'new_message_while_pinned', 121), DEFAULT_VISIBLE_MESSAGES)
  })
})

describe('Optimistic user send, zero-duplicate dedup, meta_update, and earlier-messages pagination (bd-5khg4.18)', () => {
  function baseSnap(): AgySessionSnapshot {
    return {
      target_name: 'repo:agy',
      label: 'Repo',
      session_id: 'sid-opt-1',
      cwd: '/workspace/repo',
      title: 'Initial title',
      adhoc: false,
      state: 'idle',
      loaded: true,
      total_messages: 40,
      window_offset: 38,
      has_more: true,
      messages: [
        { id: 'u-38', role: 'user', text: 'older ask', at: '2026-12-07T18:00:00Z' },
        { id: 'a-39', role: 'assistant', text: 'older reply', at: '2026-12-07T18:01:00Z' },
      ],
      config_options: [
        {
          id: 'model',
          name: 'Model',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Neon' },
            { value: 'gemini-4-carbon', name: 'Carbon' },
          ],
        },
      ],
    }
  }

  it('appends optimistic user bubble immediately, reconciles server user_message + echo with zero duplicates, and rolls back on error', () => {
    const s0 = baseSnap()
    const optMsg: AgyMessage = {
      id: 'opt-1001',
      role: 'user',
      text: 'ship the fix',
      source: 'web',
      at: '2026-12-07T18:05:00Z',
      optimistic: true,
    }
    const s1 = appendOptimisticUserMessage(s0, optMsg)!
    assert.equal(s1.messages.length, 3)
    assert.equal(s1.messages[2].id, 'opt-1001')
    assert.equal(s1.messages[2].optimistic, true)
    assert.equal(s1.messages[0], s0.messages[0])
    assert.equal(s1.messages[1], s0.messages[1])

    // Rollback on POST failure cleanly removes only the failed optimistic bubble
    const rolledBack = removeOptimisticMessage(s1, 'opt-1001')!
    assert.equal(rolledBack.messages.length, 2)
    assert.deepEqual(rolledBack.messages.map((m) => m.id), ['u-38', 'a-39'])

    // Server user_message delta replaces optimistic bubble in place (zero duplicates)
    const s2 = applyDeltaEvents(s1, [
      {
        type: 'user_message',
        payload: {
          message: { id: 'u-server-40', role: 'user', text: 'ship the fix', source: 'web', at: '2026-12-07T18:05:01Z' },
          state: 'working',
          total_messages: 41,
        },
      },
    ])!
    assert.equal(s2.messages.length, 3)
    assert.equal(s2.messages[2].id, 'u-server-40')
    assert.equal(s2.messages[2].optimistic, undefined)
    assert.equal(s2.state, 'working')
    assert.equal(s2.total_messages, 41)

    // Duplicate server echo with different id (e.g. echoed user_message_chunk) does NOT create a second bubble
    const s3 = applyDeltaEvents(s2, [
      {
        type: 'user_message',
        payload: {
          message: { id: 'u-echo-40', role: 'user', text: 'ship the fix', at: '2026-12-07T18:05:02Z' },
        },
      },
    ])!
    assert.equal(s3.messages.length, 3)
    assert.equal(s3.messages.filter((m) => m.text === 'ship the fix').length, 1)

    // After assistant replies, sending the exact same prompt text again IS a new turn and appends cleanly
    const s4 = applyDeltaEvents(s3, [
      { type: 'text_delta', payload: { message_id: 'a-41', text: 'done' } },
      {
        type: 'user_message',
        payload: {
          message: { id: 'u-42', role: 'user', text: 'ship the fix', at: '2026-12-07T18:06:00Z' },
        },
      },
    ])!
    assert.equal(s4.messages.length, 5)
    assert.equal(s4.messages[4].id, 'u-42')
  })

  it('applies meta_update deltas without mutating messages and prepends paginated earlier messages cleanly', () => {
    const s0 = baseSnap()
    const s1 = applyDeltaEvents(s0, [
      {
        type: 'meta_update',
        payload: {
          state: 'working',
          session_title: 'Renamed session',
          queue_depth: 2,
          config_options: [
            {
              id: 'model',
              name: 'Model',
              currentValue: 'gemini-4-carbon',
              options: [
                { value: 'gemini-4-neon', name: 'Neon' },
                { value: 'gemini-4-carbon', name: 'Carbon' },
              ],
            },
          ],
          available_commands: [{ name: '/compact', description: 'Compact context' }],
          usage: { used: 5000, size: 100000 },
          updated_at: '2026-12-07T18:10:00Z',
        },
      },
    ])!
    assert.equal(s1.messages, s0.messages) // exact reference preserved
    assert.equal(s1.state, 'working')
    assert.equal(s1.title, 'Renamed session')
    assert.equal(s1.queue_depth, 2)
    assert.equal(s1.config_options[0].currentValue, 'gemini-4-carbon')
    assert.equal(s1.available_commands?.[0].name, '/compact')
    assert.equal(s1.usage?.used, 5000)

    const s2 = prependEarlierMessages(s1, {
      target_name: 'repo:agy',
      session_id: 'sid-opt-1',
      messages: [
        { id: 'u-36', role: 'user', text: 'earlier 36' },
        { id: 'a-37', role: 'assistant', text: 'earlier 37' },
        { id: 'u-38', role: 'user', text: 'duplicate should be skipped' },
      ],
      window_offset: 36,
      end_offset: 38,
      total_messages: 40,
      has_more: true,
    })!
    assert.deepEqual(
      s2.messages.map((m) => m.id),
      ['u-36', 'a-37', 'u-38', 'a-39'],
    )
    assert.equal(s2.window_offset, 36)
    assert.equal(s2.has_more, true)
  })

  it('transitions state to working immediately on optimistic send, rolls back cleanly, and survives snap === null', () => {
    const s0 = baseSnap()
    assert.equal(s0.state, 'idle')

    const s1 = appendOptimisticUserMessage(
      s0,
      { id: 'opt-99', role: 'user', text: 'go now', source: 'web', at: '2026-12-08T14:00:00Z' },
      'repo:agy',
    )!
    assert.equal(s1.state, 'working')
    assert.equal(s1.messages.length, 3)

    // Rollback on POST /prompt error restores previous idle state
    const rolled = removeOptimisticMessage(s1, 'opt-99', 'idle')!
    assert.equal(rolled.state, 'idle')
    assert.equal(rolled.messages.length, 2)

    // When snap is still null on Send, synthesize a minimal snapshot instead of dropping the bubble
    const early = appendOptimisticUserMessage(
      null,
      { id: 'opt-early', role: 'user', text: 'first prompt', source: 'web', at: '2026-12-08T14:00:05Z' },
      'repo:agy',
    )!
    assert.ok(early)
    assert.equal(early.target_name, 'repo:agy')
    assert.equal(early.state, 'working')
    assert.equal(early.messages.length, 1)
    assert.equal(early.messages[0].text, 'first prompt')

    // Reconciling the real initial SSE snapshot preserves the unconfirmed optimistic bubble and working state
    const reconciled = reconcileSnapshot(early, s0)
    assert.equal(reconciled.session_id, 'sid-opt-1')
    assert.equal(reconciled.state, 'working')
    assert.equal(reconciled.messages.length, 3)
    assert.equal(reconciled.messages[2].id, 'opt-early')
  })
})
