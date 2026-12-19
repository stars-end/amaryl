import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  RAIL_PREFS_KEY,
  loadRailPrefs,
  saveRailPrefs,
  withWorkersDisplayMode,
  workersDisplayMode,
} from '../src/shell/sidebarRailModel.ts'
import {
  FEED_AUTO_HIDE_KEY,
  loadFeedAutoHide,
  saveFeedAutoHide,
} from '../src/lib/feedDock.ts'
import {
  TIERS,
  defaultProfile,
  defaultProfiles,
  resetProfile,
  type LayoutTier,
} from '../src/sessions/layoutProfiles.ts'

function memoryStorage() {
  const store = new Map<string, string>()
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  }
}

describe('settings Sidebar & Layout model', () => {
  it('defaults active workers to Needs attention only and maps the choice onto the existing rail fold pref', () => {
    assert.equal(workersDisplayMode({}), 'attention')
    assert.equal(workersDisplayMode({ workers: false }), 'attention')
    assert.equal(workersDisplayMode({ workers: true }), 'all')

    assert.deepEqual(withWorkersDisplayMode({}, 'attention'), { workers: false })
    assert.deepEqual(withWorkersDisplayMode({}, 'all'), { workers: true })
    assert.equal(workersDisplayMode(withWorkersDisplayMode({}, 'all')), 'all')
    assert.equal(workersDisplayMode(withWorkersDisplayMode({}, 'attention')), 'attention')
    // Choosing the display mode keeps every other rail section's fold choice.
    assert.deepEqual(withWorkersDisplayMode({ slots: true, recent: false }, 'all'), {
      slots: true,
      recent: false,
      workers: true,
    })
  })

  it('persists the active workers choice in the existing sidebar sections key', () => {
    assert.equal(RAIL_PREFS_KEY, 'amaryl.sidebar.sections.v1')
    const storage = memoryStorage()
    saveRailPrefs(withWorkersDisplayMode({}, 'all'), storage)
    assert.deepEqual(JSON.parse(storage.store.get(RAIL_PREFS_KEY) ?? '{}'), { workers: true })
    assert.equal(workersDisplayMode(loadRailPrefs(storage)), 'all')
    saveRailPrefs(withWorkersDisplayMode(loadRailPrefs(storage), 'attention'), storage)
    assert.deepEqual(JSON.parse(storage.store.get(RAIL_PREFS_KEY) ?? '{}'), { workers: false })
    assert.equal(workersDisplayMode(loadRailPrefs(storage)), 'attention')
  })

  it('feed rail auto-hide defaults on and persists off/on under its own device key', () => {
    assert.equal(FEED_AUTO_HIDE_KEY, 'amaryl.feed.autoHide.v1')
    const storage = memoryStorage()
    assert.equal(loadFeedAutoHide(storage), true)
    saveFeedAutoHide(false, storage)
    assert.equal(storage.store.get(FEED_AUTO_HIDE_KEY), '0')
    assert.equal(loadFeedAutoHide(storage), false)
    saveFeedAutoHide(true, storage)
    assert.equal(storage.store.get(FEED_AUTO_HIDE_KEY), '1')
    assert.equal(loadFeedAutoHide(storage), true)

    assert.equal(loadFeedAutoHide(null), true)
    const broken = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    }
    assert.equal(loadFeedAutoHide(broken), true)
    assert.doesNotThrow(() => saveFeedAutoHide(false, broken))
    assert.doesNotThrow(() => saveFeedAutoHide(false, null))
  })

  it('resetProfile restores one viewport tier to its default and leaves the other tiers untouched', () => {
    for (const tier of TIERS) {
      const doc = defaultProfiles()
      for (const other of TIERS) {
        doc.profiles[other] = {
          ...doc.profiles[other],
          slots: doc.profiles[other].slots.map((slot, i) =>
            i === 0 ? { ...slot, targetName: `${other}-session`, url: `/session/${other}` } : slot,
          ),
          ...(tier === other ? { sizes: [37, 63] } : {}),
        }
      }
      const before = doc
      const next = resetProfile(doc, tier)
      assert.deepEqual(next.profiles[tier], defaultProfile(tier), `${tier} should reset to its default`)
      for (const other of TIERS) {
        if (other === tier) continue
        assert.equal(next.profiles[other], before.profiles[other], `${tier} reset must not disturb ${other}`)
      }
      assert.notEqual(next, before)
    }
  })

  it('resetProfile is idempotent and keeps a fresh document on every tier default', () => {
    const fresh = defaultProfiles()
    for (const tier of TIERS as LayoutTier[]) {
      const once = resetProfile(fresh, tier)
      const twice = resetProfile(once, tier)
      assert.deepEqual(twice.profiles[tier], defaultProfile(tier))
      assert.deepEqual(twice.profiles, fresh.profiles)
    }
  })
})
