/**
 * Pure edge-triggered notification gating, dedupe, cooldown, persisted
 * (sessionId, lastTurnId) turn-seen cursor, and active-session suppression
 * for Agy, OpenCode, and Beads decision gates.
 */

import { isAgy, workerKey } from '../sessions/labels.ts'
import type { ReviewTarget, SessionEventPayload, WorkerSession } from '../types'

export const DEFAULT_NOTIFICATION_COOLDOWN_MS = 15_000
export const TURN_SEEN_STORAGE_KEY = 'amaryl.turn.seen.v1'
export const PENDING_TURN_ALERTS_STORAGE_KEY = 'amaryl.turn.pending.v1'
export const NOTIFY_CLAIMS_STORAGE_KEY = 'amaryl.notify.claims.v1'
export const NOTIFY_CLAIM_TTL_MS = 20_000
export const MAX_NOTIFY_CLAIMS = 200
export const MAX_TURN_SEEN_ENTRIES = 250
export const MAX_PENDING_TURN_ALERTS = 100

export interface StorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

export interface TurnSeenCursor {
  sessionId: string
  lastTurnId: string
  seenAt?: string
}

export type TurnSeenMap = Record<string, TurnSeenCursor>
export type PendingTurnAlertsMap = Record<string, SessionEventPayload>

export interface TargetTurnRef {
  targetName: string
  sessionId: string
  lastTurnId: string
}

export interface TargetTurnCueState {
  hasUnseenTurn: boolean
  showFinishedCue: boolean
  suppressedBy?: 'running' | 'active_pane'
  ref: TargetTurnRef | null
}

export interface NotificationEvalContext {
  nowMs: number
  isHidden: boolean
  activeVisibleTargets: Set<string>
  mutedLeads: Set<string>
  snoozedAgy: Record<string, number>
  settledAgy: Set<string>
  turnSeen?: TurnSeenMap
  resolveOwnerLead?: (targetName: string) => string | undefined
}

export type SuppressionReason =
  | 'muted'
  | 'snoozed'
  | 'settled'
  | 'seen'
  | 'active_pane'
  | 'cooldown'

export interface NotificationDecision {
  notify: boolean
  reason?: SuppressionReason
  channel?: 'browser' | 'toast'
  tag: string
  title: string
  body: string
  toastText: string
  actionLabel: string
  event: SessionEventPayload
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
  } catch {
    /* ignore storage access errors */
  }
  return null
}

interface NotificationClaim {
  owner: string
  at: number
}

/**
 * Cross-window external-notification claim. Two Amaryl windows (execution +
 * strategy) both receive the same SSE event; the first window claims the tag in
 * device-local storage and the other window skips the duplicate OS notification
 * and chime. Uses a plain localStorage map rather than a BroadcastChannel: no
 * live channel is needed for a one-shot claim, and the TTL keeps it self-healing
 * if a window closes before acknowledging.
 *
 * localStorage is cached per renderer process, so two tabs receiving the same
 * SSE frame in the same tick can both read the old map and both deliver. The
 * async claim below serializes across windows with a Web Lock named after the
 * tag and holds it for the claim TTL (released automatically if the window
 * closes); the synchronous storage claim remains the fallback for origins
 * without Web Locks.
 */
export async function claimNotificationDeliveryAsync(
  tag: string,
  nowMs: number,
  storage: StorageLike | null,
  ownerId: string,
  ttlMs: number = NOTIFY_CLAIM_TTL_MS,
): Promise<boolean> {
  if (!tag || !ownerId) return true
  const locks =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { locks?: LockManager }).locks
      : undefined
  if (locks && typeof locks.request === 'function') {
    try {
      return await new Promise<boolean>((resolve) => {
        let settled = false
        const finish = (value: boolean) => {
          if (settled) return
          settled = true
          resolve(value)
        }
        void locks
          .request(`amaryl-notify:${tag}`, { ifAvailable: true }, (lock) => {
            if (!lock) {
              finish(false)
              return
            }
            finish(true)
            return new Promise<void>((release) => {
              setTimeout(release, Math.max(0, ttlMs))
            })
          })
          .catch(() => {
            finish(claimNotificationDelivery(tag, nowMs, storage, ownerId, ttlMs))
          })
      })
    } catch {
      /* fall through to the storage claim */
    }
  }
  return claimNotificationDelivery(tag, nowMs, storage, ownerId, ttlMs)
}

