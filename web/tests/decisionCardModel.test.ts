import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  ASK_LAST_VIEWED_KEY,
  buildContextPills,
  detectChangedSinceLastView,
  evaluateLastView,
  evidenceItemsFor,
  lastViewedRevision,
  optionDetailFor,
  rememberLastViewedRevision,
  shouldGuardUnsentNote,
  type StorageLike,
} from '../src/lib/decisionCardModel.ts'

function fakeStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial }
  return {
    data,
    getItem(key: string) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null
    },
    setItem(key: string, value: string) {
      data[key] = value
    },
  }
}

describe('decision card unsent-note guard (bd-hdmub.4.1)', () => {
  it('guards switching asks or another action only while there is an unsent note', () => {
    assert.equal(shouldGuardUnsentNote({ note: 'draft answer', intent: 'switch_ask' }), true)
    assert.equal(shouldGuardUnsentNote({ note: 'draft answer', intent: 'other_action' }), true)
    assert.equal(shouldGuardUnsentNote({ note: 'draft answer', intent: 'submit' }), false)
    assert.equal(shouldGuardUnsentNote({ note: 'draft answer', submitting: true, intent: 'switch_ask' }), false)
    assert.equal(shouldGuardUnsentNote({ note: '   \n', intent: 'switch_ask' }), false)
    assert.equal(shouldGuardUnsentNote({ note: '', intent: 'switch_ask' }), false)
  })

  it('treats an unchanged prefilled draft as not unsent, but a changed one as unsent', () => {
    assert.equal(shouldGuardUnsentNote({ note: 'saved draft', baseline: 'saved draft', intent: 'switch_ask' }), false)
    assert.equal(shouldGuardUnsentNote({ note: 'edited draft', baseline: 'saved draft', intent: 'switch_ask' }), true)
    assert.equal(shouldGuardUnsentNote({ note: '', baseline: 'saved draft', intent: 'other_action' }), false)
  })
})

describe('decision card changed-since-last-view highlight (bd-hdmub.4.1)', () => {
  it('remembers the first view without highlighting, then flags a later revision change once', () => {
    const storage = fakeStorage()
    const first = evaluateLastView({ storage, issueId: 'gate-1', liveUpdatedAt: '2026-01-01T00:00:00Z' })
    assert.equal(first.changed, false)
    assert.equal(lastViewedRevision(storage, 'gate-1'), '2026-01-01T00:00:00Z')

    // After a Discuss turn changed the Bead, returning to the ask highlights it.
    const second = evaluateLastView({ storage, issueId: 'gate-1', liveUpdatedAt: '2026-01-02T00:00:00Z' })
    assert.equal(second.changed, true)
    assert.equal(second.previousUpdatedAt, '2026-01-01T00:00:00Z')
    assert.equal(second.liveUpdatedAt, '2026-01-02T00:00:00Z')
    assert.match(second.reason, /2026-01-01T00:00:00Z/)
    assert.match(second.reason, /2026-01-02T00:00:00Z/)
    assert.equal(lastViewedRevision(storage, 'gate-1'), '2026-01-02T00:00:00Z')

    const third = evaluateLastView({ storage, issueId: 'gate-1', liveUpdatedAt: '2026-01-02T00:00:00Z' })
    assert.equal(third.changed, false)
  })

  it('tracks asks independently, ignores missing revisions, and tolerates bad storage', () => {
    const storage = fakeStorage({ [ASK_LAST_VIEWED_KEY]: '{not json' })
    assert.equal(lastViewedRevision(storage, 'gate-1'), '')
    rememberLastViewedRevision(storage, 'gate-1', 'rev-a')
    rememberLastViewedRevision(storage, 'gate-2', 'rev-b')
    assert.equal(lastViewedRevision(storage, 'gate-1'), 'rev-a')
    assert.equal(lastViewedRevision(storage, 'gate-2'), 'rev-b')
    assert.equal(
      detectChangedSinceLastView({ previousUpdatedAt: 'rev-a', liveUpdatedAt: 'rev-a' }).changed,
      false,
    )
    assert.equal(detectChangedSinceLastView({ previousUpdatedAt: '', liveUpdatedAt: 'rev-a' }).changed, false)
    assert.equal(detectChangedSinceLastView({ previousUpdatedAt: 'rev-a', liveUpdatedAt: '' }).changed, false)
    // Missing storage must not throw.
    const first = evaluateLastView({ storage: null, issueId: 'gate-1', liveUpdatedAt: 'rev-a' })
    assert.equal(first.changed, false)
  })
})

describe('decision card context and structured fields (bd-hdmub.4.1)', () => {
  it('renders nothing for absent fields and omits CI without a PR', () => {
    assert.deepEqual(buildContextPills(null), [])
    assert.deepEqual(buildContextPills({}), [])
    assert.deepEqual(buildContextPills({ blocks: 0, ci: 'passing' }), [])
  })

  it('orders context pills and normalizes reversibility', () => {
    const pills = buildContextPills({
      repo: 'helios',
      epic: 'Helios launch',
      pr: '#412',
      blocks: 2,
      ci: 'passing',
      reversibility: 'irreversible',
    })
    assert.deepEqual(
      pills.map((p) => [p.key, p.label]),
      [
        ['repo', 'helios'],
        ['epic', 'Helios launch'],
        ['pr', '#412'],
        ['blocks', 'Blocks 2'],
        ['ci', 'CI passing'],
        ['reversibility', 'Irreversible'],
      ],
    )
    assert.equal(buildContextPills({ reversibility: 'reversible' })[0].label, 'Reversible')
  })

  it('keys option consequences and tags by exact label and ignores absent entries', () => {
    const details = [
      { label: 'Approve', consequence: 'Lower latency', tags: ['recommended', 'fast'] },
      { label: 'Hold', tags: [] },
    ]
    assert.deepEqual(optionDetailFor(details, 'Approve'), {
      label: 'Approve',
      consequence: 'Lower latency',
      tags: ['recommended', 'fast'],
    })
    assert.equal(optionDetailFor(details, 'Approve '), null)
    assert.equal(optionDetailFor(details, 'Hold'), null)
    assert.equal(optionDetailFor(details, 'Missing'), null)
    assert.equal(optionDetailFor(undefined, 'Approve'), null)
  })

  it('prefers typed evidence and falls back to legacy strings', () => {
    const typed = [{ kind: 'pr', text: '#412', href: 'https://example.com/pr/412' }]
    assert.deepEqual(
      evidenceItemsFor({ evidence_items: typed, evidence: ['legacy'] }),
      typed,
    )
    assert.deepEqual(evidenceItemsFor({ evidence: [' PR #412 ', ''] }), [
      { kind: 'text', text: 'PR #412' },
    ])
  })
})
