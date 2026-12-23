import type {
  AgyAccountQuota,
  AgyAccountsResponse,
  ComputeCloudflareUsage,
  ComputeColabQuota,
  ComputeHostResources,
  ComputeSailboxUsage,
  LoginStatusItem,
  LoginsSummary,
  ProviderTrafficItem,
  ProviderTrafficStatus,
  RoutingGroup,
  RoutingHop,
  UsageLimitNotice,
  UsageProvider,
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

const INACTIVE_LOCKOUT_STATUSES = new Set(['inactive', 'resolved', 'cleared', 'expired', 'ok', 'none', 'closed'])

/**
 * Active, PII-safe quota lockouts from a `limit_notices` / `capacity.lockouts`
 * list. Expired `until` values and inactive statuses are dropped; entries that
 * leak an email address are never rendered.
 */
export function activeLimitNotices(
  notices: UsageLimitNotice[] | null | undefined,
  nowMs = Date.now(),
): UsageLimitNotice[] {
  const out: UsageLimitNotice[] = []
  const seen = new Set<string>()
  for (const notice of notices ?? []) {
    if (!notice || typeof notice !== 'object') continue
    const provider = typeof notice.provider === 'string' ? notice.provider.trim() : ''
    const model = typeof notice.model === 'string' ? notice.model.trim() : ''
    const why = typeof notice.why === 'string' ? notice.why.trim() : ''
    const status = typeof notice.status === 'string' ? notice.status.trim() : ''
    const until = typeof notice.until === 'string' ? notice.until.trim() : ''
    if (!provider && !model) continue
    if ([provider, model, why].some((v) => v.includes('@'))) continue
    if (status.toLowerCase() && INACTIVE_LOCKOUT_STATUSES.has(status.toLowerCase())) continue
    if (until) {
      const ts = Date.parse(until)
      if (Number.isFinite(ts) && ts <= nowMs) continue
    }
    const key = `${provider}|${model}|${why}|${status}|${until}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ provider, model, why, status, until })
  }
  return out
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

export interface ColabSlotsModel {
  /** Schedulable slot count (ACTIVE VMs only), e.g. `7/8 schedulable` or `5/8 active`. */
  schedulableText: string
  /** ` · max 16` only when the pool maximum exceeds the schedulable capacity. */
  maxNote: string
  /** Draining badge text: `0 draining` in the plain view, otherwise VM/worker counts. */
  drainingText: string
  /** Tooltip detail for a draining pool, including capacity held by draining VMs. */
  drainingDetail: string
  /** True when draining VMs reduce schedulable capacity below `max_capacity`. */
  drainingReduced: boolean
  tone: QuotaTone
  pct: number
}

export function colabSlotsModel(colab?: ComputeColabQuota | null): ColabSlotsModel {
  if (!colab?.available) {
    return {
      schedulableText: '',
      maxNote: '',
      drainingText: '',
      drainingDetail: '',
      drainingReduced: false,
      tone: 'muted',
      pct: 0,
    }
  }
  const numberOrZero = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0
  const active = numberOrZero(colab.remote_active_workers)
  const maxCapacity = numberOrZero(colab.max_capacity)
  const capacity =
    typeof colab.remote_capacity === 'number' && Number.isFinite(colab.remote_capacity)
      ? Math.max(0, colab.remote_capacity)
      : maxCapacity
  const drainingVms = numberOrZero(colab.draining_vms)
  const drainingWorkers = numberOrZero(colab.draining_active_workers)
  const drainingCapacity = numberOrZero(colab.draining_capacity)
  const draining = drainingVms > 0
  const slotCap = draining || capacity > 0 ? capacity : maxCapacity
  const pct = slotCap > 0 ? Math.min(100, Math.round((active / slotCap) * 100)) : 0
  const drainingReduced = draining && (maxCapacity <= 0 || capacity < maxCapacity)
  const vmWord = drainingVms === 1 ? 'VM' : 'VMs'
  const workerWord = drainingWorkers === 1 ? 'worker' : 'workers'
  const slotWord = drainingCapacity === 1 ? 'slot' : 'slots'
  return {
    schedulableText: draining ? `${active}/${slotCap} schedulable` : `${active}/${slotCap} active`,
    maxNote: maxCapacity > slotCap ? ` · max ${maxCapacity}` : '',
    drainingText: draining ? `${drainingVms} ${vmWord} draining · ${drainingWorkers} ${workerWord}` : '0 draining',
    drainingDetail: draining
      ? `${drainingVms} ${vmWord} draining (${drainingCapacity} ${slotWord}, ${drainingWorkers} running ${workerWord})`
      : '',
    drainingReduced,
    tone: drainingReduced ? 'attn' : active > 0 ? 'live' : 'muted',
    pct,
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
      title: sb?.error || 'Sailbox unavailable (set AMARYL_SAILBOX_API_KEY)',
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

const LOGIN_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

function sanitizeLoginDetail(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text || !text.includes('@')) return text
  const redacted = text.replace(LOGIN_EMAIL_RE, '[redacted]').replace(/@/g, '').replace(/\s{2,}/g, ' ').trim()
  return redacted === '[redacted]' ? '' : redacted
}

function sanitizeLoginLabel(rawLabel: unknown, rawId: unknown): string {
  const text = typeof rawLabel === 'string' ? rawLabel.trim() : ''
  if (text && !text.includes('@')) return text
  const id = typeof rawId === 'string' ? rawId.trim() : ''
  if (id && !id.includes('@')) return id.replace(/^gw:/, '') || id
  return 'Login'
}

function sanitizeLoginItem(item: LoginStatusItem): LoginStatusItem {
  const rawAccount = typeof item.account === 'string' ? item.account.trim() : ''
  const rawDetail = typeof item.detail === 'string' ? item.detail.trim() : ''
  const fallbackAccount = typeof item.id === 'string' && item.id.startsWith('gw:') ? 'active' : 'signed in'
  return {
    ...item,
    label: sanitizeLoginLabel(item.label, item.id),
    account: rawAccount.includes('@') ? fallbackAccount : rawAccount,
    detail: sanitizeLoginDetail(rawDetail),
  }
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
  const items = (Array.isArray(logins.items) ? logins.items : []).map(sanitizeLoginItem)
  const degradedCount = logins.degraded.length
  if (degradedCount === 0) {
    return {
      text: `Logins · ${logins.healthy_count}/${logins.total_count} healthy`,
      tone: 'live',
      hasDegraded: false,
      autoExpand: false,
      items,
    }
  }
  return {
    text: `Logins · ${logins.healthy_count}/${logins.total_count} (${degradedCount} degraded)`,
    tone: logins.healthy_count === 0 ? 'risk' : 'attn',
    hasDegraded: true,
    autoExpand: true,
    items,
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

// ---- Antigravity quotas per provider/account combo --------------------------------------

/**
 * One quota-backed row: a single provider group (Gemini, Claude & GPT, ...) of a single
 * configured account. `key` is the composite `agy:<accountId>:<groupId>`, so the same group
 * id on two accounts never collides as a React key or a DOM marker.
 */
export interface AgyQuotaRowModel {
  kind: 'quota'
  key: string
  accountId: string
  /** Safe account label only; an address is never rendered. */
  label: string
  /** `agy · <label>` with 2+ accounts, plain `agy` for a single-account setup. */
  sourceTag: string
  active: boolean
  /** True when 2+ accounts are configured, i.e. the account tag and active pill are shown. */
  multiAccount: boolean
  /** The account's last poll failed and these are its previous good numbers. */
  stale: boolean
  provider: UsageProvider
}

/**
 * A configured account with no quota to show: signed out, or its quota poll errored. It
 * stays visible as one calm line instead of silently disappearing from the list.
 */
export interface AgyAccountStatusRowModel {
  kind: 'status'
  key: string
  accountId: string
  label: string
  sourceTag: string
  active: boolean
  multiAccount: boolean
  /** `Signed out` or `No quota data`. */
  statusLabel: string
  /** The account's error, when it carried one. */
  detail: string
  tone: QuotaTone
}

export type AgyQuotaRow = AgyQuotaRowModel | AgyAccountStatusRowModel

/** Account text that is shown to a user. An address is never rendered; an id is safe by construction. */
export function safeAgyAccountLabel(label: unknown, accountId: unknown): string {
  const id = typeof accountId === 'string' ? accountId.trim() : ''
  const text = typeof label === 'string' ? label.trim() : ''
  if (!text || text.includes('@')) return id
  return text
}

/**
 * Expands the configured Antigravity accounts into Provider Quotas rows: the active
 * account first, then the remaining accounts in configured order, each contributing one
 * row per provider group (Gemini and Claude & GPT with their 5h / 7d windows).
 *
 * An account with no groups (signed out, or its quota poll errored) yields one `status`
 * row instead of being dropped.
 *
 * With fewer than two configured accounts this is the previous shape: the top-level
 * `usage.agy.groups` under the plain `agy` tag, with no account tag or active pill.
 */
export function buildAgyQuotaRows(
  usage?: UsageResponse | null,
  accountsResp?: AgyAccountsResponse | null,
): AgyQuotaRow[] {
  const { accounts } = resolveAgyAccounts(usage, accountsResp)
  const multiAccount = accounts.length > 1
  if (!multiAccount) {
    const topGroups = Array.isArray(usage?.agy?.groups) ? usage!.agy!.groups : []
    return topGroups
      .filter((g): g is UsageProvider => Boolean(g) && typeof g.id === 'string' && g.id.trim() !== '')
      .map((provider) => ({
        kind: 'quota' as const,
        key: `agy:${provider.id}`,
        accountId: '',
        label: '',
        sourceTag: 'agy',
        active: false,
        multiAccount: false,
        // The top-level flag is the active row's, and with one account that is this one.
        stale: Boolean(usage?.agy?.stale),
        provider,
      }))
  }

  const seen = new Set<string>()
  const rows: AgyQuotaRow[] = []
  const emit = (account: AgyAccountQuota, isActive: boolean) => {
    const accountId = typeof account.id === 'string' ? account.id.trim() : ''
    if (!accountId || seen.has(accountId)) return
    seen.add(accountId)
    const label = safeAgyAccountLabel(account.label, accountId)
    const sourceTag = `agy · ${label}`
    const groups = Array.isArray(account.groups) ? account.groups : []
    const quotaGroups = groups.filter((g): g is UsageProvider => Boolean(g) && typeof g.id === 'string' && g.id.trim() !== '')
    if (quotaGroups.length > 0) {
      for (const provider of quotaGroups) {
        rows.push({
          kind: 'quota',
          key: `agy:${accountId}:${provider.id}`,
          accountId,
          label,
          sourceTag,
          active: isActive,
          multiAccount,
          stale: Boolean(account.stale),
          provider,
        })
      }
      return
    }
    rows.push({
      kind: 'status',
      key: `agy:${accountId}:status`,
      accountId,
      label,
      sourceTag,
      active: isActive,
      multiAccount,
      statusLabel: account.signed_in ? 'No quota data' : 'Signed out',
      // An error string comes from the backend's own sanitizer; an address is still never shown.
      detail: typeof account.error === 'string' && !account.error.includes('@') ? account.error.trim() : '',
      // Muted, never red: a dormant account is something to act on later, not an outage.
      tone: 'muted',
    })
  }

  for (const account of accounts) {
    if (account?.active) emit(account, true)
  }
  for (const account of accounts) {
    if (account && !account.active) emit(account, false)
  }
  return rows
}

// ---- Pay-as-you-go & overflow providers (24h traffic) --------------------------------

export interface ProviderTrafficChip {
  key: 'calls' | 'tokens' | 'rateLimited' | 'errors'
  text: string
  tone: QuotaTone
}

export interface ProviderTrafficRowModel {
  id: string
  label: string
  authLabel: string
  status: ProviderTrafficStatus
  statusLabel: string
  /** `resets in 1h 12m` / `last served 38m ago` / `no calls in 24h` */
  statusDetail: string
  tone: QuotaTone
  calls: number
  rateLimited: number
  errors: number
  tokens: number
  chips: ProviderTrafficChip[]
}

export interface ProviderTrafficModel {
  /** Providers without percentage quota bars, busiest first. */
  payg: ProviderTrafficRowModel[]
  /** 24h traffic keyed by provider id for every provider that has a quota card. */
  byId: Map<string, ProviderTrafficRowModel>
  /** Quota-backed provider ids, so they are never repeated in the pay-as-you-go list. */
  quotaIds: Set<string>
  showPayg: boolean
  partial: boolean
}

const PAYG_STATUS_LABEL: Record<string, string> = {
  healthy: 'active',
  locked_out: 'locked out',
  resting: 'resting',
  idle: 'idle',
}

const PAYG_STATUS_ORDER: Record<string, number> = { locked_out: 0, resting: 1, healthy: 2, idle: 3 }

function providerTokens(row: ProviderTrafficItem): number {
  const input = finiteOrNull(row.input_tokens) ?? 0
  const cacheRead = finiteOrNull(row.cache_read_tokens) ?? 0
  const output = finiteOrNull(row.output_tokens) ?? 0
  return input + cacheRead + output
}

export function providerAuthLabel(auth?: string | null): string {
  return auth === 'subscription' ? 'subscription' : 'api key'
}

/**
 * Display model for one provider's 24h traffic row. The lockout/rest countdown and
 * "last served" age are computed against `nowMs` so tests can pin them.
 */
export function providerTrafficRow(row: ProviderTrafficItem, nowMs = Date.now()): ProviderTrafficRowModel {
  const status = typeof row.status === 'string' && row.status ? row.status : 'idle'
  const calls = finiteOrNull(row.calls) ?? 0
  const rateLimited = finiteOrNull(row.rate_limited_429) ?? 0
  const errors = finiteOrNull(row.errors) ?? 0
  const tokens = providerTokens(row)
  let tone: QuotaTone
  if (status === 'locked_out') tone = 'risk'
  else if (status === 'resting') tone = 'attn'
  else if (status === 'healthy') tone = 'live'
  else tone = 'muted'
  let statusDetail = ''
  if (status === 'locked_out' || status === 'resting') {
    const countdown = formatResetCountdown(row.status_until, nowMs)
    if (countdown) statusDetail = status === 'locked_out' ? `resets in ${countdown}` : `lifts in ${countdown}`
  } else if (status === 'healthy') {
    const age = formatCacheAge(row.last_served_at, nowMs)
    statusDetail = age ? `last served ${age}` : 'served in the last 24h'
  } else {
    statusDetail = 'no calls in 24h'
  }
  const chips: ProviderTrafficChip[] = [
    { key: 'calls', text: `${formatCompactCount(calls)} calls`, tone: calls > 0 ? 'live' : 'muted' },
  ]
  if (tokens > 0) chips.push({ key: 'tokens', text: `${formatCompactCount(tokens)} tok`, tone: 'muted' })
  if (rateLimited > 0) chips.push({ key: 'rateLimited', text: `${formatCompactCount(rateLimited)}×429`, tone: 'attn' })
  if (errors > 0) chips.push({ key: 'errors', text: `${formatCompactCount(errors)} err`, tone: 'risk' })
  return {
    id: row.id,
    label: row.label?.trim() || row.id,
    authLabel: providerAuthLabel(row.auth),
    status,
    statusLabel: PAYG_STATUS_LABEL[status] ?? status,
    statusDetail,
    tone,
    calls,
    rateLimited,
    errors,
    tokens,
    chips,
  }
}

/** Key `byId` is indexed with. Exported so callers look chips up exactly the way they were stored. */
export function providerTrafficKey(raw: string): string {
  return raw.trim().toLowerCase()
}

/**
 * Joins the 24h `provider_traffic` block onto the quota lists. Providers that have
 * percentage quota bars (gateway or agy) only receive chips; everything else is a
 * pay-as-you-go / overflow row for its own section.
 */
export function buildProviderTrafficModel(
  usage: UsageResponse | null | undefined,
  nowMs = Date.now(),
): ProviderTrafficModel {
  const items = Array.isArray(usage?.provider_traffic?.items) ? usage!.provider_traffic!.items : []
  const quotaIds = new Set<string>()
  for (const p of usage?.gateway?.providers ?? []) {
    if (p && typeof p.id === 'string') quotaIds.add(providerTrafficKey(p.id))
  }
  for (const g of usage?.agy?.groups ?? []) {
    if (g && typeof g.id === 'string') quotaIds.add(providerTrafficKey(g.id))
  }
  const byId = new Map<string, ProviderTrafficRowModel>()
  const payg: ProviderTrafficRowModel[] = []
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) continue
    if (item.enabled === false) continue
    if (item.id.includes('@') || (item.label ?? '').includes('@')) continue // never render an address
    const hasQuota = quotaIds.has(providerTrafficKey(item.id))
    const row = providerTrafficRow(item, nowMs)
    byId.set(providerTrafficKey(item.id), row)
    if (!hasQuota) payg.push(row)
  }
  payg.sort((a, b) => {
    const order = (PAYG_STATUS_ORDER[a.status] ?? 9) - (PAYG_STATUS_ORDER[b.status] ?? 9)
    return order !== 0 ? order : b.calls - a.calls || a.label.localeCompare(b.label)
  })
  return {
    payg,
    byId,
    quotaIds,
    showPayg: payg.length > 0,
    partial: Boolean(usage?.provider_traffic?.partial),
  }
}

// ---- Routing pools & overflow chains ------------------------------------------------

export interface RoutingHopPillModel {
  key: string
  id: string
  label: string
  kind: string
  provider: string
  model: string
  status: string
  reason: string
  text: string
  tone: QuotaTone
  title: string
  depth: number
  children: RoutingHopPillModel[]
}

export interface RoutingPoolRowModel {
  id: string
  name: string
  routing: string
  affinity: string
  modeLabel: string
  note: string
  activeLabel: string
  summaryLabel: string
  tone: QuotaTone
  hops: RoutingHopPillModel[]
}

export interface RoutingPoolsModel {
  rows: RoutingPoolRowModel[]
  show: boolean
}

const ROUTING_REASON_LABEL: Record<string, string> = {
  locked_out: 'locked out',
  resting: 'resting',
  exhausted: 'exhausted',
  off: 'off',
  cycle: 'cycle',
  depth: 'depth limit',
}

const ROUTING_REASON_TONE: Record<string, QuotaTone> = {
  locked_out: 'attn',
  resting: 'attn',
  exhausted: 'muted',
  off: 'muted',
  cycle: 'muted',
  depth: 'muted',
}

function routingLeftSuffix(hop: RoutingHop): string {
  if (hop.unlimited) return ' · unlimited'
  if (typeof hop.left_pct === 'number' && Number.isFinite(hop.left_pct)) {
    return ` · ${Math.max(0, Math.round(hop.left_pct))}% left`
  }
  return ''
}

function routingReasonSuffix(hop: RoutingHop, reason: string, nowMs: number): string {
  if (reason === 'locked_out' || reason === 'resting') {
    const countdown = formatResetCountdown(hop.status_until, nowMs)
    if (!countdown) return ''
    return reason === 'resting' ? ` · lifts ${countdown}` : ` · resets ${countdown}`
  }
  if (reason === 'exhausted' && hop.left_pct === 0) return ' · 0% left'
  return ''
}

function cleanRoutingHop(raw: unknown): RoutingHop | null {
  if (!raw || typeof raw !== 'object') return null
  const hop = raw as Partial<RoutingHop>
  const id = typeof hop.id === 'string' ? hop.id.trim() : ''
  const label = typeof hop.label === 'string' ? hop.label.trim() : ''
  if (!id && !label) return null
  if (id.includes('@') || label.includes('@')) return null
  const children: RoutingHop[] = []
  if (Array.isArray(hop.children)) {
    for (const child of hop.children) {
      const clean = cleanRoutingHop(child)
      if (clean) children.push(clean)
    }
  }
  return {
    id: id || label,
    kind: typeof hop.kind === 'string' && hop.kind ? hop.kind : 'provider',
    label: label || id,
    provider: typeof hop.provider === 'string' ? hop.provider : '',
    model: typeof hop.model === 'string' ? hop.model : '',
    status: typeof hop.status === 'string' && hop.status ? hop.status : 'skipped',
    reason: typeof hop.reason === 'string' ? hop.reason.trim() : '',
    health: typeof hop.health === 'string' ? hop.health : '',
    status_until: typeof hop.status_until === 'string' ? hop.status_until : '',
    left_pct: typeof hop.left_pct === 'number' && Number.isFinite(hop.left_pct) ? hop.left_pct : null,
    unlimited: Boolean(hop.unlimited),
    calls_24h: finiteOrNull(hop.calls_24h) ?? 0,
    children,
  }
}

/** Pure pill model for one hop (and nested group children), with countdowns pinned to `nowMs`. */
export function routingHopPillModel(hop: RoutingHop, nowMs = Date.now(), depth = 0): RoutingHopPillModel {
  const status = hop.status || 'skipped'
  const reason = (hop.reason || '').trim()
  const label = hop.label || hop.id
  let text = ''
  let tone: QuotaTone = 'muted'
  if (status === 'serving') {
    tone = 'live'
    text = `serving${routingLeftSuffix(hop)}`
  } else if (status === 'overflow') {
    tone = 'muted'
    const detail = reason ? ROUTING_REASON_LABEL[reason] ?? reason : ''
    text = detail ? `overflow standby · ${detail}` : `overflow standby${routingLeftSuffix(hop)}`
  } else {
    const reasonKey = reason || 'exhausted'
    tone = ROUTING_REASON_TONE[reasonKey] ?? 'muted'
    text = `${ROUTING_REASON_LABEL[reasonKey] ?? reasonKey}${routingReasonSuffix(hop, reasonKey, nowMs)}`
  }
  const titleParts = [label]
  if (hop.kind === 'group') titleParts.push('nested group')
  if (hop.model) titleParts.push(hop.model)
  if (text) titleParts.push(text)
  if (hop.calls_24h && hop.calls_24h > 0) titleParts.push(`${formatCompactCount(hop.calls_24h)} calls / 24h`)
  if (hop.status_until) {
    const until = formatResetCountdown(hop.status_until, nowMs)
    if (until) titleParts.push(`${reason === 'resting' ? 'lifts' : 'resets'} in ${until}`)
  }
  const children = (hop.children ?? []).map((child) => routingHopPillModel(child, nowMs, depth + 1))
  return {
    key: `${depth}:${hop.id}`,
    id: hop.id,
    label,
    kind: hop.kind || 'provider',
    provider: hop.provider || '',
    model: hop.model || '',
    status,
    reason,
    text,
    tone,
    title: titleParts.join(' · '),
    depth,
    children,
  }
}

export function routingPoolRowModel(group: RoutingGroup, nowMs = Date.now()): RoutingPoolRowModel {
  const routing = (typeof group.routing === 'string' ? group.routing : '').trim().toLowerCase() || 'order'
  const affinity = (typeof group.affinity === 'string' ? group.affinity : '').trim().toLowerCase()
  const modeLabel = affinity ? `${routing} · ${affinity}` : routing
  const hops: RoutingHopPillModel[] = []
  for (const rawHop of Array.isArray(group.hops) ? group.hops : []) {
    const clean = cleanRoutingHop(rawHop)
    if (clean) hops.push(routingHopPillModel(clean, nowMs, 0))
  }
  const active = hops.find((hop) => hop.status === 'serving')
  const tone: QuotaTone = active ? 'live' : hops.length > 0 ? 'attn' : 'muted'
  return {
    id: group.id,
    name: typeof group.name === 'string' && group.name.trim() ? group.name.trim() : group.id,
    routing,
    affinity,
    modeLabel,
    note: typeof group.note === 'string' ? group.note.trim() : '',
    activeLabel: active ? active.label : '',
    summaryLabel: active ? `serving · ${active.label}` : 'no available hop',
    tone,
    hops,
  }
}

export function buildRoutingPoolsModel(
  usage: UsageResponse | null | undefined,
  nowMs = Date.now(),
): RoutingPoolsModel {
  const rawGroups = Array.isArray(usage?.routing_pools?.groups) ? usage!.routing_pools!.groups! : []
  const rows: RoutingPoolRowModel[] = []
  const seen = new Set<string>()
  for (const raw of rawGroups) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') continue
    const id = raw.id.trim()
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (!id || seen.has(id)) continue
    if (id.includes('@') || name.includes('@')) continue // never render an address
    const row = routingPoolRowModel({ ...raw, id, name }, nowMs)
    if (row.hops.length === 0) continue
    seen.add(id)
    rows.push(row)
  }
  return { rows, show: rows.length > 0 }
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

export type CapacityHint = 'Scale up' | 'Healthy' | 'Concurrency limited' | 'Quota pace high'

export interface CapacityPoolModel {
  pctHigh: number | null
  saturated: number
  poolFull: number
  allocRefused: number
  samples: number
  tone: QuotaTone
  text: string
}

export interface CapacityPaceModel {
  pace: number | null
  tone: QuotaTone
  text: string
}

export interface CapacityProviderRowModel {
  provider: string
  peakInflight: number
  rateLimited: number
  upstreamErrors: number
  pace: number | null
  tone: QuotaTone
}

export interface CapacityCardModel {
  hint: CapacityHint
  tone: QuotaTone
  pool: CapacityPoolModel
  providers: CapacityProviderRowModel[]
  lockoutCount: number
  lockouts: UsageLimitNotice[]
  pace: CapacityPaceModel
  hasData: boolean
}

const PACE_HIGH = 1.25
const PACE_WARN = 1.0
const POOL_HIGH_UTIL_RISK = 30
const POOL_HIGH_UTIL_WARN = 10

function finiteOrNull(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null
}

export function capacityPoolModel(colab?: ComputeColabQuota | null): CapacityPoolModel {
  const pctHigh = finiteOrNull(colab?.pct_time_high_util)
  const samples = finiteOrNull(colab?.pool_samples_24h) ?? 0
  const saturated = finiteOrNull(colab?.pool_saturated_24h) ?? 0
  const poolFull = finiteOrNull(colab?.pool_full_24h) ?? 0
  const allocRefused = finiteOrNull(colab?.allocation_refused_24h) ?? 0
  if (pctHigh === null || samples === 0) {
    return {
      pctHigh: null,
      saturated,
      poolFull,
      allocRefused,
      samples,
      tone: saturated > 0 || allocRefused > 0 ? 'attn' : 'muted',
      text: samples === 0 ? 'No pool samples' : 'No occupancy samples',
    }
  }
  const tone: QuotaTone = pctHigh >= POOL_HIGH_UTIL_RISK ? 'risk' : pctHigh >= POOL_HIGH_UTIL_WARN ? 'attn' : 'live'
  return {
    pctHigh,
    saturated,
    poolFull,
    allocRefused,
    samples,
    tone,
    text: `${pctHigh.toFixed(pctHigh >= 20 ? 0 : 1)}% time >=80% full`,
  }
}

export function capacityPaceTone(pace: number): QuotaTone {
  if (pace >= PACE_HIGH) return 'risk'
  if (pace >= PACE_WARN) return 'attn'
  return 'live'
}

export function capacityPaceModel(pace: number | null | undefined): CapacityPaceModel {
  const val = finiteOrNull(pace)
  if (val === null) return { pace: null, tone: 'muted', text: 'pace n/a' }
  return { pace: val, tone: capacityPaceTone(val), text: `${val.toFixed(2)}x pace` }
}

export function buildCapacityCardModel(usage: UsageResponse | null | undefined): CapacityCardModel {
  const cap = usage?.capacity
  const pool = capacityPoolModel(usage?.compute?.colab)
  const providersRaw = Array.isArray(cap?.providers) ? cap!.providers : []
  const providers: CapacityProviderRowModel[] = providersRaw
    .filter((p) => p && typeof p.provider === 'string' && p.provider.trim() !== '')
    .map((p) => {
      const rateLimited = finiteOrNull(p.rate_limit_429_count) ?? 0
      const upstreamErrors = finiteOrNull(p.upstream_error_count) ?? 0
      const pace = finiteOrNull(p.pace)
      const tone: QuotaTone = rateLimited > 0 ? 'attn' : upstreamErrors > 0 ? 'attn' : 'live'
      return {
        provider: p.provider,
        peakInflight: finiteOrNull(p.peak_inflight) ?? 0,
        rateLimited,
        upstreamErrors,
        pace,
        tone,
      }
    })
  const lockouts = activeLimitNotices([
    ...(cap?.lockouts ?? []),
    ...(usage?.gateway?.limit_notices ?? []),
  ])
  const pace = capacityPaceModel(finiteOrNull(cap?.burn_pace) ?? providers.reduce<number | null>((acc, p) => {
    if (p.pace === null) return acc
    return acc === null ? p.pace : Math.max(acc, p.pace)
  }, null))
  const poolPressure = pool.tone === 'risk' || pool.allocRefused > 0 || pool.poolFull > 0
  const concurrencyLimited =
    providers.some((p) => p.rateLimited > 0) || lockouts.length > 0 || pool.saturated > 0 || pool.tone === 'attn'
  const quotaPaceHigh = pace.tone === 'risk' || (pace.tone === 'attn' && !concurrencyLimited)
  const hasData =
    providers.length > 0 || lockouts.length > 0 || pool.samples > 0 || pool.saturated > 0 || pace.pace !== null
  let hint: CapacityHint
  if (!hasData) hint = 'Healthy'
  else if (poolPressure) hint = 'Scale up'
  else if (quotaPaceHigh) hint = 'Quota pace high'
  else if (concurrencyLimited) hint = 'Concurrency limited'
  else hint = 'Healthy'
  const tone: QuotaTone = !hasData
    ? 'muted'
    : hint === 'Scale up' || hint === 'Quota pace high'
      ? pace.tone === 'attn' && hint === 'Quota pace high' ? 'attn' : 'risk'
      : hint === 'Concurrency limited'
        ? 'attn'
        : 'live'
  return { hint, tone, pool, providers, lockoutCount: lockouts.length, lockouts, pace, hasData }
}
