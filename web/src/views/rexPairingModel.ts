import type { RexPairingInfo, RexPairingStatus } from '../types.ts'

export type PairingTone = 'live' | 'attn' | 'risk' | 'muted'

export interface PairingReadinessModel {
  state: string
  label: string
  warning: string
  tone: PairingTone
}

const PAIRING_WARNINGS: Record<string, string> = {
  ready: '',
  expired: 'Rex pairing code expired.',
  not_ready: 'Rex pairing is not ready.',
  unavailable: 'Rex pairing is unavailable.',
}

/** Normalize the Fleet-health readiness view; it never carries a token or link. */
export function pairingReadiness(status?: RexPairingStatus | null): PairingReadinessModel {
  const rawState = typeof status?.state === 'string' ? status.state.trim().toLowerCase() : ''
  const ready = Boolean(status?.ready) || rawState === 'ready'
  const state = ready ? 'ready' : rawState in PAIRING_WARNINGS ? rawState : 'unavailable'
  const label =
    state === 'ready'
      ? 'Ready'
      : state === 'expired'
        ? 'Expired'
        : state === 'not_ready'
          ? 'Not ready'
          : 'Unavailable'
  const warning =
    state === 'ready'
      ? ''
      : (status?.warning || PAIRING_WARNINGS[state] || PAIRING_WARNINGS.unavailable)
  const tone: PairingTone = state === 'ready' ? 'live' : state === 'unavailable' ? 'muted' : 'attn'
  return { state, label, warning, tone }
}

/** Accept only the documented rex://pair deep-link shape. */
export function isRexPairLink(value: unknown): value is string {
  return typeof value === 'string' && /^rex:\/\/pair(?:\?|$)/.test(value.trim())
}

/** Render a server-provided QR matrix as one compact SVG path (with quiet zone). */
export function buildQrPath(matrix: number[][], quiet = 2): { d: string; size: number } {
  if (!Array.isArray(matrix) || matrix.length === 0) return { d: '', size: 0 }
  const rows = matrix.length
  const cols = Array.isArray(matrix[0]) ? matrix[0].length : 0
  if (cols === 0) return { d: '', size: 0 }
  const parts: string[] = []
  for (let r = 0; r < rows; r += 1) {
    const row = matrix[r]
    if (!Array.isArray(row)) continue
    for (let c = 0; c < cols; c += 1) {
      if (row[c]) parts.push(`M${c + quiet} ${r + quiet}h1v1h-1z`)
    }
  }
  return { d: parts.join(''), size: Math.max(rows, cols) + quiet * 2 }
}

export function pairingExpiresAt(
  info: RexPairingInfo | null | undefined,
  fetchedAtMs: number | null,
): number | null {
  if (!info) return null
  if (info.expires_at) {
    const parsed = Date.parse(info.expires_at)
    if (Number.isFinite(parsed)) return parsed
  }
  const secs = info.expires_in_seconds
  if (typeof secs === 'number' && Number.isFinite(secs) && secs > 0 && fetchedAtMs !== null) {
    return fetchedAtMs + secs * 1000
  }
  return null
}

export function formatPairingExpiry(expiresAtMs: number | null, nowMs: number): string {
  if (expiresAtMs === null) return 'Pairing link expires automatically.'
  const remaining = Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000))
  if (remaining <= 0) return 'Pairing code expired — refresh to get a new one.'
  const mins = Math.floor(remaining / 60)
  const secs = remaining % 60
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60)
    return `Expires in ${hrs}h ${mins % 60}m`
  }
  return `Expires in ${mins}:${String(secs).padStart(2, '0')}`
}
