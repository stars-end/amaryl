import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowRight, ChevronDown, ChevronRight, RefreshCw, Server } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Progress, type ProgressTone } from '@/components/ui/progress'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import { getUsage } from '../api'
import { AgyAccountSwitcher } from '../components/AgyAccountSwitcher'
import type { AgyAccountsResponse, UsageResponse } from '../types'
import { buildPopoverMicroBars, resolveAgyAccounts, summarizeLogins } from '../views/fleetUsageModel'

interface HostStatusPopoverProps {
  live: boolean
  variant: 'side' | 'sheet'
  usage?: UsageResponse | null
  usageLoading?: boolean
  onRefreshUsage?: (force?: boolean) => Promise<void> | void
  onOpenUsage?: () => void
  agyAccounts?: AgyAccountsResponse | null
  switchingAgyAccount?: string | null
  agySwitchError?: string | null
  onSwitchAgyAccount?: (accountId: string) => Promise<void> | void
}

function toneTextClass(tone?: string) {
  if (tone === 'live') return 'text-[var(--color-live)]'
  if (tone === 'attn') return 'text-[var(--color-attn)]'
  if (tone === 'risk') return 'text-destructive'
  if (tone === 'accent') return 'text-[var(--color-accent-ink)]'
  return 'text-muted-foreground'
}

function toneDotClass(tone?: string) {
  if (tone === 'live') return 'bg-[var(--color-live)]'
  if (tone === 'attn') return 'bg-[var(--color-attn)]'
  if (tone === 'risk') return 'bg-destructive'
  if (tone === 'accent') return 'bg-[var(--color-accent-ink)]'
  return 'bg-muted-foreground'
}

function toProgressTone(tone?: string): ProgressTone {
  if (tone === 'live' || tone === 'attn' || tone === 'risk' || tone === 'accent') return tone
  return 'default'
}

