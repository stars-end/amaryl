import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { QueueItem, ReviewTarget, SessionEventPayload } from '../types'
import {
  claimNotificationDeliveryAsync,
  computeSessionCueSets,
  createNotificationGate,
  diffNewNeedsGates,
  loadPendingTurnAlerts,
  reconcilePendingTurnAlerts,
  savePendingTurnAlerts,
  type NotificationDecision,
  type TargetTurnRef,
  type TurnSeenMap,
} from './sessionNotificationModel'

const BROWSER_NOTIFY_KEY = 'amaryl.notify.browser.v1'
const CHIME_NOTIFY_KEY = 'amaryl.notify.chime.v1'

function loadBool(key: string, fallback = false): boolean {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === '1') return true
    if (raw === '0') return false
    return fallback
  } catch {
    return fallback
  }
}

function saveBool(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? '1' : '0')
  } catch {
    /* ignore */
  }
}

function currentBrowserPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return 'unsupported'
  }
  return Notification.permission
}

/** The one gentle chime. Shared by every cue that respects the Chime setting, so they sound alike. */
export function playSubtleChime(): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    const now = ctx.currentTime
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0.0001, now)
    gain.gain.exponentialRampToValueAtTime(0.05, now + 0.015)
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24)
    gain.connect(ctx.destination)

    const osc1 = ctx.createOscillator()
    osc1.type = 'sine'
    osc1.frequency.setValueAtTime(523.25, now) // C5
    osc1.frequency.setValueAtTime(659.25, now + 0.09) // E5
    osc1.connect(gain)
    osc1.start(now)
    osc1.stop(now + 0.25)
    osc1.onended = () => {
      void ctx.close().catch(() => {})
    }
  } catch {
    /* ignore audio errors */
  }
}

export interface SessionNotificationAction {
  label: string
  onClick: () => void
}

export interface UseSessionNotificationsOptions {
  needs: QueueItem[]
  queueReady: boolean
  targets: ReviewTarget[]
  activeVisibleTargets: Set<string>
  isHidden: boolean
  mutedLeads: Set<string>
  snoozedAgy: Record<string, number>
  settledAgy: Set<string>
  turnSeen: TurnSeenMap
  resolveOwnerLead: (targetName: string) => string | undefined
  onOpenSession: (targetName: string) => void
  onOpenAsk: (issueId: string) => void
  onToast: (text: string, opts?: { action?: SessionNotificationAction }) => void
}

export interface SessionNotificationsHandle {
  browserEnabled: boolean
  browserPermission: NotificationPermission | 'unsupported'
  chimeEnabled: boolean
  toggleBrowserNotifications: () => Promise<void>
  toggleChime: () => void
  sessionAlerts: Record<string, SessionEventPayload>
  unreadAgy: Set<string>
  unreadUnmutedAgy: Set<string>
  unreadTargets: Set<string>
  unseenTargets: Set<string>
  unseenTurnRefs: Map<string, TargetTurnRef>
  unacknowledgedCount: number
  unreadSessionsCount: number
  acknowledgeTarget: (targetName: string) => void
  handleSessionEvent: (event: SessionEventPayload) => void
}

