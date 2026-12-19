import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  FEED_CLOSED_KEY,
  FEED_PINNED_KEY,
  initialFeedState,
  isFeedDocked,
  loadFeedPrefs,
  saveFeedClosed,
  saveFeedPinned,
  ULTRA_PX,
  ULTRA_QUERY,
  WIDE_PX,
  WIDE_QUERY,
} from '../src/lib/feedDock.ts'

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8')

describe('feedDock breakpoints', () => {
  it('defines wide and ultra once for JS and Tailwind', () => {
    assert.equal(WIDE_PX, 1800)
    assert.equal(ULTRA_PX, 2200)
    assert.equal(WIDE_QUERY, '(min-width: 1800px)')
    assert.equal(ULTRA_QUERY, '(min-width: 2200px)')
    assert.match(css, /--breakpoint-wide:\s*1800px/)
    assert.match(css, /--breakpoint-ultra:\s*2200px/)
  })

  it('docks only when pinned at wide and above', () => {
    assert.equal(isFeedDocked(true, true), true)
    assert.equal(isFeedDocked(false, true), false)
    assert.equal(isFeedDocked(true, false), false)
  })
})

describe('feedDock persisted pin', () => {
  const store = new Map<string, string>()
  const fakeStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
  }

  it('starts closed below ultra regardless of storage', () => {
    assert.deepEqual(initialFeedState(loadFeedPrefs(fakeStorage), false), { pinned: false, open: false })
    saveFeedPinned(true, fakeStorage)
    assert.deepEqual(initialFeedState(loadFeedPrefs(fakeStorage), false), { pinned: true, open: false })
    store.clear()
  })

  it('docks open by default at ultra with no stored choice', () => {
    assert.deepEqual(loadFeedPrefs(fakeStorage), { pinned: null, closed: false })
    assert.deepEqual(initialFeedState(loadFeedPrefs(fakeStorage), true), { pinned: true, open: true })
  })

  it('remembers an explicit unpin at ultra', () => {
    saveFeedPinned(false, fakeStorage)
    assert.equal(store.get(FEED_PINNED_KEY), '0')
    assert.deepEqual(initialFeedState(loadFeedPrefs(fakeStorage), true), { pinned: false, open: false })
    store.clear()
  })

  it('remembers an explicit close at ultra, and pinning clears it', () => {
    saveFeedClosed(true, fakeStorage)
    assert.equal(store.get(FEED_CLOSED_KEY), '1')
    assert.deepEqual(initialFeedState(loadFeedPrefs(fakeStorage), true), { pinned: true, open: false })
    saveFeedPinned(true, fakeStorage)
    saveFeedClosed(false, fakeStorage)
    assert.deepEqual(initialFeedState(loadFeedPrefs(fakeStorage), true), { pinned: true, open: true })
    store.clear()
  })

  it('survives broken or missing storage', () => {
    assert.deepEqual(loadFeedPrefs(null), { pinned: null, closed: false })
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    assert.deepEqual(loadFeedPrefs(broken), { pinned: null, closed: false })
    assert.doesNotThrow(() => saveFeedPinned(true, broken))
    assert.doesNotThrow(() => saveFeedClosed(true, null))
  })
})

import {
  INBOX_RAIL_DEFAULT_SPLIT,
  INBOX_RAIL_DEFAULT_WIDTH,
  INBOX_RAIL_KEY,
  INBOX_RAIL_MAX_WIDTH,
  INBOX_RAIL_MIN_WIDTH,
  clampRailSplit,
  clampRailWidth,
  defaultRailTab,
  loadRailPrefs,
  resolveRailTab,
  saveRailPrefs,
} from '../src/lib/feedDock.ts'