export function claimNotificationDelivery(
  tag: string,
  nowMs: number,
  storage: StorageLike | null,
  ownerId: string,
  ttlMs: number = NOTIFY_CLAIM_TTL_MS,
): boolean {
  if (!tag || !storage || !ownerId) return true
  try {
    let claims: Record<string, NotificationClaim> = {}
    const raw = storage.getItem(NOTIFY_CLAIMS_STORAGE_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!value || typeof value !== 'object') continue
          const row = value as Partial<NotificationClaim>
          if (typeof row.owner === 'string' && typeof row.at === 'number' && Number.isFinite(row.at)) {
            claims[key] = { owner: row.owner, at: row.at }
          }
        }
      }
    }
    const live: Record<string, NotificationClaim> = {}
    const entries = Object.entries(claims)
      .filter(([, claim]) => nowMs - claim.at < ttlMs && claim.at <= nowMs + ttlMs)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_NOTIFY_CLAIMS)
    for (const [key, claim] of entries) live[key] = claim
    const existing = live[tag]
    if (existing && existing.owner !== ownerId && nowMs - existing.at < ttlMs) {
      return false
    }
    live[tag] = { owner: ownerId, at: nowMs }
    storage.setItem(NOTIFY_CLAIMS_STORAGE_KEY, JSON.stringify(live))
    return true
  } catch {
    return true
  }
}

export function resolveSessionId(input: { targetName?: string; sessionId?: string }): string {
  return (input.sessionId || '').trim() || (input.targetName || '').trim()
}

export function resolveTargetTurnId(
  target:
    | Pick<ReviewTarget, 'last_turn_id' | 'updated_at'>
    | Pick<WorkerSession, 'last_turn_id' | 'updated_at'>
    | undefined,
): string {
  if (!target) return ''
  return (target.last_turn_id || target.updated_at || '').trim()
}

export function resolveEventTurnId(
  event: Pick<SessionEventPayload, 'turn_id' | 'at'> | undefined,
): string {
  if (!event) return ''
  return (event.turn_id || event.at || '').trim()
}

export function isSessionRunning(
  target: Pick<ReviewTarget, 'state'> | Pick<WorkerSession, 'active'> | undefined,
): boolean {
  if (!target) return false
  if ('active' in target && typeof target.active === 'boolean') {
    return target.active
  }
  if ('state' in target) {
    const s = (target.state || '').trim().toLowerCase()
    return s === 'working' || s === 'active' || s === 'busy' || s === 'running'
  }
  return false
}

export function isTurnSeen(
  seenMap: TurnSeenMap | undefined,
  ref: { sessionId?: string; targetName?: string; lastTurnId?: string },
): boolean {
  if (!seenMap) return false
  const sid = resolveSessionId(ref)
  const tid = (ref.lastTurnId || '').trim()
  if (!sid || !tid) return false
  const entry = seenMap[sid]
  return Boolean(entry && entry.sessionId === sid && entry.lastTurnId === tid)
}