export function useSessionNotifications(
  opts: UseSessionNotificationsOptions,
): SessionNotificationsHandle {
  const [browserPermission, setBrowserPermission] = useState<NotificationPermission | 'unsupported'>(
    currentBrowserPermission,
  )
  const [browserEnabled, setBrowserEnabled] = useState<boolean>(
    () => loadBool(BROWSER_NOTIFY_KEY, false) && currentBrowserPermission() === 'granted',
  )
  const [chimeEnabled, setChimeEnabled] = useState<boolean>(() => loadBool(CHIME_NOTIFY_KEY, false))
  const [rawSessionAlerts, setRawSessionAlerts] = useState<Record<string, SessionEventPayload>>(() =>
    loadPendingTurnAlerts(undefined, opts.turnSeen),
  )

  const gateRef = useRef(createNotificationGate())
  const seenNeedsRef = useRef<Set<string> | null>(null)
  // One stable owner per window; the claim map dedupes OS notifications/chimes
  // when two windows subscribe to the same SSE stream.
  const ownerIdRef = useRef<string>(`win_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`)
  const optsRef = useRef(opts)
  optsRef.current = opts
  const prefsRef = useRef({ browserEnabled, chimeEnabled })
  prefsRef.current = { browserEnabled, chimeEnabled }

  useEffect(() => {
    savePendingTurnAlerts(rawSessionAlerts)
  }, [rawSessionAlerts])

  useEffect(() => {
    setRawSessionAlerts((prev) => reconcilePendingTurnAlerts(prev, opts.targets, opts.turnSeen))
  }, [opts.targets, opts.turnSeen])

  const deliver = useCallback((decision: NotificationDecision) => {
    const { onOpenSession, onOpenAsk, onToast } = optsRef.current
    const { browserEnabled: wantBrowser, chimeEnabled: wantChime } = prefsRef.current
    const ev = decision.event

    const jump = () => {
      if (ev.kind === 'gate' && ev.issue_id) {
        onOpenAsk(ev.issue_id)
      } else if (ev.target_name) {
        onOpenSession(ev.target_name)
      }
    }

    const external = decision.channel === 'browser' || wantChime
    const claimTag = decision.tag || `${ev.kind}:${ev.target_name || ev.issue_id || ''}:${ev.turn_id || ev.at || ''}`
    let storage: Storage | null = null
    try {
      storage = typeof window !== 'undefined' ? window.localStorage : null
    } catch {
      storage = null
    }
    const emit = () => {
      if (wantChime) {
        playSubtleChime()
      }

      if (decision.channel === 'browser') {
        if (wantBrowser && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          try {
            const n = new Notification(decision.title, {
              body: decision.body,
              tag: decision.tag,
            })
            n.onclick = () => {
              // Only focus after the founder clicks the OS notification; SSE arrival never steals focus.
              // A visible-but-unfocused desktop window must still come forward on click.
              window.focus()
              jump()
              n.close()
            }
          } catch {
            /* ignore notification failure */
          }
        }
        return
      }

      onToast(decision.toastText, {
        action: {
          label: decision.actionLabel,
          onClick: jump,
        },
      })
    }
    if (!external) {
      emit()
      return
    }
    void claimNotificationDeliveryAsync(claimTag, Date.now(), storage, ownerIdRef.current).then((claimed) => {
      if (!claimed) {
        // Another window already delivered this external notification/chime. Suppress
        // only that duplicate; the local in-app toast is not shared state.
        if (decision.channel === 'toast') {
          onToast(decision.toastText, {
            action: {
              label: decision.actionLabel,
              onClick: jump,
            },
          })
        }
        return
      }
      emit()
    })
  }, [])

  const handleSessionEvent = useCallback(
    (event: SessionEventPayload) => {
      const cur = optsRef.current
      const isHidden =
        typeof document !== 'undefined' ? Boolean(document.hidden) || cur.isHidden : cur.isHidden
      const decision = gateRef.current.evaluate(event, {
        nowMs: Date.now(),
        isHidden,
        activeVisibleTargets: cur.activeVisibleTargets,
        mutedLeads: cur.mutedLeads,
        snoozedAgy: cur.snoozedAgy,
        settledAgy: cur.settledAgy,
        turnSeen: cur.turnSeen,
        resolveOwnerLead: cur.resolveOwnerLead,
      })

      // Track unmarked completions/attention across pane switches & reloads.
      // Active viewing hides the cue temporarily without permanently marking the turn seen.
      if (
        event.kind !== 'gate' &&
        event.target_name &&
        decision.reason !== 'muted' &&
        decision.reason !== 'snoozed' &&
        decision.reason !== 'settled' &&
        decision.reason !== 'seen' &&
        (event.kind === 'turn_complete' || decision.reason !== 'active_pane')
      ) {
        setRawSessionAlerts((prev) => ({ ...prev, [event.target_name]: event }))
      }

      if (decision.notify) {
        deliver(decision)
      }
    },
    [deliver],
  )

  // Edge-trigger notifications for brand-new Beads `needs_you` gates (zero on initial load)
  useEffect(() => {
    if (!opts.queueReady) return
    const { nextSeen, added } = diffNewNeedsGates(seenNeedsRef.current, opts.needs)
    seenNeedsRef.current = nextSeen
    for (const ev of added) {
      handleSessionEvent(ev)
    }
  }, [opts.needs, opts.queueReady, handleSessionEvent])

  const acknowledgeTarget = useCallback((targetName: string) => {
    if (!targetName) return
    setRawSessionAlerts((prev) => {
      if (!(targetName in prev)) return prev
      const next = { ...prev }
      delete next[targetName]
      return next
    })
  }, [])

  const toggleBrowserNotifications = useCallback(async () => {
    const perm = currentBrowserPermission()
    setBrowserPermission(perm)
    if (perm === 'unsupported') {
      optsRef.current.onToast('Browser notifications are not supported in this browser.')
      return
    }
    if (browserEnabled) {
      setBrowserEnabled(false)
      saveBool(BROWSER_NOTIFY_KEY, false)
      optsRef.current.onToast('Browser notifications paused.')
      return
    }
    if (perm === 'denied') {
      optsRef.current.onToast('Browser notifications are blocked in site settings.')
      return
    }
    if (perm === 'default') {
      try {
        const res = await Notification.requestPermission()
        setBrowserPermission(res)
        if (res !== 'granted') {
          optsRef.current.onToast('Browser notification permission not granted.')
          return
        }
      } catch {
        optsRef.current.onToast('Could not request notification permission.')
        return
      }
    }
    setBrowserEnabled(true)
    saveBool(BROWSER_NOTIFY_KEY, true)
    optsRef.current.onToast('Browser notifications enabled for background tabs.')
  }, [browserEnabled])

  const toggleChime = useCallback(() => {
    setChimeEnabled((prev) => {
      const next = !prev
      saveBool(CHIME_NOTIFY_KEY, next)
      if (next) playSubtleChime()
      optsRef.current.onToast(next ? 'Notification chime enabled.' : 'Notification chime muted.')
      return next
    })
  }, [])

  const cueSets = useMemo(
    () =>
      computeSessionCueSets({
        targets: opts.targets,
        sessionAlerts: rawSessionAlerts,
        turnSeen: opts.turnSeen,
        activeVisibleTargets: opts.activeVisibleTargets,
        isHidden: opts.isHidden,
        mutedLeads: opts.mutedLeads,
        settledAgy: opts.settledAgy,
        snoozedAgy: opts.snoozedAgy,
        resolveOwnerLead: opts.resolveOwnerLead,
      }),
    [
      opts.targets,
      rawSessionAlerts,
      opts.turnSeen,
      opts.activeVisibleTargets,
      opts.isHidden,
      opts.mutedLeads,
      opts.settledAgy,
      opts.snoozedAgy,
      opts.resolveOwnerLead,
    ],
  )

  return {
    browserEnabled,
    browserPermission,
    chimeEnabled,
    toggleBrowserNotifications,
    toggleChime,
    sessionAlerts: cueSets.visibleSessionAlerts,
    unreadAgy: cueSets.unreadAgy,
    unreadUnmutedAgy: cueSets.unreadUnmutedAgy,
    unreadTargets: cueSets.unreadTargets,
    unseenTargets: cueSets.unseenTargets,
    unseenTurnRefs: cueSets.unseenTurnRefs,
    unacknowledgedCount: cueSets.unacknowledgedCount,
    unreadSessionsCount: cueSets.unreadSessionsCount,
    acknowledgeTarget,
    handleSessionEvent,
  }
}
