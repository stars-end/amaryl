import type {
  AgyAccountQuota,
  AgyAccountsResponse,
  ComputeCloudflareUsage,
  ComputeColabQuota,
  ComputeHostResources,
  ComputeSailboxUsage,
  LoginStatusItem,
  LoginsSummary,
  UsageResponse,
} from '../types.ts'

export type QuotaTone = 'live' | 'attn' | 'risk' | 'muted'

export interface MicroBarModel {
  id: 'host' | 'colab' | 'cloudflare' | 'sailbox'
  label: string
  valueText: string
  pct: number
  tone: QuotaTone
  title: string
}

export interface LoginsSummaryModel {
  text: string
  tone: QuotaTone
  hasDegraded: boolean
  autoExpand: boolean
  items: LoginStatusItem[]
}

export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0'
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) {
    const val = n / 1_000_000
    return `${val >= 10 ? val.toFixed(0) : val.toFixed(1)}M`
  }
  if (n >= 1_000) {
    const val = n / 1_000
    return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)}K`
  }
  return String(Math.round(n))
}

export function formatCacheAge(iso?: string, nowMs = Date.now()): string {
  if (!iso) return ''
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return ''
  const sec = Math.max(0, Math.floor((nowMs - parsed) / 1000))
  if (sec < 45) return 'just now'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 48) return `${hr}h ago`
  return `${Math.floor(hr / 24)}d ago`
}

export function formatResetCountdown(iso?: string, nowMs = Date.now()): string {
  if (!iso) return ''
  const ms = Date.parse(iso) - nowMs
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const mins = Math.round(ms / 60_000)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  if (hrs < 48) return `${hrs}h${mins % 60 ? ` ${mins % 60}m` : ''}`
  return `${Math.round(hrs / 24)}d`
}

export function hostResourceTone(usedPct: number, available = true): QuotaTone {
  if (!available) return 'muted'
  if (usedPct >= 85) return 'risk'
  if (usedPct >= 70) return 'attn'
  return 'live'
}

export function colabTone(
  cuBalance: number | null | undefined,
  cuFloor: number | null | undefined,
  available = true,
): QuotaTone {
  if (!available || typeof cuBalance !== 'number' || !Number.isFinite(cuBalance)) return 'muted'
  const floor = typeof cuFloor === 'number' && Number.isFinite(cuFloor) && cuFloor > 0 ? cuFloor : 150
  if (cuBalance <= floor) return 'risk'
  if (cuBalance <= floor * 2) return 'attn'
  return 'live'
}

export function colabBarPct(cuBalance: number | null | undefined, cuFloor: number | null | undefined): number {
  if (typeof cuBalance !== 'number' || !Number.isFinite(cuBalance) || cuBalance <= 0) return 0
  const floor = typeof cuFloor === 'number' && Number.isFinite(cuFloor) && cuFloor > 0 ? cuFloor : 150
  const scale = Math.max(floor * 6, 1000)
  return Math.max(6, Math.min(100, Math.round((cuBalance / scale) * 100)))
}

export function cloudflareTone(pctUsed: number, available = true, stale = false): QuotaTone {
  if (!available) return 'muted'
  if (pctUsed >= 90) return 'risk'
  if (pctUsed >= 70 || stale) return 'attn'
  return 'live'
}

export function sailboxTone(
  activeCount: number,
  maxSandboxes: number,
  available = true,
  stale = false,
  hasError = false,
): QuotaTone {
  if (!available) return 'muted'
  if (hasError || (maxSandboxes > 0 && activeCount >= maxSandboxes)) return 'risk'
  if (stale || (maxSandboxes > 0 && activeCount / maxSandboxes >= 0.8)) return 'attn'
  return 'live'
}

export function llmQuotaTone(leftPct: number): QuotaTone {
  if (leftPct <= 10) return 'risk'
  if (leftPct <= 25) return 'attn'
  return 'live'
}

function buildHostBar(host?: ComputeHostResources | null): MicroBarModel {
  const shortLabel = host?.label?.trim()
  const label = shortLabel && shortLabel.toLowerCase() !== 'host' ? `${shortLabel} RAM` : 'Host RAM'
  const mem = host?.memory
  if (!mem?.available) {
    return {
      id: 'host',
      label,
      valueText: 'Unavailable',
      pct: 0,
      tone: 'muted',
      title: `${label}: memory telemetry unavailable`,
    }
  }
  const tone = hostResourceTone(mem.used_pct, true)
  const usedPct = Math.max(0, Math.min(100, mem.used_pct))
  return {
    id: 'host',
    label,
    valueText: `${usedPct}% · ${mem.free_gb.toFixed(1)}G free`,
    pct: Math.max(4, usedPct),
    tone,
    title: `${label}: ${usedPct}% used (${mem.free_gb.toFixed(1)} / ${mem.total_gb.toFixed(1)} GB free)`,
  }
}

function buildColabBar(colab?: ComputeColabQuota | null): MicroBarModel {
  if (!colab?.available) {
    return {
      id: 'colab',
      label: 'Colab CU',
      valueText: 'Not set',
      pct: 0,
      tone: 'muted',
      title: 'Colab CU & worker pool not configured',
    }
  }
  if (typeof colab.cu_balance !== 'number' || !Number.isFinite(colab.cu_balance)) {
    const workers = `${colab.remote_active_workers}/${colab.remote_capacity || colab.max_capacity || 0} slots`
    return {
      id: 'colab',
      label: 'Colab CU',
      valueText: workers,
      pct: colab.remote_capacity > 0 ? Math.min(100, Math.round((colab.remote_active_workers / colab.remote_capacity) * 100)) : 0,
      tone: 'muted',
      title: `Colab CU balance unavailable (${workers})`,
    }
  }
  const tone = colabTone(colab.cu_balance, colab.cu_floor, true)
  const pct = colabBarPct(colab.cu_balance, colab.cu_floor)
  const burn = typeof colab.burn_24h === 'number' && colab.burn_24h > 0 ? ` · -${colab.burn_24h.toFixed(0)}/d` : ''
  const floorText = colab.cu_floor != null ? `floor ${Math.round(colab.cu_floor)}` : 'no floor'
  return {
    id: 'colab',
    label: 'Colab CU',
    valueText: `${Math.round(colab.cu_balance)} CU${burn}`,
    pct,
    tone,
    title: `Colab: ${colab.cu_balance.toFixed(1)} CU (${floorText}) · ${colab.active_vms} active VM(s) · ${colab.remote_active_workers}/${colab.remote_capacity || colab.max_capacity} slots`,
  }
}

function buildCloudflareBar(cf?: ComputeCloudflareUsage | null): MicroBarModel {
  if (!cf?.available) {
    const reason =
      cf?.reason === 'credentials_not_configured'
        ? 'Not set'
        : cf?.reason === 'disabled'
          ? 'Disabled'
          : 'Unavailable'
    return {
      id: 'cloudflare',
      label: 'CF Workers',
      valueText: reason,
      pct: 0,
      tone: 'muted',
      title: cf?.error || 'Cloudflare Workers usage unavailable (set CLOUDFLARE_API_TOKEN & CLOUDFLARE_ACCOUNT_ID)',
    }
  }
  const pct = Math.max(0, cf.pct_used)
  const tone = cloudflareTone(pct, true, Boolean(cf.stale))
  const pctLabel = pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`
  return {
    id: 'cloudflare',
    label: 'CF Workers',
    valueText: `${formatCompactCount(cf.workers_requests)} (${pctLabel})`,
    pct: Math.max(4, Math.min(100, Math.round(pct))),
    tone,
    title: `Cloudflare month-to-date: ${cf.workers_requests.toLocaleString()} / ${cf.workers_quota.toLocaleString()} Workers reqs · ${cf.workers_errors} errs · ${cf.do_requests.toLocaleString()} DO reqs`,
  }
}

