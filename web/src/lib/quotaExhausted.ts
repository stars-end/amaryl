/** Client-side classification of ACP/OpenCode quota-exhausted errors. */

export interface QuotaErrorShape {
  quota_exhausted?: boolean
  error?: string | null
}

const QUOTA_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[^0-9])-32003(?:[^0-9]|$)/,
  /\bprovider\.quota\b/i,
  /\bquota[-_ ]exhausted\b/i,
  /\busage limit (?:reached|exhausted)\b/i,
]

/** True when a session snapshot or surfaced error is a quota-exhausted condition. */
export function classifyQuotaExhausted(input?: QuotaErrorShape | null): boolean {
  if (!input) return false
  if (input.quota_exhausted === true) return true
  const error = String(input.error || '').trim()
  if (!error) return false
  return QUOTA_PATTERNS.some((pattern) => pattern.test(error))
}

export function quotaBannerMessage(accountLabel?: string): string {
  const who = accountLabel ? `${accountLabel}'s` : 'This'
  return `${who} quota is exhausted. Switch to another account or open Usage & Quotas to see when it resets.`
}