export function recordTurnSeen(
  seenMap: TurnSeenMap,
  ref: { sessionId?: string; targetName?: string; lastTurnId?: string; seenAt?: string },
): TurnSeenMap {
  const sid = resolveSessionId(ref)
  const tid = (ref.lastTurnId || '').trim()
  if (!sid || !tid) return seenMap
  const existing = seenMap[sid]
  if (existing && existing.sessionId === sid && existing.lastTurnId === tid) {
    return seenMap
  }
  const next: TurnSeenMap = {
    ...seenMap,
    [sid]: {
      sessionId: sid,
      lastTurnId: tid,
      seenAt: ref.seenAt || new Date().toISOString(),
    },
  }
  const keys = Object.keys(next)
  if (keys.length > MAX_TURN_SEEN_ENTRIES) {
    const sorted = keys.sort((a, b) => (next[a].seenAt || '').localeCompare(next[b].seenAt || ''))
    const dropCount = keys.length - MAX_TURN_SEEN_ENTRIES
    for (let i = 0; i < dropCount; i += 1) {
      delete next[sorted[i]]
    }
  }
  return next
}

export function loadTurnSeenMap(storage: StorageLike | null = defaultStorage()): TurnSeenMap {
  if (!storage) return {}
  try {
    const raw = storage.getItem(TURN_SEEN_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: TurnSeenMap = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue
      const row = v as Partial<TurnSeenCursor>
      const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : ''
      const lastTurnId = typeof row.lastTurnId === 'string' ? row.lastTurnId.trim() : ''
      if (!k || !sessionId || !lastTurnId) continue
      out[k] = {
        sessionId,
        lastTurnId,
        ...(typeof row.seenAt === 'string' && row.seenAt ? { seenAt: row.seenAt } : {}),
      }
    }
    return out
  } catch {
    return {}
  }
}

export function saveTurnSeenMap(
  seenMap: TurnSeenMap,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(TURN_SEEN_STORAGE_KEY, JSON.stringify(seenMap))
  } catch {
    /* ignore storage write errors */
  }
}

export function loadPendingTurnAlerts(
  storage: StorageLike | null = defaultStorage(),
  seenMap?: TurnSeenMap,
): PendingTurnAlertsMap {
  if (!storage) return {}
  try {
    const raw = storage.getItem(PENDING_TURN_ALERTS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: PendingTurnAlertsMap = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!k || !v || typeof v !== 'object') continue
      const ev = v as Partial<SessionEventPayload>
      if (ev.kind !== 'turn_complete' || typeof ev.target_name !== 'string' || !ev.target_name) {
        continue
      }
      const turnId = resolveEventTurnId(ev as SessionEventPayload)
      if (seenMap && turnId && isTurnSeen(seenMap, { sessionId: ev.session_id, targetName: k, lastTurnId: turnId })) {
        continue
      }
      out[k] = ev as SessionEventPayload
    }
    return out
  } catch {
    return {}
  }
}

export function savePendingTurnAlerts(
  alerts: PendingTurnAlertsMap,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return
  try {
    const persistable: PendingTurnAlertsMap = {}
    const entries = Object.entries(alerts).filter(([, ev]) => ev && ev.kind === 'turn_complete' && ev.target_name)
    for (const [k, ev] of entries.slice(-MAX_PENDING_TURN_ALERTS)) {
      persistable[k] = ev
    }
    storage.setItem(PENDING_TURN_ALERTS_STORAGE_KEY, JSON.stringify(persistable))
  } catch {
    /* ignore storage write errors */
  }
}

export function reconcilePendingTurnAlerts(
  alerts: PendingTurnAlertsMap,
  targets: ReviewTarget[],
  seenMap: TurnSeenMap,
): PendingTurnAlertsMap {
  const keys = Object.keys(alerts)
  if (keys.length === 0) return alerts

  const targetByName = new Map<string, ReviewTarget>()
  const workerByKey = new Map<string, WorkerSession>()
  for (const t of targets) {
    targetByName.set(t.target_name, t)
    for (const w of t.workers || []) {
      workerByKey.set(workerKey(w), w)
    }
  }

  let changed = false
  const next: PendingTurnAlertsMap = {}
  for (const key of keys) {
    const ev = alerts[key]
    const t = targetByName.get(key)
    const w = t ? undefined : workerByKey.get(key)
    const live = t || w

    if (live && isSessionRunning(live)) {
      changed = true
      continue
    }
    if (live?.session_id && ev.session_id && live.session_id !== ev.session_id) {
      changed = true
      continue
    }
    if (ev.kind === 'turn_complete') {
      const turnId = (live ? resolveTargetTurnId(live) : '') || resolveEventTurnId(ev)
      const sessionId = resolveSessionId({
        targetName: key,
        sessionId: live?.session_id || ev.session_id,
      })
      if (turnId && isTurnSeen(seenMap, { sessionId, targetName: key, lastTurnId: turnId })) {
        changed = true
        continue
      }
    }
    next[key] = ev
  }

  return changed ? next : alerts
}

