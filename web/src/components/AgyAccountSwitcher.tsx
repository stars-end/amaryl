import { RefreshCw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import type { AgyAccountQuota } from '../types'
import { formatAgyAccountSummary, shouldShowAgyAccountSwitcher } from '../views/fleetUsageModel'

interface AgyAccountSwitcherProps {
  accounts: AgyAccountQuota[]
  variant: 'popover' | 'card'
  switchingAccountId?: string | null
  error?: string | null
  onSwitch: (accountId: string) => Promise<void> | void
}

function toneTextClass(tone: string) {
  if (tone === 'live') return 'text-[var(--color-live)]'
  if (tone === 'attn') return 'text-[var(--color-attn)]'
  if (tone === 'risk') return 'text-destructive'
  if (tone === 'accent') return 'text-[var(--color-accent-ink)]'
  return 'text-muted-foreground'
}

function toneBadgeVariant(tone: string): 'live' | 'attn' | 'risk' | 'accent' | 'secondary' {
  if (tone === 'live' || tone === 'attn' || tone === 'risk' || tone === 'accent') return tone
  return 'secondary'
}

export function AgyAccountSwitcher({
  accounts,
  variant,
  switchingAccountId = null,
  error = null,
  onSwitch,
}: AgyAccountSwitcherProps) {
  if (!shouldShowAgyAccountSwitcher(accounts)) {
    return null
  }

  const busy = Boolean(switchingAccountId)

  if (variant === 'popover') {
    return (
      <div className="flex flex-col gap-1.5" data-testid="agy-account-switcher" data-variant="popover">
        <Separator />
        <div className="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">Account</div>
        <div className="flex flex-col gap-1">
          {accounts.map((acct) => {
            const summary = formatAgyAccountSummary(acct)
            const isSwitching = switchingAccountId === acct.id
            return (
              <div
                key={acct.id}
                className="flex items-center justify-between gap-2 rounded-sm px-1 py-0.5 text-[11px]"
                data-account-id={acct.id}
                data-active={acct.active ? 'true' : undefined}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5" title={summary.detailText}>
                  <span
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      acct.active
                        ? 'bg-[var(--color-accent-ink)]'
                        : acct.signed_in
                          ? 'bg-[var(--color-live)]'
                          : 'bg-[var(--color-attn)]',
                    )}
                    aria-hidden
                  />
                  <span className="truncate font-medium text-foreground">{acct.label}</span>
                </span>
                <span className="inline-flex shrink-0 items-center gap-1.5">
                  <span
                    className={cn('font-mono text-[10.5px] tabular-nums', toneTextClass(summary.tone))}
                    title={summary.detailText}
                  >
                    {summary.badgeText}
                  </span>
                  {acct.active ? (
                    <Badge variant="accent" className="px-1.5 py-0 text-[10px]" data-active="true">
                      Active
                    </Badge>
                  ) : (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="h-5 px-1.5 text-[10.5px]"
                      disabled={busy}
                      aria-busy={isSwitching || undefined}
                      aria-label={`Switch Antigravity account to ${acct.label}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        void onSwitch(acct.id)
                      }}
                    >
                      {isSwitching && <RefreshCw size={9} className="animate-spin" aria-hidden />}
                      <span>{isSwitching ? 'Switching' : 'Switch'}</span>
                    </Button>
                  )}
                </span>
              </div>
            )
          })}
        </div>
        {error && (
          <div className="rounded-sm border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2 py-1 text-[11px] text-destructive" role="alert">
            {error}
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-border bg-muted p-3"
      data-testid="agy-account-switcher"
      data-variant="card"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">Antigravity Accounts</span>
        <Badge variant="accent">{accounts.find((a) => a.active)?.label || 'Account'}</Badge>
      </div>
      <div className="flex flex-col gap-1.5">
        {accounts.map((acct) => {
          const summary = formatAgyAccountSummary(acct)
          const isSwitching = switchingAccountId === acct.id
          return (
            <div
              key={acct.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
              data-account-id={acct.id}
              data-active={acct.active ? 'true' : undefined}
            >
              <div className="flex min-w-0 items-center gap-2" title={summary.detailText}>
                <span
                  className={cn(
                    'size-1.5 shrink-0 rounded-full',
                    acct.active
                      ? 'bg-[var(--color-accent-ink)]'
                      : acct.signed_in
                        ? 'bg-[var(--color-live)]'
                        : 'bg-[var(--color-attn)]',
                  )}
                  aria-hidden
                />
                <span className="truncate font-medium text-foreground">{acct.label}</span>
                {acct.active && <Badge variant="accent">active</Badge>}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Badge variant={toneBadgeVariant(summary.tone)} title={summary.detailText}>
                  {summary.badgeText}
                </Badge>
                {!acct.active && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    disabled={busy}
                    aria-busy={isSwitching || undefined}
                    aria-label={`Switch Antigravity account to ${acct.label}`}
                    onClick={() => void onSwitch(acct.id)}
                  >
                    {isSwitching && <RefreshCw size={10} className="animate-spin" aria-hidden />}
                    <span>{isSwitching ? 'Switching…' : 'Switch'}</span>
                  </Button>
                )}
              </div>
            </div>
          )
        })}
      </div>
      {error && (
        <div
          className="rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2.5 py-1.5 text-xs text-destructive"
          role="alert"
        >
          <span>{error}</span>
        </div>
      )}
    </div>
  )
}
