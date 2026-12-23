import { Activity, Box, Cloud, Cpu, Gauge, KeyRound, Route, Server, Users } from 'lucide-react'
import { AgyAccountSwitcher } from '../components/AgyAccountSwitcher'
import { RexPairingSection } from '../components/RexPairingControl'
import { ListSkeleton } from '../components/issues/EmptyState'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress, type ProgressTone } from '@/components/ui/progress'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { FLEET_CONTENT_CAP } from '../lib/layoutCaps'
import type { AgyAccountsResponse, UsageLimitNotice, UsageProvider, UsageResponse } from '../types'
import { formatPT, formatPTTooltip } from '../utils/time'
import {
  buildAgyQuotaRows,
  buildCapacityCardModel,
  buildProviderTrafficModel,
  buildRoutingPoolsModel,
  capacityPaceTone,
  cloudflareTone,
  colabBarPct,
  colabSlotsModel,
  colabTone,
  formatCacheAge,
  formatCompactCount,
  formatResetCountdown,
  hostResourceTone,
  llmQuotaTone,
  providerTrafficKey,
  resolveAgyAccounts,
  sailboxTone,
  shouldShowAgyAccountSwitcher,
  summarizeLogins,
  type AgyAccountStatusRowModel,
  type AgyQuotaRowModel,
  type ProviderTrafficRowModel,
  type QuotaTone,
  type RoutingHopPillModel,
} from './fleetUsageModel'

interface FleetUsageViewProps {
  data: UsageResponse | null
  loading: boolean
  error: string | null
  onRetry: () => void
  /** The explicit /api/agy/accounts response; it wins over `usage.agy.accounts` when both exist. */
  agyAccounts?: AgyAccountsResponse | null
  switchingAgyAccount?: string | null
  agySwitchError?: string | null
  onSwitchAgyAccount?: (accountId: string) => Promise<void> | void
}

function toneLabel(tone: QuotaTone, normalText = 'Healthy'): string {
  if (tone === 'risk') return 'Critical'
  if (tone === 'attn') return 'Warn'
  if (tone === 'muted') return 'Unavailable'
  return normalText
}

function toneToBadgeVariant(tone: QuotaTone): 'live' | 'attn' | 'risk' | 'secondary' {
  if (tone === 'live') return 'live'
  if (tone === 'attn') return 'attn'
  if (tone === 'risk') return 'risk'
  return 'secondary'
}

function toneToProgressTone(tone: QuotaTone): ProgressTone {
  if (tone === 'live') return 'live'
  if (tone === 'attn') return 'attn'
  if (tone === 'risk') return 'risk'
  return 'default'
}

function toneTextClass(tone?: QuotaTone): string {
  if (tone === 'live') return 'text-foreground'
  if (tone === 'attn') return 'text-[var(--color-attn)]'
  if (tone === 'risk') return 'text-destructive'
  return 'text-muted-foreground'
}

function normalizeProviderKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function resolveProviderLabel(provider: string, providers: UsageProvider[]): string {
  const key = normalizeProviderKey(provider)
  if (!key) return provider
  for (const p of providers) {
    if (normalizeProviderKey(p.id) === key || normalizeProviderKey(p.label) === key) return p.label
  }
  return provider
}

function quotaWindowHeading(label: string): string {
  const trimmed = label.trim()
  if (!trimmed) return ''
  return /\s/.test(trimmed) ? trimmed : `${trimmed} window`
}

function noticesForProvider(provider: UsageProvider, notices: UsageLimitNotice[]): UsageLimitNotice[] {
  const keys = new Set([normalizeProviderKey(provider.id), normalizeProviderKey(provider.label)])
  return notices.filter((notice) => keys.has(normalizeProviderKey(notice.provider)))
}

/** Compact 24h chips: calls / tokens / 429s / errors. Every chip carries text, so tone is never the only signal. */
function renderTrafficChips(row: ProviderTrafficRowModel, providerId: string) {
  return (
    <div
      className="flex flex-wrap items-center gap-1"
      data-testid="provider-traffic-chips"
      data-provider={providerId}
      aria-label={`${row.label}: ${row.chips.map((chip) => chip.text).join(', ')} in the last 24h`}
    >
      {row.chips.map((chip) => (
        <Badge
          key={chip.key}
          variant={toneToBadgeVariant(chip.tone)}
          className="font-mono text-[10px] tabular-nums"
        >
          {chip.text}
        </Badge>
      ))}
    </div>
  )
}

/**
 * A Provider Quotas row. `agy` is set for every Antigravity provider group; its `multiAccount`
 * flag decides whether the row is tagged with, and badged for, its account. Gateway rows and
 * single-account setups render untagged.
 */