export function evaluateTargetTurnCue(
  target: ReviewTarget,
  opts: {
    pendingAlert?: SessionEventPayload
    turnSeen: TurnSeenMap
    activeVisibleTargets: Set<string>
    isHidden: boolean
  },
): TargetTurnCueState {
  if (isSessionRunning(target)) {
    return { hasUnseenTurn: false, showFinishedCue: false, suppressedBy: 'running', ref: null }
  }

  const rawAlert = opts.pendingAlert
  const alert =
    rawAlert && (!rawAlert.session_id || !target.session_id || rawAlert.session_id === target.session_id)
      ? rawAlert
      : undefined
  const agyTarget = isAgy(target)
  const targetTurnId = resolveTargetTurnId(target)
  const alertTurnId = alert?.kind === 'turn_complete' ? resolveEventTurnId(alert) : ''
  const lastTurnId = targetTurnId || alertTurnId
  const hasFinishedTurn = agyTarget
    ? Boolean(lastTurnId && (target.last_preview || target.last_turn_id || alert?.kind === 'turn_complete'))
    : Boolean(alert?.kind === 'turn_complete' && lastTurnId)

  if (!hasFinishedTurn) {
    return { hasUnseenTurn: false, showFinishedCue: false, ref: null }
  }

  const sessionId = resolveSessionId({
    targetName: target.target_name,
    sessionId: target.session_id || alert?.session_id,
  })
  const ref: TargetTurnRef = {
    targetName: target.target_name,
    sessionId,
    lastTurnId,
  }
  if (isTurnSeen(opts.turnSeen, ref)) {
    return { hasUnseenTurn: false, showFinishedCue: false, ref }
  }
  if (!opts.isHidden && opts.activeVisibleTargets.has(target.target_name)) {
    return { hasUnseenTurn: true, showFinishedCue: false, suppressedBy: 'active_pane', ref }
  }
  return { hasUnseenTurn: true, showFinishedCue: true, ref }
}

export function evaluateWorkerTurnCue(
  worker: WorkerSession,
  opts: {
    pendingAlert?: SessionEventPayload
    turnSeen: TurnSeenMap
    activeVisibleTargets: Set<string>
    isHidden: boolean
  },
): TargetTurnCueState {
  const key = workerKey(worker)
  if (isSessionRunning(worker)) {
    return { hasUnseenTurn: false, showFinishedCue: false, suppressedBy: 'running', ref: null }
  }
  const rawAlert = opts.pendingAlert
  const alert =
    rawAlert && (!rawAlert.session_id || !worker.session_id || rawAlert.session_id === worker.session_id)
      ? rawAlert
      : undefined
  const alertTurnId = alert?.kind === 'turn_complete' ? resolveEventTurnId(alert) : ''
  const lastTurnId = resolveTargetTurnId(worker) || alertTurnId
  if (alert?.kind !== 'turn_complete' || !lastTurnId) {
    return { hasUnseenTurn: false, showFinishedCue: false, ref: null }
  }
  const sessionId = resolveSessionId({
    targetName: key,
    sessionId: worker.session_id || alert?.session_id,
  })
  const ref: TargetTurnRef = {
    targetName: key,
    sessionId,
    lastTurnId,
  }
  if (isTurnSeen(opts.turnSeen, ref)) {
    return { hasUnseenTurn: false, showFinishedCue: false, ref }
  }
  if (!opts.isHidden && opts.activeVisibleTargets.has(key)) {
    return { hasUnseenTurn: true, showFinishedCue: false, suppressedBy: 'active_pane', ref }
  }
  return { hasUnseenTurn: true, showFinishedCue: true, ref }
}

