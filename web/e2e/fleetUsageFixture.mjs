/**
 * Synthetic `/api/usage` fixture for the Fleet Usage & Quotas screen: made-up
 * account labels only (no real emails), shaped like the normalized Magpie
 * payload with balance-backed Vercel windows, an unlimited Copilot plan,
 * merged CommandCode plan + prepaid balance, rests and >6 providers/lockouts.
 */
export function fleetUsageFixture(nowMs = Date.now()) {
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const r2h = iso(nowMs + 2 * 3600_000)
  const r4h = iso(nowMs + 4 * 3600_000)
  const r6h = iso(nowMs + 6 * 3600_000)
  const r8h = iso(nowMs + 8 * 3600_000)
  const r1d = iso(nowMs + 24 * 3600_000)

  const lockouts = [
    {
      provider: 'fireworks-nexus',
      model: 'fireserv-large',
      why: 'upstream 429',
      status: 'active',
      until: r2h,
    },
    {
      provider: 'commandcode',
      model: 'goat',
      why: 'credit',
      status: 'active',
      until: r4h,
    },
    {
      provider: 'claude',
      model: 'sonnet',
      why: 'rate limit',
      status: 'active',
      until: r6h,
    },
    {
      provider: 'codex',
      model: 'codex-mini',
      why: 'quota exhausted',
      status: 'active',
      until: r8h,
    },
    {
      provider: 'kiro',
      model: 'kiro-power',
      why: 'resting',
      status: 'active',
      until: r1d,
    },
    {
      provider: 'zcode',
      model: 'zcode-air',
      why: 'plan pause',
      status: 'active',
      until: r2h,
    },
  ]

  const providers = [
    {
      id: 'claude',
      label: 'Claude',
      primary: true,
      updated_at: iso(nowMs - 60_000),
      windows: [
        { id: '5h', label: '5h', left_pct: 73, used_pct: 27, resets_at: r2h, pace: 0.83 },
        { id: '7d', label: '7d', left_pct: 79, used_pct: 21, resets_at: r1d, pace: 0.58 },
      ],
    },
    {
      id: 'openai',
      label: 'OpenAI',
      primary: true,
      updated_at: iso(nowMs - 60_000),
      windows: [
        { id: '5h', label: '5h', left_pct: 96, used_pct: 4, resets_at: r2h, pace: 0.21 },
        { id: '7d', label: '7d', left_pct: 22, used_pct: 78, resets_at: r1d, pace: 1.42 },
      ],
    },
    {
      id: 'gemini',
      label: 'Gemini',
      primary: true,
      updated_at: iso(nowMs - 60_000),
      windows: [{ id: '5h', label: '5h', left_pct: 79, used_pct: 21, resets_at: r2h, pace: 0.66 }],
    },
    {
      id: 'codex',
      label: 'Codex',
      primary: false,
      updated_at: iso(nowMs - 60_000),
      windows: [{ id: '5h', label: '5h', left_pct: 100, used_pct: 0, resets_at: r2h, pace: 0 }],
    },
    {
      id: 'vercel',
      label: 'Vercel',
      primary: false,
      updated_at: iso(nowMs - 60_000),
      plan: 'Pro',
      balance: '$5.00',
      windows: [
        {
          id: 'token-pass-5h',
          label: 'Token Pass · 5h',
          left_pct: 91,
          used_pct: 9,
          resets_at: r2h,
          pace: 0.42,
          display: '$0.09 / $1 USD',
          amount: 0.09,
          limit: 1,
          unit: 'USD',
        },
        {
          id: 'token-pass-month',
          label: 'Token Pass · Month',
          left_pct: 95,
          used_pct: 5,
          resets_at: r1d,
          pace: 0.18,
          display: '$0.25 / $5 USD',
          amount: 0.25,
          limit: 5,
          unit: 'USD',
        },
      ],
    },
    {
      id: 'copilot',
      label: 'Copilot',
      primary: false,
      updated_at: iso(nowMs - 60_000),
      plan: 'Business',
      unlimited: true,
      windows: [
        { id: 'chat-requests', label: 'Chat requests', left_pct: 100, used_pct: 0, resets_at: '', unlimited: true },
        { id: 'completions', label: 'Completions', left_pct: 100, used_pct: 0, resets_at: '', unlimited: true },
        { id: 'premium-requests', label: 'Premium requests', left_pct: 100, used_pct: 0, resets_at: '', unlimited: true },
      ],
    },
    {
      id: 'commandcode',
      label: 'CommandCode',
      primary: false,
      updated_at: iso(nowMs - 60_000),
      plan: 'GOAT',
      balance: '$0.00',
      windows: [
        { id: '5h', label: '5h', left_pct: 60, used_pct: 40, resets_at: r4h, pace: 0.74 },
      ],
    },
    {
      id: 'kiro',
      label: 'Kiro',
      primary: false,
      updated_at: iso(nowMs - 60_000),
      plan: 'Kiro Power',
      windows: [{ id: '5h', label: '5h', left_pct: 90, used_pct: 10, resets_at: r2h, pace: 0.3 }],
    },
    {
      id: 'zcode',
      label: 'ZCode',
      primary: false,
      updated_at: iso(nowMs - 60_000),
      windows: [{ id: '7d', label: '7d', left_pct: 70, used_pct: 30, resets_at: r1d, pace: 0.7 }],
    },
    {
      id: 'fireworks-nexus',
      label: 'Fireworks Nexus',
      primary: false,
      updated_at: iso(nowMs - 60_000),
      windows: [{ id: '5h', label: '5h', left_pct: 80, used_pct: 20, resets_at: r2h, pace: 0.55 }],
    },
  ]

  const capacityProviders = Array.from({ length: 8 }, (_, index) => ({
    provider: `route-prov-${index + 1}`,
    peak_inflight: index + 1,
    rate_limit_429_count: index === 0 ? 2 : 0,
    upstream_error_count: 0,
    pace: 0.5 + index * 0.1,
  }))

  const loginLabels = providers.map((p) => ({ label: p.label, id: p.id }))
  const logins = {
    healthy_count: 12,
    total_count: 12,
    degraded: [],
    items: [
      { id: 'agy', label: 'agy', account: 'acct-agy', healthy: true, status: 'healthy', detail: '' },
      { id: 'opencode', label: 'OpenCode', account: 'acct-opencode', healthy: true, status: 'healthy', detail: '' },
      ...loginLabels.map((p) => ({
        id: `gw:${p.id}`,
        label: p.label,
        account: `acct-${p.id}`,
        healthy: true,
        status: 'healthy',
        detail: '',
      })),
    ],
  }

  return {
    as_of: iso(nowMs),
    unit: 'left',
    gateway: {
      available: true,
      label: 'Magpie',
      gateway_alive: true,
      version: '0.2.demo',
      burn_pace: 1.42,
      limit_notices: lockouts,
      providers,
    },
    agy: {
      available: false,
      updated_at: iso(nowMs),
      stale: false,
      error: '',
      groups: [],
    },
    compute: {
      host: {
        available: true,
        label: 'demo-box',
        memory: { available: true, used_gb: 10.6, free_gb: 21.4, total_gb: 32, used_pct: 33 },
        cpu: { available: true, load_1m: 1.5, load_5m: 1.2, load_15m: 1.0, cores: 12, used_pct: 13 },
        disk: { available: true, path: '/', used_gb: 180, free_gb: 320, total_gb: 500, used_pct: 36 },
        updated_at: iso(nowMs),
      },
      colab: { available: false, configured: false, cu_balance: null, cu_floor: 150, burn_24h: null, active_vms: 0, draining_vms: 0, stopped_vms: 0, max_vms: 0, remote_active_workers: 0, remote_capacity: 0, draining_active_workers: 0, draining_capacity: 0, max_capacity: 0 },
      cloudflare: { available: false, configured: false, reason: 'credentials_not_configured', workers_requests: 0, workers_errors: 0, workers_quota: 10000000, pct_used: 0, do_requests: 0, workflows_runs: 0 },
      sailbox: { available: false, configured: false, reason: 'key_not_configured', active_count: 0, total_count: 0, max_sandboxes: 10 },
    },
    logins,
    capacity: {
      window: '24h',
      available: true,
      configured: true,
      files_scanned: 1,
      providers: capacityProviders,
      lockouts,
      burn_pace: 1.42,
    },
  }
}

/**
 * Fleet Usage payload with one ACTIVE VM (7 of 8 slots busy) and one DRAINING
 * VM (3 running workers, 8 slots unavailable): schedulable capacity is 8 of
 * max_capacity 16, so the card must surface the drain instead of 10/16 active.
 */
export function fleetUsageDrainingFixture(nowMs = Date.now()) {
  const base = fleetUsageFixture(nowMs)
  const updatedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
  return {
    ...base,
    compute: {
      ...base.compute,
      colab: {
        available: true,
        configured: true,
        reason: '',
        backend: 'colab',
        cu_balance: 1400,
        cu_floor: 200,
        burn_24h: 44.5,
        burn_method: 'cu_delta',
        active_hours_24h: 12,
        active_vms: 1,
        draining_vms: 1,
        stopped_vms: 0,
        booting_vms: 0,
        unreachable_vms: 0,
        max_vms: 2,
        remote_active_workers: 7,
        remote_capacity: 8,
        draining_active_workers: 3,
        draining_capacity: 8,
        max_capacity: 16,
        updated_at: updatedAt,
      },
    },
  }
}
