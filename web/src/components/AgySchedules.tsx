import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cancelAgySchedule, getAgySchedules } from '../api'
import type { AgySchedule } from '../types'
import { scheduleRows, type AgyScheduleRow } from '../views/agySchedulesModel'

export interface AgySchedulesListProps {
  rows: AgyScheduleRow[]
  confirmingId: number | null
  busyId: number | null
  error: string
  onAskCancel: (id: number) => void
  onKeep: () => void
  onConfirmCancel: (id: number) => void
}

/** Pure presentational list: renders nothing when there are no active schedules. */
export function AgySchedulesList({
  rows,
  confirmingId,
  busyId,
  error,
  onAskCancel,
  onKeep,
  onConfirmCancel,
}: AgySchedulesListProps) {
  if (rows.length === 0) return null
  return (
    <section
      className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-muted/40 px-3 py-2 text-[11px] max-md:px-2"
      role="region"
      aria-label="Active schedules"
      data-testid="agy-schedules"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">Active schedules</span>
        <span className="text-muted-foreground tabular-nums">{rows.length}</span>
      </div>
      <ul className="flex flex-col gap-1">
        {rows.map((row) => {
          const confirming = confirmingId === row.id
          const busy = busyId === row.id
          return (
            <li
              key={row.id}
              className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-sm border border-border bg-card px-2 py-1"
              data-testid="agy-schedule-row"
              data-schedule-id={row.id}
            >
              <span className="min-w-0 max-w-full truncate font-medium text-foreground" title={row.name}>
                {row.name}
              </span>
              <span className="text-muted-foreground">{row.cadence}</span>
              <span className="text-muted-foreground">next {row.nextRun}</span>
              {row.runsLeft && <span className="text-muted-foreground">{row.runsLeft}</span>}
              <span className="text-muted-foreground">last {row.lastStatus}</span>
              <span className="ml-auto flex min-w-0 max-w-full items-center gap-1">
                {confirming ? (
                  <span
                    className="flex min-w-0 max-w-full flex-wrap items-center gap-1 max-sm:gap-2"
                    role="status"
                    data-testid="agy-schedule-confirm"
                  >
                    <span
                      className="min-w-0 max-w-full truncate text-foreground"
                      title={row.name}
                      data-testid="agy-schedule-confirm-question"
                    >
                      Cancel {row.name}?
                    </span>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      className="h-5 px-1.5 text-[11px] max-sm:h-9 max-sm:px-3 max-sm:gap-2 max-sm:min-h-[36px]"
                      disabled={busy}
                      data-testid="agy-schedule-confirm-cancel"
                      onClick={() => onConfirmCancel(row.id)}
                    >
                      {busy ? 'Cancelling…' : 'Confirm cancel'}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-5 px-1.5 text-[11px] max-sm:h-9 max-sm:px-3 max-sm:gap-2 max-sm:min-h-[36px]"
                      disabled={busy}
                      data-testid="agy-schedule-keep"
                      onClick={onKeep}
                    >
                      Keep
                    </Button>
                  </span>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-5 px-1.5 text-[11px] max-sm:h-9 max-sm:px-3 max-sm:min-h-[36px]"
                    data-testid="agy-schedule-cancel"
                    onClick={() => onAskCancel(row.id)}
                  >
                    Cancel
                  </Button>
                )}
              </span>
            </li>
          )
        })}
      </ul>
      {error && (
        <span className="text-destructive" role="alert">
          {error}
        </span>
      )}
    </section>
  )
}

/** Fetches this session's schedules and gates cancellation behind an inline confirm. */
export function AgySchedules({
  target,
  reloadKey = 0,
  revision = 0,
}: {
  target: string
  reloadKey?: number
  /** Changes whenever the daemon reports this session's schedules changed; refetches. */
  revision?: number
}) {
  const [schedules, setSchedules] = useState<AgySchedule[]>([])
  const [confirmingId, setConfirmingId] = useState<number | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Reset the confirmation state when the session or view changes, then load its schedules.
  useEffect(() => {
    setConfirmingId(null)
    setBusyId(null)
    setError('')
  }, [target, reloadKey])

  // Load on the same triggers, and again whenever the daemon reports a change (a native
  // schedule rescued into the store mid-session). A change-driven reload only refreshes the
  // rows: it must not dismiss a confirmation the user is in the middle of.
  useEffect(() => {
    let cancelled = false
    void getAgySchedules(target)
      .then((rows) => {
        if (!cancelled) setSchedules(rows)
      })
      .catch(() => {
        if (!cancelled) setSchedules([])
      })
    return () => {
      cancelled = true
    }
  }, [target, reloadKey, revision])

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const onAskCancel = useCallback((id: number) => {
    setError('')
    setConfirmingId(id)
  }, [])

  const onKeep = useCallback(() => setConfirmingId(null), [])

  const onConfirmCancel = useCallback(
    async (id: number) => {
      if (busyId !== null) return
      setBusyId(id)
      setError('')
      try {
        await cancelAgySchedule(id)
        setSchedules((prev) =>
          prev.map((row) => (row.id === id ? { ...row, status: 'cancelled', next_run_at: null } : row)),
        )
        setConfirmingId(null)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to cancel schedule')
      } finally {
        setBusyId(null)
      }
    },
    [busyId],
  )

  const rows = scheduleRows(schedules, nowMs)
  return (
    <AgySchedulesList
      rows={rows}
      confirmingId={confirmingId}
      busyId={busyId}
      error={error}
      onAskCancel={onAskCancel}
      onKeep={onKeep}
      onConfirmCancel={(id) => void onConfirmCancel(id)}
    />
  )
}