export interface ComputeSessionCueSetsInput {
  targets: ReviewTarget[]
  sessionAlerts: Record<string, SessionEventPayload>
  turnSeen: TurnSeenMap
  activeVisibleTargets: Set<string>
  isHidden: boolean
  mutedLeads: Set<string>
  settledAgy: Set<string>
  snoozedAgy: Record<string, number>
  nowMs?: number
  resolveOwnerLead: (targetName: string) => string | undefined
}

export interface SessionCueSets {
  unreadAgy: Set<string>
  unreadUnmutedAgy: Set<string>
  unreadTargets: Set<string>
  unseenTargets: Set<string>
  unseenTurnRefs: Map<string, TargetTurnRef>
  visibleSessionAlerts: Record<string, SessionEventPayload>
  unacknowledgedCount: number
  unreadSessionsCount: number
}

export function computeSessionCueSets(input: ComputeSessionCueSetsInput): SessionCueSets {
  const nowMs = input.nowMs ?? Date.now()
  const unreadAgy = new Set<string>()
  const unreadUnmutedAgy = new Set<string>()
  const unreadTargets = new Set<string>()
  const unseenTargets = new Set<string>()
  const unseenTurnRefs = new Map<string, TargetTurnRef>()
  const visibleSessionAlerts: Record<string, SessionEventPayload> = {}
  const runningKeys = new Set<string>()
  const visitedKeys = new Set<string>()

  const isSuppressedPolicy = (key: string, parentTarget?: string): boolean => {
    const owner = parentTarget || input.resolveOwnerLead(key)
    if (input.mutedLeads.has(key) || (owner && input.mutedLeads.has(owner))) return true
    if (input.settledAgy.has(key)) return true
    const snoozedUntil = input.snoozedAgy[key]
    if (typeof snoozedUntil === 'number' && snoozedUntil > nowMs) return true
    return false
  }

  for (const t of input.targets) {
    visitedKeys.add(t.target_name)
    if (isSessionRunning(t)) runningKeys.add(t.target_name)

    const cue = evaluateTargetTurnCue(t, {
      pendingAlert: input.sessionAlerts[t.target_name],
      turnSeen: input.turnSeen,
      activeVisibleTargets: input.activeVisibleTargets,
      isHidden: input.isHidden,
    })

    if (cue.hasUnseenTurn && cue.ref) {
      unseenTargets.add(t.target_name)
      unseenTurnRefs.set(t.target_name, cue.ref)
    }
    if (cue.showFinishedCue) {
      unreadTargets.add(t.target_name)
      if (isAgy(t)) {
        unreadAgy.add(t.target_name)
        if (!isSuppressedPolicy(t.target_name)) {
          unreadUnmutedAgy.add(t.target_name)
        }
      }
    }

    for (const w of t.workers || []) {
      const wKey = workerKey(w)
      visitedKeys.add(wKey)
      if (isSessionRunning(w)) runningKeys.add(wKey)

      const wCue = evaluateWorkerTurnCue(w, {
        pendingAlert: input.sessionAlerts[wKey],
        turnSeen: input.turnSeen,
        activeVisibleTargets: input.activeVisibleTargets,
        isHidden: input.isHidden,
      })
      if (wCue.hasUnseenTurn && wCue.ref) {
        unseenTargets.add(wKey)
        unseenTurnRefs.set(wKey, wCue.ref)
      }
      if (wCue.showFinishedCue) {
        unreadTargets.add(wKey)
      }
    }
  }

  for (const [key, alert] of Object.entries(input.sessionAlerts)) {
    if (!visitedKeys.has(key) && alert.kind === 'turn_complete') {
      const turnId = resolveEventTurnId(alert)
      const sessionId = resolveSessionId({ targetName: key, sessionId: alert.session_id })
      if (turnId && !isTurnSeen(input.turnSeen, { sessionId, targetName: key, lastTurnId: turnId })) {
        const ref: TargetTurnRef = { targetName: key, sessionId, lastTurnId: turnId }
        unseenTargets.add(key)
        unseenTurnRefs.set(key, ref)
        if (input.isHidden || !input.activeVisibleTargets.has(key)) {
          unreadTargets.add(key)
          if (alert.source === 'agy') {
            unreadAgy.add(key)
            if (!isSuppressedPolicy(key, alert.parent_target)) {
              unreadUnmutedAgy.add(key)
            }
          }
        }
      }
    }

    if (isSuppressedPolicy(key, alert.parent_target)) continue
    if (runningKeys.has(key)) continue
    if (!input.isHidden && input.activeVisibleTargets.has(key)) continue
    if (alert.kind === 'turn_complete') {
      const ref = unseenTurnRefs.get(key)
      const turnId = ref?.lastTurnId || resolveEventTurnId(alert)
      const sessionId = ref?.sessionId || resolveSessionId({ targetName: key, sessionId: alert.session_id })
      if (turnId && isTurnSeen(input.turnSeen, { sessionId, targetName: key, lastTurnId: turnId })) {
        continue
      }
    }
    visibleSessionAlerts[key] = alert
  }

  const ackUnique = new Set<string>(Object.keys(visibleSessionAlerts))
  for (const t of input.targets) {
    if (t.needs_attention && !input.mutedLeads.has(t.target_name)) {
      ackUnique.add(t.target_name)
    }
    for (const w of t.workers || []) {
      if (w.needs_attention && !input.mutedLeads.has(t.target_name)) {
        ackUnique.add(workerKey(w))
      }
    }
  }

  const badgeUnique = new Set<string>(ackUnique)
  for (const name of unreadUnmutedAgy) {
    badgeUnique.add(name)
  }

  return {
    unreadAgy,
    unreadUnmutedAgy,
    unreadTargets,
    unseenTargets,
    unseenTurnRefs,
    visibleSessionAlerts,
    unacknowledgedCount: ackUnique.size,
    unreadSessionsCount: badgeUnique.size,
  }
}

