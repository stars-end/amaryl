import { useMemo, useState } from 'react'
import { Activity, Clock3, Search, Server, Settings, X } from 'lucide-react'
import type { FleetTab } from '../app/route'
import { ListSkeleton } from '../components/issues/EmptyState'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { FLEET_CONTENT_CAP } from '../lib/layoutCaps'
import { FeedButton } from '../shell/FeedButton'
import { RefreshButton } from '../shell/RefreshButton'
import type {
  AgyAccountsResponse,
  EvalsResponse,
  EvalsWindow,
  FleetActivityResponse,
  LeadRow,
  ShippingSpeedResponse,
  UsageResponse,
} from '../types'
import { formatPT, formatPTTooltip } from '../utils/time'
import {
  countTimelineByCategory,
  filterFleetTimeline,
  formatCuBalance,
  hostTimestamps,
  poolHostTone,
  summarizePool,
  timelineCategoryLabel,
  type FleetScope,
} from './fleetModel'
import { FleetEvalsView } from './FleetEvalsView'
import { summarizeTabBadge } from './fleetEvalsModel'
import { FleetUsageView } from './FleetUsageView'
import { formatCompactCount, summarizeLogins } from './fleetUsageModel'
import { FleetSpeedView } from './FleetSpeedView'
import { ViewErrorBoundary } from '../components/ViewErrorBoundary'
import { bannerStatus, type SpeedWindow } from './fleetSpeedModel'

interface Props {
  tab?: FleetTab
  onSelectTab?: (tab: FleetTab) => void
  data: FleetActivityResponse | null
  loading: boolean
  refreshing: boolean
  error: string | null
  usage?: UsageResponse | null
  usageLoading?: boolean
  usageRefreshing?: boolean
  usageError?: string | null
  /** Antigravity multi-account state; the switcher renders on the Usage & Quotas tab. */
  agyAccounts?: AgyAccountsResponse | null
  switchingAgyAccount?: string | null
  agySwitchError?: string | null
  onSwitchAgyAccount?: (accountId: string) => Promise<void> | void
  evals?: EvalsResponse | null
  evalsWindow?: EvalsWindow
  evalsLoading?: boolean
  evalsRefreshing?: boolean
  evalsError?: string | null
  onChangeEvalsWindow?: (window: EvalsWindow) => void
  onRefreshEvals?: (force?: boolean) => void
  speed?: ShippingSpeedResponse | null
  speedWindow?: SpeedWindow
  speedLoading?: boolean
  speedRefreshing?: boolean
  speedError?: string | null
  onChangeSpeedWindow?: (window: SpeedWindow) => void
  onRefreshSpeed?: (force?: boolean) => void
  /** Board lead rows, for repo labels' display text only (keys stay on the canonical repo). */
  leads?: LeadRow[]
  alertsCount?: number
  unreadFeed?: boolean
  onToggleFeed?: () => void
  onSettings?: () => void
  onRefresh: () => void
  onRefreshUsage?: () => void
  globalRefreshing?: boolean
  onGlobalRefresh?: (shiftKey: boolean) => void
  onOpenDetail: (issueId: string) => void
  onOpenSession: (target: string) => void
}

const SCOPES: Array<{ key: FleetScope; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'worker_pool', label: 'Pool' },
  { key: 'acp', label: 'ACP' },
  { key: 'delivery', label: 'Delivery' },
  { key: 'automation', label: 'Automations' },
]

function toneToBadgeVariant(tone?: string): 'live' | 'attn' | 'risk' | 'accent' | 'secondary' {
  if (tone === 'live') return 'live'
  if (tone === 'attn' || tone === 'warn') return 'attn'
  if (tone === 'risk') return 'risk'
  if (tone === 'accent') return 'accent'
  return 'secondary'
}

function toneToDotClass(tone?: string): string {
  if (tone === 'live') return 'bg-[var(--color-live)]'
  if (tone === 'attn' || tone === 'warn') return 'bg-[var(--color-attn)]'
  if (tone === 'risk') return 'bg-destructive'
  if (tone === 'accent') return 'bg-[var(--color-accent-ink)]'
  return 'bg-muted-foreground/60'
}

