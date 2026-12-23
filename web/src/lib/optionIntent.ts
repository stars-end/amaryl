// Needs Decision: what a listed option will do, as the server states it.
//
// A card option carries an `intent` from the Bead's contract (`resume`, `stop`,
// `defer`, `reroute`). A `defer` or `stop` option is a HOLD: choosing it pauses or
// ends the work. It sits beside the resume option, looks the same at a glance, and
// so a fast tap can record "Not now" while the founder believes they approved. The
// intent is the only source: it is never inferred from words in the label, and it
// is shown as text as well as colour so it is never colour alone.

import type { OptionDetail } from '../types.ts'

export const OPTION_INTENTS = ['resume', 'stop', 'defer', 'reroute'] as const

export type OptionIntent = (typeof OPTION_INTENTS)[number]

/** What the hold will do, in two or three words the founder reads before tapping. */
export const HOLD_CUES = { defer: 'Not now', stop: 'Stop' } as const

export function parseOptionIntent(value: unknown): OptionIntent | '' {
  return typeof value === 'string' && (OPTION_INTENTS as readonly string[]).includes(value)
    ? (value as OptionIntent)
    : ''
}

/** Only `defer` and `stop` hold the work; `resume` and `reroute` let it run. */
export function isHoldIntent(intent: OptionIntent | '' | undefined): boolean {
  return intent === 'defer' || intent === 'stop'
}

export function isHoldOption(option: Pick<OptionDetail, 'intent'> | null | undefined): boolean {
  return isHoldIntent(option?.intent)
}

/** The text cue for a hold option; empty for every other option. */
export function holdCue(intent: OptionIntent | '' | undefined): string {
  if (intent === 'defer' || intent === 'stop') return HOLD_CUES[intent]
  return ''
}

/** The intent of the option with this exact label. An unknown label has none. */
export function optionIntentFor(
  details: OptionDetail[] | undefined | null,
  label: string,
): OptionIntent | '' {
  const target = label.trim()
  if (!details || !target) return ''
  const match = details.find((d) => d.label.trim() === target)
  return parseOptionIntent(match?.intent)
}

/**
 * How the card words its primary button. The verb follows the selected intent:
 * a hold never says "Approve", which is the word the founder reads as "go".
 * `kind` is the choice kind the card already works in (`info` is the question).
 */
export function submitLabel(opts: {
  kind: 'option' | 'approve' | 'decline' | 'info' | 'other'
  intent?: OptionIntent | ''
  note?: boolean
  submitting?: boolean
}): string {
  if (opts.submitting) return 'Sending…'
  if (opts.kind === 'info') return 'Ask the owner'
  const withNote = Boolean(opts.note)
  if (opts.kind === 'option' && isHoldIntent(opts.intent)) {
    return withNote ? 'Hold with Notes' : 'Hold and send'
  }
  return withNote ? 'Approve with Notes' : 'Approve and send'
}