export function readableTargetLabel(targetName: string, explicitLabel?: string): string {
  const clean = (explicitLabel || '').trim()
  if (clean) return clean
  if (!targetName) return 'Session'
  if (targetName.endsWith(':agy')) return `${targetName.slice(0, -4)} · agy`
  if (targetName.endsWith(':oc')) return targetName.slice(0, -3)
  return targetName
}

export function buildNotificationTag(event: SessionEventPayload): string {
  const key = event.issue_id ? `gate:${event.issue_id}` : event.target_name || 'session'
  const kind = event.kind || 'event'
  return `amaryl:${key}:${kind}`
}

export function formatNotificationCopy(event: SessionEventPayload): {
  title: string
  body: string
  toastText: string
  actionLabel: string
} {
  const label = readableTargetLabel(event.target_name, event.label)
  const summary = (event.summary || '').trim()

  if (event.kind === 'gate') {
    const headline = summary || event.issue_id || 'New decision waiting'
    return {
      title: 'Amaryl · Decision needed',
      body: headline,
      toastText: `Needs you: ${headline}`,
      actionLabel: 'Decide',
    }
  }

  if (event.kind === 'permission' || event.kind === 'needs_attention') {
    const attnLabel =
      event.kind === 'permission' || event.attention_kind === 'permission'
        ? 'needs permission'
        : 'needs input'
    return {
      title: `${label} ${attnLabel}`,
      body: summary || 'Waiting for your response.',
      toastText: `${label} ${attnLabel}`,
      actionLabel: 'Open',
    }
  }

  if (event.kind === 'error') {
    return {
      title: `${label} hit an error`,
      body: summary || 'Check the session pane for details.',
      toastText: `${label} hit an error`,
      actionLabel: 'Open',
    }
  }

  return {
    title: `${label} finished`,
    body: summary || 'Turn complete.',
    toastText: `${label} finished`,
    actionLabel: 'Open',
  }
}

