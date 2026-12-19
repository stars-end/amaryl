import { test } from 'node:test'
import assert from 'node:assert/strict'

test('temporary CI proof: deliberately failing web unit test', () => {
  assert.equal(1, 2)
})
