import type { ReviewTarget } from './types'

export function isTerminalPeer(row: ReviewTarget) {
  return ['agy', 'antigravity', 'agy-cli'].includes(row.app.toLowerCase())
}

export function isWorkbenchMember(row: ReviewTarget) {
  return !!row.window_label && (row.target_name === row.window_label + ':oc' ||
    row.target_name === row.window_label + ':agy')
}

// Keep the inventory as authority: never derive a destination or guess the first live peer.
export function terminalPeer(row: ReviewTarget | undefined, rows: ReviewTarget[]) {
  if (!row || rows.filter(other => other.target_name === row.target_name).length !== 1) return undefined
  if (isTerminalPeer(row)) return row
  if (row.app.toLowerCase() !== 'opencode' || !isWorkbenchMember(row) ||
      row.target_name !== row.window_label + ':oc') return undefined
  const peers = rows.filter(other => other.window_label === row.window_label && isTerminalPeer(other))
  return peers.length === 1 ? peers[0] : undefined
}
