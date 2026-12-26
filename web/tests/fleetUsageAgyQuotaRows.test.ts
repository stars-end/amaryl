import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { loadTsx } from './helpers/loadTsx.ts'
import type { AgyAccountQuota, UsageProvider, UsageResponse } from '../src/types.ts'

const { FleetUsageView } = (await loadTsx('src/views/FleetUsageView.tsx')) as Record<
  string,
  (props: never) => unknown
>
const model = (await loadTsx('src/views/fleetUsageModel.ts')) as Record<string, any>

const NOW = Date.parse('2026-12-22T12:00:00Z')

/** The Gemini + Claude & GPT group pair the backend emits per signed-in account. */
const groups = (g5h: number, g7d: number, c5h: number, c7d: number): UsageProvider[] => [
  {
    id: 'gemini',
    label: 'Gemini',
    primary: true,
    windows: [
      { id: '5h', label: '5h', left_pct: g5h, used_pct: 100 - g5h, resets_at: '2026-12-22T15:12:00Z' },
      { id: '7d', label: '7d', left_pct: g7d, used_pct: 100 - g7d, resets_at: '2026-12-27T17:00:00Z' },
    ],
  },
  {
    id: '3p',
    label: 'Claude & GPT',
    primary: false,
    windows: [
      { id: '5h', label: '5h', left_pct: c5h, used_pct: 100 - c5h, resets_at: '' },
      { id: '7d', label: '7d', left_pct: c7d, used_pct: 100 - c7d, resets_at: '' },
    ],
  },
]

const account = (id: string, label: string, extra: Partial<AgyAccountQuota> = {}): AgyAccountQuota => ({
  id,
  label,
  app_data_dir: `antigravity-${id}`,
  active: false,
  available: true,
  signed_in: true,
  groups: groups(50, 60, 70, 80),
  gemini_5h_pct: 50,
  gemini_weekly_pct: 60,
  claude_5h_pct: 70,
  claude_weekly_pct: 80,
  ...extra,
})

/** Two configured accounts: `primary` is active and low, `secondary` is healthy. */
const twoAccounts = (): AgyAccountQuota[] => [
  account('primary', 'Primary', { active: true, groups: groups(69, 8, 100, 100) }),
  account('secondary', 'Secondary', { groups: groups(94, 86, 100, 92) }),
]

const usageWith = (accounts: AgyAccountQuota[], activeGroups: UsageProvider[] = accounts.find((a) => a.active)?.groups ?? []): UsageResponse => ({
  as_of: '2026-12-22T12:00:00Z',
  unit: 'left',
  gateway: { available: false, gateway_alive: false, version: '', providers: [] },
  agy: { available: true, updated_at: '2026-12-22T12:00:00Z', stale: false, error: '', groups: activeGroups, accounts },
})

const render = (data: unknown, agyAccounts: unknown = null) =>
  renderToStaticMarkup(
    createElement(FleetUsageView as never, {
      data,
      agyAccounts,
      loading: false,
      error: null,
      onRetry: () => {},
      onSwitchAgyAccount: () => {},
    } as never),
  )

/** The Provider Quotas column, sliced from its heading up to the Pay-as-you-go block / Logins column. */
const quotasColumn = (html: string) => {
  const from = html.indexOf('Provider Quotas (% left)')
  assert.ok(from >= 0, 'missing Provider Quotas heading')
  const end = Math.min(
    ...['data-testid="payg-traffic"', 'Logins &amp; Session Health'].map((m) => {
      const at = html.indexOf(m, from)
      return at < 0 ? Infinity : at
    }),
  )
  return html.slice(from, end)
}

/**
 * The markup of one Provider Quotas row, sliced from its key marker up to the next row's.
 * The search for the next row starts past this row's own marker, so a row never matches itself.
 */
const rowOf = (column: string, key: string) => {
  const marker = `data-agy-quota-key="${key}"`
  const from = column.indexOf(marker)
  assert.ok(from >= 0, `missing quota row ${key}`)
  const next = column.indexOf('data-agy-quota-key=', from + marker.length)
  return column.slice(from, next < 0 ? undefined : next)
}

