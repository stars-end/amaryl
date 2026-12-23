/**
 * Synthetic `/api/usage` fixture for the Fleet Usage & Quotas screen: made-up
 * account labels only (no real emails), shaped like the normalized Magpie
 * payload with balance-backed Vercel windows, an unlimited Copilot plan,
 * merged CommandCode plan + prepaid balance, rests and >6 providers/lockouts,
 * plus the 24h `provider_traffic` block. Pay-as-you-go and overflow providers
 * (`sail`, `harbor-tail`, `quiet-relay`) have no upstream quota API, so they are
 * absent from `gateway.providers` and exist only in that block.
 */
export function fleetUsageFixture(nowMs = Date.now()) {
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const r2h = iso(nowMs + 2 * 3600_000)
  const r4h = iso(nowMs + 4 * 3600_000)
  const r6h = iso(nowMs + 6 * 3600_000)
  const r8h = iso(nowMs + 8 * 3600_000)
  const r1d = iso(nowMs + 24 * 3600_000)
  const r42m = iso(nowMs + 42 * 60_000)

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

  /**
   * 24h traffic for every provider. `fireworks-nexus` is a quota-backed key that is
   * locked out right now, so it carries both a quota card and traffic chips. `sail`
   * (pay-as-you-go, locked out after 9.3K calls), `harbor-tail` (tail overflow
   * bucket) and `quiet-relay` (configured, has not served today) have no quota API
   * and never appear in the quota list.
   */
  const traffic = (calls, ok, rateLimited, errors, input, cacheRead, output, lastServedAgoMin) => ({
    calls,
    ok,
    rate_limited_429: rateLimited,
    errors,
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: output,
    last_served_at: iso(nowMs - lastServedAgoMin * 60_000),
  })
  const trafficRows = [
    { id: 'claude', label: 'Claude', preset: 'claude-pro', auth: 'subscription', enabled: true, configured: true, status: 'healthy', status_until: '', ...traffic(812, 799, 9, 4, 4210000, 2900000, 310000, 1) },
    { id: 'openai', label: 'OpenAI', preset: 'openai-plus', auth: 'subscription', enabled: true, configured: true, status: 'healthy', status_until: '', ...traffic(1104, 1081, 21, 2, 5600000, 3100000, 402000, 0) },
    { id: 'fireworks-nexus', label: 'Fireworks Nexus', preset: 'fireworks', auth: 'api_key', enabled: true, configured: true, status: 'locked_out', status_until: r2h, ...traffic(16513, 16402, 97, 14, 88400000, 61200000, 2950000, 2) },
    { id: 'sail', label: 'Sail', preset: 'sail', auth: 'api_key', enabled: true, configured: true, status: 'locked_out', status_until: r2h, ...traffic(9271, 9104, 163, 4, 41800000, 25600000, 1310000, 3) },
    {
      id: 'harbor-tail',
      label: 'Harbor Tail',
      preset: 'harbor',
      auth: 'api_key',
      enabled: true,
      configured: true,
      status: 'healthy',
      status_until: '',
      ...traffic(143, 143, 0, 0, 610000, 210000, 44000, 38),
    },
    { id: 'quiet-relay', label: 'Quiet Relay', preset: 'quiet', auth: 'api_key', enabled: true, configured: true, status: 'idle', status_until: '', calls: 0, ok: 0, rate_limited_429: 0, errors: 0, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, last_served_at: '' },
  ]

  const providerTraffic = {
    available: true,
    configured: true,
    window: '24h',
    partial: false,
    items: trafficRows,
  }

  /**
   * Routing Pools & Overflow Chains: synthesized groups from Magpie's `providers.json`
   * (`groups` -> allow-listed, resolved against quotas/traffic). Invented group names;
   * each hop references a fixture provider so the pills match the rest of the screen.
   */
  const routingHop = (overrides) => ({
    kind: 'provider',
    provider: overrides.id,
    model: '',
    label: overrides.id,
    status: 'overflow',
    reason: '',
    health: 'healthy',
    status_until: '',
    left_pct: null,
    unlimited: false,
    calls_24h: 0,
    children: [],
    ...overrides,
  })
  const studioFlashHops = [
    routingHop({
      id: 'fireworks-nexus',
      label: 'Fireworks Nexus',
      status: 'skipped',
      reason: 'locked_out',
      health: 'locked_out',
      status_until: r2h,
      left_pct: 80,
      calls_24h: 16513,
    }),
    routingHop({
      id: 'commandcode',
      label: 'CommandCode',
      status: 'skipped',
      reason: 'exhausted',
      health: 'exhausted',
      left_pct: 0,
      calls_24h: 0,
    }),
    routingHop({
      id: 'kiro',
      label: 'Kiro',
      status: 'skipped',
      reason: 'resting',
      health: 'resting',
      status_until: r42m,
      left_pct: 90,
    }),
    routingHop({
      id: 'gemini',
      label: 'Gemini',
      status: 'serving',
      reason: '',
      health: 'healthy',
      left_pct: 79,
      calls_24h: 240,
    }),
    routingHop({
      id: 'copilot',
      label: 'Copilot',
      status: 'overflow',
      reason: '',
      health: 'healthy',
      unlimited: true,
    }),
    routingHop({
      id: 'harbor-tail',
      label: 'Harbor Tail',
      status: 'overflow',
      reason: '',
      health: 'healthy',
      calls_24h: 143,
    }),
  ]
  const studioLeanHops = [
    routingHop({
      id: 'sail/demo-max',
      label: 'Sail · demo-max',
      provider: 'sail',
      model: 'demo-max',
      status: 'skipped',
      reason: 'locked_out',
      health: 'locked_out',
      status_until: r2h,
      calls_24h: 9271,
    }),
    routingHop({
      id: 'harbor-tail',
      label: 'Harbor Tail',
      status: 'serving',
      reason: '',
      health: 'healthy',
      calls_24h: 143,
    }),
    routingHop({
      id: 'copilot',
      label: 'Copilot',
      status: 'overflow',
      reason: '',
      health: 'healthy',
      unlimited: true,
    }),
  ]
  /**
   * Phone-clipping guard: the active hop carries a long (invented) provider
   * label and model id, the way `provider/<model-id>` refs resolve on the
   * backend. The pool header badge and the hop pill must both stay inside the
   * card at 390px instead of running past its edge.
   */
  const longModelHop = routingHop({
    id: 'lakeshore-quarry/lakeshore-quarry-ultra-long-context-reasoner-preview-2026-12-22-extended-thinking',
    label:
      'Lakeshore Quarry · lakeshore-quarry-ultra-long-context-reasoner-preview-2026-12-22-extended-thinking',
    provider: 'lakeshore-quarry',
    model: 'lakeshore-quarry-ultra-long-context-reasoner-preview-2026-12-22-extended-thinking',
    status: 'serving',
    reason: '',
    health: 'healthy',
    left_pct: 64,
    calls_24h: 310,
  })
  const routingPools = {
    available: true,
    configured: true,
    groups: [
      {
        id: 'studio-flash',
        name: 'Studio Flash',
        routing: 'order',
        affinity: 'session',
        note: 'Primary fast lane',
        active_hop: 'gemini',
        hops: studioFlashHops,
      },
      {
        id: 'studio-worker',
        name: 'Studio Worker',
        routing: 'weight',
        affinity: 'session',
        note: 'Nested worker chain',
        active_hop: 'group/studio-flash',
        hops: [
          routingHop({
            id: 'group/studio-flash',
            kind: 'group',
            label: 'Studio Flash',
            provider: '',
            model: '',
            status: 'serving',
            reason: '',
            health: 'healthy',
            calls_24h: 143,
            children: studioFlashHops,
          }),
          routingHop({
            id: 'group/studio-lean',
            kind: 'group',
            label: 'Studio Lean',
            provider: '',
            model: '',
            status: 'overflow',
            reason: '',
            health: 'healthy',
            calls_24h: 143,
            children: studioLeanHops,
          }),
          routingHop({
            id: 'quiet-relay',
            label: 'Quiet Relay',
            status: 'overflow',
            reason: '',
            health: 'idle',
          }),
        ],
      },
      {
        id: 'studio-long-hop',
        name: 'Studio Long Hop',
        routing: 'order',
        affinity: 'session',
        note: 'Long model id on the active hop',
        active_hop: longModelHop.id,
        hops: [longModelHop],
      },
    ],
  }

  const loginLabels = providers.map((p) => ({ label: p.label, id: p.id }))
  const loginItems = [
    { id: 'agy', label: 'agy', account: 'acct-agy', healthy: true, status: 'healthy', detail: '' },
    { id: 'opencode', label: 'OpenCode', account: 'acct-opencode', healthy: true, status: 'healthy', detail: '' },
    ...loginLabels.map((p) => {
      // Quota-backed rows take their live lockout state from the traffic block, like the backend does.
      const trafficRow = trafficRows.find((row) => row.id === p.id)
      if (trafficRow?.status === 'locked_out') {
        return {
          id: `gw:${p.id}`,
          label: p.label,
          account: `${trafficRow.auth === 'subscription' ? 'subscription' : 'api key'} · locked out`,
          healthy: false,
          status: 'locked_out',
          detail: 'active lockout · resets in 2h',
        }
      }
      return { id: `gw:${p.id}`, label: p.label, account: `acct-${p.id}`, healthy: true, status: 'healthy', detail: '' }
    }),
    // Pay-as-you-go / overflow providers have no quota row: they exist only via the traffic block.
    { id: 'gw:sail', label: 'Sail', account: 'api key · locked out', healthy: false, status: 'locked_out', detail: 'active lockout · resets in 2h' },
    { id: 'gw:harbor-tail', label: 'Harbor Tail', account: 'api key · active', healthy: true, status: 'healthy', detail: 'last served 38m ago' },
    { id: 'gw:quiet-relay', label: 'Quiet Relay', account: 'api key · idle', healthy: true, status: 'idle', detail: 'no calls in 24h' },
  ]
  const degraded = loginItems.filter((item) => !item.healthy)
  const logins = {
    healthy_count: loginItems.length - degraded.length,
    total_count: loginItems.length,
    degraded,
    items: loginItems,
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
    provider_traffic: providerTraffic,
    routing_pools: routingPools,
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

/** Synthetic QR matrix for the Rex pairing modal gate. Not a real QR encoding. */
function syntheticRexQrMatrix(size = 25) {
  const finder = (r, c, r0, c0) =>
    r >= r0 && r < r0 + 7 && c >= c0 && c < c0 + 7 &&
    (r === r0 || r === r0 + 6 || c === c0 || c === c0 + 6 || (r >= r0 + 2 && r <= r0 + 4 && c >= c0 + 2 && c <= c0 + 4))
  return Array.from({ length: size }, (_, r) =>
    Array.from({ length: size }, (_, c) => {
      if (finder(r, c, 0, 0) || finder(r, c, 0, size - 7) || finder(r, c, size - 7, 0)) return 1
      return (r * 31 + c * 17 + r * c) % 7 < 3 ? 1 : 0
    }),
  )
}

/**
 * Fleet Usage payload whose Host card carries a synthetic Rex pairing readiness
 * warning, for the Fleet pairing health gate. No real token or host data.
 */
export function fleetUsageRexPairingFixture(nowMs = Date.now(), readiness = {}) {
  const base = fleetUsageFixture(nowMs)
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
  return {
    ...base,
    compute: {
      ...base.compute,
      rex_pairing: {
        available: true,
        ready: false,
        state: 'expired',
        warning: 'Rex pairing code expired.',
        reason: 'expired',
        expires_at: '',
        expires_in_seconds: null,
        checked_at: iso(nowMs),
        ...readiness,
      },
    },
  }
}

export const SYNTHETIC_REX_PAIR_TOKEN = 'synthetic-pair-token-9c4f2a'
export const SYNTHETIC_REX_PAIR_LINK = `rex://pair?token=${SYNTHETIC_REX_PAIR_TOKEN}`

/** On-demand Rex pairing route payload with a synthetic token and QR payload. */
export function rexPairingReadyFixture(nowMs = Date.now(), overrides = {}) {
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
  return {
    available: true,
    ready: true,
    state: 'ready',
    warning: '',
    reason: '',
    expires_at: iso(nowMs + 5 * 60_000),
    expires_in_seconds: 300,
    deep_link: SYNTHETIC_REX_PAIR_LINK,
    qr_payload: SYNTHETIC_REX_PAIR_LINK,
    qr_matrix: syntheticRexQrMatrix(),
    qr_error: '',
    checked_at: iso(nowMs),
    ...overrides,
  }
}
/**
 * Fleet Usage payload whose login rows deliberately carry synthetic email
 * addresses in both the account and detail fields (as an old backend or an
 * unexpected caller could). The web layer must neutralize them before rendering.
 */
export function fleetUsageEmailLoginsFixture(nowMs = Date.now()) {
  const base = fleetUsageFixture(nowMs)
  const items = base.logins.items.map((item) => {
    if (item.id === 'agy') {
      return {
        ...item,
        account: 'alpha@example.com',
        detail: 'Multiple agy accounts: alpha@example.com, beta@example.com',
      }
    }
    if (item.id === 'gw:claude') {
      return {
        ...item,
        account: 'claude.login@example.com',
        detail: 'signed in as claude.login@example.com',
      }
    }
    if (item.id === 'gw:openai') {
      return {
        ...item,
        account: 'openai.login@example.com',
        detail: 'token for openai.login@example.com expired',
      }
    }
    return item
  })
  const degraded = items.filter((item) => !item.healthy)
  return {
    ...base,
    logins: {
      healthy_count: items.length - degraded.length,
      total_count: items.length,
      degraded,
      items,
    },
  }
}
