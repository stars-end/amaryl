/**
 * Unread artifacts and live arrival alerts.
 *
 * A published artifact (`GET /api/artifacts`, status ready) is UNREAD until the
 * founder has opened it or marked it Done. Opening it from anywhere (Inbox row,
 * the gallery, the arrival toast's Open, the pane's Done) marks it seen; the
 * seen set is the client's alone and outlives a reload.
 *
 * Arrival is an edge, never a level: the first listing a device reads is a
 * baseline, seeded silently, so historical artifacts never raise a toast or a
 * badge. Only an id that joins the listing on a LATER read has arrived. An
 * arrival is then unread until it is opened: announcing it is not reading it.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  ARTIFACT_KNOWN_KEY,
  ARTIFACT_SEEN_KEY,
  artifactArrivalCopy,
  artifactArrivalDecision,
  artifactArrivalsCopy,
  diffArrivedArtifacts,
  loadKnownArtifacts,
  loadSeenArtifacts,
  markArtifactSeen,
  openRouteArtifactId,
  saveKnownArtifacts,
  saveSeenArtifacts,
  unreadArtifactIds,
} from '../src/lib/artifactAlerts.ts'
import { ARTIFACT_REVIEWED_KEY, loadReviewedArtifacts } from '../src/lib/feedDock.ts'
import type { ArtifactManifest } from '../src/lib/artifactsGallery.ts'

const hex = (n: number) => n.toString(16).padStart(64, '0')

const manifest = (over: Partial<ArtifactManifest> & { id: string }): ArtifactManifest => ({
  id: over.id,
  repo: 'repo-one',
  ownerTarget: 'repo-one:oc',
  ownerHarness: 'opencode',
  title: 'Checkout flow',
  createdAt: '2026-06-01T12:00:00Z',
  status: 'ready',
  files: [{ name: 'index.html', path: 'files/x', kind: 'html', mime: 'text/html', bytes: 10, sha256: 'x' }],
  widgets: [],
  ...over,
})

const memoryStorage = (init: Record<string, string> = {}) => {
  const map = new Map(Object.entries(init))
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    dump: () => Object.fromEntries(map),
  }
}

describe('arrival diff (edge-triggered)', () => {
  it('seeds the first listing as a silent baseline: nothing has arrived', () => {
    // A fresh device reads a listing of historical artifacts. None of them "arrived":
    // the first read is the baseline, and it raises no toast.
    const first = diffArrivedArtifacts(null, [manifest({ id: hex(1) }), manifest({ id: hex(2) })])
    assert.deepEqual(first.arrived, [])
    assert.equal(first.baseline, true, 'the first read is the baseline')
    assert.deepEqual([...first.known].sort(), [hex(1), hex(2)].sort())
  })

  it('reports an id that joins the listing on a later read', () => {
    const first = diffArrivedArtifacts(null, [manifest({ id: hex(1) })])
    const later = diffArrivedArtifacts(first.known, [manifest({ id: hex(1) }), manifest({ id: hex(2), title: 'Pricing spec' })])
    assert.equal(later.arrived.length, 1)
    assert.equal(later.arrived[0].id, hex(2))
    assert.equal(later.arrived[0].title, 'Pricing spec')
  })

  it('reports nothing on an unchanged poll', () => {
    const known = new Set([hex(1), hex(2)])
    const again = diffArrivedArtifacts(known, [manifest({ id: hex(2) }), manifest({ id: hex(1) })])
    assert.deepEqual(again.arrived, [], 'the same ids in another order are not arrivals')
    // And nothing changed, so there is nothing new to persist.
    assert.deepEqual(again.known, known)
  })

  it('does not re-report an artifact that left the listing and came back', () => {
    // Its id was listed before, so it is not new: the founder saw its id already.
    const known = new Set([hex(1), hex(2)])
    const back = diffArrivedArtifacts(known, [manifest({ id: hex(1) }), manifest({ id: hex(2) })])
    assert.deepEqual(back.arrived, [])
  })

  it('reports several arrivals at once, in listing order', () => {
    const known = new Set([hex(1)])
    const many = diffArrivedArtifacts(known, [manifest({ id: hex(3) }), manifest({ id: hex(1) }), manifest({ id: hex(2) })])
    assert.deepEqual(many.arrived.map((a) => a.id), [hex(3), hex(2)])
  })

  it('only counts a READY manifest as arrived: a draft that appears is not a publication', () => {
    const known = new Set([hex(1)])
    const withDraft = diffArrivedArtifacts(known, [manifest({ id: hex(1) }), manifest({ id: hex(2), status: 'draft' })])
    assert.deepEqual(withDraft.arrived, [])
    // And it is not folded into the baseline either, so publishing it later is the arrival.
    assert.equal(withDraft.known.has(hex(2)), false)
    const published = diffArrivedArtifacts(withDraft.known, [manifest({ id: hex(1) }), manifest({ id: hex(2) })])
    assert.equal(published.arrived.length, 1)
  })

  it('ignores entries that are not shaped like a manifest', () => {
    const out = diffArrivedArtifacts(new Set(), [{ id: 'nope' }, null, manifest({ id: hex(5) })] as unknown as ArtifactManifest[])
    assert.deepEqual(out.arrived.map((a) => a.id), [hex(5)])
  })

  it('treats an empty listing, or a failed read, as no arrival', () => {
    assert.deepEqual(diffArrivedArtifacts(new Set([hex(1)]), []).arrived, [])
    assert.deepEqual(diffArrivedArtifacts(new Set([hex(1)]), null).arrived, [])
  })

  it('keeps the baseline growing, so one arrival is announced once and never again', () => {
    let known: ReadonlySet<string> | null = null
    const listings = [[hex(1)], [hex(1), hex(2)], [hex(1), hex(2)], [hex(1), hex(2), hex(3)]]
    const announced: string[] = []
    for (const ids of listings) {
      const out = diffArrivedArtifacts(known, ids.map((id) => manifest({ id })))
      announced.push(...out.arrived.map((a) => a.id))
      known = out.known
    }
    assert.deepEqual(announced, [hex(2), hex(3)])
  })
})

describe('unread count', () => {
  it('counts the ready artifacts that are neither reviewed nor seen', () => {
    const listing = [manifest({ id: hex(1) }), manifest({ id: hex(2) }), manifest({ id: hex(3) }), manifest({ id: hex(4), status: 'draft' })]
    assert.deepEqual(unreadArtifactIds(listing, { reviewed: new Set([hex(1)]), seen: new Set([hex(3)]) }), [hex(2)])
  })

  it('is empty on a fresh device after its baseline is seeded: history is not unread', () => {
    // The first read is the baseline: it arrives nothing, and every id on it is seeded as
    // read. A badge of every old artifact on a new device would be the same false alert as
    // a toast for each. (The browser gate caught this: a fresh device showed 4.)
    const listing = [manifest({ id: hex(1) }), manifest({ id: hex(2) })]
    const baseline = diffArrivedArtifacts(null, listing)
    assert.deepEqual(baseline.arrived, [])
    assert.equal(baseline.baseline, true)
    assert.deepEqual([...baseline.seedSeen].sort(), [hex(1), hex(2)].sort())
    assert.deepEqual(unreadArtifactIds(listing, { reviewed: new Set(), seen: baseline.seedSeen }), [])
  })

  it('seeds nothing as read on a later read: an arrival is unread until it is opened', () => {
    const first = diffArrivedArtifacts(null, [manifest({ id: hex(1) })])
    const later = diffArrivedArtifacts(first.known, [manifest({ id: hex(1) }), manifest({ id: hex(2) })])
    assert.equal(later.baseline, false)
    assert.deepEqual([...later.seedSeen], [])
    // With only the baseline history read, the arrival is the one unread artifact.
    assert.deepEqual(unreadArtifactIds([manifest({ id: hex(1) }), manifest({ id: hex(2) })], { reviewed: new Set(), seen: first.seedSeen }), [hex(2)])
  })

  it('never alerts on page load: what arrived while the app was closed is counted, not announced', () => {
    // Day one: this device's baseline is the one artifact it listed.
    const dayOne = diffArrivedArtifacts(null, [manifest({ id: hex(1) })])
    // The app is closed, and an agent publishes a second artifact. Day two, the app opens:
    // the FIRST read of the session finds it. It is unread (the badge counts it), but the
    // founder just opened the app: a toast and a chime for it would be an alert on page load.
    const reopened = diffArrivedArtifacts(dayOne.known, [manifest({ id: hex(1) }), manifest({ id: hex(2), title: 'Overnight build' })], { sessionStart: true })
    assert.deepEqual(reopened.arrived, [], 'nothing is announced on the first read of a session')
    assert.deepEqual(reopened.unannounced.map((a) => a.id), [hex(2)], 'but it is reported, so the badge counts it')
    assert.equal(reopened.known.has(hex(2)), true, 'and it joins the baseline, so it is never announced later either')
    // The poll after that is an ordinary one: the same listing announces nothing.
    const later = diffArrivedArtifacts(reopened.known, [manifest({ id: hex(1) }), manifest({ id: hex(2) })])
    assert.deepEqual(later.arrived, [])
    // An artifact that arrives DURING the session, on a later read, is announced.
    const live = diffArrivedArtifacts(later.known, [manifest({ id: hex(1) }), manifest({ id: hex(2) }), manifest({ id: hex(3) })])
    assert.deepEqual(live.arrived.map((a) => a.id), [hex(3)])
  })

  it('on a later read of the same session an arrival is announced, not merely counted', () => {
    // The flag is the caller's statement that this is the session's first read. Absent, a new
    // id is a live arrival: that is the whole point of the alert.
    const known = new Set([hex(1)])
    const live = diffArrivedArtifacts(known, [manifest({ id: hex(1) }), manifest({ id: hex(2) })])
    assert.deepEqual(live.arrived.map((a) => a.id), [hex(2)])
    assert.deepEqual(live.unannounced, [])
  })

  it('stays quiet when the first read is run twice (React StrictMode re-runs an effect)', () => {
    // The hook folds a read's ids into the baseline BEFORE it clears the session-start flag, so
    // a re-run of the same effect sees the same listing as unchanged. Walk exactly that order.
    const listing = [manifest({ id: hex(1) }), manifest({ id: hex(2) })]
    let known: ReadonlySet<string> | null = new Set([hex(1)])
    let sessionStart = true
    const announce: string[] = []
    for (let run = 0; run < 2; run += 1) {
      const out = diffArrivedArtifacts(known, listing, { sessionStart })
      known = out.known
      sessionStart = false
      announce.push(...out.arrived.map((a) => a.id))
    }
    assert.deepEqual(announce, [], 'the re-run announces what the first run correctly did not')
    // And the artifact is still unread: quiet is not the same as read.
    assert.deepEqual(unreadArtifactIds(listing, { reviewed: new Set(), seen: new Set() }), [hex(1), hex(2)])
  })
})

describe('opening an artifact marks it read', () => {
  const listing = [manifest({ id: hex(1) }), manifest({ id: hex(2) }), manifest({ id: hex(3) })]
  const marksOf = (seen: ReadonlySet<string>) => ({ reviewed: new Set<string>(), seen })

  it('clears the opened artifact alone: the badge drops by exactly one', () => {
    const seen = markArtifactSeen(new Set([hex(1)]), hex(2))
    assert.deepEqual(unreadArtifactIds(listing, marksOf(seen)), [hex(3)])
    // Opening the last one clears the badge.
    assert.deepEqual(unreadArtifactIds(listing, marksOf(markArtifactSeen(seen, hex(3)))), [])
  })

  it('only grows: nothing is ever un-seen, so a read artifact never comes back unread', () => {
    const seen = markArtifactSeen(markArtifactSeen(new Set(), hex(1)), hex(2))
    assert.deepEqual([...seen], [hex(1), hex(2)])
    // Re-marking returns the very same set, so a caller that re-opens a pane re-renders nothing.
    assert.equal(markArtifactSeen(seen, hex(2)), seen)
  })

  it('treats Done as read: a reviewed artifact is never unread', () => {
    assert.deepEqual(unreadArtifactIds(listing, { reviewed: new Set([hex(1), hex(2)]), seen: new Set([hex(3)]) }), [])
  })

  it('reads only well-shaped ready manifests, once each', () => {
    const dup = [manifest({ id: hex(1) }), manifest({ id: hex(1) }), { id: 'bad', status: 'ready' } as unknown as ArtifactManifest]
    assert.deepEqual(unreadArtifactIds(dup, { reviewed: new Set(), seen: new Set() }), [hex(1)])
    assert.deepEqual(unreadArtifactIds(null, { reviewed: new Set(), seen: new Set() }), [])
  })
})

describe('the artifact a route is showing is open, so it is read', () => {
  // Read off the route rather than from a click, so every way of arriving on a
  // route counts: an Inbox row's Open review, a PR link's, and a pasted deep link.
  // Both artifact-bearing routes carry an `artifactId`, and the two name different
  // things: the gallery's is the artifact it is displaying, the review's is the
  // stored review its viewer has loaded. Either way the founder is reading it.
  const routeOf = (name: 'artifacts' | 'review', artifactId?: string) => ({ name, ...(artifactId ? { artifactId } : {}) })

  it('names the artifact the gallery route is displaying', () => {
    assert.equal(openRouteArtifactId(routeOf('artifacts', hex(1))), hex(1))
  })

  it('names the artifact the review route has loaded, like the gallery', () => {
    // The guided review viewer IS the artifact, shown: opening it is reading it. To
    // leave this out is to leave the badge on after the founder opened the thing.
    assert.equal(openRouteArtifactId(routeOf('review', hex(1))), hex(1))
  })

  it('names nothing on a route that names no artifact, or is not an artifact route', () => {
    assert.equal(openRouteArtifactId(routeOf('artifacts')), undefined)
    assert.equal(openRouteArtifactId(routeOf('review')), undefined)
    assert.equal(openRouteArtifactId({ name: 'home' } as never), undefined)
    assert.equal(openRouteArtifactId({ name: 'session', target: 'lumen-park:oc' } as never), undefined)
    // The gallery's repo filter is not an artifact, and a session's target is not one.
    assert.equal(openRouteArtifactId({ name: 'artifacts', repo: 'lumen-park' } as never), undefined)
  })
})

describe('the marks survive a reload', () => {
  it('starts with no seen set and no baseline on a fresh device', () => {
    assert.equal(loadSeenArtifacts(memoryStorage()).size, 0)
    assert.equal(loadSeenArtifacts(null).size, 0)
    assert.equal(loadKnownArtifacts(memoryStorage()), null, 'null, not an empty set: the next read is the baseline')
    assert.equal(loadKnownArtifacts(null), null)
    const throwing = { getItem: () => { throw new Error('denied') } }
    assert.equal(loadSeenArtifacts(throwing as never).size, 0)
    assert.equal(loadKnownArtifacts(throwing as never), null)
  })

  it('tells a device whose listing was empty apart from a fresh one', () => {
    // An empty stored list is a baseline too, so the first artifact it later lists
    // really did arrive; it is not swallowed as history.
    const empty = memoryStorage({ [ARTIFACT_KNOWN_KEY]: '[]' })
    assert.deepEqual(loadKnownArtifacts(empty), new Set())
    assert.notEqual(loadKnownArtifacts(empty), null)
    const out = diffArrivedArtifacts(loadKnownArtifacts(empty), [manifest({ id: hex(1) })])
    assert.equal(out.arrived.length, 1)
  })

  it('round-trips the seen set under its own key, apart from the reviewed set', () => {
    const storage = memoryStorage()
    saveSeenArtifacts(markArtifactSeen(new Set([hex(1)]), hex(2)), storage)
    const raw = storage.getItem(ARTIFACT_SEEN_KEY)
    assert.ok(raw, 'the set was written')
    assert.deepEqual([...loadSeenArtifacts(storage)].sort(), [hex(1), hex(2)].sort())
    // The two marks are separate: seen is "opened", reviewed is "Done". Opening is not Done.
    assert.equal(storage.getItem(ARTIFACT_REVIEWED_KEY), null)
    assert.equal(loadReviewedArtifacts(storage).size, 0)
  })

  it('round-trips the baseline, so a reload never re-announces an old arrival', () => {
    const storage = memoryStorage()
    const first = diffArrivedArtifacts(null, [manifest({ id: hex(1) })])
    saveKnownArtifacts(first.known, storage)
    // After a reload the stored baseline is what the next read is diffed against.
    const later = diffArrivedArtifacts(loadKnownArtifacts(storage), [manifest({ id: hex(1) }), manifest({ id: hex(2) })])
    assert.deepEqual(later.arrived.map((a) => a.id), [hex(2)])
  })

  it('reads only well-shaped ids and ignores junk', () => {
    const junk = JSON.stringify([hex(1), 'nope', 42, null, hex(2)])
    assert.deepEqual([...loadSeenArtifacts(memoryStorage({ [ARTIFACT_SEEN_KEY]: junk }))].sort(), [hex(1), hex(2)].sort())
    assert.equal(loadSeenArtifacts(memoryStorage({ [ARTIFACT_SEEN_KEY]: '{not json' })).size, 0)
    assert.equal(loadSeenArtifacts(memoryStorage({ [ARTIFACT_SEEN_KEY]: JSON.stringify({ id: hex(1) }) })).size, 0)
    assert.deepEqual([...loadKnownArtifacts(memoryStorage({ [ARTIFACT_KNOWN_KEY]: junk }))].sort(), [hex(1), hex(2)].sort())
  })

  it('keeps the three artifact keys apart', () => {
    assert.notEqual(ARTIFACT_SEEN_KEY, ARTIFACT_REVIEWED_KEY)
    assert.notEqual(ARTIFACT_KNOWN_KEY, ARTIFACT_REVIEWED_KEY)
    assert.notEqual(ARTIFACT_KNOWN_KEY, ARTIFACT_SEEN_KEY)
  })

  it('tolerates a storage that refuses to write', () => {
    const refusing = { setItem: () => { throw new Error('quota') } }
    assert.doesNotThrow(() => saveSeenArtifacts(new Set([hex(1)]), refusing as never))
    assert.doesNotThrow(() => saveKnownArtifacts(new Set([hex(1)]), refusing as never))
  })
})

describe('the channel respects the Notification settings', () => {
  const on = { browserEnabled: true, chimeEnabled: true }
  const chimeOnly = { browserEnabled: false, chimeEnabled: true }
  const alertsOnly = { browserEnabled: true, chimeEnabled: false }
  const off = { browserEnabled: false, chimeEnabled: false }

  it('is the in-app toast on a visible tab, whatever the settings', () => {
    // The toast is the calm path: no permission, and it carries the Open button.
    for (const prefs of [on, chimeOnly, alertsOnly, off]) {
      assert.equal(artifactArrivalDecision(prefs, false).channel, 'toast')
    }
  })

  it('is a browser Notification only when In-tab alerts are on AND the tab is hidden', () => {
    assert.equal(artifactArrivalDecision(on, true).channel, 'browser')
    // Hidden but alerts off: still the toast, never a Notification.
    assert.equal(artifactArrivalDecision(chimeOnly, true).channel, 'toast')
    assert.equal(artifactArrivalDecision(off, true).channel, 'toast')
  })

  it('chimes only while Chime is unmuted, on either channel', () => {
    assert.equal(artifactArrivalDecision(on, true).chime, true)
    assert.equal(artifactArrivalDecision(chimeOnly, false).chime, true)
    assert.equal(artifactArrivalDecision(alertsOnly, true).chime, false)
    assert.equal(artifactArrivalDecision(off, false).chime, false)
  })
})

describe('arrival copy', () => {
  it('names the artifact in the toast, with one Open action', () => {
    assert.deepEqual(artifactArrivalCopy('Pricing spec'), {
      title: 'New artifact',
      body: 'Pricing spec',
      toastText: 'New artifact: Pricing spec',
      actionLabel: 'Open',
    })
  })

  it('falls back to a generic name for a blank title, and trims a padded one', () => {
    assert.equal(artifactArrivalCopy('').toastText, 'New artifact: Untitled artifact')
    assert.equal(artifactArrivalCopy('   ').body, 'Untitled artifact')
    assert.equal(artifactArrivalCopy('  Checkout flow  ').toastText, 'New artifact: Checkout flow')
  })

  it('clips a very long title, so the toast cannot crowd out its Open button', () => {
    const long = 'x'.repeat(300)
    const copy = artifactArrivalCopy(long)
    assert.ok(copy.toastText.length < 110, `the toast text is ${copy.toastText.length} chars`)
    assert.match(copy.toastText, /…$/)
  })
})

describe('several arrivals in one poll', () => {
  // The toast is one slot: raising one per artifact of a batch would replace each
  // with the next, so the founder would see only the last and the rest would never
  // have been said. One poll that lands several is said once, as a count.
  const titles = ['Pricing spec', 'Checkout flow', 'Onboarding notes']

  it('one arrival is still named on its own', () => {
    assert.equal(artifactArrivalsCopy([{ id: hex(1), title: 'Pricing spec' }]).toastText, 'New artifact: Pricing spec')
    assert.deepEqual(artifactArrivalsCopy([{ id: hex(1), title: 'Pricing spec' }]), artifactArrivalCopy('Pricing spec'))
  })

  it('summarises a batch by its count, naming no single one of them', () => {
    const copy = artifactArrivalsCopy(titles.map((title, i) => ({ id: hex(i + 1), title })))
    assert.equal(copy.toastText, 'New artifacts: 3')
    assert.equal(copy.title, 'New artifacts')
    assert.equal(copy.body, '3 published')
    // An Open that named one of three would silently pick a winner: a batch has none.
    assert.equal(copy.actionLabel, '')
  })

  it('keeps the Open action for a single arrival, and drops it for a batch', () => {
    assert.equal(artifactArrivalsCopy([{ id: hex(1), title: 'Pricing spec' }]).actionLabel, 'Open')
    assert.equal(artifactArrivalsCopy(titles.map((title, i) => ({ id: hex(i + 1), title }))).actionLabel, '')
  })

  it('says nothing for an empty batch, rather than announcing zero', () => {
    const copy = artifactArrivalsCopy([])
    assert.equal(copy.toastText, '')
    assert.equal(copy.actionLabel, '')
  })
})