describe('fleetUsageModel: per-provider/account Antigravity quota rows', () => {
  it('expands every configured account, active first then configured order', () => {
    const rows = model.buildAgyQuotaRows(usageWith(twoAccounts()), null)
    assert.deepEqual(
      rows.map((row: any) => row.key),
      ['agy:primary:gemini', 'agy:primary:3p', 'agy:secondary:gemini', 'agy:secondary:3p'],
    )
    assert.ok(rows.every((row: any) => row.kind === 'quota'))
    // Configured order is kept when the active account is not the first one.
    const secondaryActive = [account('primary', 'Primary'), account('secondary', 'Secondary', { active: true })]
    const reordered = model.buildAgyQuotaRows(usageWith(secondaryActive), null)
    assert.deepEqual(
      reordered.map((row: any) => row.key),
      ['agy:secondary:gemini', 'agy:secondary:3p', 'agy:primary:gemini', 'agy:primary:3p'],
    )
  })

  it('tags each row with its account and marks exactly the active one when 2+ accounts exist', () => {
    const rows = model.buildAgyQuotaRows(usageWith(twoAccounts()), null)
    for (const row of rows) {
      assert.equal(row.sourceTag, `agy · ${row.accountId === 'primary' ? 'Primary' : 'Secondary'}`)
      assert.equal(row.active, row.accountId === 'primary')
      assert.equal(row.multiAccount, true)
    }
    assert.equal(rows.filter((row: any) => row.active).length, 2)
    assert.deepEqual(
      rows.map((row: any) => [row.accountId, row.provider.id, row.provider.label]),
      [
        ['primary', 'gemini', 'Gemini'],
        ['primary', '3p', 'Claude & GPT'],
        ['secondary', 'gemini', 'Gemini'],
        ['secondary', '3p', 'Claude & GPT'],
      ],
    )
  })

  it('carries each account\'s own Gemini and Claude & GPT windows with reset times', () => {
    const rows = model.buildAgyQuotaRows(usageWith(twoAccounts()), null)
    const window = (row: any, id: string) => row.provider.windows.find((w: any) => w.id === id)
    const [pGemini, p3p, sGemini, s3p] = rows
    assert.deepEqual([window(pGemini, '5h').left_pct, window(pGemini, '7d').left_pct], [69, 8])
    assert.deepEqual([window(p3p, '5h').left_pct, window(p3p, '7d').left_pct], [100, 100])
    assert.deepEqual([window(sGemini, '5h').left_pct, window(sGemini, '7d').left_pct], [94, 86])
    assert.deepEqual([window(s3p, '5h').left_pct, window(s3p, '7d').left_pct], [100, 92])
    assert.equal(window(pGemini, '5h').resets_at, '2026-12-22T15:12:00Z')
    assert.equal(window(sGemini, '7d').resets_at, '2026-12-27T17:00:00Z')
  })

  it('has keys that never collide across accounts, even when group ids repeat', () => {
    const three = [account('a', 'Alpha', { active: true }), account('b', 'Bravo'), account('c', 'Charlie')]
    const keys = model.buildAgyQuotaRows(usageWith(three), null).map((row: any) => row.key)
    assert.equal(new Set(keys).size, keys.length)
    // Every account's group ids are 'gemini' / '3p': the bare id would collide 3x.
    assert.equal(new Set(three.flatMap((a) => a.groups!.map((g) => g.id))).size, 2)
    assert.ok(keys.every((k: string) => /^agy:[a-c]:(gemini|3p)$/.test(k)))
  })

  it('renders a calm status row instead of dropping a signed-out or errored account', () => {
    const accounts = [
      account('primary', 'Primary', { active: true }),
      account('spare', 'Spare', { available: false, signed_in: false, groups: undefined, error: 'Please sign in' }),
      account('broken', 'Broken', { available: false, signed_in: false, groups: [], error: 'quota poll timed out' }),
      // Signed in, but the poll returned no groups: reported as missing data, not as signed out.
      account('quiet', 'Quiet', { signed_in: true, groups: [] }),
    ]
    const rows = model.buildAgyQuotaRows(usageWith(accounts), null)
    assert.deepEqual(
      rows.map((row: any) => [row.kind, row.key]),
      [
        ['quota', 'agy:primary:gemini'],
        ['quota', 'agy:primary:3p'],
        ['status', 'agy:spare:status'],
        ['status', 'agy:broken:status'],
        ['status', 'agy:quiet:status'],
      ],
    )
    const spare = rows[2]
    assert.equal(spare.label, 'Spare')
    assert.equal(spare.sourceTag, 'agy · Spare')
    assert.equal(spare.statusLabel, 'Signed out')
    assert.equal(spare.active, false)
    assert.equal(spare.multiAccount, true)
    assert.equal(spare.tone, 'muted')
    assert.equal(spare.detail, 'Please sign in')
    // An errored account reports its own error text.
    const broken = rows[3]
    assert.equal(broken.statusLabel, 'Signed out')
    assert.equal(broken.detail, 'quota poll timed out')
    const quiet = rows[4]
    assert.equal(quiet.statusLabel, 'No quota data')
    assert.equal(quiet.detail, '')
    // Nothing red: a dormant account is a fact to act on later, not an outage.
    const statuses = rows.filter((row: any) => row.kind === 'status')
    assert.ok(statuses.every((row: any) => row.tone === 'muted'))
  })

  it('keeps a stale account\'s last good quota (groups still present) as quota rows', () => {
    // The backend keeps the previous poll's groups and flags the row stale: it still has bars to show.
    const accounts = [
      account('primary', 'Primary', { active: true }),
      account('stale', 'Stale', { stale: true, error: 'poll failed', groups: groups(11, 22, 33, 44) }),
    ]
    const rows = model.buildAgyQuotaRows(usageWith(accounts), null)
    assert.deepEqual(
      rows.map((row: any) => [row.kind, row.key]),
      [
        ['quota', 'agy:primary:gemini'],
        ['quota', 'agy:primary:3p'],
        ['quota', 'agy:stale:gemini'],
        ['quota', 'agy:stale:3p'],
      ],
    )
    assert.equal(rows[2].provider.windows[0].left_pct, 11)
  })

  it('reads the explicit /api/agy/accounts response over usage.agy.accounts', () => {
    const staleUsage = usageWith([account('primary', 'Primary', { active: true })])
    const resp = { ok: true, active_account: 'secondary', accounts: twoAccounts().map((a) => ({ ...a, active: a.id === 'secondary' })) }
    const rows = model.buildAgyQuotaRows(staleUsage, resp)
    assert.deepEqual(
      rows.map((row: any) => row.key),
      ['agy:secondary:gemini', 'agy:secondary:3p', 'agy:primary:gemini', 'agy:primary:3p'],
    )
  })

  it('falls back to usage.agy.groups for single-account and unconfigured setups', () => {
    const legacyGroups = groups(40, 55, 60, 65)
    // Legacy payload: top-level groups only, no accounts[] at all.
    const legacy = usageWith([], legacyGroups)
    legacy.agy.accounts = undefined
    const legacyRows = model.buildAgyQuotaRows(legacy, null)
    assert.deepEqual(
      legacyRows.map((row: any) => [row.key, row.provider, row.sourceTag, row.active, row.multiAccount]),
      [
        ['agy:gemini', legacyGroups[0], 'agy', false, false],
        ['agy:3p', legacyGroups[1], 'agy', false, false],
      ],
    )
    // One configured account: still the top-level groups, with no account tag or active pill.
    const single = model.buildAgyQuotaRows(usageWith([account('solo', 'Solo', { active: true })]), null)
    assert.deepEqual(
      single.map((row: any) => [row.key, row.sourceTag, row.active, row.multiAccount]),
      [
        ['agy:gemini', 'agy', false, false],
        ['agy:3p', 'agy', false, false],
      ],
    )
    assert.equal(single[0].provider.id, 'gemini')
    // And nothing at all renders rows.
    const empty = { ...legacy, agy: { ...legacy.agy, groups: [] } }
    assert.deepEqual(model.buildAgyQuotaRows(empty, null), [])
    assert.deepEqual(model.buildAgyQuotaRows(null, null), [])
  })

  it('carries a stale flag per account, from the account row (or the top-level flag with one account)', () => {
    const accounts = [
      account('primary', 'Primary', { active: true, stale: false }),
      // Last poll failed, previous good groups kept: stale, and it still has bars to show.
      account('flaky', 'Flaky', { stale: true, error: 'agy usage poll timed out' }),
      account('steady', 'Steady', { stale: false }),
    ]
    const byAccount = Object.fromEntries(
      model
        .buildAgyQuotaRows(usageWith(accounts), null)
        .map((row: any) => [row.key, row.stale]),
    )
    assert.deepEqual(byAccount, {
      'agy:primary:gemini': false,
      'agy:primary:3p': false,
      'agy:flaky:gemini': true,
      'agy:flaky:3p': true,
      'agy:steady:gemini': false,
      'agy:steady:3p': false,
    })
    // Single account: the top-level usage.agy.stale is that account's flag.
    const single = usageWith([account('solo', 'Solo', { active: true })])
    single.agy.stale = true
    assert.deepEqual(
      model.buildAgyQuotaRows(single, null).map((row: any) => row.stale),
      [true, true],
    )
  })

  it('never renders an account label that is an address', () => {
    const leaky = [
      account('primary', 'Primary', { active: true }),
      account('backup', 'backup@someone@example.com', { groups: groups(10, 20, 30, 40) }),
    ]
    const rows = model.buildAgyQuotaRows(usageWith(leaky), null)
    assert.ok(rows.length > 0)
    // The row falls back to the account id, which is safe by construction, so it is not dropped.
    assert.deepEqual(
      rows.filter((row: any) => row.accountId === 'backup').map((row: any) => row.sourceTag),
      ['agy · backup', 'agy · backup'],
    )
    // Nowhere on the page: not in Provider Quotas, and not in the right-hand account switcher either.
    const html = render(usageWith(leaky))
    assert.doesNotMatch(html, /someone@example\.com/)
    assert.match(html, /data-agy-account="backup"/)
    assert.match(html, /data-account-id="backup"/)
    assert.match(html, /Switch Antigravity account to backup/)
  })

  it('falls back to the account id for a missing label, and never shows an error that is an address', () => {
    assert.equal(model.safeAgyAccountLabel('  Primary  ', 'primary'), 'Primary')
    assert.equal(model.safeAgyAccountLabel('', 'primary'), 'primary')
    assert.equal(model.safeAgyAccountLabel(undefined, 'primary'), 'primary')
    assert.equal(model.safeAgyAccountLabel('ops@example.com', 'ops'), 'ops')
    const accounts = [
      account('primary', 'Primary', { active: true }),
      account('ops', 'ops@example.com', { groups: undefined, signed_in: false, error: 'login as ops@example.com expired' }),
    ]
    const [status] = model.buildAgyQuotaRows(usageWith(accounts), null).slice(-1)
    assert.equal(status.sourceTag, 'agy · ops')
    assert.equal(status.detail, '')
  })
})

