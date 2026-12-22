import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { parseHash, routeHash } from '../src/app/route.ts'
import {
  alertAudience,
  blockerToContextChip,
  childStatusTone,
  decisionToContextChip,
  dedupeContextChips,
  epicToContextChip,
  formatBriefTime,
  formatChildStatusLabel,
  formatContextChipLabel,
  formatContextPromptHeader,
  formatOpsAlertHeadline,
  formatTrackStatusWord,
  isProductSummaryStale,
  parseTrackDeepLink,
  partitionProductsLayout,
  partitionProductTracks,
  resolveProductDisplayName,
  resolveRepoShortNameForItem,
  resolveScopeChatTarget,
  repoDisplayName,
  resolveTrackAttentionCallout,
  sortScopeChildren,
  STALE_SUMMARY_SECONDS,
  trackDeepLinkKey,
  trackScopeFor,
  trackShouldPulse,
  trackStatusTone,
  trackToContextChip,
  VISIBLE_TRACKS_LIMIT,
} from '../src/views/homeScopesModel.ts'
import type {
  LeadRow,
  ProductScope,
  QueueItem,
  ReviewTarget,
  ScopeTrack,
  SoftAlert,
} from '../src/types.ts'

function makeTrack(overrides: Partial<ScopeTrack> = {}): ScopeTrack {
  return {
    id: 'track-1',
    repo: 'acme-app',
    name: 'Streaming Telemetry',
    summary: 'Low-latency stream metrics',
    epic_ids: ['alpha-e1'],
    status: 'active',
    done: 2,
    total: 4,
    in_progress: 1,
    blocked: 0,
    open: 1,
    closed_24h: 1,
    verifying_dev: false,
    shipped_at: null,
    latest_proof: 'Core 4/4',
    next_milestone: 'Wire UI',
    active_workers: [],
    needs: [],
    alerts: [],
    epics: [],
    children: [],
    recent_prs: [],
    ...overrides,
  }
}

function makeProduct(overrides: Partial<ProductScope> = {}): ProductScope {
  return {
    repo: 'acme-app',
    product_name: 'Product Alpha',
    headline: 'Telemetry streaming and reliability',
    updated_at: '2026-12-10T20:00:00Z',
    updated_by: 'acme-app:agy',
    summary_age_seconds: 1200,
    summary_stale: false,
    deltas_since_summary: 0,
    active_workers_count: 1,
    active_workers: [],
    merged_24h: 2,
    closed_24h: 3,
    shipped_24h_items: [],
    last_ship_at: '2026-12-10T20:10:00Z',
    dev_sha: 'abc1234',
    is_platform: false,
    lead_target: 'acme-app:oc',
    agy_target: 'acme-app:agy',
    tracks: [],
    recently_completed_tracks: [],
    unmapped_active: [],
    synthesized: false,
    ...overrides,
  }
}

