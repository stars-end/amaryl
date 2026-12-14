import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import type { CompactIssue } from '../src/types.ts'
import {
  countCrossFilterMatches,
  formatHonestProgress,
  pruneSelection,
  resolveRowSignal,
  toggleSelectionWithRange,
} from '../src/components/issues/issuesTriageModel.ts'

describe('issuesTriageModel (bd-t5k9v)', () => {
  it('supports single toggle and inclusive Shift-range selection', () => {
    const ids = ['bd-1', 'bd-2', 'bd-3', 'bd-4', 'bd-5']
    const step1 = toggleSelectionWithRange(new Set(), ids, 'bd-2', null, false)
    assert.deepEqual([...step1.nextSelected], ['bd-2'])
    assert.equal(step1.nextAnchor, 'bd-2')

    const step2 = toggleSelectionWithRange(step1.nextSelected, ids, 'bd-4', step1.nextAnchor, true)
    assert.deepEqual([...step2.nextSelected].sort(), ['bd-2', 'bd-3', 'bd-4'])
    assert.equal(step2.nextAnchor, 'bd-2')

    const step3 = toggleSelectionWithRange(step2.nextSelected, ids, 'bd-3', step2.nextAnchor, false)
    assert.deepEqual([...step3.nextSelected].sort(), ['bd-2', 'bd-4'])
  })

  it('prunes selections no longer in visible rows', () => {
    const next = pruneSelection(new Set(['bd-1', 'bd-2', 'bd-3']), ['bd-2', 'bd-4'])
    assert.deepEqual([...next], ['bd-2'])
  })

  it('ranks one dominant signal cleanly per row', () => {
    assert.deepEqual(
      resolveRowSignal({ status: 'in_progress', reviewVerdict: 'HOLD', reason: 'Missing proof' }),
      { text: 'Hold · Missing proof', tone: 'blocked' },
    )
    assert.deepEqual(
      resolveRowSignal({ status: 'open', triageKind: 'blocked', reason: 'Waiting on bd-9' }),
      { text: 'Waiting on bd-9', tone: 'blocked' },
    )
    assert.deepEqual(
      resolveRowSignal({ status: 'closed', humanStatus: 'Closed' }),
      { text: 'Closed', tone: 'muted' },
    )
  })

  it('returns null progress when total is missing or zero and computes exact ratio when known', () => {
    assert.equal(formatHonestProgress(0, 0), null)
    assert.equal(formatHonestProgress(undefined, undefined), null)
    assert.deepEqual(formatHonestProgress(3, 5), { pct: 60, label: '3/5' })
  })

  it('counts matching issues across All for query-preserving empty states', () => {
    const all: CompactIssue[] = [
      { id: 'bd-1', title: 'Fix Colab boot flake', status: 'open', priority: 1, assignee: 'lead-skills' },
      { id: 'bd-2', title: 'Colab drain test', status: 'closed', priority: 2, assignee: '' },
      { id: 'bd-3', title: 'Deleted colab draft', status: 'tombstone', priority: 3, assignee: '' },
    ]
    assert.equal(countCrossFilterMatches(all, 'colab'), 2)
    assert.equal(countCrossFilterMatches(all, 'colab', new Set(['bd-1'])), 1)
    assert.equal(countCrossFilterMatches(all, ''), 0)
  })
})
