import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  formatPT,
  formatPTTooltip,
  getPacificZoneAbbr,
} from '../src/utils/time.ts'
import {
  DEFAULT_NOTIFICATION_COOLDOWN_MS,
  PENDING_TURN_ALERTS_STORAGE_KEY,
  TURN_SEEN_STORAGE_KEY,
  buildNotificationTag,
  computeSessionCueSets,
  createNotificationGate,
  diffNewNeedsGates,
  evaluateTargetTurnCue,
  evaluateWorkerTurnCue,
  isTurnSeen,
  loadPendingTurnAlerts,
  loadTurnSeenMap,
  reconcilePendingTurnAlerts,
  recordTurnSeen,
  savePendingTurnAlerts,
  saveTurnSeenMap,
  type StorageLike,
  type TurnSeenMap,
} from '../src/hooks/sessionNotificationModel.ts'
import type { ReviewTarget, SessionEventPayload } from '../src/types.ts'

describe('Pacific Time formatting (bd-5khg4.15)', () => {
  it('formats same-day timestamps with explicit PT suffix', () => {
    // 2026-12-07T20:48:00Z is 12:48 PM PST
    const sameDayNow = new Date('2026-12-07T22:00:00Z')
    assert.equal(formatPT('2026-12-07T20:48:00Z', { now: sameDayNow }), '12:48 PM PT')
    assert.equal(
      formatPT('2026-12-07T20:48:05Z', { now: sameDayNow, includeSeconds: true }),
      '12:48:05 PM PT',
    )
  })

  it('includes calendar date for prior days and year for prior years', () => {
    const now = new Date('2026-12-08T18:00:00Z')
    assert.equal(formatPT('2026-12-07T20:48:00Z', { now }), 'Dec 7 · 12:48 PM PT')
    assert.equal(formatPT('2025-12-07T20:48:00Z', { now }), 'Dec 7, 2025 · 12:48 PM PT')
  })

  it('distinguishes PST vs PDT in exact zone helpers and tooltips', () => {
    assert.equal(getPacificZoneAbbr('2026-12-07T20:48:00Z'), 'PST')
    assert.equal(getPacificZoneAbbr('2026-07-07T19:48:00Z'), 'PDT')

    const winterTip = formatPTTooltip('2026-12-07T20:48:15Z')
    const summerTip = formatPTTooltip('2026-07-07T19:48:15Z')
    assert.ok(winterTip.includes('PST'), `expected PST in tooltip: ${winterTip}`)
    assert.ok(summerTip.includes('PDT'), `expected PDT in tooltip: ${summerTip}`)
    assert.equal(formatPT(''), '')
    assert.equal(formatPT('not-a-date'), '')
  })
})

