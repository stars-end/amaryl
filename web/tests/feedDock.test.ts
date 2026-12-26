import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { ArtifactManifest } from '../src/lib/artifactsGallery.ts'
import {
  ARTIFACT_FOLLOW_PINNED_KEY,
  artifactFollowsByDefault,
  loadArtifactFollowPin,
  saveArtifactFollowPin,
  resolveSidePaneContent,
  sessionFollowToggleVisible,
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
  INBOX_RAIL_DEFAULT_WIDTH,
  INBOX_RAIL_EXPANDED_WIDTH,
  INBOX_RAIL_KEY,
  INBOX_RAIL_MAX_WIDTH,
  INBOX_RAIL_MIN_WIDTH,
  RAIL_DOCK_MIN_PX,
  RAIL_EXPAND_QUERY,
  RAIL_TAB_KEY,
  clampRailWidth,
  loadRailPrefs,
  loadRailTab,
  normalizeRailTab,
  railRenderWidth,
  saveRailPrefs,
  saveRailTab,
} from '../src/lib/feedDock.ts'

describe('right rail width prefs', () => {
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
  })

  it('persists width under the one key, clamped to bounds', () => {
    saveRailPrefs({ width: 999 }, fakeStorage)
    const raw = JSON.parse(store.get(INBOX_RAIL_KEY) || '{}')
    assert.deepEqual(raw, { width: 480 })
    assert.deepEqual(loadRailPrefs(fakeStorage), { width: 480 })
    assert.equal(clampRailWidth(100), 440)
    assert.equal(clampRailWidth('475'), 475)
    assert.equal(clampRailWidth('nope'), 460)
  })

  it('tolerates missing, legacy tab/split, plain and malformed stored values', () => {
    assert.deepEqual(loadRailPrefs(null), { width: 460 })
    const legacy = { getItem: (k: string) => (k === INBOX_RAIL_KEY ? JSON.stringify({ tab: 'feed', width: 470, split: 30 }) : null) }
    assert.deepEqual(loadRailPrefs(legacy), { width: 470 })
    const plain = { getItem: (k: string) => (k === INBOX_RAIL_KEY ? 'inbox' : null) }
    assert.deepEqual(loadRailPrefs(plain), { width: 460 })
    const broken = { getItem: () => '{nope', setItem: () => { throw new Error('denied') } }
    assert.deepEqual(loadRailPrefs(broken), { width: 460 })
    assert.doesNotThrow(() => saveRailPrefs({ width: 460 }, null))
  })

  it('expands to ~720px for the session only and restores the founder\'s own docked width', () => {
    assert.equal(INBOX_RAIL_EXPANDED_WIDTH, 720)
    // Expanded, the rail renders the expanded width whatever the docked preference is;
    // the preference itself is never touched, so restoring reads the founder's width back.
    const prefs = { width: 455 }
    assert.equal(railRenderWidth(prefs, true), 720)
    assert.deepEqual(prefs, { width: 455 })
    assert.equal(railRenderWidth(prefs, false), 455)
    assert.equal(railRenderWidth({ width: 999 }, false), 480)
    assert.equal(railRenderWidth({ width: 12 }, false), 440)
    // Nothing about the expansion is stored: saving the docked prefs never widens them.
    store.clear()
    assert.equal(railRenderWidth(loadRailPrefs(fakeStorage), true), 720)
    assert.equal(store.size, 0)
  })

  it('offers the expansion in the ultrawide tier alone, where the main view keeps room', () => {
    // One query for the tier: the toggle and the rail's rendered width follow the same
    // breakpoint the layout profiles already use, so the two cannot drift apart.
    assert.equal(RAIL_EXPAND_QUERY, ULTRA_QUERY)
    assert.equal(RAIL_EXPAND_QUERY, '(min-width: 2200px)')
    // The ultrawide tier sits above the 1600px dock threshold, so the laptop tier's docked
    // rail (1600-2199px) and every overlay width keep the docked width and offer no toggle.
    // At the tier's first pixel the main view keeps 2200 - 220 (sidebar) - 720 = 1260px
    // beside the expanded rail, above the conversation pane's 780px floor.
    assert.ok(ULTRA_PX > RAIL_DOCK_MIN_PX)
    assert.equal(ULTRA_PX - 220 - INBOX_RAIL_EXPANDED_WIDTH, 1260)
  })

  it('renders one unified inbox rail at every width, docked at 1600px and above', () => {
    const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
    const rail = readFileSync(new URL('../src/shell/InboxRail.tsx', import.meta.url), 'utf8')
    const needs = readFileSync(new URL('../src/views/NeedsView.tsx', import.meta.url), 'utf8')
    assert.equal((app.match(/<InboxRail\b/g) || []).length, 1)
    assert.match(app, /const railDocked = !isRailOverlayWidth && feedOpen/)
    assert.match(app, /const railOverlay = isRailOverlayWidth && feedOpen/)
    // The legacy standalone feed drawer never renders beside the rail. The FeedDrawer is
    // mounted exactly once, and only as the rail's embedded Feed pane (railTabs.test.ts).
    assert.equal((app.match(/<FeedDrawer\b/g) || []).length, 1)
    const feedDrawerMount = app.slice(app.indexOf('<FeedDrawer'), app.indexOf('<FeedDrawer') + 400)
    assert.match(feedDrawerMount, /\bembedded\b/)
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
    // The rail renders the unified inbox stacked: list above pane. Its header carries the
    // Inbox | Feed tab strip and the Artifacts link beside it (railTabs.test.ts); the resizable
    // two-panel split it once had is gone for good.
    assert.match(rail, /INBOX_RAIL_KEY/)
    assert.match(rail, /<UnifiedInboxView[\s\S]*?layout="stacked"/)
    assert.match(rail, /role="tablist"/)
    assert.doesNotMatch(rail, /PanelGroup/)
    assert.match(needs, /grid-cols-\[340px_minmax\(0,1fr\)\]/)
    // v1.1: one Needs Decision list (no Priority / Everything else buckets) plus a collapsed
    // "Withdrawn by owner" strip with a 1-tap dismiss, next to the Answered strip.
    assert.doesNotMatch(needs, /aria-label="Priority"/)
    assert.doesNotMatch(needs, /aria-label="Everything else"/)
    assert.match(needs, /aria-label="Needs Decision" data-testid="inbox-priority"/)
    assert.match(needs, /aria-label="Withdrawn by owner" data-testid="inbox-withdrawn"/)
    assert.match(needs, /data-testid="inbox-withdrawn-dismiss"/)
    assert.match(needs, /aria-label="Answered"/)
    // The expand toggle: session-only state beside the rail prefs (never stored), gated by
    // the viewport. It flips that state directly: a width change keeps the rail card mounted
    // on its ask, so it has nothing to guard against. The note guard stays the row switch's.
    assert.match(app, /const \[railExpanded, setRailExpanded\] = useState\(false\)/)
    assert.doesNotMatch(app, /saveRailPrefs\(\{[^}]*expanded/)
    assert.match(app, /const railIsExpanded = railExpanded && canExpandRailHere/)
    assert.match(app, /const hasExpandRoom = useMedia\(RAIL_EXPAND_QUERY\)/)
    assert.match(app, /const canExpandRailHere = !isRailOverlayWidth && hasExpandRoom/)
    assert.match(app, /const toggleRailExpanded = useCallback\(\(\) => setRailExpanded\(\(v\) => !v\), \[\]\)/)
    assert.doesNotMatch(app, /const toggleRailExpanded = useCallback\(\(\) => \{/, 'the toggle must not go through the rail card\'s note guard: it would prompt "Discard note and continue" for a width change and wipe the note on confirm')
    // The row switch really does replace the ask, so that is what the guard is for.
    assert.match(app, /onSelect=\{\(key\) => \{[\s\S]*?if \(railNavGuardRef\.current\) railNavGuardRef\.current\(proceed\)[\s\S]*?else proceed\(\)/)
    assert.match(app, /if \(e\.key === 'Escape' && railDocked && !e\.defaultPrevented && restoreRailWidth\(\)\)/)
    // The docked restore sits after the dialog bail, so an open dialog keeps Esc...
    const dialogBail = app.indexOf("if (document.querySelector('dialog[open]')) return")
    const dockedEsc = app.indexOf("if (e.key === 'Escape' && railDocked && !e.defaultPrevented && restoreRailWidth())")
    assert.ok(dialogBail > 0 && dialogBail < dockedEsc, 'the docked-rail Esc must come after the dialog bail')
    // ...and defers to a key a dialog already consumed: Radix closes on Esc at the document
    // before this window listener runs, so by then `dialog[open]` is gone and the bail alone
    // would let the same Esc that dismissed the note guard also restore the rail's width. So
    // a guard a row click opened takes the first Esc, and the second is the rail's.
    assert.match(app, /railDocked && !e\.defaultPrevented && restoreRailWidth\(\)/)
    assert.match(app, /<InboxRail[\s\S]*?expanded=\{railExpanded\}/)
    assert.match(app, /expandable=\{canExpandRailHere\}/)
    assert.match(app, /onToggleExpanded=\{toggleRailExpanded\}/)
    // The rail is expanded only when it both can (not an overlay, room to expand) and was
    // chosen to be; a viewport without room hides the toggle rather than offering a dead one.
    assert.match(rail, /const canExpand = !overlay && expandable/)
    assert.match(rail, /const isExpanded = canExpand && expanded/)
    assert.match(rail, /style=\{\{ width: overlay \? `min\(\$\{width\}px, 100vw\)` : renderWidth \}\}/)
    // The toggle is a docked-only, labelled, state-reporting button; the overlay never offers it.
    assert.match(rail, /\{canExpand && \([\s\S]*?data-testid="inbox-rail-expand"[\s\S]*?aria-pressed=\{isExpanded\}/)
    assert.match(rail, /aria-label=\{isExpanded \? 'Restore rail width' : 'Expand rail'\}/)
    assert.match(rail, /data-expanded=\{isExpanded \? 'true' : undefined\}/)
    // The resize edge is never a dead drag while expanded: it takes no drags, and says so.
    assert.match(rail, /const startResize = \(e: ReactPointerEvent<HTMLDivElement>\) => \{\s*if \(isExpanded\) return/)
    assert.match(rail, /aria-disabled=\{isExpanded \|\| undefined\}/)
    assert.match(rail, /!isExpanded && 'cursor-col-resize'/)
  })
})

describe('right rail pane prefs', () => {
  // The pane is Inbox or Feed and nothing else. Artifacts is a route: the rail's link to it
  // is marked while #/artifacts shows, and the pane stays whatever the founder chose.
  const store = new Map<string, string>()
  const fakeStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
  }
  const of = (raw: string | null) => ({ getItem: (k: string) => (k === RAIL_TAB_KEY ? raw : null) })

  it('keeps its own storage key, apart from the width pref', () => {
    assert.equal(RAIL_TAB_KEY, 'amaryl.inbox.rail.tab.v1')
    assert.notEqual(RAIL_TAB_KEY, INBOX_RAIL_KEY)
  })

  it('remembers the chosen pane across a reload', () => {
    store.clear()
    assert.equal(loadRailTab(fakeStorage), 'inbox', 'no stored choice reads as Inbox')
    saveRailTab('feed', fakeStorage)
    assert.equal(store.get(RAIL_TAB_KEY), 'feed')
    assert.equal(loadRailTab(fakeStorage), 'feed')
    saveRailTab('inbox', fakeStorage)
    assert.equal(loadRailTab(fakeStorage), 'inbox')
    store.clear()
  })

  it('reads anything that is not a pane as Inbox, so the rail always has a pane to show', () => {
    // `artifacts` was written by an earlier build of the tab strip. It is a route, not a
    // pane: left standing it would name a panel the rail does not render.
    assert.equal(normalizeRailTab('artifacts'), 'inbox')
    assert.equal(loadRailTab(of('artifacts')), 'inbox')
    for (const junk of ['', 'nope', 'INBOX', 'feed ', 'null', '[object Object]']) assert.equal(loadRailTab(of(junk)), 'inbox', JSON.stringify(junk))
    assert.equal(loadRailTab(of(null)), 'inbox')
    assert.equal(loadRailTab(null), 'inbox', 'no storage at all')
    const broken = { getItem: () => { throw new Error('denied') } }
    assert.equal(loadRailTab(broken), 'inbox', 'unreadable storage reads as Inbox')
    assert.doesNotThrow(() => saveRailTab('inbox', null))
    assert.doesNotThrow(() => saveRailTab('feed', broken))
  })
})

describe('Artifact pane auto-follow pin', () => {
  const store = new Map<string, string>()
  const fakeStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
  }

  it('keeps its own storage key and remembers the choice across a reload', () => {
    store.clear()
    assert.equal(ARTIFACT_FOLLOW_PINNED_KEY, 'amaryl.artifact.follow.v1')
    assert.equal(loadArtifactFollowPin(fakeStorage), null, 'untouched reads as null')
    saveArtifactFollowPin(true, fakeStorage)
    assert.equal(store.get(ARTIFACT_FOLLOW_PINNED_KEY), '1')
    assert.equal(loadArtifactFollowPin(fakeStorage), true)
    saveArtifactFollowPin(false, fakeStorage)
    assert.equal(loadArtifactFollowPin(fakeStorage), false)
    store.clear()
  })

  it('reads junk, a missing key and unreadable storage as untouched, and saving never throws', () => {
    const of = (raw: string | null) => ({ getItem: (k: string) => (k === ARTIFACT_FOLLOW_PINNED_KEY ? raw : null) })
    for (const junk of ['', 'yes', 'TRUE ', '0 ', '[object Object]']) assert.equal(loadArtifactFollowPin(of(junk)), null, JSON.stringify(junk))
    assert.equal(loadArtifactFollowPin(of(null)), null)
    assert.equal(loadArtifactFollowPin(null), null, 'no storage at all')
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    assert.equal(loadArtifactFollowPin(broken), null)
    assert.doesNotThrow(() => saveArtifactFollowPin(true, broken))
  })

  it('follows by default on an ultrawide only, and the stored choice always wins', () => {
    assert.equal(artifactFollowsByDefault(null, 3440), true, 'untouched on a 3440 ultrawide: on')
    assert.equal(artifactFollowsByDefault(null, ULTRA_PX), true, 'the first ultrawide pixel')
    assert.equal(artifactFollowsByDefault(null, ULTRA_PX - 1), false, 'just below it: off')
    assert.equal(artifactFollowsByDefault(null, 1440), false, 'untouched on a laptop: off')
    assert.equal(artifactFollowsByDefault(null, 390), false, 'untouched on a phone: off')
    assert.equal(artifactFollowsByDefault(true, 390), true, 'pinned on stays on wherever there is room')
    assert.equal(artifactFollowsByDefault(false, 3440), false, 'pinned off stays off')
  })

  it('offers the toolbar follow toggle only while the pane is closed beside a desktop session', () => {
    assert.equal(sessionFollowToggleVisible({ onSessionRoute: true, paneOpen: false, workspaceWidth: 1440 }), true, 'laptop, pane closed')
    assert.equal(sessionFollowToggleVisible({ onSessionRoute: true, paneOpen: false, workspaceWidth: 3440 }), true, 'ultrawide, pane closed')
    assert.equal(sessionFollowToggleVisible({ onSessionRoute: true, paneOpen: true, workspaceWidth: 1440 }), false, 'the pane header owns the pin while it is open')
    assert.equal(sessionFollowToggleVisible({ onSessionRoute: false, paneOpen: false, workspaceWidth: 1440 }), false, 'not on another route')
    assert.equal(sessionFollowToggleVisible({ onSessionRoute: true, paneOpen: false, workspaceWidth: 390 }), false, 'the phone sheet never follows')
    assert.equal(sessionFollowToggleVisible({ onSessionRoute: true, paneOpen: false, workspaceWidth: 0 }), false, 'not measured yet')
  })
})

describe('what the Artifact pane shows (resolveSidePaneContent)', () => {
  const hex = (n: number) => n.toString(16).padStart(64, '0')
  const artifact = (n: number, over: Record<string, unknown> = {}): ArtifactManifest => ({
    id: hex(n),
    repo: 'repo-one',
    ownerTarget: 'repo-one:oc',
    ownerHarness: 'opencode',
    title: `Artifact ${n}`,
    createdAt: `2026-06-0${n}T12:00:00Z`,
    status: 'ready',
    files: [],
    widgets: [],
    ...over,
  }) as ArtifactManifest
  const targets = [
    { target_name: 'repo-one:oc', app: 'opencode', session_id: 'ses-1' },
    { target_name: 'repo-two:agy', app: 'antigravity' },
  ]
  const widgetMessage = { messageId: 'm9', widgets: [{ index: 0, widget: { kind: 'choices' } }] }

  it('shows the artifact opened by hand, ahead of anything followed', () => {
    const out = resolveSidePaneContent({
      openedId: hex(1),
      artifacts: [artifact(1), artifact(2)],
      targets,
      focusedTarget: 'repo-one:oc',
      follow: true,
      widgetMessage,
    })
    assert.equal(out?.kind, 'artifact')
    assert.equal(out?.source, 'opened')
    assert.equal(out?.kind === 'artifact' && out.manifest.id, hex(1))
  })

  it('an opened artifact that left the listing no longer holds the pane', () => {
    const out = resolveSidePaneContent({
      openedId: hex(404),
      artifacts: [artifact(1)],
      targets,
      focusedTarget: 'repo-one:oc',
      follow: false,
      widgetMessage,
    })
    assert.equal(out, null)
  })

  it('following shows the focused session\'s newest published artifact', () => {
    const out = resolveSidePaneContent({
      openedId: null,
      artifacts: [artifact(1), artifact(3), artifact(2)],
      targets,
      focusedTarget: 'repo-one:oc',
      follow: true,
      widgetMessage,
    })
    assert.equal(out?.kind, 'artifact')
    assert.equal(out?.source, 'follow')
    assert.equal(out?.kind === 'artifact' && out.manifest.id, hex(3))
  })

  it('following falls back to the session\'s latest widgets when it owns no artifact', () => {
    const out = resolveSidePaneContent({
      openedId: null,
      artifacts: [artifact(1)],
      targets,
      focusedTarget: 'repo-two:agy',
      follow: true,
      widgetMessage,
    })
    assert.deepEqual(out, { kind: 'widgets', source: 'follow', messageId: 'm9' })
  })

  it('a draft or failed artifact is not followed, and another session\'s artifact never is', () => {
    const drafts = [artifact(1, { status: 'draft' }), artifact(2, { status: 'failed' }), artifact(3, { ownerTarget: 'repo-two:agy', repo: 'repo-two' })]
    const out = resolveSidePaneContent({
      openedId: null,
      artifacts: drafts,
      targets,
      focusedTarget: 'repo-one:oc',
      follow: true,
      widgetMessage: null,
    })
    assert.equal(out, null)
  })

  it('shows nothing when not following, off the session, with no widgets, or with nothing to show', () => {
    const base = { openedId: null, artifacts: [], targets, widgetMessage }
    assert.equal(resolveSidePaneContent({ ...base, focusedTarget: 'repo-one:oc', follow: false }), null)
    assert.equal(resolveSidePaneContent({ ...base, focusedTarget: null, follow: true }), null)
    assert.equal(resolveSidePaneContent({ ...base, focusedTarget: 'repo-one:oc', follow: true, widgetMessage: null }), null)
    assert.equal(resolveSidePaneContent({ ...base, focusedTarget: 'repo-one:oc', follow: true, widgetMessage: { messageId: 'x', widgets: [] } }), null)
  })
})