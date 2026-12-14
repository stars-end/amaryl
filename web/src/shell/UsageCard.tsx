import { useCallback, useEffect, useState } from 'react'
import { ArrowUpRight, ChevronDown, ChevronUp, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Progress, type ProgressTone } from '@/components/ui/progress'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import { getUsage } from '../api'
import { AgyAccountSwitcher } from '../components/AgyAccountSwitcher'
import type { AgyAccountsResponse, UsageProvider, UsageResponse, UsageWindow } from '../types'
import { resolveAgyAccounts } from '../views/fleetUsageModel'

function barTone(leftPct: number, accent = false): ProgressTone {
  if (leftPct <= 10) return 'risk'
  if (leftPct <= 25) return 'attn'
  return accent ? 'accent' : 'live'
}

function pctColorClass(leftPct: number): string {
  if (leftPct <= 10) return 'text-destructive'
  if (leftPct <= 25) return 'text-[var(--color-attn)]'
  return 'text-muted-foreground'
}

function resetLabel(iso?: string): string {
  if (!iso) return ''
  const ms = Date.parse(iso) - Date.now()
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const mins = Math.round(ms / 60_000)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  if (hrs < 48) return `${hrs}h${mins % 60 ? ` ${mins % 60}m` : ''}`
  return `${Math.round(hrs / 24)}d`
}

function compactWindow(p: UsageProvider): UsageWindow | undefined {
  if (!p.windows.length) return undefined
  // Surface the tightest (lowest runway) window so bottlenecks are visible at a glance
  return p.windows.reduce((low, cur) => (cur.left_pct < low.left_pct ? cur : low), p.windows[0])
}

interface UsageCardProps {
  usage?: UsageResponse | null
  refreshing?: boolean
  onRefresh?: (force?: boolean) => Promise<void> | void
  onOpenUsage?: () => void
  agyAccounts?: AgyAccountsResponse | null
  switchingAgyAccount?: string | null
  agySwitchError?: string | null
  onSwitchAgyAccount?: (accountId: string) => Promise<void> | void
}

