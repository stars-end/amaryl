/** Pure helpers for the one-tap "Not needed" label. No DOM, no network. */

export const NOT_NEEDED_LABEL = 'not_needed'

export interface NotNeededResult {
  ok: boolean
  id?: string
  label?: string
  duplicate?: boolean
  message?: string
}

/**
 * The label is strictly separate from the gate, the answer and the nudge, so it
 * is offered for every ask or push the founder can see, answered or not, and it
 * never depends on the decision controls being enabled.
 */
export function canMarkNotNeeded(itemId: string | null | undefined, busy: boolean): boolean {
  return Boolean(itemId && itemId.trim()) && !busy
}

/** A toast line for a label result; never echoes ask text. */
export function describeNotNeeded(result: NotNeededResult): string {
  if (!result.ok) return result.message || 'Could not label.'
  if (result.duplicate) return 'Already marked Not needed.'
  return 'Marked Not needed.'
}
