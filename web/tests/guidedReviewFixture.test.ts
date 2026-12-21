/**
 * Guided review e2e fixture: the synthetic guide + patch the fixture server
 * serves on `/api/review`. The same fixture feeds the browser gate, so the
 * fixture itself must stay a valid guide over its patch, and the invalid
 * fixture must fail coverage in every named category.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildReviewModel } from '../src/lib/reviewViewerModel.ts'
import {
  REVIEW_GUIDE,
  REVIEW_INVALID_GUIDE,
  REVIEW_PATCH,
  reviewPayload,
} from '../e2e/reviewFixture.mjs'

describe('guided review e2e fixture', () => {
  it('valid fixture covers every patch file exactly once, with multi-hunk, added, deleted, renamed, binary, and unplaced files', () => {
    const model = buildReviewModel(REVIEW_GUIDE, REVIEW_PATCH)
    assert.equal(model.ok, true)
    if (!model.ok) return
    const patchPaths = model.files.map((file) => file.path)
    assert.deepEqual(patchPaths, [
      'src/server/checkout.ts',
      'src/server/pricing.ts',
      'src/legacy/cart.ts',
      'src/client/cartStoreV2.ts',
      'assets/checkout-banner.png',
      'docs/checkout-notes.md',
    ])
    const modified = model.files[0]
    assert.equal(modified.hunks.length, 2, 'the modified file has multiple hunks')
    assert.equal(model.files[1].added, true)
    assert.equal(model.files[2].deleted, true)
    assert.equal(model.files[3].renamed, true)
    assert.equal(model.files[3].oldPath, 'src/client/cartStore.ts')
    assert.equal(model.files[4].binary, true)
    assert.equal(model.chapters.length, 3)
    assert.equal(model.chapters[2].unplaced, true)
    assert.deepEqual(model.chapters[2].files.map((entry) => entry.path), ['docs/checkout-notes.md'])
    assert.deepEqual(model.chapters[0].files.map((entry) => entry.path), [
      'src/server/checkout.ts',
      'src/server/pricing.ts',
      'src/legacy/cart.ts',
    ])
  })

  it('invalid fixture names missing, unknown, and duplicate files', () => {
    const model = buildReviewModel(REVIEW_INVALID_GUIDE, REVIEW_PATCH)
    assert.equal(model.ok, false)
    if (model.ok) return
    assert.equal(model.kind, 'invalid_guide')
    if (model.kind !== 'invalid_guide') return
    assert.deepEqual(model.missing, [
      'src/client/cartStoreV2.ts',
      'assets/checkout-banner.png',
      'docs/checkout-notes.md',
    ])
    assert.deepEqual(model.unknown, ['src/server/ghost.ts'])
    assert.deepEqual(model.duplicate, ['src/server/checkout.ts'])
  })

  it('reviewPayload selects valid, invalid, or notFound and carries the owning session', () => {
    assert.deepEqual(reviewPayload('valid'), { guide: REVIEW_GUIDE, patch: REVIEW_PATCH, session: 'lumen-park:oc' })
    assert.deepEqual(reviewPayload('invalid'), { guide: REVIEW_INVALID_GUIDE, patch: REVIEW_PATCH, session: 'lumen-park:oc' })
    assert.equal(reviewPayload('notFound'), null)
    assert.deepEqual(reviewPayload(''), { guide: REVIEW_GUIDE, patch: REVIEW_PATCH, session: 'lumen-park:oc' })
    assert.deepEqual(reviewPayload('nonsense'), { guide: REVIEW_GUIDE, patch: REVIEW_PATCH, session: 'lumen-park:oc' })
  })
})
