import type { ActivityEvent, BoardResponse, ReviewTarget, SessionEventPayload } from '../types'
import { isAgy, targetLabel, workerHostTag } from '../sessions/labels.ts'
import { formatPT, formatPTTooltip } from '../utils/time.ts'

export interface FeedItem {
  id: string
  kind: 'agy' | 'opencode' | 'attention' | 'shipped' | 'review' | 'event'
  title: string
  preview?: string
  meta: string
  issueId?: string
  targetName?: string
  age: string
  timeTitle?: string
  ts: number
  unread?: boolean
}

function parseTimestampMs(iso?: string | null): number {
  if (!iso) return 0
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function relativeAge(iso?: string | null): string {
  if (!iso) return ''
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const mins = Math.round(ms / 60_000)
  if (mins < 1) return 'now'
  if (mins < 60) return `${mins}m`
  const hrs = Math.round(mins / 60)
  if (hrs < 48) return `${hrs}h`
  return `${Math.round(hrs / 24)}d`
}

function isSignalActivity(a: ActivityEvent): boolean {
  if (/bd-sock-/.test(`${a.issue_id} ${a.detail}`)) return false
  const k = (a.kind || '').toLowerCase()
  const d = (a.detail || '').toLowerCase()
  // Exclude noisy routine Working heartbeats; keep completions, reviews, outcomes, decisions
  if (k === 'working') return false
  if (k === 'closed' || k === 'decided' || k === 'result') return true
  if (d.includes('peer_review') || d.includes('outcome:') || d.includes('merged') || d.includes('ship')) return true
  return false
}

/** Unified signal-only catch-up feed shared by the Right Feedbar and Home right rail. */
export function buildSignalFeed(
  board: BoardResponse | null,
  targets: ReviewTarget[],
  unreadAgy: Set<string>,
  sessionAlerts: Record<string, SessionEventPayload> = {},
): FeedItem[] {
  const items: FeedItem[] = []
  const seenIssues = new Set<string>()
  const seenTargets = new Set<string>()

  // 0. OpenCode targets (or workers) actively needing attention (permission/question)
  for (const t of targets) {
    if (isAgy(t)) continue
    if (t.needs_attention) {
      seenTargets.add(t.target_name)
      const ts = parseTimestampMs(t.updated_at) || Date.now()
      items.push({
        id: `attn:${t.target_name}:${t.needs_attention}`,
        kind: 'attention',
        title: `${targetLabel(t.target_name)} needs ${t.needs_attention}`,
        preview: t.attention_summary || t.session_title || 'Waiting for input in OpenCode',
        meta: 'OpenCode · needs input',
        targetName: t.target_name,
        age: formatPT(t.updated_at) || 'now',
        timeTitle: formatPTTooltip(t.updated_at) || undefined,
        ts: ts + 60_000,
        unread: true,
      })
    }
    for (const w of t.workers || []) {
      if (!w.needs_attention) continue
      const wKey = `worker:${w.session_id}`
      seenTargets.add(wKey)
      const ts = parseTimestampMs(w.updated_at) || Date.now()
      const hostTag = workerHostTag(w)
      items.push({
        id: `attn:${wKey}:${w.needs_attention}`,
        kind: 'attention',
        title: `${w.bead || w.title || w.session_id} needs ${w.needs_attention}`,
        preview: w.attention_summary || `${targetLabel(t.target_name)} worker waiting for input`,
        meta: hostTag ? `${targetLabel(t.target_name)} · ${hostTag}` : `${targetLabel(t.target_name)} · worker`,
        targetName: wKey,
        age: formatPT(w.updated_at) || 'now',
        timeTitle: formatPTTooltip(w.updated_at) || undefined,
        ts: ts + 60_000,
        unread: true,
      })
    }
  }

  // 0b. Unacknowledged live session alerts (OpenCode completions / Agy permissions or errors)
  for (const alert of Object.values(sessionAlerts)) {
    if (!alert.target_name || seenTargets.has(alert.target_name)) continue
    if (alert.source === 'agy' && alert.kind === 'turn_complete') continue // covered by Agy section below
    seenTargets.add(alert.target_name)
    const ts = parseTimestampMs(alert.at) || Date.now()
    const isAttn = alert.kind === 'permission' || alert.kind === 'needs_attention' || alert.kind === 'error'
    const alertHostTag = workerHostTag({
      remote: Boolean(alert.worker_host),
      worker_host: alert.worker_host,
      worker_backend: alert.worker_backend,
    })
    items.push({
      id: `sess:${alert.target_name}:${alert.kind}:${alert.at || ''}`,
      kind: isAttn ? 'attention' : alert.source === 'agy' ? 'agy' : 'opencode',
      title: alert.label || targetLabel(alert.target_name),
      preview: alert.summary || (alert.kind === 'turn_complete' ? 'Finished turn' : 'Needs attention'),
      meta:
        alert.source === 'opencode'
          ? alert.kind === 'turn_complete'
            ? alertHostTag
              ? `OpenCode · ${alertHostTag} · finished`
              : 'OpenCode · finished'
            : alertHostTag
              ? `OpenCode · ${alertHostTag} · ${alert.attention_kind || alert.kind}`
              : `OpenCode · ${alert.attention_kind || alert.kind}`
          : `Neon · ${alert.kind}`,
      targetName: alert.target_name,
      age: formatPT(alert.at) || relativeAge(alert.at) || 'now',
      timeTitle: formatPTTooltip(alert.at) || undefined,
      ts,
      unread: true,
    })
  }

  // 1. Finished agy turns with a real assistant reply preview
  for (const t of targets) {
    if (!isAgy(t)) continue
    if (t.state === 'working') continue
    const preview = (t.last_preview || '').trim()
    if (!preview) continue
    const ts = parseTimestampMs(t.updated_at)
    items.push({
      id: `agy:${t.target_name}:${t.updated_at || ''}`,
      kind: 'agy',
      title: targetLabel(t.target_name),
      preview,
      meta: t.model ? t.model.replace(/^gemini-/, 'Gem ').replace(/-/g, ' ') : 'Neon',
      targetName: t.target_name,
      age: formatPT(t.updated_at) || relativeAge(t.updated_at) || 'recent',
      timeTitle: formatPTTooltip(t.updated_at) || undefined,
      ts,
      unread: unreadAgy.has(t.target_name),
    })
  }

  // 1b. Recent idle OpenCode lead & remote worker turns with updated_at
  const DAY = 24 * 3600 * 1000
  for (const t of targets) {
    if (isAgy(t)) continue
    if (t.session_url && !seenTargets.has(t.target_name) && t.state !== 'working' && t.updated_at) {
      const ts = Date.parse(t.updated_at)
      if (Number.isFinite(ts) && Date.now() - ts <= DAY) {
        items.push({
          id: `oc:${t.target_name}:${t.updated_at}`,
          kind: 'opencode',
          title: targetLabel(t.target_name),
          preview: t.session_title || undefined,
          meta: 'OpenCode',
          targetName: t.target_name,
          age: formatPT(t.updated_at) || relativeAge(t.updated_at),
          timeTitle: formatPTTooltip(t.updated_at) || undefined,
          ts,
          unread: Boolean(sessionAlerts[t.target_name]),
        })
      }
    }
    for (const w of t.workers || []) {
      if (!w.remote || w.active || !w.updated_at) continue
      const wKey = `worker:${w.session_id}`
      if (seenTargets.has(wKey)) continue
      const ts = Date.parse(w.updated_at)
      if (!Number.isFinite(ts) || Date.now() - ts > DAY) continue
      seenTargets.add(wKey)
      const hostTag = workerHostTag(w)
      const ownerLabel = t.session_url ? targetLabel(t.target_name) : ''
      items.push({
        id: `oc:${wKey}:${w.updated_at}`,
        kind: 'opencode',
        title: w.bead || w.title.replace(/^worker\s+/i, '') || w.session_id,
        preview: w.title || undefined,
        meta: [ownerLabel, hostTag || 'remote'].filter(Boolean).join(' · '),
        targetName: wKey,
        age: formatPT(w.updated_at) || relativeAge(w.updated_at),
        timeTitle: formatPTTooltip(w.updated_at) || undefined,
        ts,
        unread: Boolean(sessionAlerts[wKey]),
      })
    }
  }

  // 2. Shipped Beads in the last 24h
  for (const c of board?.closed ?? []) {
    const ts = parseTimestampMs(c.closed_at)
    if (c.closed_at && ts > 0 && Date.now() - ts > DAY) continue
    seenIssues.add(c.id)
    items.push({
      id: `shipped:${c.id}`,
      kind: 'shipped',
      title: c.title.replace(/^shipped:\s*/i, ''),
      meta: 'Shipped',
      issueId: c.id,
      age: formatPT(c.closed_at) || c.age || relativeAge(c.closed_at),
      timeTitle: formatPTTooltip(c.closed_at) || undefined,
      ts,
    })
  }

  // 3. High-signal Beads activity (PEER_REVIEW verdicts, OUTCOME results, Decided)
  const actList = board?.activity ?? []
  for (const a of actList) {
    if (!isSignalActivity(a)) continue
    if (a.issue_id && seenIssues.has(a.issue_id) && (a.kind || '').toLowerCase() === 'closed') continue
    const isReview = /peer_review|verdict=/i.test(a.detail || '')
    const ts = parseTimestampMs(a.created_at)
    items.push({
      id: `act:${a.id}:${a.time}`,
      kind: isReview ? 'review' : 'event',
      title: a.detail || a.kind,
      meta: [a.kind, a.author_display || a.author_lead].filter(Boolean).join(' · '),
      issueId: a.issue_id || undefined,
      age: formatPT(a.created_at) || a.time || '',
      timeTitle: formatPTTooltip(a.created_at) || undefined,
      ts,
    })
  }

  // Sort newest first; keep unread agy turns floating near top when timestamps tie
  items.sort((a, b) => {
    if (a.ts !== b.ts) return b.ts - a.ts
    if (a.unread !== b.unread) return a.unread ? -1 : 1
    return 0
  })

  return items.slice(0, 24)
}