function buildSailboxBar(sb?: ComputeSailboxUsage | null): MicroBarModel {
  if (!sb?.available) {
    const reason =
      sb?.reason === 'key_not_configured'
        ? 'No key'
        : sb?.reason === 'disabled'
          ? 'Disabled'
          : 'Unavailable'
    return {
      id: 'sailbox',
      label: 'Sailbox',
      valueText: reason,
      pct: 0,
      tone: 'muted',
      title: sb?.error || 'Sailbox unavailable (set SAILBOX_API_KEY)',
    }
  }
  const maxSb = sb.max_sandboxes || 10
  const tone = sailboxTone(sb.active_count, maxSb, true, Boolean(sb.stale), Boolean(sb.error))
  const fillPct = maxSb > 0 ? Math.min(100, Math.round((sb.active_count / maxSb) * 100)) : 25
  const suffix =
    typeof sb.runs_24h === 'number'
      ? ` · ${sb.runs_24h} runs`
      : typeof sb.cost_usd === 'number'
        ? ` · $${sb.cost_usd.toFixed(2)}`
        : ''
  return {
    id: 'sailbox',
    label: 'Sailbox',
    valueText: `${sb.active_count} active${suffix}`,
    pct: sb.active_count > 0 ? Math.max(10, fillPct) : 6,
    tone,
    title: `Sailbox: ${sb.active_count} active / ${sb.total_count} total sandboxes`,
  }
}

