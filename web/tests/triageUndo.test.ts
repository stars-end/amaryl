/**
 * Needs Decision triage polish: Defer and Not needed only get a 5s undo window.
 * Nothing else (answers, approvals, Red Zone commitments, Park) may ride this
 * timer. Leaving the page/route cancels the pending write; nothing is sent.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  TRIAGE_UNDO_MS,
  createTriageUndoQueue,
  describePendingTriage,
  isUndoableTriageKind,
} from '../src/lib/triageUndo.ts'

function fakeTimers() {
  let next = 1
  const pending = new Map<number, { fn: () => void; at: number }>()
  let now = 0
  return {
    handles: {
      setTimeout: (fn: () => void, ms: number) => {
        const id = next++
        pending.set(id, { fn, at: now + ms })
        return id
      },
      clearTimeout: (id: number) => {
        pending.delete(id)
      },
    },
    advance(ms: number) {
      now += ms
      for (const [id, entry] of [...pending.entries()]) {
        if (entry.at <= now) {
          pending.delete(id)
          entry.fn()
        }
      }
    },
    pendingCount: () => pending.size,
    now: () => now,
  }
}

describe('triage undo window', () => {
  it('is 5s and applies to Defer and Not needed only', () => {
    assert.equal(TRIAGE_UNDO_MS, 5000)
    assert.equal(isUndoableTriageKind('defer'), true)
    assert.equal(isUndoableTriageKind('not_needed'), true)
    for (const kind of ['answer', 'approve', 'approval', 'park', 'dismiss', 'question', 'red_zone', '']) {
      assert.equal(isUndoableTriageKind(kind), false, kind)
    }
  })

  it('uses pending-tense toast copy while the 5s undo window is open', () => {
    assert.equal(describePendingTriage('defer', 'fx-gate-p0'), 'Deferring fx-gate-p0 in 5s')
    assert.equal(describePendingTriage('not_needed', 'fx-gate-p0'), 'Marking Not needed in 5s')
  })

  it('sends only after the full 5s pass without undo, and exactly once', () => {
    const timers = fakeTimers()
    const queue = createTriageUndoQueue(timers.handles)
    let runs = 0
    queue.schedule('defer', 'fx-gate-p0', { run: () => { runs += 1 } })
    timers.advance(4999)
    assert.equal(runs, 0, 'nothing is written during the undo window')
    assert.equal(queue.isPending(), true)
    timers.advance(1)
    assert.equal(runs, 1)
    assert.equal(queue.isPending(), false)
    timers.advance(10000)
    assert.equal(runs, 1, 'a fired action never replays')
  })

  it('undo cancels the pending write and resolves the waiter as cancelled', () => {
    const timers = fakeTimers()
    const queue = createTriageUndoQueue(timers.handles)
    let runs = 0
    let cancelled = 0
    const undo = queue.schedule('not_needed', 'fx-gate-red', {
      run: () => { runs += 1 },
      onCancel: () => { cancelled += 1 },
    })
    timers.advance(2000)
    assert.equal(undo(), true)
    assert.equal(undo(), false, 'a second undo is a no-op')
    assert.equal(cancelled, 1)
    assert.equal(queue.isPending(), false)
    timers.advance(10000)
    assert.equal(runs, 0)
    assert.equal(cancelled, 1)
  })

  it('scheduling a new action cancels the previous one without writing it', () => {
    const timers = fakeTimers()
    const queue = createTriageUndoQueue(timers.handles)
    const order: string[] = []
    queue.schedule('defer', 'a', {
      run: () => { order.push('run:a') },
      onCancel: () => { order.push('cancel:a') },
    })
    timers.advance(1000)
    queue.schedule('not_needed', 'b', {
      run: () => { order.push('run:b') },
      onCancel: () => { order.push('cancel:b') },
    })
    assert.deepEqual(order, ['cancel:a'])
    timers.advance(5000)
    assert.deepEqual(order, ['cancel:a', 'run:b'])
    assert.equal(queue.pendingKind(), null)
  })

  it('leaving the page or route (cancelAll) cancels every pending write, never loses or duplicates one', () => {
    const timers = fakeTimers()
    const queue = createTriageUndoQueue(timers.handles)
    let runs = 0
    let cancelled = 0
    queue.schedule('defer', 'fx-gate-p0', {
      run: () => { runs += 1 },
      onCancel: () => { cancelled += 1 },
    })
    timers.advance(4999)
    queue.cancelAll()
    assert.equal(cancelled, 1)
    assert.equal(queue.isPending(), false)
    timers.advance(10000)
    assert.equal(runs, 0, 'nothing is written after leaving the page')
    assert.equal(queue.pendingKind(), null)
  })

  it('accepts an explicit window for tests but defaults to 5s', () => {
    const timers = fakeTimers()
    const queue = createTriageUndoQueue(timers.handles)
    let runs = 0
    queue.schedule('defer', 'x', { run: () => { runs += 1 } })
    assert.equal(timers.pendingCount(), 1)
    assert.equal(timers.now(), 0)
    timers.advance(TRIAGE_UNDO_MS)
    assert.equal(runs, 1)
  })
})
