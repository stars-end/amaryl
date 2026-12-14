import { useEffect, useState } from 'react'
import { CheckSquare, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { BEAD_PRIORITIES } from '../../hooks/beadActionModel'
import type { BeadActionParams } from '../../types'

export interface BatchActionBarProps {
  selectedIds: string[]
  totalVisible: number
  onSelectAll: () => void
  onClear: () => void
  onApplyBatch: (ids: string[], params: BeadActionParams) => Promise<{ ok: number; failed: number }>
}

interface PendingConfirm {
  label: string
  params: BeadActionParams
}

/** In-place batch triage bar (no native browser confirm dialogs). */
export function BatchActionBar({
  selectedIds,
  totalVisible,
  onSelectAll,
  onClear,
  onApplyBatch,
}: BatchActionBarProps) {
  const [confirming, setConfirming] = useState<PendingConfirm | null>(null)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)

  useEffect(() => {
    if (selectedIds.length === 0) {
      setConfirming(null)
      setFeedback(null)
    }
  }, [selectedIds.length])

  useEffect(() => {
    if (!confirming) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setConfirming(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirming])

  if (selectedIds.length === 0) return null

  async function execute(params: BeadActionParams, label: string) {
    if (busy || selectedIds.length === 0) return
    setBusy(true)
    setFeedback(null)
    setConfirming(null)
    try {
      const { ok, failed } = await onApplyBatch(selectedIds, params)
      if (failed === 0) {
        onClear()
      } else {
        setFeedback(`${label}: ${ok} succeeded, ${failed} failed.`)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--color-accent-border)] bg-[var(--accent-bg)] px-5 py-1.5 text-xs max-sm:px-3"
      role="region"
      aria-label="Batch issue actions"
      data-testid="issues-batch-bar"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground tabular-nums">
          <CheckSquare className="size-3.5 text-[var(--color-accent-ink)]" aria-hidden />
          <span>{selectedIds.length} selected</span>
        </span>
        {selectedIds.length < totalVisible && (
          <button
            type="button"
            disabled={busy}
            onClick={onSelectAll}
            className="cursor-pointer text-[11px] text-[var(--color-accent-ink)] hover:underline"
          >
            Select all {totalVisible}
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={onClear}
          className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] text-muted-foreground hover:text-foreground"
        >
          <X className="size-3" />
          <span>Clear</span>
        </button>
      </div>

      {confirming ? (
        <div className="flex flex-wrap items-center gap-1.5" role="status" data-testid="batch-inline-confirm">
          <span className="font-medium text-foreground">
            {confirming.label} {selectedIds.length} {selectedIds.length === 1 ? 'Bead' : 'Beads'}?
          </span>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={busy}
            className="h-6 px-2.5 text-[11px]"
            onClick={() => void execute(confirming.params, confirming.label)}
          >
            {busy ? 'Applying…' : `Confirm ${confirming.label.toLowerCase()}`}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            className="h-6 px-2 text-[11px]"
            onClick={() => setConfirming(null)}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            className="h-6 px-2 text-[11px]"
            onClick={() => setConfirming({ label: 'Close', params: { action: 'close' } })}
          >
            Close
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            className="h-6 px-2 text-[11px]"
            onClick={() => setConfirming({ label: 'Park', params: { action: 'park' } })}
          >
            Park
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            className="h-6 px-2 text-[11px]"
            onClick={() => setConfirming({ label: 'Defer', params: { action: 'defer' } })}
          >
            Defer
          </Button>
          <div className="ml-1 inline-flex items-center gap-0.5" role="group" aria-label="Batch set priority">
            {BEAD_PRIORITIES.slice(0, 4).map((p) => (
              <Button
                key={p}
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                className="h-6 px-1.5 font-mono text-[10px]"
                onClick={() => void execute({ action: 'set_priority', priority: p }, `Set P${p}`)}
              >
                P{p}
              </Button>
            ))}
          </div>
        </div>
      )}

      {feedback && (
        <div className="w-full text-[11px] text-destructive" role="status">
          {feedback}
        </div>
      )}
    </div>
  )
}
