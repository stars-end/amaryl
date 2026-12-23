// What became of the work a resolved gate was holding. Rendered on the answered gate's
// card only (see lib/answerOutcome.ts): "Unblocked" with the work now ready for its owner,
// "Still blocked" when another Bead in the dependency graph still holds it, or a calm
// "Hold recorded" when the answer was a defer/stop option that frees nothing. The blocked
// state is amber with an icon and the word "blocked"; the hold state is neutral with a
// clock icon and never the live-green unblocked strip.
import { AlertTriangle, ArrowRightCircle, Clock } from 'lucide-react'
import { outcomeFor, type AnswerOutcome, type OutcomeCopy } from '@/lib/answerOutcome'
import { cn } from '@/lib/utils'

export function AnswerOutcomeStrip({ outcome, className }: { outcome: AnswerOutcome | null; className?: string }) {
  if (!outcome) return null
  const copy = outcomeFor(outcome)
  const blocked = outcome.state === 'blocked'
  const held = outcome.state === 'held'
  return (
    <div
      role="status"
      data-testid="ask-outcome"
      data-outcome={outcome.state}
      className={cn(
        'flex min-w-0 items-start gap-2.5 rounded-lg border px-4 py-3 text-[13px]',
        blocked
          ? 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-foreground'
          : held
            ? 'border-border bg-muted text-foreground'
            : 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-foreground',
        className,
      )}
    >
      {blocked ? (
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--color-attn)]" />
      ) : held ? (
        <Clock className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      ) : (
        <ArrowRightCircle className="mt-0.5 size-4 shrink-0 text-[var(--color-live)]" />
      )}
      <div className="min-w-0">
        <p className="font-medium">{copy.headline}</p>
        <p className="mt-0.5 break-words text-xs text-muted-foreground">{copy.detail}</p>
      </div>
    </div>
  )
}

export type { OutcomeCopy }
