/**
 * keepDraft across refreshes: the per-ask localStorage draft model. Pure tests
 * cover storage validation, pruning and restoration against the current card's
 * artifacts; the AskView tests in askDraftView.test.ts cover the real card.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  ASK_DRAFT_KEY,
  clearAskDraft,
  loadAskDraft,
  restoreBindingDraft,
  saveAskDraft,
} from '../src/lib/askDraft.ts'
import type { BindingDraft } from '../src/lib/decisionBindings.ts'

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
    removeItem: (key: string) => {
      map.delete(key)
    },
    raw: () => map.get(ASK_DRAFT_KEY) ?? null,
  }
}

const PICKER_VIEW = {
  layout: null,
  artifacts: [
    {
      id: 'pick',
      kind: 'param_picker',
      title: 'Budget',
      bind_options: ['Run once'],
      params: [
        { key: 'amount', label: 'Amount', type: 'int', min: 0, max: 500, step: 10, default: 180 },
        { key: 'dry_run', label: 'Dry run', type: 'bool', default: false },
      ],
    },
  ],
  resolved_live: {},
  warnings: [],
}

describe('ask draft storage', () => {
  it('round-trips one draft per ask and never leaks across asks', () => {
    const storage = fakeStorage()
    const first: BindingDraft = { pick: { amount: 240, dry_run: true } }
    saveAskDraft(storage, 'fx-gate-a', { note: 'my note', choiceKey: 'other', bindings: first })
    saveAskDraft(storage, 'fx-gate-b', { note: 'other note', choiceKey: 'opt:1', bindings: {} })

    assert.deepEqual(loadAskDraft(storage, 'fx-gate-a'), {
      note: 'my note',
      choiceKey: 'other',
      bindings: first,
    })
    assert.deepEqual(loadAskDraft(storage, 'fx-gate-b'), {
      note: 'other note',
      choiceKey: 'opt:1',
      bindings: {},
    })
    assert.equal(loadAskDraft(storage, 'fx-gate-c'), null)

    clearAskDraft(storage, 'fx-gate-a')
    assert.equal(loadAskDraft(storage, 'fx-gate-a'), null)
    assert.equal(loadAskDraft(storage, 'fx-gate-b')?.note, 'other note')
  })

  it('ignores malformed JSON, wrong shapes and unsafe keys without throwing', () => {
    for (const raw of ['{not json', 'null', '[]', '"text"', '42']) {
      const storage = fakeStorage({ [ASK_DRAFT_KEY]: raw })
      assert.equal(loadAskDraft(storage, 'fx-gate-a'), null, raw)
    }
    const storage = fakeStorage({
      [ASK_DRAFT_KEY]: JSON.stringify({
        __proto__: { note: 'polluted' },
        constructor: { note: 'polluted' },
        prototype: { note: 'polluted' },
        'fx-gate-a': {
          note: 42,
          choiceKey: { bad: true },
          bindings: { pick: { amount: '240', dry_run: 'yes' }, ghost: { x: 1 } },
        },
        'fx-gate-b': {
          note: '  keep spaces  ',
          choiceKey: 'opt:1',
          bindings: ['not', 'an', 'object'],
        },
      }),
    })
    assert.deepEqual(loadAskDraft(storage, 'fx-gate-a'), {
      note: '',
      choiceKey: null,
      bindings: { pick: { amount: '240', dry_run: 'yes' }, ghost: { x: 1 } },
    })
    assert.deepEqual(loadAskDraft(storage, 'fx-gate-b'), {
      note: '  keep spaces  ',
      choiceKey: 'opt:1',
      bindings: {},
    })
    assert.equal(({} as Record<string, unknown>).note, undefined, 'storage never pollutes Object.prototype')
  })

  it('falls back to an empty map when storage throws or removeItem is absent', () => {
    const throwing = {
      getItem: () => {
        throw new Error('storage disabled')
      },
      setItem: () => {
        throw new Error('quota')
      },
    }
    assert.equal(loadAskDraft(throwing, 'fx-gate-a'), null)
    assert.doesNotThrow(() => saveAskDraft(throwing, 'fx-gate-a', { note: 'n', choiceKey: null, bindings: {} }))
    assert.doesNotThrow(() => clearAskDraft(throwing, 'fx-gate-a'))

    const map = new Map<string, string>()
    const noRemove = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value)
      },
    }
    saveAskDraft(noRemove, 'fx-gate-a', { note: 'n', choiceKey: null, bindings: {} })
    clearAskDraft(noRemove, 'fx-gate-a')
    assert.equal(loadAskDraft(noRemove, 'fx-gate-a'), null)
  })

  it('prunes the oldest entries so the storage key stays bounded', () => {
    const storage = fakeStorage()
    for (let i = 0; i < 60; i += 1) {
      saveAskDraft(storage, `fx-gate-${i}`, { note: `note ${i}`, choiceKey: null, bindings: {} })
    }
    assert.ok(loadAskDraft(storage, 'fx-gate-59'), 'the newest draft stays')
    assert.equal(loadAskDraft(storage, 'fx-gate-0'), null, 'the oldest draft is pruned')
    const parsed = JSON.parse(storage.raw() || '{}')
    assert.ok(Object.keys(parsed).length <= 40)
  })
})

describe('restoreBindingDraft', () => {
  it('restores only the current artifacts and coerces/clamps stored values over defaults', () => {
    const restored = restoreBindingDraft(PICKER_VIEW, {
      pick: { amount: 999, dry_run: true, unknown: 'ignored' },
      staleArtifact: { amount: 1 },
    })
    assert.deepEqual(restored, { pick: { amount: 500, dry_run: true } })
  })

  it('falls back to defaults for malformed or missing entries', () => {
    assert.deepEqual(restoreBindingDraft(PICKER_VIEW, null), { pick: { amount: 180, dry_run: false } })
    assert.deepEqual(restoreBindingDraft(PICKER_VIEW, { pick: { amount: 'nope', dry_run: 'maybe' } }), {
      pick: { amount: 180, dry_run: false },
    })
    assert.deepEqual(restoreBindingDraft(PICKER_VIEW, { pick: [] as unknown as Record<string, unknown> }), {
      pick: { amount: 180, dry_run: false },
    })
  })
})
