import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { canMarkNotNeeded, describeNotNeeded, NOT_NEEDED_LABEL } from '../src/lib/notNeededModel.ts'

describe('Not needed label', () => {
  it('is offered for any ask or push with an id, answered or not, unless a label is in flight', () => {
    assert.equal(NOT_NEEDED_LABEL, 'not_needed')
    assert.equal(canMarkNotNeeded('bd-abc.1', false), true)
    assert.equal(canMarkNotNeeded('bd-abc.1', true), false, 'one tap at a time')
    assert.equal(canMarkNotNeeded('', false), false)
    assert.equal(canMarkNotNeeded(null, false), false)
    assert.equal(canMarkNotNeeded('   ', false), false)
  })

  it('describes the result without echoing any ask text', () => {
    assert.equal(describeNotNeeded({ ok: true, id: 'x' }), 'Marked Not needed.')
    assert.equal(describeNotNeeded({ ok: true, id: 'x', duplicate: true }), 'Already marked Not needed.')
    assert.equal(describeNotNeeded({ ok: false, message: 'Labels are off' }), 'Labels are off')
    assert.equal(describeNotNeeded({ ok: false }), 'Could not label.')
  })
})