export function buildPopoverMicroBars(usage: UsageResponse | null | undefined): MicroBarModel[] {
  const compute = usage?.compute
  return [
    buildHostBar(compute?.host),
    buildColabBar(compute?.colab),
    buildCloudflareBar(compute?.cloudflare),
    buildSailboxBar(compute?.sailbox),
  ]
}

export function summarizeLogins(logins?: LoginsSummary | null): LoginsSummaryModel {
  if (!logins || logins.total_count === 0) {
    return {
      text: 'Logins · none detected',
      tone: 'muted',
      hasDegraded: false,
      autoExpand: false,
      items: [],
    }
  }
  const degradedCount = logins.degraded.length
  if (degradedCount === 0) {
    return {
      text: `Logins · ${logins.healthy_count}/${logins.total_count} healthy`,
      tone: 'live',
      hasDegraded: false,
      autoExpand: false,
      items: logins.items,
    }
  }
  return {
    text: `Logins · ${logins.healthy_count}/${logins.total_count} (${degradedCount} degraded)`,
    tone: logins.healthy_count === 0 ? 'risk' : 'attn',
    hasDegraded: true,
    autoExpand: true,
    items: logins.items,
  }
}

export function resolveAgyAccounts(
  usage?: UsageResponse | null,
  accountsResp?: AgyAccountsResponse | null,
): { activeAccount: string; accounts: AgyAccountQuota[] } {
  if (accountsResp && Array.isArray(accountsResp.accounts) && accountsResp.accounts.length > 0) {
    return {
      activeAccount: accountsResp.active_account || accountsResp.accounts.find((a) => a.active)?.id || '',
      accounts: accountsResp.accounts,
    }
  }
  const usageAccounts = usage?.agy?.accounts
  if (Array.isArray(usageAccounts) && usageAccounts.length > 0) {
    return {
      activeAccount: usage?.agy?.active_account || usageAccounts.find((a) => a.active)?.id || '',
      accounts: usageAccounts,
    }
  }
  return { activeAccount: '', accounts: [] }
}

export function shouldShowAgyAccountSwitcher(accounts?: AgyAccountQuota[] | null): boolean {
  return Array.isArray(accounts) && accounts.length > 1
}

export interface AgyAccountSummaryView {
  badgeText: string
  tone: QuotaTone
  detailText: string
}

export function formatAgyAccountSummary(account: AgyAccountQuota): AgyAccountSummaryView {
  if (!account.signed_in) {
    return {
      badgeText: 'Sign in',
      tone: 'attn',
      detailText: account.error || `Run: amaryl acp account login ${account.id}`,
    }
  }
  const parts: string[] = []
  const pctValues: number[] = []
  if (typeof account.gemini_weekly_pct === 'number') {
    parts.push(`7d ${account.gemini_weekly_pct}%`)
    pctValues.push(account.gemini_weekly_pct)
  }
  if (typeof account.gemini_5h_pct === 'number') {
    parts.push(`5h ${account.gemini_5h_pct}%`)
    pctValues.push(account.gemini_5h_pct)
  }
  if (parts.length === 0 && typeof account.claude_weekly_pct === 'number') {
    parts.push(`3P ${account.claude_weekly_pct}%`)
    pctValues.push(account.claude_weekly_pct)
  }
  if (parts.length === 0 && typeof account.claude_5h_pct === 'number') {
    parts.push(`3P ${account.claude_5h_pct}%`)
    pctValues.push(account.claude_5h_pct)
  }
  const minPct = pctValues.length > 0 ? Math.min(...pctValues) : 100
  const tone: QuotaTone = account.stale ? 'attn' : llmQuotaTone(minPct)
  const detailParts: string[] = []
  if (typeof account.gemini_5h_pct === 'number') detailParts.push(`Gemini 5h: ${account.gemini_5h_pct}% left`)
  if (typeof account.gemini_weekly_pct === 'number') detailParts.push(`Gemini 7d: ${account.gemini_weekly_pct}% left`)
  if (typeof account.claude_5h_pct === 'number') detailParts.push(`Claude/GPT 5h: ${account.claude_5h_pct}% left`)
  if (typeof account.claude_weekly_pct === 'number') detailParts.push(`Claude/GPT 7d: ${account.claude_weekly_pct}% left`)
  return {
    badgeText: parts.join(' · ') || 'Ready',
    tone,
    detailText: detailParts.join(' · ') || 'Signed in',
  }
}