describe('ultrawide Inbox | Feed rail', () => {
  const store = new Map<string, string>()
  const fakeStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
  }

  it('keeps its own storage key, separate from cockpit slots and legacy feed pin', () => {
    assert.equal(INBOX_RAIL_KEY, 'amaryl.inbox.rail.v1')
    assert.notEqual(INBOX_RAIL_KEY, 'amaryl.cockpit.slots.v3')
    assert.equal(INBOX_RAIL_MIN_WIDTH, 440)
    assert.equal(INBOX_RAIL_MAX_WIDTH, 480)
    assert.equal(INBOX_RAIL_DEFAULT_WIDTH, 460)
    assert.equal(INBOX_RAIL_DEFAULT_SPLIT, 50)
  })

  it('defaults to Inbox when open asks exist and Feed when there are none', () => {
    assert.equal(defaultRailTab(3), 'inbox')
    assert.equal(defaultRailTab(1), 'inbox')
    assert.equal(defaultRailTab(0), 'feed')
    assert.equal(resolveRailTab({ tab: null, width: 460, split: 50 }, 2), 'inbox')
    assert.equal(resolveRailTab({ tab: null, width: 460, split: 50 }, 0), 'feed')
  })

  it('remembers the user tab choice over the polled default', () => {
    assert.equal(resolveRailTab({ tab: 'feed', width: 460, split: 50 }, 2), 'feed')
    assert.equal(resolveRailTab({ tab: 'inbox', width: 460, split: 50 }, 0), 'inbox')
  })

  it('persists tab, width and split under the one key, clamped to bounds', () => {
    saveRailPrefs({ tab: 'feed', width: 999, split: 5 }, fakeStorage)
    const raw = JSON.parse(store.get(INBOX_RAIL_KEY) || '{}')
    assert.deepEqual(raw, { tab: 'feed', width: 480, split: 20 })
    assert.deepEqual(loadRailPrefs(fakeStorage), { tab: 'feed', width: 480, split: 20 })
    assert.equal(clampRailWidth(100), 440)
    assert.equal(clampRailSplit(200), 80)
  })

  it('tolerates missing, plain-string and malformed stored values', () => {
    assert.deepEqual(loadRailPrefs(null), { tab: null, width: 460, split: 50 })
    const plain = { getItem: (k: string) => (k === INBOX_RAIL_KEY ? 'inbox' : null) }
    assert.equal(loadRailPrefs(plain).tab, 'inbox')
    const broken = { getItem: () => '{nope', setItem: () => { throw new Error('denied') } }
    assert.deepEqual(loadRailPrefs(broken), { tab: null, width: 460, split: 50 })
    assert.doesNotThrow(() => saveRailPrefs({ tab: 'feed', width: 460, split: 50 }, null))
  })

  it('renders one tabbed rail at every width, docked at 1600px and above', () => {
    const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
    const rail = readFileSync(new URL('../src/shell/InboxRail.tsx', import.meta.url), 'utf8')
    const needs = readFileSync(new URL('../src/views/NeedsView.tsx', import.meta.url), 'utf8')
    assert.equal((app.match(/<InboxRail\b/g) || []).length, 1)
    assert.match(app, /const railDocked = !isRailOverlayWidth && feedOpen/)
    assert.match(app, /const railOverlay = isRailOverlayWidth && feedOpen/)
    // The legacy standalone feed drawer never renders beside the tabbed rail.
    assert.doesNotMatch(app, /feedNode\(false\)/)
    assert.doesNotMatch(app, /\{feedDocked && feedNode\(true\)\}/)
    // The overlay hides the docked pin control and never writes the pinned preference.
    assert.match(rail, /\{!overlay && \(/)
    assert.match(rail, /aria-label="Unpin feedbar"/)
    // The overlay guards key on the viewport width, never on `railOverlay`: the overlay is only open
    // *after* the toggle, so `if (!railOverlay) saveFeedClosed(feedOpen)` wrote the docked "closed"
    // preference on every overlay open. A width guard is true before and after the toggle.
    assert.match(app, /const unpinInboxRail = useCallback\(\(\) => \{[\s\S]*?if \(isRailOverlayWidth\) return/)
    assert.match(app, /const toggleFeed = useCallback\(\(\) => \{\s*if \(!isRailOverlayWidth\) saveFeedClosed\(feedOpen\)/)
    assert.doesNotMatch(app, /if \(!railOverlay\) saveFeedClosed/)
    assert.doesNotMatch(app, /if \(railOverlay\) return/)
    assert.match(rail, /direction="vertical"/)
    assert.match(rail, /INBOX_RAIL_KEY/)
    assert.match(rail, /role="tab"/)
    assert.match(rail, /aria-selected=\{tab === 'inbox'\}/)
    assert.match(rail, /aria-selected=\{tab === 'feed'\}/)
    assert.match(needs, /grid-cols-\[340px_minmax\(0,1fr\)\]/)
    // v1.1: one Needs Decision list (no Priority / Everything else buckets) plus a collapsed
    // "Withdrawn by owner" strip with a 1-tap dismiss, next to the Answered strip.
    assert.doesNotMatch(needs, /aria-label="Priority"/)
    assert.doesNotMatch(needs, /aria-label="Everything else"/)
    assert.match(needs, /aria-label="Needs Decision" data-testid="inbox-priority"/)
    assert.match(needs, /aria-label="Withdrawn by owner" data-testid="inbox-withdrawn"/)
    assert.match(needs, /data-testid="inbox-withdrawn-dismiss"/)
    assert.match(needs, /aria-label="Answered"/)
  })
})
