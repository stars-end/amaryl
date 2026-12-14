import type { BoardResponse, QueueItem } from '../types.ts'

export interface LiveIssueRevision {
  updatedAt: string
  status?: string
  assignee?: string
  needsYou?: boolean
}

export interface StaleRevisionResult {
  stale: boolean
  reason: string
  capturedUpdatedAt: string
  liveUpdatedAt: string
}

export function extractQueueItemRevision(
  items: readonly QueueItem[] | undefined,
  issueId: string | null | undefined,
): LiveIssueRevision | null {
  const cleanId = (issueId || '').trim()
  if (!cleanId || !items || items.length === 0) return null
  const found = items.find((it) => it.id === cleanId)
  if (!found) return null
  return {
    updatedAt: String(found.updated_at || found.answered_at || '').trim(),
    needsYou: Boolean(found.needs_you),
  }
}

export function extractBoardIssueRevision(
  board: BoardResponse | null | undefined,
  issueId: string | null | undefined,
): LiveIssueRevision | null {
  const cleanId = (issueId || '').trim()
  if (!cleanId || !board) return null

  const fromAll = (board.all_issues || []).find((it) => it.id === cleanId)
  if (fromAll) {
    return {
      updatedAt: String(fromAll.updated_at || '').trim(),
      status: String(fromAll.status || '').trim().toLowerCase(),
      assignee: String(fromAll.assignee || '').trim(),
    }
  }

  const fromFocus = (board.focus_now || []).find((it) => it.id === cleanId)
  if (fromFocus) {
    return {
      updatedAt: String(fromFocus.updated_at || '').trim(),
      status: String(fromFocus.status || '').trim().toLowerCase(),
      assignee: String(fromFocus.assignee || '').trim(),
    }
  }

  for (const row of board.leads || []) {
    if (row.current && row.current.id === cleanId) {
      return {
        updatedAt: String(row.current.updated_at || '').trim(),
        status: String(row.current.status || '').trim().toLowerCase(),
        assignee: String(row.lead || row.slug || '').trim(),
      }
    }
  }

  const fromTriage = [...(board.triage || []), ...(board.triage_old || [])].find((it) => it.id === cleanId)
  if (fromTriage) {
    return {
      updatedAt: String(fromTriage.updated_at || '').trim(),
    }
  }

  const fromClosed = (board.closed || []).find((it) => it.id === cleanId)
  if (fromClosed) {
    return {
      updatedAt: String(fromClosed.closed_at || '').trim(),
      status: 'closed',
    }
  }

  return null
}

export function detectStaleRevision(opts: {
  capturedUpdatedAt: string
  liveUpdatedAt?: string | null
  capturedStatus?: string
  liveStatus?: string | null
  capturedAssignee?: string
  liveAssignee?: string | null
  capturedNeedsYou?: boolean
  liveNeedsYou?: boolean | null
}): StaleRevisionResult {
  const captured = (opts.capturedUpdatedAt || '').trim()
  const live = String(opts.liveUpdatedAt || '').trim()

  if (opts.capturedNeedsYou === true && opts.liveNeedsYou === false) {
    return {
      stale: true,
      reason: 'This ask was answered or updated in the background.',
      capturedUpdatedAt: captured,
      liveUpdatedAt: live,
    }
  }

  if (captured && live && captured !== live) {
    return {
      stale: true,
      reason: `Updated in the background since open (${captured} → ${live}).`,
      capturedUpdatedAt: captured,
      liveUpdatedAt: live,
    }
  }

  const capStatus = (opts.capturedStatus || '').trim().toLowerCase()
  const curStatus = String(opts.liveStatus || '').trim().toLowerCase()
  if (capStatus && curStatus && capStatus !== curStatus) {
    return {
      stale: true,
      reason: `Status changed in the background (${capStatus} → ${curStatus}).`,
      capturedUpdatedAt: captured,
      liveUpdatedAt: live,
    }
  }

  const capAssignee = (opts.capturedAssignee || '').trim()
  const curAssignee = String(opts.liveAssignee || '').trim()
  if (capAssignee !== curAssignee && opts.liveAssignee !== undefined && opts.liveAssignee !== null) {
    return {
      stale: true,
      reason: `Owner changed in the background (${capAssignee || 'unassigned'} → ${curAssignee || 'unassigned'}).`,
      capturedUpdatedAt: captured,
      liveUpdatedAt: live,
    }
  }

  return {
    stale: false,
    reason: '',
    capturedUpdatedAt: captured,
    liveUpdatedAt: live,
  }
}