describe('Session notification gate, cooldown, dedupe, and suppression (bd-5khg4.16)', () => {
  const baseEvent: SessionEventPayload = {
    source: 'agy',
    target_name: 'alpha:agy',
    label: 'alpha · agy',
    kind: 'turn_complete',
    summary: 'Review complete',
    at: '2026-12-07T20:48:00Z',
  }

  function makeCtx(overrides: Record<string, unknown> = {}) {
    return {
      nowMs: 1_000_000,
      isHidden: true,
      activeVisibleTargets: new Set<string>(),
      mutedLeads: new Set<string>(),
      snoozedAgy: {} as Record<string, number>,
      settledAgy: new Set<string>(),
      resolveOwnerLead: (name: string) => (name === 'alpha:agy' ? 'alpha' : undefined),
      ...overrides,
    }
  }

  it('routes to browser channel when hidden and toast channel when visible on another pane', () => {
    const gate = createNotificationGate()
    const d1 = gate.evaluate(baseEvent, makeCtx({ isHidden: true, nowMs: 1_000_000 }))
    assert.equal(d1.notify, true)
    assert.equal(d1.channel, 'browser')
    assert.equal(d1.tag, buildNotificationTag(baseEvent))
    assert.equal(d1.tag, 'amaryl:alpha:agy:turn_complete')

    const d2 = gate.evaluate(baseEvent, makeCtx({ isHidden: false, nowMs: 1_020_000 }))
    assert.equal(d2.notify, true)
    assert.equal(d2.channel, 'toast')
    assert.equal(d2.actionLabel, 'Open')
  })

  it('enforces per-target 15s cooldown to prevent burst spam', () => {
    const gate = createNotificationGate({ cooldownMs: DEFAULT_NOTIFICATION_COOLDOWN_MS })
    assert.equal(gate.evaluate(baseEvent, makeCtx({ nowMs: 100_000 })).notify, true)
    const burst = gate.evaluate(baseEvent, makeCtx({ nowMs: 110_000 }))
    assert.equal(burst.notify, false)
    assert.equal(burst.reason, 'cooldown')

    // Different target is not blocked by alpha:agy cooldown
    const other = gate.evaluate({ ...baseEvent, target_name: 'beta:agy' }, makeCtx({ nowMs: 110_000 }))
    assert.equal(other.notify, true)

    // After 15s cooldown expires, alpha:agy can notify again
    const afterCooldown = gate.evaluate(baseEvent, makeCtx({ nowMs: 115_000 }))
    assert.equal(afterCooldown.notify, true)
  })

  it('suppresses muted leads, snoozed threads, settled threads, and actively viewed panes', () => {
    const gate = createNotificationGate()
    // Muted owner lead suppresses paired :agy notifications
    const muted = gate.evaluate(baseEvent, makeCtx({ mutedLeads: new Set(['alpha']) }))
    assert.equal(muted.notify, false)
    assert.equal(muted.reason, 'muted')

    // Snoozed target suppresses until expiry
    const snoozed = gate.evaluate(baseEvent, makeCtx({ snoozedAgy: { 'alpha:agy': 1_050_000 } }))
    assert.equal(snoozed.notify, false)
    assert.equal(snoozed.reason, 'snoozed')

    // Settled target suppresses
    const settled = gate.evaluate(baseEvent, makeCtx({ settledAgy: new Set(['alpha:agy']) }))
    assert.equal(settled.notify, false)
    assert.equal(settled.reason, 'settled')

    // Actively viewed target in visible tab suppresses
    const active = gate.evaluate(
      baseEvent,
      makeCtx({ isHidden: false, activeVisibleTargets: new Set(['alpha:agy']) }),
    )
    assert.equal(active.notify, false)
    assert.equal(active.reason, 'active_pane')

    // Hidden tab with same target selected DOES notify (user is in another app/tab)
    const hiddenActive = gate.evaluate(
      baseEvent,
      makeCtx({ isHidden: true, activeVisibleTargets: new Set(['alpha:agy']) }),
    )
    assert.equal(hiddenActive.notify, true)
  })

  it('edge-triggers new Beads needs_you gates with zero alerts on initial hydration', () => {
    const initial = diffNewNeedsGates(null, [
      { id: 'bd-1', title: 'Existing ask' },
      { id: 'bd-2', title: 'Another ask' },
    ])
    assert.equal(initial.added.length, 0)
    assert.deepEqual([...initial.nextSeen].sort(), ['bd-1', 'bd-2'])

    const next = diffNewNeedsGates(initial.nextSeen, [
      { id: 'bd-1', title: 'Existing ask' },
      { id: 'bd-3', title: 'New ask', ask_headline: 'Approve deploy?' },
    ])
    assert.equal(next.added.length, 1)
    assert.equal(next.added[0].kind, 'gate')
    assert.equal(next.added[0].issue_id, 'bd-3')
    assert.equal(next.added[0].summary, 'Approve deploy?')
  })
})

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
  }
}

