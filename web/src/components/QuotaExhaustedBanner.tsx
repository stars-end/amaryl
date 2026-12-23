import { memo, useCallback, useState } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { getAgyAccounts, switchAgyAccount } from '../api'
import { classifyQuotaExhausted, quotaBannerMessage, type QuotaErrorShape } from '../lib/quotaExhausted'

export interface QuotaExhaustedBannerProps {
  input?: QuotaErrorShape | null
  accountLabel?: string
  onSwitched?: () => void | Promise<void>
  onOpenQuotas?: () => void
}

/** Calm inline banner shown when a session hits an ACP/OpenCode quota-exhausted error. */
export const QuotaExhaustedBanner = memo(function QuotaExhaustedBanner({
  input,
  accountLabel,
  onSwitched,
  onOpenQuotas,
}: QuotaExhaustedBannerProps) {
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState('')
  const [switchedTo, setSwitchedTo] = useState('')
  const exhausted = classifyQuotaExhausted(input)

  const openQuotas = useCallback(() => {
    if (onOpenQuotas) {
      onOpenQuotas()
      return
    }
    window.location.hash = '#/fleet?tab=usage'
  }, [onOpenQuotas])

  const switchAccount = useCallback(async () => {
    if (switching) return
    setSwitching(true)
    setError('')
    try {
      const data = await getAgyAccounts()
      const accounts = data.accounts || []
      const activeId = data.active_account || accounts.find((a) => a.active)?.id || ''
      const next = accounts.find((a) => a.signed_in && !a.active && a.id !== activeId)
      if (!next) {
        setError('No other signed-in account is configured.')
        return
      }
      await switchAgyAccount(next.id)
      setSwitchedTo(next.label && !next.label.includes('@') ? next.label : next.id)
      if (onSwitched) await onSwitched()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not switch account')
    } finally {
      setSwitching(false)
    }
  }, [onSwitched, switching])

  if (!exhausted) return null

  return (
    <div
      className="mx-3 mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-foreground max-md:mx-2"
      role="status"
      aria-live="polite"
      data-testid="quota-exhausted-banner"
      title={input?.error || undefined}
    >
      <div className="flex min-w-0 flex-1 basis-52 items-start gap-2">
        <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--color-attn)]" aria-hidden />
        <div className="min-w-0">
          <p className="m-0 break-words">{quotaBannerMessage(accountLabel)}</p>
          {switchedTo && (
            <p className="m-0 mt-0.5 text-[11px] text-muted-foreground" data-testid="quota-switched-note">
              Switched to {switchedTo}.
            </p>
          )}
          {error && (
            <p className="m-0 mt-0.5 break-words text-[11px] text-destructive" data-testid="quota-switch-error">
              {error}
            </p>
          )}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="h-7 px-2 text-[11px] max-sm:h-9"
          disabled={switching}
          aria-busy={switching || undefined}
          data-testid="quota-switch-account"
          onClick={() => void switchAccount()}
        >
          {switching && <RefreshCw size={10} className="animate-spin" aria-hidden />}
          <span>{switching ? 'Switching…' : 'Switch account'}</span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 px-2 text-[11px] max-sm:h-9"
          data-testid="quota-open-quotas"
          onClick={openQuotas}
        >
          Open Quotas
        </Button>
      </div>
    </div>
  )
})