describe('Home Live Product Scopes Model (bd-qxtwc.2)', () => {
  it('enforces single-hue color restraint and calm status words per track state', () => {
    const activeNoWorker = makeTrack({ status: 'active', in_progress: 0, active_workers: [] })
    assert.equal(trackStatusTone(activeNoWorker), 'muted')
    assert.equal(trackShouldPulse(activeNoWorker), false)
    assert.equal(formatTrackStatusWord(activeNoWorker), 'in progress')

    const activeWithWorkers = makeTrack({
      status: 'active',
      in_progress: 2,
      active_workers: [{ session_id: 'w1', bead: 'alpha-e1.2', title: 'Worker 1', active: true, remote: false }],
    })
    assert.equal(trackStatusTone(activeWithWorkers), 'live')
    assert.equal(trackShouldPulse(activeWithWorkers), true)
    assert.equal(formatTrackStatusWord(activeWithWorkers), 'working')

    const twoWorkers = makeTrack({
      status: 'active',
      active_workers: [
        { session_id: 'w1', bead: 'a1', title: 'W1', active: true, remote: false },
        { session_id: 'w2', bead: 'a2', title: 'W2', active: true, remote: true },
      ],
    })
    assert.equal(formatTrackStatusWord(twoWorkers), '2 working')

    const waitingTrack = makeTrack({ status: 'waiting', waiting: 3, blocked: 0 })
    assert.equal(trackStatusTone(waitingTrack), 'muted')
    assert.equal(trackShouldPulse(waitingTrack), false)
    assert.equal(formatTrackStatusWord(waitingTrack), 'up next')

    const needsDecision = makeTrack({ status: 'needs_decision' })
    assert.equal(trackStatusTone(needsDecision), 'attn')
    assert.equal(trackShouldPulse(needsDecision), false)
    assert.equal(formatTrackStatusWord(needsDecision), 'Needs you')

    const blocked = makeTrack({ status: 'blocked', blocked: 2 })
    assert.equal(trackStatusTone(blocked), 'risk')
    assert.equal(trackShouldPulse(blocked), false)
    assert.equal(formatTrackStatusWord(blocked), '2 blocked')

    const verifying = makeTrack({ status: 'verifying_dev', verifying_dev: true, done: 4, total: 4 })
    assert.equal(trackStatusTone(verifying), 'muted')
    assert.equal(formatTrackStatusWord(verifying), 'verifying DEV')

    const nowMs = Date.parse('2026-12-10T20:45:00Z')
    const shipped = makeTrack({ status: 'shipped', shipped_at: '2026-12-10T20:15:00Z' })
    assert.equal(trackStatusTone(shipped), 'muted')
    assert.equal(formatTrackStatusWord(shipped, nowMs), 'shipped 30m')
  })

  it('caps visible tracks at 5 unless expanded and separates >24h completed tracks', () => {
    const tracks = Array.from({ length: 8 }, (_, idx) => makeTrack({ id: `t-${idx}`, name: `Track ${idx}` }))
    const older = [makeTrack({ id: 'old-1', name: 'Old Track', status: 'shipped' })]
    const product = makeProduct({ tracks, recently_completed_tracks: older })

    const collapsed = partitionProductTracks(product, false, false)
    assert.equal(collapsed.visibleTracks.length, VISIBLE_TRACKS_LIMIT)
    assert.equal(collapsed.visibleTracks.length, 5)
    assert.equal(collapsed.overflowCount, 3)
    assert.equal(collapsed.completedOlderTracks.length, 1)

    const withAllAndOld = partitionProductTracks(product, true, true)
    assert.equal(withAllAndOld.visibleTracks.length, 9)
    assert.equal(withAllAndOld.visibleTracks[8].id, 'old-1')
  })

  it('partitions top 2 non-platform products into primary 2-col grid and others below', () => {
    const p1 = makeProduct({ repo: 'acme-app', product_name: 'Product Alpha', is_platform: false })
    const p2 = makeProduct({ repo: 'acme-data', product_name: 'Product Beta', is_platform: false })
    const p3 = makeProduct({ repo: 'acme-infra', product_name: 'Platform', is_platform: true })
    const p4 = makeProduct({ repo: 'acme-docs', product_name: 'Docs', is_platform: false })

    const { primaryProducts, secondaryProducts } = partitionProductsLayout([p3, p1, p2, p4])
    assert.deepEqual(
      primaryProducts.map((p) => p.repo),
      ['acme-app', 'acme-data'],
    )
    assert.deepEqual(
      secondaryProducts.map((p) => p.repo),
      ['acme-infra', 'acme-docs'],
    )
  })

  it('parses and formats track deep links safely', () => {
    const t = makeTrack({ id: 'streaming-telemetry', repo: 'acme-app' })
    const p = makeProduct({ repo: 'acme-app', tracks: [t] })
    const key = trackDeepLinkKey('acme-app', 'streaming-telemetry')
    assert.equal(key, 'acme-app:streaming-telemetry')
    const hit = parseTrackDeepLink(key, [p])
    assert.equal(hit?.track.id, 'streaming-telemetry')
    assert.equal(hit?.product.repo, 'acme-app')
    assert.equal(parseTrackDeepLink('missing:x', [p]), null)
    assert.equal(parseTrackDeepLink('invalid', [p]), null)
  })

  it('resolves agy and lead session targets accurately; the agy fallback is opt-in', () => {
    const products = [
      makeProduct({
        repo: 'acme-app',
        agy_target: 'alpha:agy',
        lead_target: 'alpha:oc',
        tracks: [makeTrack({ epic_ids: ['alpha-e1'] })],
      }),
    ]
    const leads: LeadRow[] = [
      { slug: 'beta', lead: 'lead-beta', repo: 'acme-data', agy_alias: 'beta:agy', status: 'idle', summary: '', age: '' },
    ]
    const targets: ReviewTarget[] = [
      { target_name: 'alpha:oc', window_label: 'alpha', block_id: 'b1', app: 'opencode', state: 'idle' },
      { target_name: 'alpha:agy', window_label: 'alpha', block_id: 'b2', app: 'antigravity', state: 'idle', delivery_mode: 'agy-acp' },
      { target_name: 'beta:oc', window_label: 'beta', block_id: 'b3', app: 'opencode', state: 'idle' },
      { target_name: 'beta:agy', window_label: 'beta', block_id: 'b4', app: 'antigravity', state: 'idle', delivery_mode: 'agy-acp' },
      { target_name: 'lumen-park:agy', window_label: 'lumen-park', block_id: 'b5', app: 'antigravity', state: 'idle', delivery_mode: 'agy-acp' },
    ]

    assert.deepEqual(
      resolveScopeChatTarget({ role: 'agy', repo: 'acme-app', products, targets, leads }),
      { targetName: 'alpha:agy', displayLabel: 'acme-app · agy' },
    )
    assert.deepEqual(
      resolveScopeChatTarget({ role: 'lead', repo: 'acme-app', products, targets, leads }),
      { targetName: 'alpha:oc', displayLabel: 'acme-app · lead' },
    )
    assert.deepEqual(
      resolveScopeChatTarget({ role: 'agy', repo: 'acme-data', products, targets, leads }),
      { targetName: 'beta:agy', displayLabel: 'acme-data · agy' },
    )
    // Default: no hard-coded fallback; an unknown repo takes the first available agy target.
    assert.deepEqual(
      resolveScopeChatTarget({ role: 'agy', repo: 'unknown-repo', products, targets, leads }),
      { targetName: 'alpha:agy', displayLabel: 'alpha · agy' },
    )
    // Configured fallback wins when it names a live target...
    assert.deepEqual(
      resolveScopeChatTarget({ role: 'agy', repo: 'unknown-repo', products, targets, leads, fallbackAgyTarget: 'lumen-park:agy' }),
      { targetName: 'lumen-park:agy', displayLabel: 'lumen-park · agy' },
    )
    // ...and is ignored when it does not.
    assert.deepEqual(
      resolveScopeChatTarget({ role: 'agy', repo: 'unknown-repo', products, targets, leads, fallbackAgyTarget: 'ghost:agy' }),
      { targetName: 'alpha:agy', displayLabel: 'alpha · agy' },
    )
    assert.equal(
      resolveRepoShortNameForItem({ beadId: 'alpha-e1', products, leads }),
      'acme-app',
    )
    assert.equal(
      resolveRepoShortNameForItem({ lead: 'lead-beta', products, leads }),
      'acme-data',
    )
    assert.equal(resolveProductDisplayName('acme-app', products), 'Product Alpha')
    assert.equal(resolveProductDisplayName('unknown-repo', products), 'unknown-repo')
  })

  it('shows a lead display_name on chip labels while every resolver stays keyed on the canonical repo', () => {
    const leads: LeadRow[] = [
      {
        slug: 'beta',
        lead: 'lead-beta',
        repo: 'acme-data',
        agy_alias: 'beta:agy',
        status: 'idle',
        summary: '',
        age: '',
        display_name: 'Acme Data Platform',
      },
      { slug: 'gamma', lead: 'lead-gamma', repo: 'acme-gamma', status: 'idle', summary: '', age: '' },
    ]
    const products: ProductScope[] = []
    // The display wrapper: a renamed lead, an unrenamed one, an unknown repo.
    // A configured lead display_name is the terminal display step and wins over a product
    // scope name; without one, the product name, then the bare repo, are the fallbacks. It
    // never changes the `repo` flowing into chips.
    assert.equal(resolveProductDisplayName('acme-data', products), 'acme-data', 'no leads passed: unchanged')
    assert.equal(resolveProductDisplayName('acme-data', products, leads), 'Acme Data Platform')
    assert.equal(resolveProductDisplayName('acme-gamma', products, leads), 'acme-gamma', 'unrenamed lead: bare repo')
    assert.equal(resolveProductDisplayName('unknown-repo', products, leads), 'unknown-repo')
    assert.equal(resolveProductDisplayName('', products, leads), 'Workspace')
    const named: ProductScope[] = [
      { repo: 'acme-data', product_name: 'Data Product', tracks: [], recently_completed_tracks: [], unmapped_active: [] } as ProductScope,
      { repo: 'acme-gamma', product_name: 'Gamma Product', tracks: [], recently_completed_tracks: [], unmapped_active: [] } as ProductScope,
    ]
    assert.equal(resolveProductDisplayName('acme-data', named, leads), 'Acme Data Platform', 'configured lead display_name wins over product scope name')
    assert.equal(resolveProductDisplayName('acme-data', named), 'Data Product', 'without leads the product scope name is used')
    assert.equal(resolveProductDisplayName('acme-gamma', named, leads), 'Gamma Product', 'unrenamed lead falls back to the product scope name')
    assert.equal(repoDisplayName('acme-data', leads), 'Acme Data Platform')
    assert.equal(repoDisplayName('acme-gamma', leads), 'acme-gamma', 'unset -> canonical repo')
    assert.equal(repoDisplayName('unknown-repo', leads), 'unknown-repo', 'unknown -> untouched')
    assert.equal(repoDisplayName('', leads), '')
    // The resolvers themselves are routing: they never return the display name.
    const byLead = resolveRepoShortNameForItem({ repo: '', lead: 'lead-beta', products, leads })
    assert.equal(byLead, 'acme-data')
    const bySlug = resolveRepoShortNameForItem({ repo: '', lead: 'beta', products, leads })
    assert.equal(bySlug, 'acme-data')
    // A Bead whose metadata names the display label does not resolve to the repo (not a key).
    assert.equal(resolveRepoShortNameForItem({ repo: '', lead: 'Acme Data Platform', products, leads }), 'Acme Data Platform')
    // Chat-target resolution by canonical repo lands on the renamed lead's agy session.
    const other: ReviewTarget = {
      target_name: 'gamma:agy', window_label: 'gamma', block_id: 'b9', app: 'antigravity', state: 'idle', delivery_mode: 'agy-acp',
    }
    const targets: ReviewTarget[] = [
      other,
      { target_name: 'beta:agy', window_label: 'beta', block_id: 'b4', app: 'antigravity', state: 'idle', delivery_mode: 'agy-acp' },
    ]
    const resolved = resolveScopeChatTarget({ role: 'agy', repo: 'acme-data', products, leads, targets })
    assert.equal(resolved?.targetName, 'beta:agy')
    assert.equal(resolved?.displayLabel, 'Acme Data Platform · agy', 'the resolved label shows the display name')
    // The display name is NOT a key: it does not select the renamed lead. (An unknown repo falls
    // through to the first desired target, the pre-existing opt-in fallback, i.e. the other lead.)
    const byDisplayName = resolveScopeChatTarget({ role: 'agy', repo: 'Acme Data Platform', products, leads, targets })
    assert.equal(byDisplayName?.targetName, 'gamma:agy', 'fell through to the other lead, not the renamed one')
  })

  it('sorts child tasks deterministically by status then natural alphanumeric ID', () => {
    const sorted = sortScopeChildren([
      { id: 'demo-100.10', title: 'T10', status: 'closed', priority: 1 },
      { id: 'demo-100.2', title: 'T2', status: 'closed', priority: 1 },
      { id: 'demo-100.5', title: 'T5', status: 'open', priority: 1 },
      { id: 'demo-100.3', title: 'T3', status: 'blocked', priority: 1 },
      { id: 'demo-100.4', title: 'T4', status: 'in_progress', priority: 1 },
      { id: 'demo-100.1', title: 'T1', status: 'closed', priority: 1 },
    ])
    assert.deepEqual(
      sorted.map((c) => c.id),
      ['demo-100.4', 'demo-100.3', 'demo-100.5', 'demo-100.1', 'demo-100.2', 'demo-100.10'],
    )
  })

  it('builds, deduplicates, and serializes multi-select composer context chips', () => {
    const tr = makeTrack({
      id: 'streaming',
      name: 'Speed & Streaming',
      done: 3,
      total: 4,
      latest_proof: 'DEV 12/12 passing',
      next_milestone: 'Rollout canary',
    })
    const q: QueueItem = {
      id: 'demo-g1',
      section: 'NEEDS',
      priority: 1,
      title: 'Approve queue threshold',
      age: '14m',
      lead: 'acme-app',
      owner: 'acme-app',
      needs_you: true,
      ask_headline: 'Approve worker retry cap',
      rec: 'Raise cap to 4 retries',
      blocked_work: [{ id: 'alpha-e2', title: 'Retry engine' }],
    }
    const al: SoftAlert = {
      key: 'pool:worker-1',
      summary: 'Worker stalled 18m',
      action: 'Inspect container logs',
      source: 'pool-watchdog',
      repo: 'acme-data',
      bead: 'beta-105',
      severity: 'warn',
      status: 'active',
      updated_at: '2026-12-10T20:00:00Z',
    }

    const cTrack = trackToContextChip(tr)
    const cEpic = epicToContextChip({ id: 'alpha-e1', title: 'Core stream', status: 'in_progress' }, 'acme-app')
    const cDecision = decisionToContextChip(q, 'acme-app')
    const cBlocker = blockerToContextChip(al, 'acme-data')

    assert.equal(formatContextChipLabel(cTrack), 'Speed & Streaming · 3/4')
    assert.equal(cDecision.recommendation, 'Raise cap to 4 retries')
    assert.equal(cBlocker.beadIds?.[0], 'beta-105')

    const deduped = dedupeContextChips([cTrack, cDecision, cTrack, cBlocker, cEpic])
    assert.equal(deduped.length, 4)

    const singleHeader = formatContextPromptHeader([cDecision])
    assert.match(singleHeader, /^\[Context: decision \(acme-app\) — Approve worker retry cap \(demo-g1\)\]/)
    assert.match(singleHeader, /Beads: demo-g1, alpha-e2/)
    assert.match(singleHeader, /Rec\/Action: Raise cap to 4 retries/)

    const multiHeader = formatContextPromptHeader(deduped)
    const lines = multiHeader.split('\n')
    assert.equal(lines.length, 4)
    assert.match(lines[0], /4 selected items/)
    assert.match(lines[1], /\[track\] Speed & Streaming/)
  })

  it('consolidates primary navigation into 4 views while mapping legacy routes cleanly', () => {
    assert.deepEqual(parseHash('#/'), { name: 'home' })
    assert.deepEqual(parseHash('#/issues'), { name: 'issues', filter: 'active' })
    assert.deepEqual(parseHash('#/issues?filter=focus'), { name: 'issues', filter: 'focus' })
    assert.deepEqual(parseHash('#/issues?filter=all'), { name: 'issues', filter: 'all' })
    assert.deepEqual(parseHash('#/work'), { name: 'issues', filter: 'active' })
    assert.deepEqual(parseHash('#/triage'), { name: 'issues', filter: 'triage' })
    assert.deepEqual(parseHash('#/all'), { name: 'issues', filter: 'all' })
    assert.deepEqual(parseHash('#/needs'), { name: 'needs' })
    assert.deepEqual(parseHash('#/needs-you'), { name: 'needs' })
    assert.deepEqual(parseHash('#/needs/demo-g1'), { name: 'needs', id: 'demo-g1' })
    assert.deepEqual(parseHash('#/fleet?tab=evals'), { name: 'fleet', tab: 'evals' })
    assert.deepEqual(parseHash('#/s/acme-app%3Aagy'), { name: 'session', target: 'acme-app:agy' })

    assert.equal(routeHash({ name: 'issues', filter: 'focus' }), '#/issues?filter=focus')
    assert.equal(routeHash({ name: 'issues', filter: 'active' }), '#/issues')
  })

  it('a track deep link opens Issues scoped to that track, and round-trips through the hash', () => {
    // A brief's drill-in. The old `#/?track=` link went to a Home drawer that is no longer rendered.
    assert.deepEqual(parseHash('#/issues?track=acme-app%3Astreaming-telemetry'), {
      name: 'issues',
      filter: 'all',
      track: 'acme-app:streaming-telemetry',
    })
    const route = { name: 'issues', filter: 'all', track: 'acme-app:streaming-telemetry' } as const
    assert.equal(routeHash(route), '#/issues?track=acme-app%3Astreaming-telemetry')
    assert.deepEqual(parseHash(routeHash(route)), route, 'what one side writes, the other reads back')
    // The retired Home shape is no longer a route: it reads as plain Home, never as a dead deep link.
    assert.deepEqual(parseHash('#/?track=acme-app%3Astreaming-telemetry'), { name: 'home' })
    assert.equal(routeHash({ name: 'home' }), '#/')
    // A track param wins over the filter: the scope only exists on the All list.
    assert.deepEqual(parseHash('#/issues?filter=focus&track=a%3Ab'), { name: 'issues', filter: 'all', track: 'a:b' })
    // Clearing the scope stays on the All list, with no track left in the hash to re-open one.
    assert.equal(routeHash({ name: 'issues', filter: 'all' }), '#/issues?filter=all')
    assert.deepEqual(parseHash(routeHash({ name: 'issues', filter: 'all' })), { name: 'issues', filter: 'all' })
  })

  it('resolves a track deep link to the scope Issues opens on: the track, its name, and its own issue ids', () => {
    const products = [
      {
        repo: 'acme-app',
        tracks: [
          { id: 'streaming', name: 'Streaming telemetry', children: [{ id: 'bd-1' }, { id: 'bd-2' }] },
          { id: 'empty', name: 'Nothing filed yet', children: [] },
        ],
        recently_completed_tracks: [{ id: 'shipped', name: 'Shipped thing', children: [{ id: 'bd-9' }] }],
      },
    ] as unknown as ProductScope[]
    assert.deepEqual(trackScopeFor('acme-app:streaming', products), {
      key: 'acme-app:streaming',
      label: 'Streaming telemetry',
      issueIds: new Set(['bd-1', 'bd-2']),
    })
    // A track with nothing filed is still a real scope (it opens on an empty list), not a dead link.
    assert.deepEqual(trackScopeFor('acme-app:empty', products), { key: 'acme-app:empty', label: 'Nothing filed yet', issueIds: new Set() })
    // Recently completed tracks are reachable too, the way the old drawer's deep link allowed.
    assert.deepEqual(trackScopeFor('acme-app:shipped', products)?.issueIds, new Set(['bd-9']))
    // Unknown repo, unknown track, or a malformed key: no scope, and Issues falls back to every issue.
    assert.equal(trackScopeFor('acme-data:streaming', products), null)
    assert.equal(trackScopeFor('acme-app:nope', products), null)
    assert.equal(trackScopeFor('nocolon', products), null)
    assert.equal(trackScopeFor(undefined, products), null)
    assert.equal(trackScopeFor('acme-app:streaming', undefined), null)
  })

  it('keeps 1-click Discuss with agy buttons and Composer Context Chips wired across views', () => {
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
    const homeSrc = read('../src/views/HomeView.tsx')
    const needsSrc = read('../src/views/NeedsView.tsx')
    const askSrc = read('../src/components/AskView.tsx')
    const feedSrc = read('../src/shell/FeedDrawer.tsx')
    const sidebarSrc = read('../src/shell/Sidebar.tsx')
    const tabBarSrc = read('../src/shell/TabBar.tsx')
    const agyCompSrc = read('../src/components/AgyComposer.tsx')
    const rexSrc = read('../src/components/RexTerminalPane.tsx')

    for (const src of [homeSrc, needsSrc, askSrc, feedSrc]) {
      assert.ok(src.includes('Discuss with '), 'missing 1-click Discuss with <repo> · agy button')
      assert.ok(src.includes('· agy'), 'missing · agy button label')
    }
    assert.ok(homeSrc.includes('drawer-quick-ask-input') && homeSrc.includes('initialPrompt'))
    assert.ok(agyCompSrc.includes('agy-context-chip') && agyCompSrc.includes('formatContextPromptHeader') && agyCompSrc.includes('pendingAutoSubmitByTarget'))
    assert.ok(rexSrc.includes('agy-context-chip') && rexSrc.includes('formatContextPromptHeader') && rexSrc.includes('pendingAutoSubmitByTarget'))
    assert.ok(sidebarSrc.includes("'home'") && sidebarSrc.includes("'session'") && sidebarSrc.includes("'fleet'") && sidebarSrc.includes("'issues'"))
    assert.ok(tabBarSrc.includes('Issues') && !tabBarSrc.includes("'Triage'"))
  })

  it('marks product summaries >= 26h old as stale, strips redundant prefixes on callouts, and classifies founder vs ops alerts', () => {
    assert.equal(STALE_SUMMARY_SECONDS, 26 * 3600)
    assert.equal(isProductSummaryStale({ summary_stale: false, summary_age_seconds: 2 * 3600 }), false)
    assert.equal(isProductSummaryStale({ summary_stale: false, summary_age_seconds: 25 * 3600 }), false)
    assert.equal(isProductSummaryStale({ summary_stale: false, summary_age_seconds: 26 * 3600 }), true)
    assert.equal(isProductSummaryStale({ summary_stale: true, summary_age_seconds: null }), true)
    assert.equal(isProductSummaryStale({ summary_stale: false, summary_age_seconds: null }), false)

    // Brief time formatting in PT
    const nowRef = Date.parse('2026-12-12T18:00:00Z') // 10:00 AM PST
    assert.equal(formatBriefTime('2026-12-12T17:59:30Z', nowRef), 'just now')
    assert.equal(formatBriefTime('2026-12-12T14:15:00Z', nowRef), '6:15 AM')
    assert.equal(formatBriefTime('2026-12-11T14:15:00Z', nowRef), 'Yesterday 6:15 AM')
    assert.equal(formatBriefTime('2026-12-09T14:15:00Z', nowRef), 'Dec 9')

    // Routine tracks return null so Home rows stay clean.
    for (const status of ['active', 'waiting', 'queued', 'verifying_dev', 'shipped'] as const) {
      assert.equal(
        resolveTrackAttentionCallout(
          makeTrack({ status, latest_proof: 'DEV 55a123049', next_milestone: 'Ship follow-up' }),
        ),
        null,
      )
    }

    // Blocked track produces a single clean inline reason without redundant "Blocked:" prefix.
    const blockedFromAlert = resolveTrackAttentionCallout(
      makeTrack({
        status: 'blocked',
        alerts: [{ key: 'a1', bead: 'alpha-9', severity: 'warn', summary: '· Blocked: Waiting on staging cert' }],
        next_milestone: 'Deploy staging',
      }),
    )
    assert.deepEqual(blockedFromAlert, {
      kind: 'blocked',
      text: 'Waiting on staging cert',
    })

    const blockedFromMilestone = resolveTrackAttentionCallout(
      makeTrack({
        status: 'blocked',
        alerts: [],
        children: [],
        next_milestone: '· Migrate worker queue schema',
      }),
    )
    assert.deepEqual(blockedFromMilestone, {
      kind: 'blocked',
      text: 'Migrate worker queue schema',
    })

    const decisionCallout = resolveTrackAttentionCallout(
      makeTrack({
        status: 'needs_decision',
        needs: [{ id: 'demo-g1', title: 'Approve retry cap increase' }],
      }),
    )
    assert.deepEqual(decisionCallout, {
      kind: 'needs_decision',
      text: 'Approve retry cap increase',
    })

    // Alert audience classification: worker-pool / warn alerts stay ops; explicit needs_founder or >30m flagship error escalates
    const flagship = makeProduct({
      repo: 'acme-app',
      is_platform: false,
      tracks: [makeTrack({ epic_ids: ['alpha-e1'] })],
    })
    const opsPool: SoftAlert = {
      version: 1,
      key: 'pool:1',
      severity: 'warn',
      status: 'active',
      source: 'worker-pool',
      repo: 'acme-app',
      bead: 'alpha-e1',
      summary: 'pool_full: worker pool full (set WORKER_POOL_ALLOW_LOCAL_FALLBACK=1)',
      action: 'Wait for slot',
      created_at: '2026-12-12T17:00:00Z',
      updated_at: '2026-12-12T17:55:00Z',
      resolved_at: null,
      ttl_seconds: 3600,
    }
    assert.equal(alertAudience(opsPool, [flagship], nowRef), 'ops')
    assert.equal(formatOpsAlertHeadline(opsPool), 'worker pool full')
    assert.equal(alertAudience({ ...opsPool, needs_founder: true }, [flagship], nowRef), 'founder')
    assert.equal(
      alertAudience({ ...opsPool, severity: 'error', source: 'lead-alpha', created_at: '2026-12-12T17:00:00Z' }, [flagship], nowRef),
      'founder',
    )
  })

  it('paints child rows red only when blocker_tier is red and keeps non-gated blocked rows muted (bd-hsq8i)', () => {
    assert.equal(childStatusTone({ status: 'blocked', blocker_tier: 'red' }), 'risk')
    assert.equal(formatChildStatusLabel({ status: 'blocked', blocker_tier: 'red' }), 'blocked')

    assert.equal(childStatusTone({ status: 'open', blocker_tier: 'red' }), 'risk')
    assert.equal(formatChildStatusLabel({ status: 'open', blocker_tier: 'red' }), 'blocked')

    assert.equal(childStatusTone({ status: 'blocked', blocker_tier: 'muted' }), 'muted')
    assert.equal(formatChildStatusLabel({ status: 'blocked', blocker_tier: 'muted' }), 'waiting')

    assert.equal(childStatusTone({ status: 'blocked' }), 'muted')
    assert.equal(formatChildStatusLabel({ status: 'blocked' }), 'blocked')

    assert.equal(childStatusTone({ status: 'in_progress' }), 'live')
    assert.equal(formatChildStatusLabel({ status: 'in_progress' }), 'in progress')

    // Track attention callout prefers red blocker child over muted blocked child
    const callout = resolveTrackAttentionCallout(
      makeTrack({
        status: 'blocked',
        alerts: [],
        children: [
          { id: 'c1', title: 'Muted internal dep', status: 'blocked', blocker_tier: 'muted' },
          { id: 'c2', title: 'Gate-held release step', status: 'open', blocker_tier: 'red' },
        ],
      }),
    )
    assert.deepEqual(callout, { kind: 'blocked', text: 'Gate-held release step' })
  })
})
