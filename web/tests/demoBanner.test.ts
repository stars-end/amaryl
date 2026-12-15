import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEMO_BANNER_DISMISSED_KEY,
  loadDemoBannerDismissed,
  saveDemoBannerDismissed,
  shouldShowDemoBanner,
} from '../src/lib/demoBanner.ts'

describe('demoBanner', () => {
  it('shows only when demo mode is active and not dismissed', () => {
    assert.equal(shouldShowDemoBanner(true, false), true)
    assert.equal(shouldShowDemoBanner(true, true), false)
    assert.equal(shouldShowDemoBanner(false, false), false)
    assert.equal(shouldShowDemoBanner(undefined, false), false)
  })

  it('persists dismissal safely in storage', () => {
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
    }

    assert.equal(loadDemoBannerDismissed(fakeStorage), false)
    saveDemoBannerDismissed(true, fakeStorage)
    assert.equal(store.get(DEMO_BANNER_DISMISSED_KEY), '1')
    assert.equal(loadDemoBannerDismissed(fakeStorage), true)
    saveDemoBannerDismissed(false, fakeStorage)
    assert.equal(loadDemoBannerDismissed(fakeStorage), false)
  })

  it('degrades gracefully when storage throws or is unavailable', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    }
    assert.equal(loadDemoBannerDismissed(null), false)
    assert.equal(loadDemoBannerDismissed(broken), false)
    assert.doesNotThrow(() => saveDemoBannerDismissed(true, null))
    assert.doesNotThrow(() => saveDemoBannerDismissed(true, broken))
  })
})
