import { RefreshCw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { AgyAccountQuota } from '../types'
import { formatAgyAccountSummary, safeAgyAccountLabel, shouldShowAgyAccountSwitcher } from '../views/fleetUsageModel'

interface AgyAccountSwitcherProps {
  accounts: AgyAccountQuota[]
  switchingAccountId?: string | null
  error?: string | null
  onSwitch: (accountId: string) => Promise<void> | void
}

function toneBadgeVariant(tone: string): 'live' | 'attn' | 'risk' | 'accent' | 'secondary' {
  if (tone === 'live' || tone === 'attn' || tone === 'risk' || tone === 'accent') return tone
  return 'secondary'
}

function statusDotClass(acct: AgyAccountQuota): string {
  if (acct.active) return 'bg-[var(--color-accent-ink)]'
  if (acct.signed_in) return 'bg-[var(--color-live)]'
  return 'bg-[var(--color-attn)]'
}

/** The account's safe display label: the configured label, or its id when the label is an address. */
function accountLabel(acct: AgyAccountQuota): string {
  return safeAgyAccountLabel(acct.label, acct.id)
}

/**
 * Antigravity multi-account switcher. Renders nothing unless two or more accounts are
 * configured. One responsive list: each row is a single line where there is room (desktop,
 * ultrawide) and wraps the quota badge and Switch button under the label on a phone.
 */
export function AgyAccountSwitcher({
  accounts,
  switchingAccountId = null,
  error = null,
  onSwitch,
}: AgyAccountSwitcherProps) {
  if (!shouldShowAgyAccountSwitcher(accounts)) {
    return null
  }

  const busy = Boolean(switchingAccountId)
  const activeAccount = accounts.find((a) => a.active)

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-border bg-muted p-3"
      data-testid="agy-account-switcher"
      data-busy={busy ? 'true' : undefined}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <span>Active</span>
        <Badge variant="accent" className="max-w-full truncate" data-testid="agy-account-active">
          {activeAccount ? accountLabel(activeAccount) : 'Account'}
        </Badge>
      </div>
      <div className="flex flex-col gap-1.5">
        {accounts.map((acct) => {
          const summary = formatAgyAccountSummary(acct)
          const isSwitching = switchingAccountId === acct.id
          const label = accountLabel(acct)
          return (
            <div
              key={acct.id}
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
              data-account-id={acct.id}
              data-active={acct.active ? 'true' : undefined}
            >
              <div className="flex min-w-0 items-center gap-2" title={summary.detailText}>
                <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(acct))} aria-hidden />
                <span className="truncate font-medium text-foreground">{label}</span>
                {acct.active && <Badge variant="accent">active</Badge>}
              </div>
              <div className="flex items-center gap-2">
                <Badge variant={toneBadgeVariant(summary.tone)} title={summary.detailText}>
                  {summary.badgeText}
                </Badge>
                {!acct.active && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="max-sm:h-11"
                    disabled={busy}
                    aria-busy={isSwitching || undefined}
                    aria-label={`Switch Antigravity account to ${label}`}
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
