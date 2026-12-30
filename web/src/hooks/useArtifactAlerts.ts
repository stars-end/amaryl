/**
 * Unread published artifacts and their live arrival alert.
 *
 * One owner for the client's "seen" mark and its arrival baseline
 * (lib/artifactAlerts.ts), beside the listing `App` already reads. It answers:
 *   - `unreadArtifactsCount`: for the Artifacts badge on the rail.
 *   - `markSeen(id)`: every path that opens an artifact calls it.
 *   - an arrival alert, once per read that finds artifacts that joined the listing
 *     after the device's baseline, carrying the whole batch of them.
 *
 * The alert respects the same two settings as the session cues, read live
 * through a ref so a toggle takes effect at the next arrival with no resubscribe:
 *   Chime          plays the gentle chime while unmuted.
 *   In-tab alerts  a browser Notification, only when enabled AND the tab is
 *                  hidden; a visible tab gets the in-app toast instead, which
 *                  is the calm path and needs no permission.
 *
 * Baseline seeding is what keeps a fresh device quiet: its first listing is
 * history, never an arrival. So `listingReady` must be false until a read has
 * really succeeded: the empty state before the first read is not a baseline, or
 * every historical artifact would count as an arrival on the first real one.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  artifactArrivalDecision,
  diffArrivedArtifacts,
  loadKnownArtifacts,
  loadSeenArtifacts,
  saveKnownArtifacts,
  saveSeenArtifacts,
  unreadArtifactIds,
  type ArrivedArtifact,
  type ArtifactAlertChannel,
  type ArtifactAlertPrefs,
} from '../lib/artifactAlerts.ts'
import { claimNotificationDelivery } from './sessionNotificationModel.ts'
import { playSubtleChime } from './useSessionNotifications.ts'

// One stable owner per window: two windows seeing the same artifact arrival claim
// the shared tag so only the first raises the chime/browser alert.
const ARTIFACT_ALERT_OWNER_ID = `art_win_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`

export interface UseArtifactAlertsOptions {
  /** The `/api/artifacts` listing, as `App` loaded it. Untrusted; parsed by the model. */
  listing: readonly unknown[] | null | undefined
  /** True once a read has succeeded. Until then nothing is diffed and nothing is a baseline. */
  listingReady: boolean
  /** The client's reviewed set (lib/feedDock.ts). Done is read. */
  reviewed: ReadonlySet<string>
  /** Optional per-window owner for cross-window alert dedupe (tests). */
  ownerId?: string
  isHidden: boolean
  prefs: ArtifactAlertPrefs
  storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void } | null
  /**
   * One alert per read, carrying every artifact that arrived on it. A read can land
   * several at once, and the in-app toast is a single slot: the caller says a batch
   * once (lib/artifactAlerts.ts, `artifactArrivalsCopy`) rather than once per artifact.
   */
  onArrival: (arrived: readonly ArrivedArtifact[], channel: ArtifactAlertChannel) => void
}

export interface ArtifactAlertsHandle {
  /** Ready artifacts not yet opened or marked Done: what the Artifacts badge shows. */
  unreadArtifactsCount: number
  /** The unread ids, for a row that wants to say so. */
  unreadArtifacts: ReadonlySet<string>
  /** The founder opened an artifact: it is read from here on, on this device. */
  markSeen: (artifactId: string) => void
}

function defaultStorage(): { getItem(key: string): string | null; setItem(key: string, value: string): void } | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export function useArtifactAlerts(opts: UseArtifactAlertsOptions): ArtifactAlertsHandle {
  const { listing, listingReady, reviewed } = opts
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => loadSeenArtifacts(opts.storage ?? defaultStorage()))
  // The baseline is read once from storage, like the seen set above (a lazy initializer), and
  // then lives in a ref: it changes on a poll, and a poll must not re-render the whole app on
  // its own. Only the unread count it produces does.
  const [baseline] = useState(() => loadKnownArtifacts(opts.storage ?? defaultStorage()))
  const knownRef = useRef<ReadonlySet<string> | null>(baseline)
  // True until the session's first successful read. A page load (or a reload) remounts this
  // hook, so the flag starts over with every session: that is what makes the first read of
  // each session quiet, for an artifact that was published while the app was closed.
  const sessionStartRef = useRef(true)
  // The prefs and the callback are read live at the moment an arrival lands, so a toggle
  // or a new callback never re-runs the effect below (which would re-seed the baseline).
  const liveRef = useRef(opts)
  liveRef.current = opts

  // One writer for the seen set. Adding ids that are already in it returns the same set,
  // so a re-render or a repeated open persists and re-renders nothing.
  const markSeenAll = useCallback((ids: Iterable<string>) => {
    setSeen((prev) => {
      const next = new Set(prev)
      let grew = false
      for (const id of ids) {
        if (next.has(id)) continue
        next.add(id)
        grew = true
      }
      if (!grew) return prev
      saveSeenArtifacts(next, liveRef.current.storage ?? defaultStorage())
      return next
    })
  }, [])
  // The arrival diff. One effect, keyed on the listing alone: it runs once per read.
  useEffect(() => {
    if (!listingReady) return
    const { arrived, known, seedSeen } = diffArrivedArtifacts(knownRef.current, listing, { sessionStart: sessionStartRef.current })
    // Every read after this one is an ordinary poll of a session already open.
    sessionStartRef.current = false
    const grew = knownRef.current === null || known.size !== knownRef.current.size
    knownRef.current = known
    // Written only when an id joined, so an unchanged poll writes nothing to storage.
    if (grew) saveKnownArtifacts(known, liveRef.current.storage ?? defaultStorage())
    // The baseline read seeds its history as read: a fresh device starts with no badge.
    if (seedSeen.size > 0) markSeenAll(seedSeen)
    if (arrived.length === 0) return
    const { channel, chime } = artifactArrivalDecision(liveRef.current.prefs, liveRef.current.isHidden)
    const storage = liveRef.current.storage ?? defaultStorage()
    const owner = liveRef.current.ownerId || ARTIFACT_ALERT_OWNER_ID
    const external = channel === 'browser' || chime
    let deliverable = arrived
    let shouldChime = chime
    if (external) {
      // Claim each artifact independently so overlapping polls ([a1] then [a1,a2])
      // dedupe the shared external alert per id rather than as one batch hash.
      const now = Date.now()
      const claimed = arrived.filter((artifact) =>
        claimNotificationDelivery(`artifact:${artifact.id}`, now, storage, owner),
      )
      if (channel === 'browser') {
        // Only the artifacts this window actually won should raise a browser
        // notification; another window already alerted for the rest.
        deliverable = claimed
        if (deliverable.length === 0) return
      }
      // A toast-only window still shows its local in-app toast on claim loss; only
      // the shared chime is suppressed when another window already rang it.
      shouldChime = chime && claimed.length > 0
    }
    // One chime for the batch, and one alert carrying the whole batch: the caller
    // decides how a batch is said. The badge counts every artifact of it either way.
    if (shouldChime) playSubtleChime()
    liveRef.current.onArrival(deliverable, channel)
  }, [listing, listingReady, markSeenAll])

  const markSeen = useCallback((artifactId: string) => markSeenAll([artifactId]), [markSeenAll])

  const unreadArtifacts = useMemo(() => new Set(unreadArtifactIds(listing, { reviewed, seen })), [listing, reviewed, seen])
  return {
    unreadArtifactsCount: unreadArtifacts.size,
    unreadArtifacts,
    markSeen,
  }
}
