import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import type { AgySessionSnapshot } from '../src/types.ts'
import { applyDeltaEvents, reconcileSnapshot } from '../src/hooks/agyStreamState.ts'
import { readWaitingStatus, waitingEqual } from '../src/hooks/agyWaitingStatus.ts'
import {
  formatAgyTargetState,
  formatAgyWaitingBanner,
  resolveAgySessionStatus,
  RETRY_HINT,
  SEND_NOW_WARNING,
} from '../src/views/agySessionStatusModel.ts'

function snap(partial: Partial<AgySessionSnapshot> = {}): AgySessionSnapshot {
  return {
    target_name: 'ws:agy',
    label: 'ws',
    session_id: 'sid-1',
    cwd: '/repo',
    title: 'ws',
    adhoc: false,
    state: 'idle',
    loaded: true,
    messages: [],
    config_options: [],
    ...partial,
  }
}

const TASK = { id: 'tc-bg-1', title: 'npm test', kind: 'execute', status: 'in_progress' }

describe('agy background-task waiting status model', () => {
  it('treats working + background_pending as waiting, never idle or plain working', () => {
    const st = resolveAgySessionStatus({ state: 'working', waiting: readWaitingStatus({ background_pending: true, background_tasks: [TASK] }) })
    assert.equal(st.kind, 'waiting')
    assert.equal(st.busy, true)
    assert.equal(st.canSendNow, true)
    assert.equal(st.backgroundTasks[0].title, 'npm test')
    assert.match(st.hint, /Held until npm test finishes/)
    assert.match(formatAgyWaitingBanner(st), /Waiting on npm test/)
  })

  it('exposes the held prompt and Send now/Retry only while a prompt is held', () => {
    const waiting = readWaitingStatus({
      background_pending: true,
      background_tasks: [TASK],
      held_prompt: { text: 'any update?' },
    })
    const st = resolveAgySessionStatus({ state: 'working', waiting })
    assert.equal(st.heldPrompt, 'any update?')
    assert.equal(st.canSendNow, true)
    assert.match(SEND_NOW_WARNING, /may interrupt the running background task/)

    const noHeld = resolveAgySessionStatus({ state: 'working', waiting: readWaitingStatus({ background_pending: true, background_tasks: [TASK] }) })
    assert.equal(noHeld.heldPrompt, '')
  })

  it('flags stalled only when the server says so and keeps the held prompt', () => {
    const st = resolveAgySessionStatus({
      state: 'working',
      waiting: readWaitingStatus({ background_pending: true, background_tasks: [TASK], held_prompt: { text: 'go?' }, stalled: true }),
    })
    assert.equal(st.kind, 'stalled')
    assert.equal(st.heldPrompt, 'go?')
    assert.equal(st.canRetry, true)
    assert.match(formatAgyWaitingBanner(st), /Stalled/)
    assert.match(RETRY_HINT, /may interrupt the running background task/)
    assert.match(formatAgyWaitingBanner(st), /may interrupt the running background task/)
  })

  it('falls back to plain working / idle / error when no background work is pending', () => {
    assert.equal(resolveAgySessionStatus({ state: 'working' }).kind, 'working')
    assert.equal(resolveAgySessionStatus({ state: 'idle' }).kind, 'idle')
    const err = resolveAgySessionStatus({ state: 'error', error: 'boom', waiting: readWaitingStatus({ background_pending: true }) })
    assert.equal(err.kind, 'error')
    assert.equal(err.canSendNow, false)
  })

  it('formats the sidebar state for waiting sessions', () => {
    assert.equal(formatAgyTargetState('working', true), 'waiting')
    assert.equal(formatAgyTargetState('working', false), 'working')
    assert.equal(formatAgyTargetState('idle', undefined), 'ready')
    assert.equal(formatAgyTargetState('error', false), 'error')
  })
})

describe('agy stream state carries waiting-on-background fields', () => {
  it('reconciles a snapshot that reports waiting instead of idle', () => {
    const prev = snap({ state: 'working' })
    const next = reconcileSnapshot(prev, snap({
      state: 'working',
      active_turns: 0,
      background_pending: true,
      background_tasks: [TASK],
      held_prompt: null,
      stalled: false,
    }))
    assert.equal(next.state, 'working')
    assert.equal(next.waiting?.background_pending, true)
    assert.equal(resolveAgySessionStatus(next).kind, 'waiting')
  })

  it('applies state_update deltas for held prompt, stall and completion', () => {
    let s: AgySessionSnapshot | null = snap({ state: 'working' })
    s = applyDeltaEvents(s, [{ type: 'state_update', payload: { state: 'working', background_pending: true, background_tasks: [TASK], active_turns: 0 } }])
    assert.equal(resolveAgySessionStatus(s!).kind, 'waiting')

    s = applyDeltaEvents(s, [{ type: 'state_update', payload: { held_prompt: { text: 'any update?' } } }])
    assert.equal(s!.waiting?.held_prompt?.text, 'any update?')
    assert.equal(resolveAgySessionStatus(s!).canSendNow, true)

    s = applyDeltaEvents(s, [{ type: 'state_update', payload: { stalled: true } }])
    assert.equal(resolveAgySessionStatus(s!).kind, 'stalled')

    // Task finishes: the held prompt is delivered and the session goes back to a normal turn.
    s = applyDeltaEvents(s, [{ type: 'state_update', payload: { background_pending: false, held_prompt: null, stalled: false, active_turns: 1 } }])
    assert.equal(s!.waiting?.background_pending, false)
    assert.equal(s!.waiting?.held_prompt, null)
    assert.equal(resolveAgySessionStatus(s!).kind, 'working')

    s = applyDeltaEvents(s, [{ type: 'state_update', payload: { state: 'idle', active_turns: 0 } }])
    assert.equal(resolveAgySessionStatus(s!).kind, 'idle')
  })

  it('returns the same snapshot reference when nothing changed', () => {
    const s = snap({ state: 'working', background_pending: true, background_tasks: [TASK] })
    const once = reconcileSnapshot(null, s)
    const again = applyDeltaEvents(once, [{ type: 'state_update', payload: { background_pending: true, background_tasks: [TASK] } }])
    assert.equal(again, once)
    assert.ok(waitingEqual(once.waiting, again.waiting))
  })
})