function renderQuotaProviderRow(
  provider: UsageProvider,
  sourceTag: string,
  lockouts: UsageLimitNotice[] = [],
  traffic?: ProviderTrafficRowModel,
  agy?: AgyQuotaRowModel,
) {
  const providerLockouts = noticesForProvider(provider, lockouts)
  // The account tag and active pill only mean something once a second account exists.
  const named = Boolean(agy?.multiAccount)
  return (
    <div
      key={agy?.key ?? `${sourceTag}:${provider.id}`}
      data-provider-id={provider.id}
      data-agy-quota-key={agy?.key}
      data-agy-account={named ? agy?.accountId : undefined}
      data-agy-active={named && agy?.active ? 'true' : undefined}
      data-agy-stale={agy?.stale ? 'true' : undefined}
      className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-muted/50 p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="break-words text-xs font-semibold text-foreground">{provider.label}</span>
          {named && agy?.active && (
            <Badge variant="accent" className="shrink-0 text-[10px]" data-testid="agy-quota-active-pill">
              active
            </Badge>
          )}
          {agy?.stale && <Badge variant="attn">stale</Badge>}
          {provider.plan && (
            <Badge variant="secondary" className="font-mono text-[10px]">
              {provider.plan}
            </Badge>
          )}
          {provider.balance && (
            <Badge variant="outline" className="font-mono text-[10px]">
              {provider.balance} left
            </Badge>
          )}
          {provider.unlimited && (
            <Badge variant="live" className="font-mono text-[10px]">
              Unlimited
            </Badge>
          )}
        </span>
        <Badge
          variant="outline"
          className={cn(
            'max-w-full font-mono text-[10px]',
            // An account tag carries a user-chosen label, so it wraps on a phone instead of clipping.
            named ? 'min-w-0 whitespace-normal break-words text-left' : 'shrink-0',
          )}
        >
          {sourceTag}
        </Badge>
      </div>

      {providerLockouts.length > 0 && (
        <div
          className="flex flex-col gap-1 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-2 py-1.5 text-[11px] text-[var(--color-attn)]"
          data-testid="provider-lockout"
        >
          {providerLockouts.map((notice) => {
            const reset = formatResetCountdown(notice.until)
            return (
              <div
                key={`${notice.provider}:${notice.model}:${notice.why}:${notice.until}`}
                className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5"
              >
                <span className="min-w-0 break-words">
                  {notice.model ? `${notice.model} · ` : ''}
                  {notice.why}
                </span>
                <span className="shrink-0 font-mono tabular-nums">
                  {reset ? `resets ${reset}` : notice.status}
                </span>
              </div>
            )
          })}
        </div>
      )}

      <div className="flex flex-col gap-2">
        {provider.windows.map((w) => {
          if (provider.unlimited || w.unlimited) {
            return (
              <div key={w.id} className="flex items-center justify-between gap-2 text-xs">
                <span className="min-w-0 break-words text-muted-foreground">{w.label}</span>
                <Badge variant="live" className="shrink-0 font-mono text-[10px]">
                  Unlimited
                </Badge>
              </div>
            )
          }
          const tone = llmQuotaTone(w.left_pct)
          const rst = formatResetCountdown(w.resets_at)
          return (
            <div key={w.id} className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs">
                <span className="min-w-0 break-words text-muted-foreground">
                  {quotaWindowHeading(w.label)}
                </span>
                <span className={cn('font-mono text-[11px] tabular-nums', toneTextClass(tone))}>
                  {w.display ? w.display : `${w.left_pct}% left`}
                  {rst ? ` · resets ${rst}` : ''}
                </span>
              </div>
              <Progress
                value={Math.max(2, w.left_pct)}
                tone={toneToProgressTone(tone)}
                aria-label={`${provider.label} ${w.label} ${w.left_pct}% left`}
              />
            </div>
          )
        })}
       </div>
      {traffic && renderTrafficChips(traffic, provider.id)}
    </div>
  )
}

/** One routing hop pill; nested group hops render their own children indented underneath. */
function renderRoutingHopPill(pill: RoutingHopPillModel) {
  return (
    <div
      key={pill.key}
      className="flex min-w-0 max-w-full flex-col gap-1"
      data-hop-branch={pill.id}
    >
      <Badge
        variant={toneToBadgeVariant(pill.tone)}
        className="max-w-full min-w-0 shrink whitespace-normal break-words rounded-full text-left font-mono text-[10px]"
        data-testid="routing-hop-pill"
        data-hop-id={pill.id}
        data-hop-status={pill.status}
        data-hop-reason={pill.reason}
        data-hop-depth={pill.depth}
        title={pill.title}
      >
        <span className="font-medium">{pill.label}</span>
        <span aria-hidden="true">·</span>
        <span>{pill.text}</span>
      </Badge>
      {pill.children.length > 0 && (
        <div
          className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 border-l border-border pl-2"
          data-testid="routing-hop-children"
          data-parent-hop={pill.id}
        >
          {pill.children.map(renderRoutingHopPill)}
        </div>
      )}
    </div>
  )
}

/**
 * One pay-as-you-go / overflow provider. These have no upstream quota API, so the
 * row shows auth kind, health and 24h traffic instead of percentage bars.
 */
function renderPaygProviderRow(row: ProviderTrafficRowModel) {
  return (
    <div
      key={`payg:${row.id}`}
      data-payg-id={row.id}
      data-status={row.status}
      className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-muted/50 p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="break-words text-xs font-semibold text-foreground">{row.label}</span>
          <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
            {row.authLabel}
          </Badge>
        </span>
        <Badge variant={toneToBadgeVariant(row.tone)} className="shrink-0 font-mono text-[10px]">
          {row.statusLabel}
        </Badge>
      </div>
      <div className="break-words text-[11px] text-muted-foreground">{row.statusDetail}</div>
      {renderTrafficChips(row, row.id)}
    </div>
  )
}

