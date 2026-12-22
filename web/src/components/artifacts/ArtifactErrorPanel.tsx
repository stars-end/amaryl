/**
 * The errors an HTML artifact raised inside its sandboxed frame: the pill in the
 * bar that counts them, and the list it opens into with Send errors to draft.
 *
 * A prototype that throws, logs `console.error`, rejects a promise nobody
 * catches, or trips the Content Security Policy used to fail in silence, because
 * nothing outside an opaque frame can see in. The frame's shim now reports each
 * one to the host, and this is where they surface.
 *
 * This is host chrome. Every `text` arrived over the postMessage channel and was
 * validated against a closed shape before it reached here; it is rendered as a
 * React text node, never as HTML, so artifact text cannot become host markup.
 *
 * Two parts, because the bar is one `h-9` row of controls that must never wrap
 * (on a phone it is 44px touch targets with no room to spare): `ArtifactErrorsPill`
 * sits in the bar, and `ArtifactErrorsList` is its sibling row under the bar.
 * Both render nothing until the frame has reported at least one error.
 */
import { AlertTriangle, ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { MAX_ARTIFACT_ERRORS, type ArtifactError } from '@/lib/artifactMessages'

/** The errors to show: the frame's list, already validated, first raised first shown. */
export interface ArtifactErrorsBaseProps {
  errors: readonly ArtifactError[]
  /** The id of the list element, so the pill's `aria-controls` names it. */
  listId: string
}

export interface ArtifactErrorsPillProps extends ArtifactErrorsBaseProps {
  /** True while the list is showing. Owned by the surface, so it survives a remount of the frame. */
  open: boolean
  onToggle: () => void
}

export interface ArtifactErrorsListProps extends ArtifactErrorsBaseProps {
  /**
   * Queue the errors into the owning session's composer as a Markdown block.
   * Absent when there is nowhere to draft: Send stays visible but says why it is
   * off. Never sends.
   */
  onSend?: () => boolean
  /** What the last Send attempt came to, when there was one. */
  sendNote?: string | null
  /** Why Send is off, when it is: said on the button, so a disabled control is accounted for. */
  unavailableReason?: string
}

const KIND_LABELS: Readonly<Record<ArtifactError['kind'], string>> = {
  runtime: 'Uncaught error',
  console: 'console.error',
  rejection: 'Unhandled promise rejection',
  csp: 'Content Security Policy',
}

/** The pill counts what the list can show. The channel already bounds a frame to 20 unique errors, so this is the same number in practice. */
function shownErrors(errors: readonly ArtifactError[]): readonly ArtifactError[] {
  return errors.slice(0, MAX_ARTIFACT_ERRORS)
}

export function ArtifactErrorsPill({ errors, open, onToggle, listId }: ArtifactErrorsPillProps) {
  const shown = shownErrors(errors)
  const count = shown.length
  if (count === 0) return null
  const noun = count === 1 ? 'error' : 'errors'
  return (
    <button
      type="button"
      data-testid="artifact-errors-toggle"
      data-count={count}
      aria-expanded={open}
      aria-controls={listId}
      aria-label={`${count} ${noun} in this artifact. Show them.`}
      title="Errors raised inside the sandboxed frame of this artifact. Click to see them."
      onClick={onToggle}
      className={cn(
        'inline-flex h-5 max-h-full shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 text-[10.5px] font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:h-8 max-sm:px-2.5 max-sm:text-[11px]',
        open ? 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-foreground' : 'border-[var(--attn-border)] bg-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground',
      )}
    >
      <AlertTriangle aria-hidden="true" size={11} className="shrink-0 text-[var(--color-attn)]" />
      <span className="shrink-0">
        {count} {noun}
      </span>
      <ChevronDown aria-hidden="true" size={11} className={cn('shrink-0 transition-transform', open && 'rotate-180')} />
    </button>
  )
}

export function ArtifactErrorsList({ errors, listId, onSend, sendNote = null, unavailableReason }: ArtifactErrorsListProps) {
  const shown = shownErrors(errors)
  if (shown.length === 0) return null
  const canSend = typeof onSend === 'function'
  const offReason = unavailableReason ?? 'No session owns this artifact, so there is nowhere to draft the errors.'
  return (
    <div
      role="region"
      aria-label="Errors from the sandboxed artifact frame"
      data-testid="artifact-errors-panel"
      className="flex w-full shrink-0 flex-col gap-2 border-b border-border bg-muted px-3 py-2 text-[11.5px] text-foreground"
    >
      <p className="m-0 text-[11px] text-muted-foreground">
        Raised inside the artifact’s sandboxed frame. Untrusted output of the artifact’s own script, shown as text.
      </p>
      <ol id={listId} data-testid="artifact-errors-list" aria-label="Errors from the sandboxed artifact frame" className="m-0 flex max-h-[40vh] list-none flex-col gap-1 overflow-y-auto overscroll-contain p-0">
        {shown.map((error, index) => (
          <li
            key={`${error.kind}:${error.text}`}
            data-testid="artifact-errors-row"
            data-kind={error.kind}
            className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2"
          >
            <span className="shrink-0 font-medium text-muted-foreground">{index + 1}.</span>
            <span className="min-w-0">
              <span className="font-medium">{KIND_LABELS[error.kind]}</span>
              <span className="text-muted-foreground"> · </span>
              <span className="break-words font-mono text-[11px]">{error.text}</span>
            </span>
          </li>
        ))}
      </ol>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="artifact-errors-send"
          disabled={!canSend}
          aria-disabled={!canSend}
          title={
            canSend
              ? 'Queue these errors into the composer of the session that made this artifact. Nothing is sent until you press Send.'
              : offReason
          }
          onClick={() => onSend?.()}
          className={cn(
            'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-input bg-background px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:h-8 max-sm:px-2.5',
            'hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-background',
          )}
        >
          Send errors to draft
        </button>
        {sendNote && (
          <span role="status" data-testid="artifact-errors-note" className="min-w-0 text-[11px] text-muted-foreground">
            {sendNote}
          </span>
        )}
      </div>
    </div>
  )
}