export interface NotificationGate {
  evaluate: (event: SessionEventPayload, ctx: NotificationEvalContext) => NotificationDecision
  reset: () => void
}

export function createNotificationGate(opts: { cooldownMs?: number } = {}): NotificationGate {
  const cooldownMs = Math.max(0, opts.cooldownMs ?? DEFAULT_NOTIFICATION_COOLDOWN_MS)
  const lastFiredAt = new Map<string, number>()

  return {
    evaluate(event: SessionEventPayload, ctx: NotificationEvalContext): NotificationDecision {
      const tag = buildNotificationTag(event)
      const copy = formatNotificationCopy(event)
      const target = (event.target_name || '').trim()

      if (event.kind !== 'gate' && target) {
        const owner = event.parent_target || ctx.resolveOwnerLead?.(target)
        if (ctx.mutedLeads.has(target) || (owner && ctx.mutedLeads.has(owner))) {
          return { notify: false, reason: 'muted', tag, ...copy, event }
        }
        const snoozedUntil = ctx.snoozedAgy[target]
        if (typeof snoozedUntil === 'number' && snoozedUntil > ctx.nowMs) {
          return { notify: false, reason: 'snoozed', tag, ...copy, event }
        }
        if (ctx.settledAgy.has(target)) {
          return { notify: false, reason: 'settled', tag, ...copy, event }
        }
        if (event.kind === 'turn_complete' && ctx.turnSeen) {
          const turnId = resolveEventTurnId(event)
          if (turnId && isTurnSeen(ctx.turnSeen, { sessionId: event.session_id, targetName: target, lastTurnId: turnId })) {
            return { notify: false, reason: 'seen', tag, ...copy, event }
          }
        }
        if (!ctx.isHidden && ctx.activeVisibleTargets.has(target)) {
          return { notify: false, reason: 'active_pane', tag, ...copy, event }
        }
      }

      const cooldownKey = event.kind === 'gate' && event.issue_id ? `gate:${event.issue_id}` : target || tag
      const prevAt = lastFiredAt.get(cooldownKey)
      if (prevAt !== undefined && ctx.nowMs - prevAt < cooldownMs) {
        return { notify: false, reason: 'cooldown', tag, ...copy, event }
      }

      lastFiredAt.set(cooldownKey, ctx.nowMs)
      return {
        notify: true,
        channel: ctx.isHidden ? 'browser' : 'toast',
        tag,
        ...copy,
        event,
      }
    },
    reset() {
      lastFiredAt.clear()
    },
  }
}

export interface MinimalAskItem {
  id: string
  title: string
  ask_headline?: string
  ask?: string
  owner_label?: string
}

/**
 * Edge-trigger detector for brand-new Beads `needs_you` items.
 * When `prevSeenIds` is `null` (initial hydration), seeds silently and emits nothing.
 */
export function diffNewNeedsGates(
  prevSeenIds: Set<string> | null,
  currentNeeds: MinimalAskItem[],
  nowIso: string = new Date().toISOString(),
): { nextSeen: Set<string>; added: SessionEventPayload[] } {
  const nextSeen = new Set(currentNeeds.map((i) => i.id))
  if (prevSeenIds === null) {
    return { nextSeen, added: [] }
  }
  const added: SessionEventPayload[] = []
  for (const item of currentNeeds) {
    if (prevSeenIds.has(item.id)) continue
    added.push({
      source: 'beads',
      target_name: '',
      issue_id: item.id,
      label: item.owner_label && item.owner_label !== 'No owner' ? item.owner_label : item.id,
      kind: 'gate',
      summary: item.ask_headline || item.ask || item.title || item.id,
      at: nowIso,
    })
  }
  return { nextSeen, added }
}