export function UsageCard({
  usage,
  refreshing: extRefreshing,
  onRefresh,
  onOpenUsage,
  agyAccounts = null,
  switchingAgyAccount = null,
  agySwitchError = null,
  onSwitchAgyAccount,
}: UsageCardProps = {}) {
  const [localData, setLocalData] = useState<UsageResponse | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [localRefreshing, setLocalRefreshing] = useState(false)

  const data = usage !== undefined ? usage : localData
  const refreshing = usage !== undefined ? Boolean(extRefreshing) : localRefreshing

  const load = useCallback(
    async (force = false) => {
      if (onRefresh) {
        await onRefresh(force)
        return
      }
      if (force) setLocalRefreshing(true)
      try {
        const snap = await getUsage(force)
        setLocalData(snap)
      } catch {
        // Quietly keep previous snapshot
      } finally {
        if (force) setLocalRefreshing(false)
      }
    },
    [onRefresh],
  )

  useEffect(() => {
    if (usage !== undefined) return
    void load(false)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(false)
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [usage, load])

  if (!data || (!data.gateway.available && !data.agy.available)) {
    return null
  }

  const gatewayLabel = data.gateway.label || 'Gateway'
  const { accounts: configuredAgyAccounts } = resolveAgyAccounts(data, agyAccounts)
  const activeAgyAccount = configuredAgyAccounts.length > 1 ? configuredAgyAccounts.find((a) => a.active) : undefined
  const gatewayCompact = data.gateway.providers.filter((p) => p.primary).slice(0, 3)
  const gatewayShown = gatewayCompact.length > 0 ? gatewayCompact : data.gateway.providers.slice(0, 3)
  const gemini = data.agy.groups.find((g) => g.id === 'gemini') || data.agy.groups[0]
  const agySecondary = data.agy.groups.find((g) => g.id !== gemini?.id)
  const agyCompact: { key: string; label: string; title: string; win: UsageWindow }[] = []
  if (gemini) {
    for (const w of gemini.windows.slice(0, 2)) {
      const rst = resetLabel(w.resets_at)
      agyCompact.push({
        key: `${gemini.id}-${w.id}`,
        label: `Gem ${w.label}`,
        title: `${gemini.label} ${w.label}: ${w.left_pct}% left${rst ? ` (resets in ${rst})` : ''}`,
        win: w,
      })
    }
  }
  if (agySecondary) {
    const secWin = compactWindow(agySecondary)
    if (secWin) {
      const rst = resetLabel(secWin.resets_at)
      agyCompact.push({
        key: `${agySecondary.id}-${secWin.id}`,
        label: agySecondary.label,
        title: `${agySecondary.label} ${secWin.label}: ${secWin.left_pct}% left${rst ? ` (resets in ${rst})` : ''}`,
        win: secWin,
      })
    }
  }

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      asChild
    >
      <section
        className="flex shrink-0 flex-col gap-2 border-t border-sidebar-border px-2.5 py-2 text-[11px]"
        aria-label="Model quota summary"
      >
        <div className="flex items-center justify-between gap-1">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="inline-flex cursor-pointer items-center gap-1 rounded-sm px-0.5 text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              aria-expanded={expanded}
            >
              <span>Quota</span>
              <span className="font-normal normal-case opacity-75">· % left</span>
              {expanded ? <ChevronDown size={11} /> : <ChevronUp size={11} />}
            </button>
          </CollapsibleTrigger>
          <span className="inline-flex items-center gap-0.5">
            {onOpenUsage && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-5 max-sm:size-6 rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                title="Open Usage & Quotas"
                aria-label="Open Usage and Quotas"
                onClick={onOpenUsage}
              >
                <ArrowUpRight size={11} />
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-5 max-sm:size-6 rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
              title={`Refresh ${gatewayLabel} & Antigravity quota`}
              aria-label="Refresh quota"
              onClick={() => void load(true)}
            >
              <RefreshCw size={11} className={refreshing ? 'animate-spin' : undefined} />
            </Button>
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div
              className="flex items-center gap-1.5 text-[10.5px] font-medium text-muted-foreground"
              title={data.gateway.version ? `${gatewayLabel} v${data.gateway.version}` : gatewayLabel}
            >
              <span
                className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  data.gateway.gateway_alive ? 'bg-[var(--color-live)]' : 'bg-muted-foreground/50',
                )}
              />
              <span className="truncate">{gatewayLabel}</span>
            </div>
            {gatewayShown.length === 0 ? (
              <span className="text-muted-foreground">—</span>
            ) : (
              gatewayShown.map((p) => {
                const win = compactWindow(p)
                if (!win) return null
                const rst = resetLabel(win.resets_at)
                const tip = p.windows
                  .map((w) => `${w.label}: ${w.left_pct}% left${resetLabel(w.resets_at) ? ` (${resetLabel(w.resets_at)})` : ''}`)
                  .join(' · ')
                return (
                  <div key={p.id} className="flex flex-col gap-0.5" title={`${p.label} — ${tip}`}>
                    <div className="flex min-w-0 items-center justify-between gap-1 text-[10.5px]">
                      <span className="min-w-0 truncate text-foreground/85" title={p.label}>
                        {p.label}
                      </span>
                      <span className={cn('shrink-0 font-mono tabular-nums', pctColorClass(win.left_pct))}>
                        {win.left_pct}%
                      </span>
                    </div>
                    <Progress
                      value={Math.max(2, win.left_pct)}
                      tone={barTone(win.left_pct, false)}
                      className="h-1"
                      aria-label={`${p.label} ${win.label} ${win.left_pct}% left${rst ? `, resets in ${rst}` : ''}`}
                    />
                  </div>
                )
              })
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-1.5">
            <div
              className="flex items-center gap-1.5 text-[10.5px] font-medium text-muted-foreground"
              title={data.agy.stale ? data.agy.error || 'Stale' : 'Antigravity CLI quota'}
            >
              <span
                className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  data.agy.available && !data.agy.stale ? 'bg-[var(--color-accent-ink)]' : 'bg-muted-foreground/50',
                )}
              />
              <span className="truncate">{activeAgyAccount ? `agy · ${activeAgyAccount.label}` : 'agy'}</span>
            </div>
            {agyCompact.length === 0 ? (
              <span className="text-muted-foreground">—</span>
            ) : (
              agyCompact.map((item) => (
                <div key={item.key} className="flex flex-col gap-0.5" title={item.title}>
                  <div className="flex min-w-0 items-center justify-between gap-1 text-[10.5px]">
                    <span className="min-w-0 truncate text-foreground/85" title={item.label}>
                      {item.label}
                    </span>
                    <span className={cn('shrink-0 font-mono tabular-nums', pctColorClass(item.win.left_pct))}>
                      {item.win.left_pct}%
                    </span>
                  </div>
                  <Progress
                    value={Math.max(2, item.win.left_pct)}
                    tone={barTone(item.win.left_pct, true)}
                    className="h-1"
                    aria-label={item.title}
                  />
                </div>
              ))
            )}
          </div>
        </div>

        <CollapsibleContent className="flex flex-col gap-2 pt-1">
          <Separator />
          {data.gateway.providers.length > 0 && (
            <div className="flex flex-col gap-1">
              <div className="text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                {gatewayLabel} {data.gateway.gateway_alive ? '· online' : '· offline'}
              </div>
              <div className="flex flex-col gap-0.5">
                {data.gateway.providers.map((p) => (
                  <div key={p.id} className="flex items-center justify-between gap-2 text-[10.5px]">
                    <span className="truncate text-foreground/85">{p.label}</span>
                    <span className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums text-muted-foreground">
                      {p.windows.map((w) => {
                        const rst = resetLabel(w.resets_at)
                        return (
                          <span key={w.id} title={rst ? `Resets in ${rst}` : undefined}>
                            {w.label} {w.left_pct}%
                          </span>
                        )
                      })}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {data.agy.groups.length > 0 && (
            <div className="flex flex-col gap-1">
              <div className="text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                {activeAgyAccount ? `Antigravity · ${activeAgyAccount.label}` : 'Antigravity'}
              </div>
              <div className="flex flex-col gap-0.5">
                {data.agy.groups.map((g) => (
                  <div key={g.id} className="flex items-center justify-between gap-2 text-[10.5px]">
                    <span className="truncate text-foreground/85">{g.label}</span>
                    <span className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums text-muted-foreground">
                      {g.windows.map((w) => {
                        const rst = resetLabel(w.resets_at)
                        return (
                          <span key={w.id} title={rst ? `Resets in ${rst}` : undefined}>
                            {w.label} {w.left_pct}%{rst ? ` (${rst})` : ''}
                          </span>
                        )
                      })}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {onSwitchAgyAccount && (
            <AgyAccountSwitcher
              accounts={configuredAgyAccounts}
              variant="popover"
              switchingAccountId={switchingAgyAccount}
              error={agySwitchError}
              onSwitch={onSwitchAgyAccount}
            />
          )}
        </CollapsibleContent>
      </section>
    </Collapsible>
  )
}