export function FleetView({
  tab = 'activity',
  onSelectTab,
  data,
  loading,
  refreshing,
  error,
  usage = null,
  usageLoading = false,
  usageRefreshing = false,
  usageError = null,
  agyAccounts = null,
  switchingAgyAccount = null,
  agySwitchError = null,
  onSwitchAgyAccount,
  evals = null,
  evalsWindow = '7d',
  evalsLoading = false,
  evalsRefreshing = false,
  evalsError = null,
  onChangeEvalsWindow,
  onRefreshEvals,
  speed = null,
  speedWindow = '24h',
  speedLoading = false,
  speedRefreshing = false,
  speedError = null,
  onChangeSpeedWindow,
  onRefreshSpeed,
  leads = [],
  alertsCount = 0,
  unreadFeed = false,
  onToggleFeed,
  onSettings,
  onRefresh,
  onRefreshUsage,
  globalRefreshing = false,
  onGlobalRefresh,
  onOpenDetail,
  onOpenSession,
}: Props) {
  const [scope, setScope] = useState<FleetScope>('all')
  const [query, setQuery] = useState('')

  const timeline = data?.timeline ?? []
  const counts = useMemo(() => countTimelineByCategory(timeline), [timeline])
  const visibleEvents = useMemo(() => filterFleetTimeline(timeline, scope, query), [timeline, scope, query])

  const pool = data?.worker_pool
  const hosts = pool?.hosts ?? []
  const cuLabel = formatCuBalance(pool?.cu_balance, pool?.cu_floor)
  // `acp` is optional in a sparse payload (an empty /api/fleet-activity must never crash the view).
  const acpTargets = data?.acp?.targets ?? []
  const pendingNudges = data?.acp?.queue?.pending ?? []
  const deliveries = data?.deliveries ?? []
  const automations = data?.automations
  const loginsSummary = summarizeLogins(usage?.logins)
  const evalsBadge = summarizeTabBadge(evals)
  const speedStatus = bannerStatus(speed)
  // A dot on the tab only when something is known to be wrong; unknown never pages.
  const speedBadge = speed?.available && (speedStatus === 'warn' || speedStatus === 'red') ? speedStatus : null

  const activeRefreshing =
    tab === 'usage' ? usageRefreshing : tab === 'evals' ? evalsRefreshing : tab === 'speed' ? speedRefreshing : refreshing
  const handleRefresh =
    tab === 'usage' && onRefreshUsage
      ? onRefreshUsage
      : tab === 'evals' && onRefreshEvals
        ? () => onRefreshEvals(true)
        : tab === 'speed' && onRefreshSpeed
          ? () => onRefreshSpeed(true)
          : onRefresh

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background text-foreground">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-4 py-2 max-sm:px-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <h1 className="text-[14px] font-semibold tracking-tight text-foreground">Fleet</h1>
          {onSelectTab && (
            <Tabs value={tab} onValueChange={(v) => onSelectTab(v as FleetTab)}>
              <TabsList aria-label="Fleet sub-tabs">
                <TabsTrigger value="activity">Activity</TabsTrigger>
                <TabsTrigger value="usage">Usage &amp; Quotas</TabsTrigger>
                <TabsTrigger value="evals">
                  <span>Model Evals</span>
                  {evalsBadge && (
                    <span className="inline-flex items-center gap-1 text-[11px] tabular-nums text-muted-foreground">
                      <span
                        className={cn('size-1.5 rounded-full', toneToDotClass(evalsBadge.tone))}
                        aria-hidden
                      />
                      {evalsBadge.countText}
                    </span>
                  )}
                </TabsTrigger>
                <TabsTrigger value="speed" data-testid="fleet-tab-speed">
                  <span>Shipping Speed</span>
                  {speedBadge && (
                    <span
                      className={cn('size-1.5 rounded-full', toneToDotClass(speedBadge === 'warn' ? 'warn' : 'risk'))}
                      role="img"
                      aria-label={`${speedBadge} status`}
                    />
                  )}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          )}
          {tab === 'activity' && data && (
            <span
              className="text-xs text-muted-foreground tabular-nums"
              title={pool?.updated_at ? formatPTTooltip(pool.updated_at) : undefined}
            >
              {summarizePool(pool)}
            </span>
          )}
          {tab === 'usage' && usage && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {usage.compute?.host.label || 'Host'} · {loginsSummary.text}
            </span>
          )}
          {tab === 'evals' && evals && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {evals.summary.active_models} models · {formatCompactCount(evals.summary.total_calls)} calls
            </span>
          )}
          {tab === 'speed' && speed?.available && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {speed.window} · {speed.window_rollup?.samples ?? 'unknown'} hourly samples
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2" aria-label="Fleet status">
          {tab === 'activity' ? (
            <>
              {cuLabel && (
                <Badge variant="secondary" className="font-mono text-[11px]">
                  {cuLabel}
                </Badge>
              )}
              <Badge variant={data?.acp.available ? 'live' : 'secondary'} className="gap-1.5">
                <span
                  className={cn(
                    'size-1.5 rounded-full',
                    data?.acp.available ? 'bg-[var(--color-live)]' : 'bg-muted-foreground/60',
                  )}
                  aria-hidden
                />
                <span>
                  {acpTargets.length} ACP {data?.acp.available ? 'live' : data?.acp.mode || 'offline'}
                </span>
              </Badge>
              {pendingNudges.length > 0 && (
                <Badge variant="attn">
                  {pendingNudges.length} queued nudges
                </Badge>
              )}
              {data?.as_of && (
                <span
                  className="font-mono text-[11px] text-muted-foreground tabular-nums"
                  title={formatPTTooltip(data.as_of) || undefined}
                >
                  {formatPT(data.as_of)}
                </span>
              )}
            </>
          ) : tab === 'evals' ? (
            evals?.generated_at && (
              <span
                className="font-mono text-[11px] text-muted-foreground tabular-nums"
                title={formatPTTooltip(evals.generated_at) || undefined}
              >
                {formatPT(evals.generated_at)}
              </span>
            )
          ) : tab === 'speed' ? (
            speed?.snapshot?.generated_at && (
              <span
                className="font-mono text-[11px] text-muted-foreground tabular-nums"
                title={formatPTTooltip(speed.snapshot.generated_at) || undefined}
              >
                {formatPT(speed.snapshot.generated_at)}
              </span>
            )
          ) : (
            usage?.as_of && (
              <span
                className="font-mono text-[11px] text-muted-foreground tabular-nums"
                title={formatPTTooltip(usage.as_of) || undefined}
              >
                {formatPT(usage.as_of)}
              </span>
            )
          )}
          {onToggleFeed && (
            <FeedButton alertsCount={alertsCount} unreadFeed={unreadFeed} onClick={onToggleFeed} />
          )}
          {onSettings && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 am-desktop-only text-muted-foreground hover:bg-accent hover:text-foreground"
              title="Settings (⌘,)"
              aria-label="Settings"
              data-testid="settings-open-header"
              onClick={onSettings}
            >
              <Settings size={14} />
            </Button>
          )}
          <RefreshButton
            className="am-desktop-only"
            refreshing={Boolean(globalRefreshing || activeRefreshing)}
            onRefresh={onGlobalRefresh ?? (() => handleRefresh())}
          />
        </div>
      </header>

      {tab === 'speed' ? (
        <ViewErrorBoundary key={`${speedWindow}:${speed?.snapshot?.generated_at ?? ''}`} title="Shipping Speed">
          <FleetSpeedView
            data={speed}
            window={speedWindow}
            loading={speedLoading}
            refreshing={speedRefreshing}
            error={speedError}
            onChangeWindow={onChangeSpeedWindow ?? (() => {})}
            onRefresh={onRefreshSpeed ?? (() => {})}
            leads={leads}
          />
        </ViewErrorBoundary>
      ) : tab === 'usage' ? (
        <FleetUsageView
          data={usage}
          loading={usageLoading}
          error={usageError}
          onRetry={handleRefresh}
          agyAccounts={agyAccounts}
          switchingAgyAccount={switchingAgyAccount}
          agySwitchError={agySwitchError}
          onSwitchAgyAccount={onSwitchAgyAccount}
        />
      ) : tab === 'evals' ? (
        <FleetEvalsView
          data={evals}
          window={evalsWindow}
          loading={evalsLoading}
          refreshing={evalsRefreshing}
          error={evalsError}
          onChangeWindow={onChangeEvalsWindow ?? (() => {})}
          onRefresh={onRefreshEvals ?? (() => {})}
        />
      ) : (
        <>
          {error && (
            <div
              className="mx-4 mt-3 flex items-center justify-between gap-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-[var(--color-attn)]"
              role="alert"
            >
              <span>Could not refresh fleet activity: {error}</span>
              <Button type="button" variant="ghost" size="sm" onClick={onRefresh}>
                Retry
              </Button>
            </div>
          )}

          {loading && !data ? (
            <div className="flex-1 overflow-y-auto p-5">
              <ListSkeleton />
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className={cn('mx-auto grid grid-cols-1 gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_320px] max-sm:p-3', FLEET_CONTENT_CAP)} data-testid="fleet-content" data-fleet-view="activity">
                <div className="flex min-w-0 flex-col gap-4">
                  {/* Worker pool VMs */}
                  <Card>
                    <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border py-2.5">
                      <div className="flex items-center gap-2">
                        <Server size={13} className="text-muted-foreground" />
                        <CardTitle id="fleet-pool-heading">Worker pool VMs</CardTitle>
                        <Badge variant="secondary">{hosts.length}</Badge>
                      </div>
                      {pool?.backend && (
                        <span className="font-mono text-[11px] text-muted-foreground">
                          backend: {pool.backend}
                          {pool.auto_boot ? ' · auto-boot' : ''}
                        </span>
                      )}
                    </CardHeader>
                    <CardContent className="pt-3">
                      {hosts.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          No worker-pool VMs registered in hosts.json yet. Active/stopped pool events will appear below automatically.
                        </p>
                      ) : (
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          {hosts.map((host) => {
                            const tone = poolHostTone(host)
                            const maxW = Math.max(host.max_workers || 0, host.active_workers || 0, 1)
                            const pct = Math.min(100, Math.round(((host.active_workers || 0) / maxW) * 100))
                            const stamps = hostTimestamps(host)
                            return (
                              <div
                                key={host.name}
                                className="flex flex-col gap-2 rounded-md border border-border bg-muted/60 p-3"
                                data-tone={tone}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex min-w-0 items-center gap-2">
                                    <span className={cn('size-2 shrink-0 rounded-full', toneToDotClass(tone))} />
                                    <span className="truncate font-mono text-xs font-semibold text-foreground">
                                      {host.name}
                                    </span>
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1">
                                    {host.backend && <Badge variant="outline">{host.backend}</Badge>}
                                    <Badge variant={toneToBadgeVariant(tone)}>{host.state}</Badge>
                                  </div>
                                </div>

                                <div className="flex items-center justify-between font-mono text-[11px] text-muted-foreground tabular-nums">
                                  <span>
                                    workers {host.active_workers}/{host.max_workers || '—'}
                                  </span>
                                  <span>slot {host.slot < 999 ? host.slot : '—'}</span>
                                </div>
                                <Progress
                                  value={pct}
                                  tone={tone === 'muted' ? 'default' : tone}
                                  aria-label={`${host.name} worker utilization`}
                                />

                                {stamps.length > 0 && (
                                  <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                                    {stamps.map((s) => (
                                      <span key={s.label} title={s.tooltip || undefined}>
                                        {s.label}: {s.text}
                                      </span>
                                    ))}
                                  </div>
                                )}
                                {(host.last_error || host.stop_reason) && (
                                  <div
                                    className="truncate rounded-sm border border-[var(--attn-border)] bg-[var(--attn-bg)] px-2 py-1 text-[11px] text-[var(--color-attn)]"
                                    title={host.last_error || host.stop_reason}
                                  >
                                    {host.last_error || `reason: ${host.stop_reason}`}
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  {/* Unified timeline */}
                  <Card>
                    <CardHeader className="flex flex-col gap-2.5 border-b border-border py-2.5 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <div className="flex items-center gap-2">
                          <Activity size={13} className="text-muted-foreground" />
                          <CardTitle id="fleet-timeline-heading">Unified timeline</CardTitle>
                          <Badge variant="secondary">
                            {visibleEvents.length}/{timeline.length}
                          </Badge>
                        </div>
                        <div
                          className="inline-flex h-7 items-center rounded-md border border-border bg-muted p-0.5 max-sm:h-10"
                          role="group"
                          aria-label="Activity filter"
                        >
                          {SCOPES.map((s) => {
                            const active = scope === s.key
                            return (
                              <button
                                key={s.key}
                                type="button"
                                aria-pressed={active}
                                onClick={() => setScope(s.key)}
                                className={cn(
                                  'inline-flex h-full cursor-pointer items-center gap-1 rounded-sm px-2 text-xs font-medium tabular-nums transition-colors',
                                  active
                                    ? 'bg-accent text-accent-foreground'
                                    : 'text-muted-foreground hover:text-foreground',
                                )}
                              >
                                <span>{s.label}</span>
                                <span className="text-[11px] text-muted-foreground">{counts[s.key]}</span>
                              </button>
                            )
                          })}
                        </div>
                      </div>

                      <div className="relative flex w-full items-center sm:w-52">
                        <Search className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
                        <Input
                          type="search"
                          value={query}
                          onChange={(e) => setQuery(e.target.value)}
                          placeholder="Filter events…"
                          aria-label="Filter fleet timeline"
                          className="h-7 pl-7 pr-7 text-xs max-sm:h-11"
                        />
                        {query && (
                          <button
                            type="button"
                            onClick={() => setQuery('')}
                            aria-label="Clear filter"
                            className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <X className="size-3" />
                          </button>
                        )}
                      </div>
                    </CardHeader>
                    <CardContent className="p-0">
                      {visibleEvents.length === 0 ? (
                        <p className="px-3.5 py-4 text-xs text-muted-foreground">
                          {timeline.length === 0
                            ? 'No fleet, worker-pool, ACP, or delivery events recorded yet.'
                            : 'No events match this filter.'}
                        </p>
                      ) : (
                        <div className="divide-y divide-border">
                          {visibleEvents.map((ev) => (
                            <div
                              key={ev.id}
                              className="flex items-start gap-3 px-3.5 py-2.5 text-[13px] transition-colors hover:bg-accent/40 max-sm:flex-col max-sm:gap-1"
                            >
                              <span
                                className="w-24 shrink-0 pt-0.5 font-mono text-[11px] text-muted-foreground tabular-nums"
                                title={ev.at ? formatPTTooltip(ev.at) : undefined}
                              >
                                {formatPT(ev.at) || '—'}
                              </span>
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge variant={toneToBadgeVariant(ev.tone)}>
                                    {timelineCategoryLabel(ev.category)}
                                  </Badge>
                                  <span className="text-[13px] font-medium text-foreground">{ev.title}</span>
                                </div>
                                {(ev.detail || ev.actor || ev.bead_id || ev.target) && (
                                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                                    {ev.actor && <span className="font-mono text-[11px]">{ev.actor}</span>}
                                    {ev.detail && <span className="break-words">{ev.detail}</span>}
                                    {ev.bead_id && (
                                      <button
                                        type="button"
                                        className="cursor-pointer font-mono text-[11px] text-[var(--color-accent-ink)] hover:underline"
                                        onClick={() => onOpenDetail(ev.bead_id)}
                                      >
                                        {ev.bead_id}
                                      </button>
                                    )}
                                    {ev.target && (
                                      <button
                                        type="button"
                                        className="cursor-pointer font-mono text-[11px] text-[var(--color-accent-ink)] hover:underline"
                                        onClick={() => onOpenSession(ev.target)}
                                      >
                                        {ev.target}
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </CardContent>
                  </Card>
                </div>

                {/* Right rail */}
                <aside className="flex min-w-0 flex-col gap-4">
                  <Card>
                    <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border py-2.5">
                      <div className="flex items-center gap-2">
                        <CardTitle id="fleet-acp-heading">ACP &amp; nudge queue</CardTitle>
                        <Badge variant="secondary">{acpTargets.length}</Badge>
                      </div>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {data?.acp.mode || 'auto'}
                      </span>
                    </CardHeader>
                    <CardContent className="pt-2.5">
                      {acpTargets.length === 0 && pendingNudges.length === 0 ? (
                        <p className="text-xs text-muted-foreground">No active ACP sessions reported.</p>
                      ) : (
                        <div className="flex flex-col gap-1.5">
                          {acpTargets.map((t) => (
                            <button
                              key={t.target_name}
                              type="button"
                              className="flex w-full cursor-pointer flex-col gap-1 rounded-md border border-border bg-muted/50 px-2.5 py-2 text-left transition-colors hover:border-input hover:bg-accent/60"
                              onClick={() => onOpenSession(t.target_name)}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-xs font-medium text-foreground">{t.label}</span>
                                <Badge
                                  variant={
                                    t.state === 'working' ? 'live' : t.state === 'error' ? 'risk' : 'accent'
                                  }
                                >
                                  {t.queue_depth > 0 ? `${t.state} · q:${t.queue_depth}` : t.state}
                                </Badge>
                              </div>
                              <div className="truncate text-xs text-muted-foreground">
                                {t.last_preview || t.model || 'Ready'}
                              </div>
                              {t.updated_at && (
                                <div
                                  className="font-mono text-[11px] text-muted-foreground tabular-nums"
                                  title={formatPTTooltip(t.updated_at) || undefined}
                                >
                                  {formatPT(t.updated_at)}
                                </div>
                              )}
                            </button>
                          ))}
                          {pendingNudges.map((n) => (
                            <div
                              key={n.id}
                              className="flex flex-col gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-xs font-medium text-foreground">
                                  Queued for {n.target}
                                </span>
                                <Badge variant="attn">{n.status}</Badge>
                              </div>
                              <div className="truncate text-xs text-muted-foreground">
                                {n.preview || n.bead_id || n.source}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border py-2.5">
                      <div className="flex items-center gap-2">
                        <CardTitle id="fleet-deliv-heading">Deliveries</CardTitle>
                        <Badge variant="secondary">{deliveries.length}</Badge>
                      </div>
                    </CardHeader>
                    <CardContent className="pt-2.5">
                      {deliveries.length === 0 ? (
                        <p className="text-xs text-muted-foreground">No recent answer deliveries.</p>
                      ) : (
                        <div className="flex flex-col gap-1.5">
                          {deliveries.slice(0, 8).map((d) => {
                            const tone = d.state === 'delivered' ? 'live' : d.state === 'failed' ? 'risk' : 'attn'
                            return (
                              <button
                                key={`${d.target}:${d.at}`}
                                type="button"
                                className="flex w-full cursor-pointer flex-col gap-1 rounded-md border border-border bg-muted/50 px-2.5 py-2 text-left transition-colors hover:border-input hover:bg-accent/60"
                                onClick={() => d.target && onOpenDetail(d.target)}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="truncate font-mono text-xs font-medium text-foreground">
                                    {d.target}
                                  </span>
                                  <Badge variant={tone}>{d.state}</Badge>
                                </div>
                                <div className="truncate text-xs text-muted-foreground">
                                  {d.detail || d.lead || 'Processed'}
                                </div>
                                {d.at && (
                                  <div
                                    className="font-mono text-[11px] text-muted-foreground tabular-nums"
                                    title={formatPTTooltip(d.at) || undefined}
                                  >
                                    {formatPT(d.at)}
                                  </div>
                                )}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border py-2.5">
                      <div className="flex items-center gap-2">
                        <Clock3 size={12} className="text-muted-foreground" />
                        <CardTitle id="fleet-auto-heading">Automations</CardTitle>
                        <Badge variant="secondary">{automations?.jobs.length ?? 0}</Badge>
                      </div>
                    </CardHeader>
                    <CardContent className="pt-2.5">
                      {!automations?.configured ? (
                        <p className="text-xs text-muted-foreground">
                          No scheduled automation timers or run logs configured under [automations].
                        </p>
                      ) : automations.jobs.length === 0 && automations.runs.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          Automations configured; waiting for first run.
                        </p>
                      ) : (
                        <div className="flex flex-col gap-1.5">
                          {automations.jobs.map((job) => (
                            <div
                              key={job.id || job.name}
                              className="flex flex-col gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-xs font-medium text-foreground">{job.name}</span>
                                <Badge
                                  variant={
                                    job.last_status === 'failed'
                                      ? 'risk'
                                      : job.state === 'active' || job.last_status === 'green'
                                        ? 'live'
                                        : 'secondary'
                                  }
                                >
                                  {job.last_status !== 'unknown' ? job.last_status : job.state}
                                </Badge>
                              </div>
                              <div className="truncate text-xs text-muted-foreground">
                                {job.summary || job.schedule}
                              </div>
                              {(job.last_run_at || job.next_run_at) && (
                                <div className="font-mono text-[11px] text-muted-foreground tabular-nums">
                                  {job.last_run_at ? `last ${formatPT(job.last_run_at)}` : ''}
                                  {job.last_run_at && job.next_run_at ? ' · ' : ''}
                                  {job.next_run_at ? `next ${formatPT(job.next_run_at)}` : ''}
                                </div>
                              )}
                            </div>
                          ))}
                          {automations.runs.slice(0, 6).map((run) => (
                            <div
                              key={run.id}
                              className="flex flex-col gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-xs font-medium text-foreground">{run.job}</span>
                                <Badge
                                  variant={
                                    run.status === 'failed' ? 'risk' : run.triggered_prompt ? 'attn' : 'live'
                                  }
                                >
                                  {run.zero_token ? '0-tok green' : run.status}
                                </Badge>
                              </div>
                              <div className="truncate text-xs text-muted-foreground">{run.summary}</div>
                              {run.at && (
                                <div
                                  className="font-mono text-[11px] text-muted-foreground tabular-nums"
                                  title={formatPTTooltip(run.at) || undefined}
                                >
                                  {formatPT(run.at)}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </CardContent>
                  </Card>
                </aside>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
