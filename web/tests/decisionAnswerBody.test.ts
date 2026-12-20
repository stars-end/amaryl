import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildAnswerBody,
  formatBindingsPayload,
  parseBindingsPayload,
} from '../src/lib/decisionLayout.ts'
import { answerBodyForCard } from '../src/lib/decisionBindings.ts'

describe('answerBodyForCard', () => {
  it('binds only when the selected option literally matches bind_options', () => {
    const body = answerBodyForCard({
      option: 'Approve',
      bindOptions: ['Approve', 'Hold'],
      bindings: { b: 2, a: 1 },
      note: 'Ship it',
      fallbackBody: 'Approve\n\nunchanged fallback',
    })
    assert.equal(body, buildAnswerBody('Approve', { b: 2, a: 1 }, 'Ship it'))
    assert.equal(body, 'Approve\n[bindings]\n{"a":1,"b":2}\n[/bindings]\n\nShip it')
    assert.deepEqual(parseBindingsPayload(body), { a: 1, b: 2 })

    const fallback = '  Defer\n\nkeep   this  exact\tbody \n'
    assert.equal(
      answerBodyForCard({
        option: 'Defer',
        bindOptions: ['Approve', 'Hold'],
        bindings: { b: 2, a: 1 },
        note: 'Ship it',
        fallbackBody: fallback,
      }),
      fallback,
    )
    for (const option of ['approve', 'Approve ', 'App', 'Approve\n', ' Approve']) {
      assert.equal(
        answerBodyForCard({
          option,
          bindOptions: ['Approve'],
          bindings: { a: 1 },
          note: 'n',
          fallbackBody: fallback,
        }),
        fallback,
        JSON.stringify(option),
      )
    }
  })

  it('returns fallbackBody byte-for-byte when bind_options is absent or empty', () => {
    const fallback = 'Defer\r\n\n  verbatim  \n'
    for (const bindOptions of [undefined, null, [], ['Other']]) {
      assert.equal(
        answerBodyForCard({
          option: 'Defer',
          bindOptions,
          bindings: { a: 1 },
          note: 'note',
          fallbackBody: fallback,
        }),
        fallback,
        JSON.stringify(bindOptions),
      )
    }
  })

  it('places the note after the bindings block when bound and omits it when empty', () => {
    assert.equal(
      answerBodyForCard({
        option: 'Approve',
        bindOptions: ['Approve'],
        bindings: { extra_budget: 180 },
        note: 'Ship it',
        fallbackBody: 'ignored',
      }),
      'Approve\n[bindings]\n{"extra_budget":180}\n[/bindings]\n\nShip it',
    )
    assert.equal(
      answerBodyForCard({
        option: 'Approve',
        bindOptions: ['Approve'],
        bindings: { extra_budget: 180 },
        note: '',
        fallbackBody: 'ignored',
      }),
      'Approve\n[bindings]\n{"extra_budget":180}\n[/bindings]',
    )
    assert.equal(
      answerBodyForCard({
        option: 'Approve',
        bindOptions: ['Approve'],
        bindings: { extra_budget: 180 },
        fallbackBody: 'ignored',
      }),
      'Approve\n[bindings]\n{"extra_budget":180}\n[/bindings]',
    )
    assert.equal(
      answerBodyForCard({
        option: 'Approve',
        bindOptions: ['Approve'],
        bindings: null,
        note: 'Only a note',
        fallbackBody: 'ignored',
      }),
      'Approve\n\nOnly a note',
    )
  })

  it('surfaces payload validation failures instead of falling back', () => {
    assert.throws(
      () =>
        answerBodyForCard({
          option: 'Approve',
          bindOptions: ['Approve'],
          bindings: { amount: Number.NaN },
          fallbackBody: 'ignored',
        }),
      /finite/i,
    )
    const protoPayload = JSON.parse('{"__proto__":1}') as Record<string, unknown>
    assert.throws(
      () =>
        answerBodyForCard({
          option: 'Approve',
          bindOptions: ['Approve'],
          bindings: protoPayload,
          fallbackBody: 'ignored',
        }),
      /__proto__/,
    )
  })

  it('round-trips bound bodies through parseBindingsPayload', () => {
    const bindings = { approvals: { ops: 'hold' }, extra_budget: 180, flags: [true, null] }
    const body = answerBodyForCard({
      option: 'Approve',
      bindOptions: ['Approve'],
      bindings,
      note: 'note',
      fallbackBody: 'ignored',
    })
    assert.deepEqual(parseBindingsPayload(body), bindings)
    assert.equal(formatBindingsPayload(bindings), JSON.stringify(JSON.parse(formatBindingsPayload(bindings))))
  })
})
