import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import type { SoftAlert } from '../types'
import {
  AWAY_BANNER_TTL_MS,
  awayDigestForReturn,
  captureAwaySnapshot,
  degradedSourceWarnings,
  type AwaySnapshot,
} from '../lib/awayDigest'

export interface AwayBannerProps {
  /** Live state snapshot: open asks, finished work keys, working sessions. */
  snapshot: AwaySnapshot
  /** Active soft alerts; degraded-source warnings render here cleanly. */
  alerts?: readonly SoftAlert[] | null
  /** How long the banner stays before expiring (defaults to ~60s). */
  ttlMs?: number
  /** Injectable clock for deterministic tests. */
  now?: () => number
  className?: string
}

const defaultNow = () => Date.now()

function documentHidden(): boolean {
  if (typeof document === 'undefined') return false
  return document.hidden === true || document.visibilityState === 'hidden'
}

/**
 * Ephemeral "While you were away" banner and degraded-source warning strip.
 * Tracks document visibility locally; on return after >=5 minutes compares the
 * pre-absence snapshot with the live one and shows a concise deterministic delta.
 * Shows nothing when the absence was short or nothing changed, and expires on its own.
 */
export function AwayBanner({ snapshot, alerts, ttlMs = AWAY_BANNER_TTL_MS, now, className }: AwayBannerProps) {
  const nowFn = now ?? defaultNow
  const effective = useMemo<AwaySnapshot>(
    () => ({ ...snapshot, alerts: alerts ?? snapshot.alerts ?? null }),
    [snapshot, alerts],
  )
  const effectiveRef = useRef(effective)
  effectiveRef.current = effective
  const beforeRef = useRef(captureAwaySnapshot(effective))
  const hiddenAtRef = useRef<number | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [banner, setBanner] = useState<string | null>(null)

  const degraded = useMemo(
    () => degradedSourceWarnings(alerts ?? snapshot.alerts),
    [alerts, snapshot.alerts],
  )

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const showBanner = useCallback(
    (text: string) => {
      clearTimer()
      setBanner(text)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        setBanner(null)
      }, Math.max(0, ttlMs))
    },
    [clearTimer, ttlMs],
  )

  const dismiss = useCallback(() => {
    clearTimer()
    setBanner(null)
  }, [clearTimer])

  // While the tab is visible, keep the baseline snapshot current. Updates that
  // arrive while hidden are intentionally not absorbed: they are the delta.
  useEffect(() => {
    if (documentHidden()) return
    beforeRef.current = captureAwaySnapshot(effective)
  }, [effective])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const markAway = () => {
      if (hiddenAtRef.current !== null) return
      hiddenAtRef.current = nowFn()
      beforeRef.current = captureAwaySnapshot(effectiveRef.current)
    }
    const markBack = () => {
      const hiddenAt = hiddenAtRef.current
      if (hiddenAt === null) return
      hiddenAtRef.current = null
      const current = captureAwaySnapshot(effectiveRef.current)
      const digest = awayDigestForReturn(beforeRef.current, current, hiddenAt, nowFn())
      if (digest.show && digest.text) showBanner(digest.text)
      beforeRef.current = current
    }
    const onVisibility = () => {
      if (documentHidden()) markAway()
      else markBack()
    }
    const onPageHide = () => markAway()
    const onPageShow = () => markBack()
    document.addEventListener('visibilitychange', onVisibility)
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide)
      window.addEventListener('pageshow', onPageShow)
    }
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide)
        window.removeEventListener('pageshow', onPageShow)
      }
    }
  }, [nowFn, showBanner])

  useEffect(() => () => clearTimer(), [clearTimer])

  if (!banner && degraded.length === 0) return null

  return (
    <div className={cn('flex flex-col gap-1.5 pt-2', className)} data-testid="away-banner-host">
      {banner && (
        <div
          role="status"
          aria-live="polite"
          data-testid="away-banner"
          className="mx-3 mt-2 flex items-start gap-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-foreground max-md:mx-2"
        >
          <p className="m-0 min-w-0 flex-1 break-words">{banner}</p>
          <button
            type="button"
            className="shrink-0 cursor-pointer rounded-sm border-0 bg-transparent px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Dismiss while-you-were-away summary"
            data-testid="away-banner-dismiss"
            onClick={dismiss}
          >
            Dismiss
          </button>
        </div>
      )}
      {degraded.length > 0 && (
        <div
          role="status"
          data-testid="degraded-source-warning"
          className="mx-3 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-1.5 text-[11px] leading-4 text-foreground max-md:mx-2"
        >
          <span className="shrink-0 font-medium text-destructive">Source degraded</span>
          <span className="min-w-0 flex-1 break-words text-muted-foreground">{degraded.join(' · ')}</span>
        </div>
      )}
    </div>
  )
}