export function HostStatusPopover({
  live,
  variant,
  usage,
  usageLoading = false,
  onRefreshUsage,
  onOpenUsage,
  agyAccounts = null,
  switchingAgyAccount = null,
  agySwitchError = null,
  onSwitchAgyAccount,
}: HostStatusPopoverProps) {
  const [open, setOpen] = useState(false)
  const [localData, setLocalData] = useState<UsageResponse | null>(null)
  const [localLoading, setLocalLoading] = useState(false)
  const [error, setError] = useState('')
  const [manualLoginsOpen, setManualLoginsOpen] = useState(false)
  const fetchedAt = useRef<number>(0)

  const data = usage !== undefined ? usage : localData
  const loading = usage !== undefined ? usageLoading : localLoading

  const load = useCallback(
    async (force = false) => {
      const now = Date.now()
      if (!force && fetchedAt.current > 0 && now - fetchedAt.current < 20_000) return
      if (onRefreshUsage) {
        try {
          setError('')
          await onRefreshUsage(force)
          fetchedAt.current = Date.now()
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Unavailable')
        }
        return
      }
      setLocalLoading(true)
      setError('')
      try {
        const snap = await getUsage(force)
        setLocalData(snap)
        fetchedAt.current = Date.now()
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Unavailable')
      } finally {
        setLocalLoading(false)
      }
    },
    [onRefreshUsage],
  )

  useEffect(() => {
    if (open) void load(false)
  }, [open, load])

  const handleOpenUsage = () => {
    setOpen(false)
    onOpenUsage?.()
  }

  const bars = buildPopoverMicroBars(data)
  const loginsSummary = summarizeLogins(data?.logins)
  const { accounts: configuredAgyAccounts } = resolveAgyAccounts(data, agyAccounts)
  const loginsExpanded = loginsSummary.autoExpand || manualLoginsOpen
  const sortedLoginItems = [...loginsSummary.items].sort((a, b) => Number(a.healthy) - Number(b.healthy))
  const hostTitle = data?.compute?.host.label || 'Host'

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="sb-live sb-live--btn inline-flex h-6 items-center gap-1.5 rounded-sm px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          aria-expanded={open}
          aria-label="Compute, quotas and logins"
          title={variant === 'side' ? 'Click for compute quotas & logins' : 'Tap for compute quotas & logins'}
        >
          <span
            className={cn(
              'size-1.5 shrink-0 rounded-full',
              live ? 'bg-[var(--color-live)]' : 'bg-[var(--color-attn)] animate-pulse',
            )}
            data-live={live}
            aria-hidden
          />
          <span>{live ? 'Live' : 'Reconnecting'}</span>
          {loginsSummary.hasDegraded && (
            <span className="size-1.5 shrink-0 rounded-full bg-[var(--color-attn)]" aria-label="Degraded logins" />
          )}
        </button>
      </PopoverTrigger>

      <PopoverContent
        side={variant === 'side' ? 'top' : 'top'}
        align="start"
        sideOffset={8}
        className="sb-host-pop flex w-[272px] max-w-[calc(100vw-24px)] flex-col gap-2.5 p-2.5 text-xs"
        role="region"
        aria-label="Compute quotas and login status"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <Server size={11} className="shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">{hostTitle}</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-5 max-sm:size-7 rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            title="Refresh quotas & host status"
            aria-label="Refresh quotas"
            onClick={(e) => {
              e.stopPropagation()
              void load(true)
            }}
          >
            <RefreshCw size={11} className={loading ? 'animate-spin' : undefined} />
          </Button>
        </div>

        {error && !data ? (
          <div className="text-[11px] text-muted-foreground">{error}</div>
        ) : !data ? (
          <div className="text-[11px] text-muted-foreground">Checking quotas…</div>
        ) : (
          <>
            <div className="flex flex-col gap-1.5" role="group" aria-label="Compute and platform quotas">
              {bars.map((bar) => (
                <button
                  key={bar.id}
                  type="button"
                  className="flex w-full cursor-pointer flex-col gap-1 rounded-sm p-1 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  title={bar.title}
                  onClick={handleOpenUsage}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate text-muted-foreground">{bar.label}</span>
                    <span className={cn('shrink-0 font-mono tabular-nums', toneTextClass(bar.tone))} data-tone={bar.tone}>
                      {bar.valueText}
                    </span>
                  </div>
                  <Progress value={bar.pct} tone={toProgressTone(bar.tone)} className="h-1" />
                </button>
              ))}
            </div>

            <Separator />

            <Collapsible open={loginsExpanded} onOpenChange={setManualLoginsOpen}>
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  aria-expanded={loginsExpanded}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <span className={cn('size-1.5 shrink-0 rounded-full', toneDotClass(loginsSummary.tone))} aria-hidden />
                    <span className="truncate">{loginsSummary.text}</span>
                  </span>
                  {loginsSummary.items.length > 0 &&
                    (loginsExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />)}
                </button>
              </CollapsibleTrigger>

              {sortedLoginItems.length > 0 && (
                <CollapsibleContent className="mt-1 flex flex-col gap-1 pl-2">
                  {sortedLoginItems.map((item) => {
                    const dotTone = item.healthy
                      ? 'live'
                      : item.status === 'expired' || item.status === 'offline'
                        ? 'risk'
                        : 'attn'
                    return (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 text-[11px]"
                        data-degraded={!item.healthy || undefined}
                        title={item.detail || item.account}
                      >
                        <span className="inline-flex shrink-0 items-center gap-1.5 text-muted-foreground">
                          <span className={cn('size-1.5 shrink-0 rounded-full', toneDotClass(dotTone))} aria-hidden />
                          <span>{item.label}</span>
                        </span>
                        <span
                          className={cn(
                            'truncate font-mono text-[10.5px] tabular-nums',
                            item.healthy ? 'text-muted-foreground' : 'text-[var(--color-attn)]',
                          )}
                        >
                          {item.healthy ? item.account : item.detail || item.status}
                        </span>
                      </div>
                    )
                  })}
                </CollapsibleContent>
              )}
            </Collapsible>

            {onSwitchAgyAccount && (
              <AgyAccountSwitcher
                accounts={configuredAgyAccounts}
                variant="popover"
                switchingAccountId={switchingAgyAccount}
                error={agySwitchError}
                onSwitch={onSwitchAgyAccount}
              />
            )}

            <Separator />

            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 w-full justify-between px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              onClick={handleOpenUsage}
            >
              <span>Open Usage &amp; Quotas</span>
              <ArrowRight size={11} aria-hidden />
            </Button>
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}