describe('FleetUsageView: Provider Quotas per Antigravity provider/account combo', () => {
  it('renders both accounts\' Gemini and Claude & GPT bars with 5h/7d windows and reset times', () => {
    const html = render(usageWith(twoAccounts()))
    const column = quotasColumn(html)
    const cards = [...column.matchAll(/data-provider-id="([^"]+)"/g)].map((m) => m[1])
    assert.deepEqual(cards, ['gemini', '3p', 'gemini', '3p'])
    // React keys are the composite agy:<accountId>:<groupId>, exposed for the e2e gate.
    assert.deepEqual(
      [...column.matchAll(/data-agy-quota-key="([^"]+)"/g)].map((m) => m[1]),
      ['agy:primary:gemini', 'agy:primary:3p', 'agy:secondary:gemini', 'agy:secondary:3p'],
    )
    const text = (key: string) => rowOf(column, key)
    for (const [key, label, tag] of [
      ['agy:primary:gemini', 'Gemini', 'agy · Primary'],
      ['agy:primary:3p', 'Claude &amp; GPT', 'agy · Primary'],
      ['agy:secondary:gemini', 'Gemini', 'agy · Secondary'],
      ['agy:secondary:3p', 'Claude &amp; GPT', 'agy · Secondary'],
    ] as const) {
      const body = text(key)
      assert.ok(body.includes(label), `${key} missing label ${label}`)
      assert.ok(body.includes(tag), `${key} missing account tag ${tag}`)
      assert.ok(body.includes('5h window') && body.includes('7d window'), `${key} missing 5h/7d windows`)
      assert.equal((body.match(/data-slot="progress"/g) || []).length, 2, `${key} must render two quota bars`)
    }
    // Each account shows its own numbers, and the active account's reset times reach the row.
    assert.match(text('agy:primary:gemini'), /69% left/)
    assert.match(text('agy:primary:gemini'), /8% left/)
    // The reset countdown reaches each window: the 5h one in hours, the 7d one in days.
    // The fixture's reset times are fixed, but the countdown is measured against the wall
    // clock: rendered on a later day the 7d window would read in hours and the assertion
    // would rot. The clock is pinned to the fixture's NOW for the render, then restored.
    const realNow = Date.now
    Date.now = () => NOW
    try {
      const pinnedColumn = quotasColumn(render(usageWith(twoAccounts())))
      const pinnedText = (key: string) => rowOf(pinnedColumn, key)
      assert.match(pinnedText('agy:primary:gemini'), /resets \d+(h( \d+m)?|d|m)/)
      assert.match(pinnedText('agy:primary:gemini'), /resets \d+d/)
      assert.match(pinnedText('agy:primary:gemini'), /resets 3h( 12m)?/)
      assert.match(pinnedText('agy:primary:gemini'), /resets 5d/)
    } finally {
      Date.now = realNow
    }
    assert.equal(Date.now, realNow)
    assert.match(text('agy:secondary:gemini'), /94% left/)
    assert.match(text('agy:secondary:gemini'), /86% left/)
    assert.match(text('agy:secondary:3p'), /100% left/)
    assert.match(text('agy:secondary:3p'), /92% left/)
  })

  it('badges exactly the active account when 2+ accounts exist, and nobody otherwise', () => {
    const html = render(usageWith(twoAccounts()))
    const column = quotasColumn(html)
    assert.deepEqual(
      [...column.matchAll(/data-agy-quota-key="([^"]+)"[^>]*data-agy-active="true"/g)].map((m) => m[1]),
      ['agy:primary:gemini', 'agy:primary:3p'],
    )
    assert.equal((column.match(/data-testid="agy-quota-active-pill"/g) || []).length, 2)
    assert.ok(column.includes('>active<'))
    // Single-account setups keep the old, untagged rows: no pill and no account identity at all
    // (the key has no account segment), so nothing about the one account is named.
    const single = quotasColumn(render(usageWith([account('solo', 'Solo', { active: true })])))
    assert.equal((single.match(/data-testid="agy-quota-active-pill"/g) || []).length, 0)
    assert.doesNotMatch(single, /agy · |data-agy-active=|data-agy-account=|>Solo</)
    assert.match(single, /data-agy-quota-key="agy:gemini"/)
    assert.match(single, /data-agy-quota-key="agy:3p"/)
  })

  it('renders the signed-out and errored accounts as compact status rows under the quota bars', () => {
    const accounts = [
      account('primary', 'Primary', { active: true }),
      account('spare', 'Spare', { available: false, signed_in: false, groups: undefined, error: 'Please sign in' }),
    ]
    const column = quotasColumn(render(usageWith(accounts)))
    assert.match(column, /data-testid="agy-account-status"[^>]*data-agy-account="spare"/)
    assert.match(column, /data-agy-quota-key="agy:spare:status"/)
    const status = column.slice(column.indexOf('data-agy-quota-key="agy:spare:status"'))
    for (const expected of ['Spare', 'agy · Spare', 'Signed out', 'Please sign in']) {
      assert.ok(status.includes(expected), `status row missing "${expected}"`)
    }
    // Status rows come after the quota rows and carry no bar and no red tone.
    assert.equal((status.match(/data-slot="progress"/g) || []).length, 0)
    assert.doesNotMatch(status, /text-destructive/)
    assert.ok(column.indexOf('agy:spare:status') > column.indexOf('agy:primary:3p'))
  })

  it('keeps the right-hand account switcher next to the expanded quotas', () => {
    const html = render(usageWith(twoAccounts()))
    assert.equal((html.match(/data-testid="agy-account-switcher"/g) || []).length, 1)
    assert.equal((html.match(/data-testid="agy-accounts-section"/g) || []).length, 1)
    // Quotas stay in the left column, the switcher in the Logins column.
    assert.ok(html.indexOf('data-agy-quota-key="agy:secondary:3p"') < html.indexOf('data-testid="agy-accounts-section"'))
  })

  it('shows lockouts and 24h traffic on the active account\'s rows only, never on another account\'s', () => {
    // The gateway records both per provider id (gemini / 3p) for the traffic it actually routed,
    // which is the active account's. Repeating them on Secondary would be a mis-attribution.
    const traffic = (calls: number) => ({
      available: true,
      configured: true,
      window: '24h',
      partial: false,
      items: [
        {
          id: 'gemini',
          label: 'Gemini',
          preset: 'gemini',
          auth: 'subscription',
          enabled: true,
          configured: true,
          status: 'healthy',
          status_until: '',
          calls,
          ok: calls,
          rate_limited_429: 0,
          errors: 0,
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 100,
          last_served_at: '2026-12-22T11:50:00Z',
        },
      ],
    })
    const data = usageWith(twoAccounts()) as Record<string, any>
    data.provider_traffic = traffic(412)
    data.capacity = {
      window: '24h',
      available: true,
      configured: true,
      files_scanned: 1,
      providers: [],
      burn_pace: 1.2,
      lockouts: [{ provider: 'gemini', model: 'gemini-2.5-pro', why: 'quota lockout', status: 'active', until: '2027-01-04T12:00:00Z' }],
    }
    const column = quotasColumn(render(data))
    const row = (key: string) => rowOf(column, key)
    // A lockout is recorded per provider, so it lands on the active account's matching row only
    // (here the Gemini notice on the Gemini row), once, and on no other account's row.
    assert.equal((column.match(/data-testid="provider-lockout"/g) || []).length, 1)
    assert.equal((row('agy:primary:gemini').match(/data-testid="provider-lockout"/g) || []).length, 1)
    assert.doesNotMatch(row('agy:primary:3p'), /data-testid="provider-lockout"/)
    assert.match(row('agy:primary:gemini'), /data-testid="provider-traffic-chips"/)
    assert.match(row('agy:primary:gemini'), /412 calls/)
    assert.doesNotMatch(row('agy:primary:3p'), /data-testid="provider-traffic-chips"/)
    for (const key of ['agy:secondary:gemini', 'agy:secondary:3p']) {
      assert.doesNotMatch(row(key), /data-testid="provider-lockout"/, `${key} must not show the active account's lockout`)
      assert.doesNotMatch(row(key), /data-testid="provider-traffic-chips"/, `${key} must not show the active account's traffic`)
    }
    // The switch (secondary active) moves both to the account that now routes the traffic.
    const switched = usageWith([
      account('primary', 'Primary'),
      account('secondary', 'Secondary', { active: true }),
    ]) as Record<string, any>
    switched.provider_traffic = traffic(412)
    switched.capacity = data.capacity
    const switchedColumn = quotasColumn(render(switched))
    assert.equal((rowOf(switchedColumn, 'agy:secondary:gemini').match(/data-testid="provider-lockout"/g) || []).length, 1)
    assert.match(rowOf(switchedColumn, 'agy:secondary:gemini'), /data-testid="provider-traffic-chips"/)
    for (const key of ['agy:primary:gemini', 'agy:primary:3p']) {
      assert.doesNotMatch(rowOf(switchedColumn, key), /provider-lockout|provider-traffic-chips/, `${key} is no longer active and must show neither`)
    }
    // A single account is the active one, so it keeps both, exactly as before this change.
    const single = usageWith([account('solo', 'Solo', { active: true })]) as Record<string, any>
    single.provider_traffic = traffic(77)
    single.capacity = data.capacity
    const singleColumn = quotasColumn(render(single))
    assert.equal((singleColumn.match(/data-testid="provider-lockout"/g) || []).length, 1)
    assert.match(singleColumn, /data-testid="provider-traffic-chips"/)
    assert.match(singleColumn, /77 calls/)
  })

  it('marks a stale account\'s rows with a stale badge, and nobody else', () => {
    const accounts = [
      account('primary', 'Primary', { active: true }),
      account('flaky', 'Flaky', { stale: true, error: 'agy usage poll timed out' }),
    ]
    const column = quotasColumn(render(usageWith(accounts)))
    const staleKeys = [...column.matchAll(/data-agy-quota-key="([^"]+)"[^>]*data-agy-stale="true"/g)].map((m) => m[1])
    assert.deepEqual(staleKeys, ['agy:flaky:gemini', 'agy:flaky:3p'])
    assert.equal((column.match(/>stale</g) || []).length, 2)
    // Fresh accounts carry no stale marker at all.
    const fresh = quotasColumn(render(usageWith(twoAccounts())))
    assert.doesNotMatch(fresh, /data-agy-stale=/)
    assert.doesNotMatch(fresh, />stale</)
    // The active account's own stale poll is flagged on its rows too: those bars are its previous
    // good numbers, which the reader needs to know whichever account is active.
    const activeStale = quotasColumn(render(usageWith([account('primary', 'Primary', { active: true, stale: true }), account('steady', 'Steady')])))
    assert.deepEqual(
      [...activeStale.matchAll(/data-agy-quota-key="([^"]+)"[^>]*data-agy-stale="true"/g)].map((m) => m[1]),
      ['agy:primary:gemini', 'agy:primary:3p'],
    )
  })
})