/**
 * One configured Antigravity account that has no quota to show (signed out, or its quota
 * poll errored). A single calm line: it names the account and its state so a dormant
 * account is never silently missing from the list.
 */
function renderAgyAccountStatusRow(row: AgyAccountStatusRowModel) {
  return (
    <div
      key={row.key}
      data-testid="agy-account-status"
      data-agy-quota-key={row.key}
      data-agy-account={row.accountId}
      data-agy-active={row.active ? 'true' : undefined}
      data-agy-status={row.statusLabel}
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-dashed border-border px-2.5 py-1.5 text-[11px] text-muted-foreground"
    >
      <span className="font-mono text-[10px]">{row.sourceTag}</span>
      <span className="min-w-0 break-words">{row.statusLabel}</span>
      {row.detail && <span className="min-w-0 basis-full break-words">{row.detail}</span>}
    </div>
  )
}

export function FleetUsageView({
  data,
  loading,
  error,
  onRetry,
  agyAccounts = null,
  switchingAgyAccount = null,
  agySwitchError = null,
  onSwitchAgyAccount,
}: FleetUsageViewProps) {
  if (loading && !data) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        <ListSkeleton />
      </div>
    )
  }

  if (error && !data) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div
          className="flex items-center justify-between gap-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-[var(--color-attn)]"
          role="alert"
        >
          <span>Could not load usage &amp; quotas: {error}</span>
          <Button type="button" variant="ghost" size="sm" onClick={onRetry}>
            Retry
          </Button>
        </div>
      </div>
    )
  }

  const host = data?.compute?.host
  const colab = data?.compute?.colab
  const cf = data?.compute?.cloudflare
  const sb = data?.compute?.sailbox
  const showColabCard = Boolean(colab?.configured || colab?.available)
  const showCloudflareCard = Boolean(
    cf?.configured ||
      cf?.available ||
      (cf?.reason && cf.reason !== 'credentials_not_configured' && cf.reason !== 'disabled'),
  )
  const showSailboxCard = Boolean(
    sb?.configured ||
      sb?.available ||
      sb?.telemetry_available ||
      (sb?.reason && sb.reason !== 'key_not_configured' && sb.reason !== 'disabled'),
  )
  const loginsSummary = summarizeLogins(data?.logins)
  const capacity = buildCapacityCardModel(data)
  const traffic = buildProviderTrafficModel(data)
  const routingPools = buildRoutingPoolsModel(data)
  const routingServingCount = routingPools.rows.filter((row) => row.activeLabel).length

  const memTone = hostResourceTone(host?.memory?.used_pct ?? 0, Boolean(host?.memory?.available))
  const cpuTone = hostResourceTone(host?.cpu?.used_pct ?? 0, Boolean(host?.cpu?.available))
  const diskTone = hostResourceTone(host?.disk?.used_pct ?? 0, Boolean(host?.disk?.available))
  const hostOverallTone: QuotaTone = !host?.available
    ? 'muted'
    : memTone === 'risk' || cpuTone === 'risk' || diskTone === 'risk'
      ? 'risk'
      : memTone === 'attn' || cpuTone === 'attn' || diskTone === 'attn'
        ? 'attn'
        : 'live'

  const cbTone = colabTone(colab?.cu_balance, colab?.cu_floor, Boolean(colab?.available))
  const cbPct = colabBarPct(colab?.cu_balance, colab?.cu_floor)
  const slots = colabSlotsModel(colab)

  const cfTone = cloudflareTone(cf?.pct_used ?? 0, Boolean(cf?.available), Boolean(cf?.stale))
  const cfCacheAge = formatCacheAge(cf?.cached_at)

  const sbMax = sb?.max_sandboxes || 10
  const sbTone = sailboxTone(
    sb?.active_count ?? 0,
    sbMax,
    Boolean(sb?.available),
    Boolean(sb?.stale),
    Boolean(sb?.error),
  )
  const sbCacheAge = formatCacheAge(sb?.cached_at)
  const sbPct =
    sb?.available && sbMax > 0
      ? Math.min(100, Math.round(((sb.active_count || 0) / sbMax) * 100))
      : sb?.available && (sb.active_count || 0) > 0
        ? 30
        : 0

  const gwLabel = data?.gateway.label || 'Gateway'
  const gwProviders = data?.gateway.providers ?? []
  // Every configured Antigravity account, active first: one row per provider group, so a
  // multi-account setup shows each account's Gemini and Claude & GPT bars. An account with
  // no groups (signed out / errored) stays as a compact status row. Single-account setups
  // fall back to the top-level usage.agy.groups, untagged, exactly as before.
  const agyQuotaRows = buildAgyQuotaRows(data, agyAccounts)
  // One entry per provider id, for label lookups: the same group id repeats on every account.
  const agyQuotaProviders = new Map<string, UsageProvider>()
  for (const row of agyQuotaRows) if (row.kind === 'quota' && !agyQuotaProviders.has(row.provider.id)) agyQuotaProviders.set(row.provider.id, row.provider)
  const quotaProviders = [...gwProviders, ...agyQuotaProviders.values()]
  const { accounts: configuredAgyAccounts } = resolveAgyAccounts(data, agyAccounts)

  const burnTooltip =
    colab?.burn_method === 'active_hours'
      ? `Estimated from ${colab.active_hours_24h ?? 0}h active VM time`
      : colab?.burn_method === 'cu_delta'
        ? 'Observed CU deltas over the last 24h'
        : 'No CU burn observed in last 24h'

  return (
    <TooltipProvider>
      <div className="min-h-0 flex-1 overflow-y-auto p-4 max-sm:p-3">
        <div className={cn('mx-auto flex flex-col gap-3', FLEET_CONTENT_CAP)} data-testid="fleet-content" data-fleet-view="usage">
          {error && (
            <div
              className="flex items-center justify-between gap-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-[var(--color-attn)]"
              role="alert"
            >
              <span>Refresh warning: {error}</span>
              <Button type="button" variant="ghost" size="sm" onClick={onRetry}>
                Retry
              </Button>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 min-wide:grid-cols-3! min-ultra:grid-cols-4!" data-testid="fleet-usage-grid">
            {/* 1. Host Resources */}
            <Card data-card="host" aria-labelledby="usage-host-title">
              <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border py-2.5">
                <div className="flex items-center gap-2">
                  <Server size={13} className="text-muted-foreground" />
                  <CardTitle id="usage-host-title">Host Resources</CardTitle>
                  <Badge variant="outline">{host?.label || 'Host'}</Badge>
                </div>
                <Badge variant={toneToBadgeVariant(hostOverallTone)}>
                  {toneLabel(hostOverallTone)}
                </Badge>
              </CardHeader>

              <CardContent className="flex flex-col gap-3 pt-3">
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted-foreground">RAM</span>
                    <span className={cn('font-mono text-[11px] tabular-nums', toneTextClass(memTone))}>
                      {host?.memory?.available
                        ? `${(host.memory.used_gb ?? Math.max(0, host.memory.total_gb - host.memory.free_gb)).toFixed(1)} / ${host.memory.total_gb.toFixed(1)} GB (${host.memory.used_pct}%)`
                        : 'Unavailable'}
                    </span>
                  </div>
                  <Progress
                    value={host?.memory?.available ? Math.max(2, host.memory.used_pct) : 0}
                    tone={toneToProgressTone(memTone)}
                    aria-label="Host RAM usage"
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted-foreground">CPU Load</span>
                    <span className={cn('font-mono text-[11px] tabular-nums', toneTextClass(cpuTone))}>
                      {host?.cpu?.available
                        ? `1m ${host.cpu.load_1m.toFixed(2)} · 5m ${host.cpu.load_5m.toFixed(2)} · ${host.cpu.cores}c (${host.cpu.used_pct}%)`
                        : 'Unavailable'}
                    </span>
                  </div>
                  <Progress
                    value={host?.cpu?.available ? Math.max(2, host.cpu.used_pct) : 0}
                    tone={toneToProgressTone(cpuTone)}
                    aria-label="Host CPU load"
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted-foreground">
                      Disk {host?.disk?.path ? `(${host.disk.path})` : ''}
                    </span>
                    <span className={cn('font-mono text-[11px] tabular-nums', toneTextClass(diskTone))}>
                      {host?.disk?.available
                        ? `${host.disk.used_gb.toFixed(1)} / ${host.disk.total_gb.toFixed(1)} GB (${host.disk.used_pct}%)`
                        : 'Unavailable'}
                    </span>
                  </div>
                  <Progress
                    value={host?.disk?.available ? Math.max(2, host.disk.used_pct) : 0}
                    tone={toneToProgressTone(diskTone)}
                    aria-label="Host disk usage"
                  />
                </div>

                <RexPairingSection readiness={data?.compute?.rex_pairing} />
              </CardContent>
            </Card>

            {/* 2. Colab CU & Worker Pool (opt-in: shown only when configured/available) */}
            {showColabCard && (
            <Card data-card="colab" aria-labelledby="usage-colab-title">
              <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border py-2.5">
                <div className="flex items-center gap-2">
                  <Cpu size={13} className="text-muted-foreground" />
                  <CardTitle id="usage-colab-title">Colab CU &amp; Worker Pool</CardTitle>
                </div>
                <Badge variant={toneToBadgeVariant(cbTone)}>
                  {!colab?.available
                    ? 'Not set'
                    : cbTone === 'risk'
                      ? 'Below floor'
                      : cbTone === 'attn'
                        ? 'Near floor'
                        : 'Healthy'}
                </Badge>
              </CardHeader>

              <CardContent className="flex flex-col gap-3 pt-3">
                {!colab?.available ? (
                  <p className="text-xs text-muted-foreground">
                    Worker-pool state (`hosts.json` / `sessions.jsonl`) not found. Colab CU and remote VM slot telemetry will populate automatically when active.
                  </p>
                ) : (
                  <>
                    <div className="grid grid-cols-3 gap-2">
                      <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                        <span className="text-[11px] text-muted-foreground">CU Balance</span>
                        <span
                          className={cn(
                            'font-mono text-xs font-semibold tabular-nums',
                            cbTone === 'muted' ? 'text-foreground' : toneTextClass(cbTone),
                          )}
                        >
                          {colab.cu_balance !== null ? `${colab.cu_balance.toFixed(1)} CU` : '—'}
                        </span>
                      </div>
                      <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                        <span className="text-[11px] text-muted-foreground">CU Floor</span>
                        <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                          {colab.cu_floor !== null ? `${Math.round(colab.cu_floor)} CU` : '—'}
                        </span>
                      </div>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <div className="flex cursor-default flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                            <span className="text-[11px] text-muted-foreground">24h Burn</span>
                            <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                              {colab.burn_24h != null ? `${colab.burn_24h.toFixed(1)} CU` : '—'}
                            </span>
                          </div>
                        </TooltipTrigger>
                        <TooltipContent>{burnTooltip}</TooltipContent>
                      </Tooltip>
                    </div>

                    <div className="flex flex-col gap-2.5">
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-muted-foreground">CU Runway</span>
                          <span className={cn('font-mono text-[11px] tabular-nums', toneTextClass(cbTone))}>
                            {colab.cu_balance !== null && colab.cu_floor !== null
                              ? `${Math.max(0, colab.cu_balance - colab.cu_floor).toFixed(1)} CU above floor`
                              : 'No balance'}
                          </span>
                        </div>
                        <Progress
                          value={cbPct}
                          tone={toneToProgressTone(cbTone)}
                          aria-label="Colab CU balance vs floor"
                        />
                      </div>

                      <div className="flex flex-col gap-1" data-testid="colab-worker-slots">
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs">
                          <span className="text-muted-foreground">Worker Slots</span>
                          <span
                            className={cn(
                              'font-mono text-[11px] tabular-nums',
                              slots.drainingReduced ? toneTextClass('attn') : 'text-muted-foreground',
                            )}
                            title={slots.drainingDetail || undefined}
                            data-testid="colab-worker-slots-text"
                          >
                            {slots.schedulableText}
                            {slots.maxNote}
                          </span>
                        </div>
                        <Progress
                          value={slots.pct}
                          tone={slots.drainingReduced ? 'attn' : slots.tone === 'live' ? 'live' : 'default'}
                          aria-label="Remote worker pool schedulable slot utilization"
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={colab.active_vms > 0 ? 'live' : 'secondary'}>
                        {colab.active_vms} active VM{colab.active_vms === 1 ? '' : 's'}
                      </Badge>
                      <Badge
                        variant={colab.draining_vms > 0 ? 'attn' : 'secondary'}
                        title={slots.drainingDetail || undefined}
                        data-testid="colab-draining-badge"
                      >
                        {slots.drainingText}
                      </Badge>
                      <Badge variant="secondary">{colab.stopped_vms} stopped</Badge>
                      {(colab.unreachable_vms ?? 0) > 0 && (
                        <Badge variant="risk">{colab.unreachable_vms} unreachable</Badge>
                      )}
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
            )}

            {/* 3. Cloudflare Platform (opt-in: shown only when configured/available) */}
            {showCloudflareCard && (
            <Card data-card="cloudflare" aria-labelledby="usage-cf-title">
              <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border py-2.5">
                <div className="flex items-center gap-2">
                  <Cloud size={13} className="text-muted-foreground" />
                  <CardTitle id="usage-cf-title">Cloudflare Platform</CardTitle>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {cfCacheAge && <Badge variant="outline">cached {cfCacheAge}</Badge>}
                  {cf?.stale && <Badge variant="attn">stale</Badge>}
                  <Badge variant={toneToBadgeVariant(cfTone)}>
                    {cf?.available
                      ? `${cf.pct_used.toFixed(1)}% quota`
                      : cf?.reason === 'credentials_not_configured'
                        ? 'Not configured'
                        : 'Unavailable'}
                  </Badge>
                </div>
              </CardHeader>

              <CardContent className="flex flex-col gap-3 pt-3">
                {!cf?.available ? (
                  <p className="text-xs text-muted-foreground">
                    {cf?.reason === 'credentials_not_configured'
                      ? 'Set CLOUDFLARE_API_TOKEN & CLOUDFLARE_ACCOUNT_ID (or [usage] config) to monitor Workers, Durable Objects, and Workflows usage.'
                      : cf?.error || `Cloudflare analytics unavailable (${cf?.reason || 'unknown'}).`}
                  </p>
                ) : (
                  <>
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="text-muted-foreground">Workers Monthly Requests</span>
                        <span className={cn('font-mono text-[11px] tabular-nums', toneTextClass(cfTone))}>
                          {formatCompactCount(cf.workers_requests)} / {formatCompactCount(cf.workers_quota)} (
                          {cf.pct_used.toFixed(1)}%)
                        </span>
                      </div>
                      <Progress
                        value={Math.max(2, Math.min(100, cf.pct_used))}
                        tone={toneToProgressTone(cfTone)}
                        aria-label="Cloudflare Workers monthly quota usage"
                      />
                    </div>

                    <div className="grid grid-cols-3 gap-2">
                      <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                        <span className="text-[11px] text-muted-foreground">Workers Errors</span>
                        <span
                          className={cn(
                            'font-mono text-xs font-semibold tabular-nums',
                            cf.workers_errors > 0 ? 'text-[var(--color-attn)]' : 'text-foreground',
                          )}
                        >
                          {cf.workers_errors.toLocaleString()}
                        </span>
                      </div>
                      <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                        <span className="text-[11px] text-muted-foreground">Durable Objects</span>
                        <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                          {formatCompactCount(cf.do_requests)}
                          {cf.do_quota ? ` / ${formatCompactCount(cf.do_quota)}` : ''}
                        </span>
                      </div>
                      <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                        <span className="text-[11px] text-muted-foreground">Workflows Runs</span>
                        <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                          {cf.workflows_runs.toLocaleString()}
                        </span>
                      </div>
                    </div>

                    {cf.period_start && (
                      <div
                        className="font-mono text-[11px] text-muted-foreground"
                        title={formatPTTooltip(cf.period_start) || undefined}
                      >
                        Month-to-date since {formatPT(cf.period_start) || cf.period_start.slice(0, 10)}
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
            )}

            {/* 4. Sailbox (opt-in: shown only when configured/available) */}
            {showSailboxCard && (
            <Card data-card="sailbox" aria-labelledby="usage-sailbox-title">
              <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border py-2.5">
                <div className="flex items-center gap-2">
                  <Box size={13} className="text-muted-foreground" />
                  <CardTitle id="usage-sailbox-title">Sailbox</CardTitle>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {sbCacheAge && <Badge variant="outline">cached {sbCacheAge}</Badge>}
                  {sb?.stale && <Badge variant="attn">stale</Badge>}
                  <Badge variant={toneToBadgeVariant(sbTone)}>
                    {sb?.available
                      ? `${sb.active_count} active`
                      : sb?.reason === 'key_not_configured'
                        ? 'Not configured'
                        : 'Unavailable'}
                  </Badge>
                </div>
              </CardHeader>

              <CardContent className="flex flex-col gap-3 pt-3">
                {!sb?.available ? (
                  <div className="flex flex-col gap-2.5">
                    <p className="text-xs text-muted-foreground">
                      {sb?.reason === 'key_not_configured'
                        ? 'Set AMARYL_SAILBOX_API_KEY (or [usage].sailbox_api_key_file) to query live Sailbox sandboxes.'
                        : sb?.error || `Sailbox API unavailable (${sb?.reason || 'unknown'}).`}
                    </p>
                    {sb?.telemetry_available && (
                      <div className="grid grid-cols-3 gap-2">
                        <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                          <span className="text-[11px] text-muted-foreground">24h Runs</span>
                          <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                            {sb.runs_24h ?? '—'}
                          </span>
                        </div>
                        <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                          <span className="text-[11px] text-muted-foreground">Total Runs</span>
                          <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                            {sb.total_runs ?? '—'}
                          </span>
                        </div>
                        <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                          <span className="text-[11px] text-muted-foreground">Cost</span>
                          <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                            {typeof sb.cost_usd === 'number' ? `$${sb.cost_usd.toFixed(2)}` : '—'}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="text-muted-foreground">Active Sandboxes</span>
                        <span className={cn('font-mono text-[11px] tabular-nums', toneTextClass(sbTone))}>
                          {sb.active_count} active · {sb.total_count} total
                          {sb.max_sandboxes > 0 ? ` (cap ${sb.max_sandboxes})` : ''}
                        </span>
                      </div>
                      <Progress
                        value={sbPct}
                        tone={toneToProgressTone(sbTone)}
                        aria-label="Active Sailbox sandboxes"
                      />
                    </div>

                    {sb.telemetry_available ? (
                      <div className="grid grid-cols-3 gap-2">
                        <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                          <span className="text-[11px] text-muted-foreground">24h Runs</span>
                          <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                            {sb.runs_24h ?? '—'}
                          </span>
                        </div>
                        <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                          <span className="text-[11px] text-muted-foreground">Total Runs</span>
                          <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                            {sb.total_runs ?? '—'}
                          </span>
                        </div>
                        <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                          <span className="text-[11px] text-muted-foreground">Spend / Credits</span>
                          <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                            {typeof sb.cost_usd === 'number' ? `$${sb.cost_usd.toFixed(2)}` : '—'}
                            {typeof sb.credits_left === 'number' ? ` · $${sb.credits_left.toFixed(2)} left` : ''}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="text-xs text-muted-foreground">
                        No local Sailbox run/cost telemetry file configured.
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
            )}

            {/* 5. Capacity & Concurrency (24h): pool saturation, per-provider in-flight/429s, lockouts, burn pace */}
            <Card data-card="capacity" aria-labelledby="usage-capacity-title" data-testid="capacity-card">
              <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border py-2.5">
                <div className="flex items-center gap-2">
                  <Activity size={13} className="text-muted-foreground" />
                  <CardTitle id="usage-capacity-title">Capacity &amp; Concurrency (24h)</CardTitle>
                </div>
                <Badge variant={toneToBadgeVariant(capacity.tone)}>{capacity.hint}</Badge>
              </CardHeader>

              <CardContent className="flex flex-col gap-3 pt-3">
                <div className="grid grid-cols-3 gap-2">
                  <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                    <span className="text-[11px] text-muted-foreground">Pool &gt;=80% full</span>
                    <span className={cn('font-mono text-xs font-semibold tabular-nums', toneTextClass(capacity.pool.tone))}>
                      {capacity.pool.pctHigh === null ? '—' : `${capacity.pool.pctHigh.toFixed(capacity.pool.pctHigh >= 20 ? 0 : 1)}%`}
                    </span>
                  </div>
                  <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                    <span className="text-[11px] text-muted-foreground">Saturated / full</span>
                    <span className={cn('font-mono text-xs font-semibold tabular-nums', toneTextClass(capacity.pool.saturated > 0 ? 'attn' : 'live'))}>
                      {capacity.pool.saturated} / {capacity.pool.poolFull}
                    </span>
                  </div>
                  <div className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-2">
                    <span className="text-[11px] text-muted-foreground">Alloc refused</span>
                    <span className={cn('font-mono text-xs font-semibold tabular-nums', toneTextClass(capacity.pool.allocRefused > 0 ? 'risk' : 'live'))}>
                      {capacity.pool.allocRefused}
                    </span>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">Provider in-flight &amp; limits</span>
                    <Badge variant={toneToBadgeVariant(capacity.pace.tone)}>{capacity.pace.text}</Badge>
                  </div>
                  {capacity.providers.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No routing telemetry in the last 24h.</p>
                  ) : (
                    <div className="flex flex-col gap-1" data-testid="capacity-providers">
                      {capacity.providers.map((p) => (
                        <div
                          key={p.provider}
                          data-testid="capacity-provider"
                          className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-1.5"
                        >
                          <span className="min-w-0 break-words text-xs font-medium text-foreground">{p.provider}</span>
                          <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
                            <span className="text-muted-foreground">peak {p.peakInflight}</span>
                            <span className={toneTextClass(p.rateLimited > 0 ? 'attn' : undefined)}>{p.rateLimited}x429</span>
                            {p.upstreamErrors > 0 && <span className="text-destructive">{p.upstreamErrors} err</span>}
                            {p.pace !== null && <span className={toneTextClass(capacityPaceTone(p.pace))}>{p.pace.toFixed(2)}x</span>}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">Active lockouts</span>
                  {capacity.lockouts.length === 0 ? (
                    <p className="text-xs text-muted-foreground">None active.</p>
                  ) : (
                    <div className="flex flex-col gap-1" data-testid="capacity-lockouts">
                      {capacity.lockouts.map((l) => {
                        const reset = formatResetCountdown(l.until)
                        const label = resolveProviderLabel(l.provider, quotaProviders)
                        return (
                          <div
                            key={`${l.provider}:${l.model}:${l.why}`}
                            data-testid="capacity-lockout"
                            className="flex flex-wrap items-start justify-between gap-x-2 gap-y-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-1.5"
                          >
                            <span className="min-w-0 break-words text-xs text-foreground">
                              <span className="font-medium">{label}</span>
                              {l.model && <span className="text-muted-foreground"> · {l.model}</span>}
                              <span className="text-muted-foreground"> — {l.why}</span>
                            </span>
                            <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                              {reset ? `resets ${reset}` : l.status}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>

            {/* 6. Routing Pools & Overflow Chains: one row per providers.json group,
                ordered hop pills with the active hop, skipped reasons and overflow standby. */}
            {routingPools.show && (
              <Card
                className="lg:col-span-2 min-wide:col-span-3! min-ultra:col-span-4!"
                data-card="routing-pools"
                aria-labelledby="usage-routing-title"
                data-testid="routing-pools-card"
              >
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Route size={13} className="text-muted-foreground" />
                    <CardTitle id="usage-routing-title">Routing Pools &amp; Overflow Chains</CardTitle>
                    <Badge variant="outline">
                      {routingPools.rows.length} {routingPools.rows.length === 1 ? 'pool' : 'pools'}
                    </Badge>
                  </div>
                  <Badge variant={toneToBadgeVariant(routingServingCount > 0 ? 'live' : 'attn')}>
                    {routingServingCount > 0 ? `${routingServingCount} serving` : 'no active pools'}
                  </Badge>
                </CardHeader>

                <CardContent className="flex flex-col gap-2.5 pt-3">
                  {routingPools.rows.map((row) => (
                    <div
                      key={row.id}
                      data-routing-group={row.id}
                      className="flex min-w-0 max-w-full flex-col gap-1.5 rounded-md border border-border bg-muted/50 p-2.5"
                    >
                      <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2">
                        <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                          <span className="min-w-0 break-words text-xs font-semibold text-foreground">{row.name}</span>
                          <Badge
                            variant="outline"
                            className="max-w-full font-mono text-[10px] whitespace-normal break-words text-left"
                            data-testid="routing-mode-badge"
                            title={`Routing mode: ${row.modeLabel}`}
                          >
                            {row.modeLabel}
                          </Badge>
                        </span>
                        <Badge
                          variant={toneToBadgeVariant(row.tone)}
                          className="max-w-full font-mono text-[10px] whitespace-normal break-words text-left"
                          data-testid="routing-active-summary"
                          title={`Active hop: ${row.summaryLabel}`}
                        >
                          {row.summaryLabel}
                        </Badge>
                      </div>
                      {row.note && (
                        <div className="break-words text-[11px] text-muted-foreground">{row.note}</div>
                      )}
                      <div
                        className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5"
                        data-testid="routing-hops"
                      >
                        {row.hops.map(renderRoutingHopPill)}
                      </div>
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}

            {/* 7. LLM Quotas (5h / 7d) & Full Logins */}
            <Card className="lg:col-span-2 min-wide:col-span-3! min-ultra:col-span-4!" data-card="llm-logins" aria-labelledby="usage-llm-title">
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
                <div className="flex items-center gap-2">
                  <Gauge size={13} className="text-muted-foreground" />
                  <CardTitle id="usage-llm-title">LLM Quotas (5h / 7d) &amp; Logins</CardTitle>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={data?.gateway.gateway_alive ? 'live' : 'secondary'}>
                    {gwLabel}{' '}
                    {data?.gateway.gateway_alive
                      ? `online${data.gateway.version ? ` v${data.gateway.version}` : ''}`
                      : 'offline'}
                  </Badge>
                  <Badge variant={toneToBadgeVariant(loginsSummary.tone)}>
                    {loginsSummary.text}
                  </Badge>
                </div>
              </CardHeader>

              <CardContent className="grid grid-cols-1 gap-4 pt-3 lg:grid-cols-2 min-wide:grid-cols-3!" data-testid="fleet-quotas-grid">
                <div className="flex flex-col gap-2.5 min-wide:col-span-2">
                  <div className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Provider Quotas (% left)
                  </div>
                  {gwProviders.length === 0 && agyQuotaRows.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No LLM quota providers detected.</p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {gwProviders.map((p) =>
                        renderQuotaProviderRow(p, gwLabel, capacity.lockouts, traffic.byId.get(providerTrafficKey(p.id))),
                      )}
                      {agyQuotaRows.map((row) =>
                        row.kind === 'status' ? (
                          renderAgyAccountStatusRow(row)
                        ) : (
                          // Traffic and lockouts are recorded per provider id (gemini / 3p), i.e. for
                          // the traffic the gateway actually routed: the active account's. With a
                          // single account that is the only row, so it carries them as before; with
                          // several, only the active account's rows do and the others show quota alone.
                          renderQuotaProviderRow(
                            row.provider,
                            row.sourceTag,
                            row.active || !row.multiAccount ? capacity.lockouts : [],
                            row.active || !row.multiAccount ? traffic.byId.get(providerTrafficKey(row.provider.id)) : undefined,
                            row,
                          )
                        ),
                      )}
                    </div>
                  )}

                  {/* Pay-as-you-go keys and tail overflow buckets have no quota API, so they only
                      exist in the 24h traffic block: no percentage bars, traffic and health only. */}
                  {traffic.showPayg && (
                    <div className="flex flex-col gap-2 border-t border-border pt-2.5" data-testid="payg-traffic">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                          Pay-as-you-go &amp; Overflow
                        </span>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          last 24h{traffic.partial ? ' · newest rows only' : ''}
                        </span>
                      </div>
                      <div className="flex flex-col gap-2" data-testid="payg-traffic-list">
                        {traffic.payg.map(renderPaygProviderRow)}
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex flex-col gap-2.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    <KeyRound size={11} aria-hidden />
                    <span>Logins &amp; Session Health</span>
                  </div>
                  {loginsSummary.items.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No active provider logins detected.</p>
                  ) : (
                    <div className="flex flex-col gap-1.5" data-testid="logins-list">
                      {loginsSummary.items.map((item) => {
                        const chipTone: QuotaTone = item.healthy
                          ? 'live'
                          : item.status === 'expired' || item.status === 'offline' || item.status === 'locked_out'
                            ? 'risk'
                            : 'attn'
                        return (
                          <div
                            key={item.id}
                            data-testid="login-item"
                            className="flex flex-col gap-1 rounded-md border border-border bg-muted/50 px-2.5 py-2"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="flex items-center gap-1.5">
                                <span
                                  className={cn(
                                    'size-1.5 rounded-full',
                                    chipTone === 'live'
                                      ? 'bg-[var(--color-live)]'
                                      : chipTone === 'risk'
                                        ? 'bg-destructive'
                                        : 'bg-[var(--color-attn)]',
                                  )}
                                />
                                <span className="text-xs font-medium text-foreground">{item.label}</span>
                              </span>
                              <Badge variant={toneToBadgeVariant(chipTone)}>{item.status}</Badge>
                            </div>
                            <div className="break-words text-xs text-muted-foreground">
                              <span className="font-mono text-[11px]">{item.account}</span>
                              {item.detail ? ` — ${item.detail}` : ''}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {/* Antigravity Accounts: switching is a quota/pool operation, so it sits in this
                      column beside Provider Quotas, under the logins. It is not a grid cell of its
                      own, so the quotas card keeps its two columns; the switcher renders nothing
                      for single-account setups. */}
                  {onSwitchAgyAccount && shouldShowAgyAccountSwitcher(configuredAgyAccounts) && (
                    <div className="mt-1 flex min-w-0 flex-col gap-2.5 border-t border-border pt-2.5" data-testid="agy-accounts-section">
                      <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                        <Users size={11} aria-hidden />
                        <span>Antigravity Accounts</span>
                      </div>
                      <AgyAccountSwitcher
                        accounts={configuredAgyAccounts}
                        switchingAccountId={switchingAgyAccount}
                        error={agySwitchError}
                        onSwitch={onSwitchAgyAccount}
                      />
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </TooltipProvider>
  )
}