describe('Persisted (sessionId, lastTurnId) turn-seen cursor and active-session suppression (bd-z77oi)', () => {
  const agyFinished: ReviewTarget = {
    target_name: 'alpha:agy',
    window_label: 'alpha',
    block_id: 'acp:alpha:agy',
    app: 'antigravity',
    state: 'idle',
    delivery_mode: 'agy-acp',
    session_id: 'ses-agy-1',
    last_turn_id: 'turn-101',
    updated_at: '2026-12-14T16:00:00Z',
    last_preview: 'Tests pass.',
  }

  const ocLead: ReviewTarget = {
    target_name: 'alpha:oc',
    window_label: 'alpha',
    block_id: 'oc:alpha',
    app: 'opencode',
    state: 'idle',
    delivery_mode: 'opencode-http',
    session_id: 'ses-oc-1',
    session_url: 'https://board.example/session/ses-oc-1',
    updated_at: '2026-12-14T16:01:00Z',
    workers: [
      {
        session_id: 'ses-w1',
        bead: 'bd-99',
        title: 'worker bd-99',
        active: false,
        session_url: 'https://board.example/session/ses-w1',
        updated_at: '2026-12-14T16:02:00Z',
      },
    ],
  }

  it('persists (sessionId, lastTurnId) cursor in localStorage and invalidates on new turn or new session', () => {
    const storage = createMemoryStorage()
    let seen: TurnSeenMap = loadTurnSeenMap(storage)
    assert.deepEqual(seen, {})

    seen = recordTurnSeen(seen, {
      targetName: 'alpha:agy',
      sessionId: 'ses-agy-1',
      lastTurnId: 'turn-101',
      seenAt: '2026-12-14T16:05:00Z',
    })
    saveTurnSeenMap(seen, storage)

    const raw = storage.getItem(TURN_SEEN_STORAGE_KEY)
    assert.ok(raw)

    // Simulated reload reads exact cursor back
    const reloaded = loadTurnSeenMap(storage)
    assert.equal(
      isTurnSeen(reloaded, { targetName: 'alpha:agy', sessionId: 'ses-agy-1', lastTurnId: 'turn-101' }),
      true,
    )
    // New turn on same session is unseen
    assert.equal(
      isTurnSeen(reloaded, { targetName: 'alpha:agy', sessionId: 'ses-agy-1', lastTurnId: 'turn-102' }),
      false,
    )
    // Same turn id on a different session_id is unseen
    assert.equal(
      isTurnSeen(reloaded, { targetName: 'alpha:agy', sessionId: 'ses-agy-2', lastTurnId: 'turn-101' }),
      false,
    )
  })

  it('suppresses finished-turn cue while actively viewing or running, and restores on navigate away without mark-seen', () => {
    const seen: TurnSeenMap = {}

    // 1. Not viewing, idle -> cue visible
    const awayCue = evaluateTargetTurnCue(agyFinished, {
      turnSeen: seen,
      activeVisibleTargets: new Set(),
      isHidden: false,
    })
    assert.equal(awayCue.hasUnseenTurn, true)
    assert.equal(awayCue.showFinishedCue, true)
    assert.deepEqual(awayCue.ref, {
      targetName: 'alpha:agy',
      sessionId: 'ses-agy-1',
      lastTurnId: 'turn-101',
    })

    // 2. Actively viewing in visible tab -> cue suppressed, but hasUnseenTurn stays true (not marked seen!)
    const viewingCue = evaluateTargetTurnCue(agyFinished, {
      turnSeen: seen,
      activeVisibleTargets: new Set(['alpha:agy']),
      isHidden: false,
    })
    assert.equal(viewingCue.hasUnseenTurn, true)
    assert.equal(viewingCue.showFinishedCue, false)
    assert.equal(viewingCue.suppressedBy, 'active_pane')

    // 3. Tab hidden even with pane selected -> cue is NOT suppressed by active_pane
    const hiddenTabCue = evaluateTargetTurnCue(agyFinished, {
      turnSeen: seen,
      activeVisibleTargets: new Set(['alpha:agy']),
      isHidden: true,
    })
    assert.equal(hiddenTabCue.hasUnseenTurn, true)
    assert.equal(hiddenTabCue.showFinishedCue, true)

    // 4. Switch away without marking seen -> cue is restored immediately
    const afterSwitchAway = evaluateTargetTurnCue(agyFinished, {
      turnSeen: seen,
      activeVisibleTargets: new Set(['beta:oc']),
      isHidden: false,
    })
    assert.equal(afterSwitchAway.hasUnseenTurn, true)
    assert.equal(afterSwitchAway.showFinishedCue, true)

    // 5. Actively running -> cue hidden
    const runningCue = evaluateTargetTurnCue(
      { ...agyFinished, state: 'working' },
      {
        turnSeen: seen,
        activeVisibleTargets: new Set(),
        isHidden: false,
      },
    )
    assert.equal(runningCue.hasUnseenTurn, false)
    assert.equal(runningCue.showFinishedCue, false)
    assert.equal(runningCue.suppressedBy, 'running')
  })

  it('prevents stale badge and re-toast after reload once checked off, while keeping settled/snoozed/muted intact', () => {
    const storage = createMemoryStorage()
    const ocDoneEvent: SessionEventPayload = {
      source: 'opencode',
      target_name: 'alpha:oc',
      label: 'alpha',
      session_id: 'ses-oc-1',
      kind: 'turn_complete',
      turn_id: '2026-12-14T16:01:00Z',
      at: '2026-12-14T16:01:00Z',
      summary: 'Alpha finished',
    }
    const agyDoneEvent: SessionEventPayload = {
      source: 'agy',
      target_name: 'alpha:agy',
      label: 'alpha · agy',
      session_id: 'ses-agy-1',
      kind: 'turn_complete',
      turn_id: 'turn-101',
      at: '2026-12-14T16:00:00Z',
      summary: 'Tests pass.',
    }
    const workerDoneEvent: SessionEventPayload = {
      source: 'opencode',
      target_name: 'worker:ses-w1',
      parent_target: 'alpha:oc',
      label: 'bd-99',
      session_id: 'ses-w1',
      kind: 'turn_complete',
      turn_id: '2026-12-14T16:02:00Z',
      at: '2026-12-14T16:02:00Z',
      summary: 'Worker finished',
    }

    // Persist pending turn alerts
    savePendingTurnAlerts(
      {
        'alpha:oc': ocDoneEvent,
        'alpha:agy': agyDoneEvent,
        'worker:ses-w1': workerDoneEvent,
      },
      storage,
    )
    assert.ok(storage.getItem(PENDING_TURN_ALERTS_STORAGE_KEY))

    // Mark alpha:agy and alpha:oc seen, leave worker unseen
    let seen: TurnSeenMap = {}
    seen = recordTurnSeen(seen, {
      targetName: 'alpha:agy',
      sessionId: 'ses-agy-1',
      lastTurnId: 'turn-101',
    })
    seen = recordTurnSeen(seen, {
      targetName: 'alpha:oc',
      sessionId: 'ses-oc-1',
      lastTurnId: '2026-12-14T16:01:00Z',
    })
    saveTurnSeenMap(seen, storage)

    // Simulate full PWA / desktop reload
    const reloadedSeen = loadTurnSeenMap(storage)
    const reloadedAlerts = reconcilePendingTurnAlerts(
      loadPendingTurnAlerts(storage, reloadedSeen),
      [agyFinished, ocLead],
      reloadedSeen,
    )

    // Checked-off turns are gone from pending alerts; unmarked worker remains
    assert.equal('alpha:agy' in reloadedAlerts, false)
    assert.equal('alpha:oc' in reloadedAlerts, false)
    assert.equal('worker:ses-w1' in reloadedAlerts, true)

    // Gate suppresses re-toast on reload for already-seen turn_complete
    const gate = createNotificationGate()
    const retoast = gate.evaluate(agyDoneEvent, {
      nowMs: 2_000_000,
      isHidden: false,
      activeVisibleTargets: new Set(),
      mutedLeads: new Set(),
      snoozedAgy: {},
      settledAgy: new Set(),
      turnSeen: reloadedSeen,
    })
    assert.equal(retoast.notify, false)
    assert.equal(retoast.reason, 'seen')

    // New turn on alpha:agy bypasses old cursor and notifies
    const newTurnAgy: SessionEventPayload = {
      ...agyDoneEvent,
      turn_id: 'turn-102',
      at: '2026-12-14T16:10:00Z',
    }
    const newToast = gate.evaluate(newTurnAgy, {
      nowMs: 2_000_000,
      isHidden: false,
      activeVisibleTargets: new Set(),
      mutedLeads: new Set(),
      snoozedAgy: {},
      settledAgy: new Set(),
      turnSeen: reloadedSeen,
    })
    assert.equal(newToast.notify, true)

    // Compute cue sets: only worker:ses-w1 shows unread cue (and muted alpha:oc suppresses worker)
    const cues = computeSessionCueSets({
      targets: [agyFinished, ocLead],
      sessionAlerts: reloadedAlerts,
      turnSeen: reloadedSeen,
      activeVisibleTargets: new Set(),
      isHidden: false,
      mutedLeads: new Set(),
      settledAgy: new Set(),
      snoozedAgy: {},
      resolveOwnerLead: (name) => (name === 'worker:ses-w1' || name === 'alpha:agy' ? 'alpha:oc' : undefined),
    })
    assert.equal(cues.unreadAgy.size, 0)
    assert.deepEqual([...cues.unreadTargets], ['worker:ses-w1'])
    assert.equal(cues.unreadSessionsCount, 1)

    // Muting owner lead alpha:oc suppresses badge count & visible alert without mutating turnSeen
    const mutedCues = computeSessionCueSets({
      targets: [agyFinished, ocLead],
      sessionAlerts: reloadedAlerts,
      turnSeen: reloadedSeen,
      activeVisibleTargets: new Set(),
      isHidden: false,
      mutedLeads: new Set(['alpha:oc']),
      settledAgy: new Set(),
      snoozedAgy: {},
      resolveOwnerLead: (name) => (name === 'worker:ses-w1' || name === 'alpha:agy' ? 'alpha:oc' : undefined),
    })
    assert.equal(mutedCues.unacknowledgedCount, 0)
    assert.equal(mutedCues.unreadSessionsCount, 0)

    // Worker running clears stale turn_complete alert
    const runningReconciled = reconcilePendingTurnAlerts(
      reloadedAlerts,
      [
        agyFinished,
        {
          ...ocLead,
          workers: [{ ...ocLead.workers![0], active: true }],
        },
      ],
      reloadedSeen,
    )
    assert.equal('worker:ses-w1' in runningReconciled, false)

    // Direct worker cue evaluation respects active viewing
    const workerViewing = evaluateWorkerTurnCue(ocLead.workers![0], {
      pendingAlert: workerDoneEvent,
      turnSeen: reloadedSeen,
      activeVisibleTargets: new Set(['worker:ses-w1']),
      isHidden: false,
    })
    assert.equal(workerViewing.hasUnseenTurn, true)
    assert.equal(workerViewing.showFinishedCue, false)
    assert.equal(workerViewing.suppressedBy, 'active_pane')
  })
})
