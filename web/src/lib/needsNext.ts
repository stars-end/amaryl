// "Send, then Next" triage helpers for the Needs Decision list.
// Pure and headless so the list, the card footer and the tests share one
// definition of what counts as actionable and where focus advances after an
// answer. The list order is always the server's flat order (partitionInbox);
// withdrawn asks are never actionable.
import type { QueueItem } from '../types'
import { inboxRowHeadline, partitionInbox, sortInboxFlat } from './inboxModel'

/** Live open asks in Needs Decision order: withdrawn rows are excluded. */
export function actionableNeeds(needs: readonly QueueItem[]): QueueItem[] {
  const live = (needs || []).filter((item) => item && !item.withdraw_requested && item.needs_you !== false)
  return sortInboxFlat(live)
}

/** The next actionable ask after the selected one, wrapping to the first. Null when
 *  fewer than two actionable asks are queued, so a single ask never advertises a "next". */
export function nextNeedsItem(needs: readonly QueueItem[], selectedId: string | null): QueueItem | null {
  const list = actionableNeeds(needs)
  if (list.length <= 1) return null
  const idx = selectedId ? list.findIndex((item) => item.id === selectedId) : -1
  if (idx < 0) return list[0]
  return list[(idx + 1) % list.length]
}

/** The previous actionable ask before the selected one, wrapping to the last. */
export function previousNeedsItem(needs: readonly QueueItem[], selectedId: string | null): QueueItem | null {
  const list = actionableNeeds(needs)
  if (list.length <= 1) return null
  const idx = selectedId ? list.findIndex((item) => item.id === selectedId) : -1
  if (idx < 0) return list[list.length - 1]
  return list[(idx - 1 + list.length) % list.length]
}

/** Keyboard step for the triage list: direction +1 is next/skip forward, -1 is previous. */
export function stepNeedsSelection(
  needs: readonly QueueItem[],
  selectedId: string | null,
  direction: 1 | -1,
): string | null {
  const list = actionableNeeds(needs)
  if (list.length === 0) return null
  const idx = selectedId ? list.findIndex((item) => item.id === selectedId) : -1
  if (idx < 0) return direction === 1 ? list[0].id : list[list.length - 1].id
  if (list.length === 1) return null
  return list[(idx + direction + list.length) % list.length].id
}

/** Compact preview copy shown near the answer action. Empty when there is no next ask. */
export function nextNeedsPreview(needs: readonly QueueItem[], selectedId: string | null): string {
  const next = nextNeedsItem(needs, selectedId)
  return next ? `Next up: ${inboxRowHeadline(next)}` : ''
}

/**
 * Where focus should move after an answer write. Only advances once the answered ask
 * is no longer live: a stale-revision conflict or first-answer-wins rejection leaves
 * the ask in the list, and the list must not move away from the card the founder is
 * still looking at. The next id follows the order the list had before the write.
 */
export function nextIdAfterAnswer(
  previousOrder: readonly string[],
  remainingNeeds: readonly QueueItem[],
  answeredId: string,
): string | null {
  const remaining = actionableNeeds(remainingNeeds)
  const remainingIds = new Set(remaining.map((item) => item.id))
  if (remainingIds.has(answeredId)) return null
  const start = previousOrder.indexOf(answeredId)
  if (start >= 0 && previousOrder.length > 0) {
    for (let offset = 1; offset <= previousOrder.length; offset += 1) {
      const candidate = previousOrder[(start + offset) % previousOrder.length]
      if (remainingIds.has(candidate)) return candidate
    }
  }
  return remaining[0]?.id ?? null
}

/** All open asks including withdrawn, normalized by the shared inbox partition. */
export function partitionNeeds(needs: readonly QueueItem[], waiting: readonly QueueItem[] = []) {
  return partitionInbox([...needs], [...waiting])
}
