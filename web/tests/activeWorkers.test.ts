/**
 * Active Workers + worker stats (sidebar without the leads tree).
 *
 * Every value comes from a payload Amaryl already serves: worker rows from the
 * lead targets (`workers`), slot capacity from `/api/usage`, board titles from
 * `/api/board`. A stat with no source is omitted, never hard-coded.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  CAPACITY_STATE_LABELS,
  RECENT_LIMIT,
  STALE_WORKER_MS,
  buildActiveWorkers,
  deriveWorkerCapacity,
  elapsedLabel,
  harnessPill,
  modelText,
  type ActiveWorkerInput,
} from '../src/shell/activeWorkersModel.ts'
import { REPO_HUE_PALETTE, buildRepoGroups } from '../src/shell/sidebarRepoModel.ts'
import { buildQuotaPoolMetrics } from '../src/shell/sidebarRailModel.ts'
import type { LeadRow, ReviewTarget, UsageResponse, WorkerSession } from '../src/types.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const read = (p: string) => readFileSync(fileURLToPath(new URL(`../src/${p}`, import.meta.url)), 'utf-8')

// Rendered for real: the empty state is a claim about what the founder reads, not only about the model.
const { ActiveWorkers, RailPrefsProvider } = (await loadTsx('src/shell/ActiveWorkers.tsx')) as {
  ActiveWorkers: (p: never) => unknown
  RailPrefsProvider: (p: never) => unknown
}

const T0 = Date.parse('2026-06-01T12:00:00Z')
const at = (minAgo: number) => new Date(T0 - minAgo * 60_000).toISOString()

const oc = (repo: string, workers: WorkerSession[], extra: Partial<ReviewTarget> = {}): ReviewTarget => ({
  target_name: `${repo}:oc`,
  window_label: repo,
  block_id: `oc-${repo}`,
  app: 'opencode',
  state: 'idle',
  delivery_mode: 'opencode-http',
  session_id: `ses_${repo}`,
  session_url: `/session/ses_${repo}`,
  directory: `/fixtures/${repo}`,
  workers,
  ...extra,
})
const agy = (repo: string): ReviewTarget => ({
  target_name: `${repo}:agy`,
  window_label: repo,
  block_id: `acp-${repo}`,
  app: 'antigravity',
  state: 'idle',
  delivery_mode: 'agy-acp',
})
const w = (id: string, repo: string, extra: Partial<WorkerSession> = {}): WorkerSession => ({
  session_id: id,
  bead: `fx-${id}`,
  title: `worker fx-${id}`,
  active: true,
  session_url: `/session/${id}`,
  updated_at: at(30),
  worker_host: 'lab-1',
  worker_backend: 'opencode',
  ...extra,
})

const REPOS = ['lumen-park', 'quill-ferry', 'orchid-bay']
const web = [
  oc('lumen-park', [w('a', 'lumen-park'), w('b', 'lumen-park', { active: false, updated_at: at(400) })]),
  oc('quill-ferry', [w('c', 'quill-ferry', { needs_attention: 'permission', updated_at: at(4) }), w('d', 'quill-ferry', { worker_host: 'lab-2', updated_at: at(150) })]),
  oc('orchid-bay', [w('e', 'orchid-bay', { active: false, worker_state: 'failed', updated_at: at(2000) })]),
]
const loneAgy = REPOS.map(agy)
const model = (over: Partial<ActiveWorkerInput> = {}): ActiveWorkerInput => ({
  web,
  loneAgy,
  cfHarness: [],
  remotePoolGroups: [],
  agyPeer: (n) => loneAgy.find((a) => a.target_name === n.replace(':oc', ':agy')),
  leadRow: () => undefined,
  config: { repos: REPOS } as never,
  issueTitle: () => undefined,
  nowMs: T0,
  ...over,
})

test('active workers: every running worker is a row, most urgent first, with its repo hue', () => {
  const out = buildActiveWorkers(model())
  assert.deepEqual(
    out.running.map((r) => [r.key, r.needsYou]),
    [
      ['worker:c', true],
      ['worker:a', false],
      ['worker:d', false],
    ],
  )
  const hues = out.running.map((r) => r.repoHue)
  // lumen-park is the first configured repo, quill-ferry the second.
  assert.equal(hues[0], REPO_HUE_PALETTE[1])
  assert.equal(hues[1], REPO_HUE_PALETTE[0])
  assert.equal(out.running[0].repo, 'quill-ferry')
  assert.equal(out.running[1].repo, 'lumen-park')
})

test('active workers: needs-you is amber, everything else is not; a failed worker is not "running"', () => {
  const out = buildActiveWorkers(model())
  assert.deepEqual(out.running.filter((r) => r.needsYou).map((r) => r.key), ['worker:c'])
  // Non-running workers never appear as running rows.
  assert.equal(out.running.some((r) => ['worker:b', 'worker:e'].includes(r.key)), false)
  // Recent = most recently finished first: b (400m ago) before e (2000m ago).
  assert.deepEqual(out.recent.map((r) => [r.key, r.state]), [
    ['worker:b', 'done'],
    ['worker:e', 'failed'],
  ])
})

test('active workers: the summary counts the workers on the books and lists only the exceptions by default', () => {
  const out = buildActiveWorkers(model())
  // c waits on a permission: the one exception; a and d are healthy and hidden behind the summary.
  assert.deepEqual(out.attention.map((r) => r.key), ['worker:c'])
  assert.equal(out.workerCount, 3)
  assert.equal(out.summaryText, '3 workers · 1 needs attention')
  // A worker still on the books that stalled is an exception too, and never folds into Recent.
  const stalled = w('s', 'orchid-bay', { worker_state: 'stalled' })
  const out2 = buildActiveWorkers(model({ web: [oc('orchid-bay', [w('live', 'orchid-bay'), stalled, w('gone', 'orchid-bay', { active: false })])] }))
  assert.deepEqual(out2.attention.map((r) => [r.key, r.needsYou, r.note]), [['worker:s', false, 'stalled']])
  assert.equal(out2.summaryText, '2 workers · 1 needs attention')
  assert.deepEqual(out2.recent.map((r) => r.key), ['worker:gone'], 'a stalled worker is not Recent')
  const ok = buildActiveWorkers(model({ web: [oc('orchid-bay', [w('live', 'orchid-bay')])] }))
  assert.deepEqual(ok.attention, [])
  assert.equal(ok.summaryText, '1 worker · all healthy')
})

test('active workers: no worker on the books is exactly one empty-state line, owned by the section', () => {
  const out = buildActiveWorkers(model({ web: [oc('orchid-bay', [])] }))
  assert.deepEqual(out.running, [])
  assert.equal(out.workerCount, 0)
  // The summary stays the count line: `0 workers`, not a health claim about workers that are not there.
  assert.equal(out.summaryText, '0 workers · all healthy')

  /** The section, rendered for real at a stored fold choice (the default is collapsed). */
  const render = (emptyText: string, workersOpen: boolean) =>
    renderToStaticMarkup(
      createElement(
        RailPrefsProvider as never,
        { prefs: workersOpen ? { workers: true } : {}, toggle: () => {} } as never,
        createElement(ActiveWorkers as never, {
          running: out.running,
          attention: out.attention,
          summaryText: out.summaryText,
          panes: { slots: [], activeSlot: -1, onScreenSlot: () => false } as never,
          onOpenSession: () => {},
          onOpenFleet: () => {},
          emptyText,
        } as never),
      ),
    )

  for (const open of [false, true]) {
    const html = render('No workers running', open)
    assert.match(html, /data-testid="active-workers"/)
    assert.equal(html.includes(`aria-expanded="${open}"`), true, `aria-expanded should be ${open}`)
    // The section owns its empty state: exactly one line, folded or not, and no Fleet link with nothing to list.
    assert.equal((html.match(/No workers running/g) || []).length, 1, `workers ${open ? 'expanded' : 'collapsed'}: one empty-state line`)
    assert.doesNotMatch(html, /data-testid="view-in-fleet"/)
  }
  // The line is whatever the sidebar names for the session inventory; the section never invents a second wording.
  const connecting = render('Connecting…', false)
  assert.match(connecting, /Connecting…/)
  assert.doesNotMatch(connecting, /No workers running/)
  // An empty wording draws no line: the sidebar passes it when the OpenCode-down banner already explains the state.
  assert.doesNotMatch(render('', false), /<p[\s>]/)

  // The Sidebar adds no second line under the section: it hands the wording over and the section draws it.
  const sidebar = read('shell/Sidebar.tsx')
  const workers = sidebar.indexOf('<ActiveWorkers')
  assert.ok(workers >= 0)
  const after = sidebar.slice(workers, sidebar.indexOf('<WorkerStats', workers))
  assert.match(after, /emptyText=/, 'the sidebar passes the empty-state wording to the section')
  assert.doesNotMatch(after, /<p[\s>]/, 'Sidebar renders its own empty-state paragraph beside the section')
})

test('active workers: a per-repo stat row shows a lead display_name; data-repo, title and the model stay canonical', async () => {
  const { WorkerStats } = (await loadTsx('src/shell/WorkerStats.tsx')) as { WorkerStats: (p: never) => unknown }
  const usage = { compute: { colab: { available: true, remote_active_workers: 3, remote_capacity: 8 } } } as never
  const base = buildActiveWorkers(model(), usage)
  // The model is unchanged: `repo` is the canonical key, with no display field bolted on.
  assert.deepEqual(base.perRepo, [
    { repo: 'lumen-park', running: 1 },
    { repo: 'quill-ferry', running: 2 },
  ])
  const row: LeadRow = {
    slug: 'lumen-park', lead: 'lead-lumen', repo: 'lumen-park', state: 'idle', receipt_age: '',
    active_workers_estimate: false, stale_workers: 0, is_stale: false, current: null, display_name: 'Lumen Park Studio',
  }
  const renderHtml = (leadRow?: (name: string) => LeadRow | undefined) =>
    String(
      renderToStaticMarkup(
        createElement(WorkerStats as never, {
          model: base,
          pool: buildQuotaPoolMetrics(null),
          tall: true, // a tall desktop sidebar opens the stats, so the per-repo rows are in the markup
          leadRow,
          onOpenUsage: () => {},
        } as never),
      ),
    )
  const html = renderHtml((name) => (name.replace(/:(oc|agy)$/, '') === 'lumen-park' ? row : undefined))
  const statRow = /<div\b[^>]*data-stat="repo-count"[^>]*data-repo="lumen-park"[^>]*>([\s\S]*?)<\/div>/.exec(html)
  assert.ok(statRow, 'the lumen-park stat row renders')
  assert.match(statRow[0], /Lumen Park Studio/, 'the visible text is the display name')
  assert.match(statRow[0], /title="1 running in lumen-park"/, 'the title keeps the canonical repo')
  // The other repo, and the whole component without a lead lookup, are untouched.
  assert.match(html, />quill-ferry</)
  assert.doesNotMatch(renderHtml(), /Lumen Park Studio/)
})

test('worker stats: lead capacity shows coding, PRs in CI and deferred holds as their own rows beside the pool slots', async () => {
  const { WorkerStats } = (await loadTsx('src/shell/WorkerStats.tsx')) as { WorkerStats: (p: never) => unknown }
  const usage = { compute: { colab: { available: true, remote_active_workers: 5, remote_capacity: 8 } } } as never
  const base = buildActiveWorkers(model(), usage)
  const row = (slug: string, over: Partial<LeadRow>): LeadRow => ({
    slug, lead: `lead-${slug}`, state: 'working', receipt_age: '', active_workers_estimate: true,
    stale_workers: 0, is_stale: false, current: null, ...over,
  })
  // Counts are chosen so no two are equal and none is zero or one: a row that summed two
  // counts, or borrowed the pool's slot figures, cannot read right by accident.
  const leads = [
    row('lumen-park', { coding_workers: 4, pr_pending: 7, deferred_holds: 3, display_name: 'Lumen Park Studio' }),
    row('quill-ferry', { coding_workers: 6, pr_pending: 2, deferred_holds: 9 }),
  ]
  const html = String(
    renderToStaticMarkup(
      createElement(WorkerStats as never, {
        model: base,
        pool: buildQuotaPoolMetrics(usage as never),
        tall: true,
        leads,
        onOpenUsage: () => {},
      } as never),
    ),
  )
  const stat = (key: string) => {
    // The row is the element whose data-stat is exactly `key` and that has child parts.
    const m = new RegExp(`<[^>]*data-stat="${key}"[^>]*>((?:(?!<[^>]*data-stat="${key}").)*?)<span[^>]*>([^<]*)<`).exec(html)
    return m ? m[2].trim() : null
  }
  const value = (key: string) => {
    const m = new RegExp(`data-stat-value="${key}"[^>]*>(\\d+)<`).exec(html)
    return m ? m[1] : null
  }
  // The three totals, each under its own label: 4+6, 7+2, 3+9.
  assert.equal(stat('lead-coding'), 'Coding', 'the coding total has its own labelled row')
  assert.equal(stat('lead-pr-pending'), 'In CI', 'the PR wait total has its own labelled row')
  assert.equal(stat('lead-deferred'), 'Deferred', 'the deferred total has its own labelled row')
  assert.equal(value('lead-coding'), '10')
  assert.equal(value('lead-pr-pending'), '9')
  assert.equal(value('lead-deferred'), '12')
  // The pool's slots row is still the pool's, from /api/usage, not a lead count. (It keeps its
  // own established markup, `data-stat="slots"`, which the sidebar e2e reads.)
  assert.equal(stat('slots-row'), 'Slots')
  assert.match(html, /<span class="[^"]*" data-stat="slots">\s*5 \/ 8 slots\s*<\/span>/)
  // Per-lead breakdown rows, keyed on the slug, carry that lead's own counts in the totals'
  // order (coding · in CI · deferred). A row holds spans only, so it ends at its first `</div>`.
  const perLead = [...html.split('data-stat="lead-row"').slice(1)].map((chunk) => [
    /data-lead="([^"]+)"/.exec(chunk)?.[1] ?? '',
    chunk.slice(0, chunk.indexOf('</div>')),
  ])
  assert.equal(perLead.length, 2, 'one breakdown row per lead with work')
  const counts = (body: string) => [...body.matchAll(/data-count="([a-z]+)"[^>]*>(\d+)/g)].map((m) => `${m[1]}=${m[2]}`)
  assert.deepEqual(counts(perLead.find(([slug]) => slug === 'lumen-park')![1]), ['c=4', 'pr=7', 'd=3'])
  assert.deepEqual(counts(perLead.find(([slug]) => slug === 'quill-ferry')![1]), ['c=6', 'pr=2', 'd=9'])
  // The lead rows' numbers are read against a column header in the same order as the labelled
  // total rows, so no number depends on its position alone.
  const header = /data-stat="lead-header"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? ''
  assert.match(header, />Lead</)
  assert.match(header, /data-col="c"[^>]*>code</)
  assert.match(header, /data-col="pr"[^>]*>CI</)
  assert.match(header, /data-col="d"[^>]*>def</)
  // A lead is named by its display name when the board carries one.
  assert.match(html, /data-lead="lumen-park"[^>]*>[\s\S]*?Lumen Park Studio/)
})

test('worker stats: lead capacity rows are omitted when the board carries no lead counts, and never read as made-up zeros', async () => {
  const { WorkerStats } = (await loadTsx('src/shell/WorkerStats.tsx')) as { WorkerStats: (p: never) => unknown }
  const render = (leads: unknown) =>
    String(
      renderToStaticMarkup(
        createElement(WorkerStats as never, {
          model: buildActiveWorkers(model(), { compute: { colab: { available: true, remote_active_workers: 5, remote_capacity: 8 } } } as never),
          pool: buildQuotaPoolMetrics(null),
          tall: true,
          leads,
          onOpenUsage: () => {},
        } as never),
      ),
    )
  // No board lead rows (still loading, or a board from before the counts existed): no capacity rows.
  for (const leads of [undefined, null, [], [{ slug: 'old', lead: 'old-lane', active_workers: 2, active_workers_estimate: true }]]) {
    const html = render(leads)
    assert.doesNotMatch(html, /data-stat="lead-coding"|data-stat="lead-pr-pending"|data-stat="lead-deferred"|data-stat="lead-row"/, `no capacity rows for ${JSON.stringify(leads)}`)
  }
  // A lead whose counts are all zero adds no breakdown row: the rows are a breakdown of the totals.
  assert.doesNotMatch(render([{ slug: 'idle', lead: 'idle-lane', coding_workers: 0, pr_pending: 0, deferred_holds: 0 }]), /data-stat="lead-row"/)
})

test('worker stats: host row exposes full text in title and truncates instead of hard-clipping', async () => {
  const { WorkerStats } = (await loadTsx('src/shell/WorkerStats.tsx')) as { WorkerStats: (p: never) => unknown }
  const usage = {
    compute: {
      host: {
        available: true,
        label: 'lab-1',
        memory: { available: true, used_gb: 10, free_gb: 14, total_gb: 24, used_pct: 54 },
        cpu: { available: true, load_1m: 1, load_5m: 1, load_15m: 1, cores: 8, used_pct: 12 },
      },
      colab: { available: true, remote_active_workers: 0, remote_capacity: 0, max_capacity: 16 },
    },
  } as never
  const built = buildActiveWorkers(model(), usage)
  const html = String(
    renderToStaticMarkup(
      createElement(WorkerStats as never, {
        model: built,
        pool: buildQuotaPoolMetrics(usage),
        tall: true,
        onOpenUsage: () => {},
      } as never),
    ),
  )
  const hostRow = /<div\b[^>]*title="([^"]*)"[^>]*>\s*<span[^>]*>Host<\/span>[\s\S]*?data-stat="host">([\s\S]*?)<\/span>/.exec(html)
  assert.ok(hostRow, 'the host row renders')
  assert.match(hostRow[1], /lab-1 · RAM 54% · 14G free · CPU 12% · 8 cores/)
  assert.equal(hostRow[2].trim(), hostRow[1])
  const hostSpan = /<span\b[^>]*data-stat="host"[^>]*>/.exec(html)?.[0] ?? ''
  assert.match(hostSpan, /min-w-0/)
  assert.match(hostSpan, /truncate/)
  assert.doesNotMatch(hostSpan, /shrink-0/)
  assert.match(html, /data-stat="slots-row"[^>]*title="[^"]*0 warm \/ 16 max"/)
  assert.match(html, /data-stat="slots">\s*0 \/ 16 slots \(idle\)\s*</)
})

test('active workers: label is the bead title when the board knows it, else the bead id; host and elapsed from the payload', () => {
  const out = buildActiveWorkers(model({ issueTitle: (id) => (id === 'fx-c' ? 'Fixture permission gate' : undefined) }))
  assert.equal(out.running[0].label, 'Fixture permission gate')
  assert.equal(out.running[0].bead, 'fx-c')
  assert.equal(out.running[0].host, 'lab-1')
  assert.equal(out.running[0].elapsed, '4m')
  assert.equal(out.running[2].host, 'lab-2')
  assert.equal(out.running[2].elapsed, '2h 30m')
  const plain = buildActiveWorkers(model())
  assert.equal(plain.running[1].label, 'fx-a')
})

test('active workers: a worker with no host shows none, and no elapsed without a timestamp', () => {
  const bare = w('z', 'lumen-park')
  delete (bare as Partial<WorkerSession>).worker_host
  delete (bare as Partial<WorkerSession>).updated_at
  const out = buildActiveWorkers(model({ web: [oc('lumen-park', [bare])] }))
  assert.equal(out.running[0].host, '')
  assert.equal(out.running[0].elapsed, '')
})

test('active workers: a stalled or errored worker still running stays listed; recent is capped', () => {
  const many = Array.from({ length: RECENT_LIMIT + 3 }, (_, i) => w(`f${i}`, 'orchid-bay', { active: false, updated_at: at(60 + i) }))
  const out = buildActiveWorkers(model({ web: [oc('orchid-bay', [w('live', 'orchid-bay'), ...many])] }))
  assert.equal(out.running.length, 1)
  assert.equal(out.recent.length, RECENT_LIMIT)
  // Most recently finished first.
  assert.equal(out.recent[0].key, 'worker:f0')
})

test('active workers: stats count only what the payload carries', () => {
  const usage = {
    as_of: at(0),
    unit: 'left',
    gateway: { available: false, gateway_alive: false, version: '', providers: [] },
    agy: { available: false, updated_at: '', stale: false, error: '', groups: [] },
    compute: {
      host: { available: false } as never,
      colab: { available: true, configured: true, cu_balance: null, cu_floor: null, max_vms: 4, remote_active_workers: 3, remote_capacity: 8, max_capacity: 8, active_vms: 2, draining_vms: 0, stopped_vms: 0 } as never,
      cloudflare: {} as never,
      sailbox: {} as never,
    },
  } as UsageResponse
  const out = buildActiveWorkers(model(), usage)
  assert.equal(out.slotsText, '3 / 8 slots')
  // Per-repo counts follow the configured repo order, repos with no running worker left out.
  assert.deepEqual(out.perRepo, [
    { repo: 'lumen-park', running: 1 },
    { repo: 'quill-ferry', running: 2 },
  ])
  // No capacity in the payload: the slot stat is omitted, not invented.
  const none = buildActiveWorkers(model(), null)
  assert.equal(none.slotsText, '')
  const unavailable = buildActiveWorkers(model(), { ...usage, compute: { colab: { available: false } } } as unknown as UsageResponse)
  assert.equal(unavailable.slotsText, '')
  // Spun-down pool: the configured ceiling stays the denominator, flagged idle.
  const idleUsage = { ...usage, compute: { ...usage.compute, colab: { available: true, remote_active_workers: 0, remote_capacity: 0, max_capacity: 16 } } } as UsageResponse
  const idle = buildActiveWorkers(model(), idleUsage)
  assert.equal(idle.slotsText, '0 / 16 slots (idle)')
  assert.match(idle.slotsTitle, /0 warm \/ 16 max/)
  // Partially warm pool: still the configured ceiling, warm count in the tooltip.
  const warmUsage = { ...usage, compute: { ...usage.compute, colab: { available: true, remote_active_workers: 2, remote_capacity: 8, max_capacity: 16 } } } as UsageResponse
  const warm = buildActiveWorkers(model(), warmUsage)
  assert.equal(warm.slotsText, '2 / 16 slots')
  assert.match(warm.slotsTitle, /8 warm \/ 16 max/)
  // No configured capacity at all: omitted, never `0 / 0 slots`.
  const zeroUsage = { ...usage, compute: { ...usage.compute, colab: { available: true, remote_active_workers: 0, remote_capacity: 0, max_capacity: 0 } } } as UsageResponse
  assert.equal(buildActiveWorkers(model(), zeroUsage).slotsText, '')
})

test('active workers: remote pool workers join their own repo by their worker repo', () => {
  const pool: ReviewTarget = {
    target_name: 'remote-workers',
    window_label: 'Remote workers',
    block_id: '',
    app: 'opencode',
    state: 'working',
    delivery_mode: 'opencode-pool',
    workers: [w('r1', 'sable-ridge', { remote: true, repo: 'sable-ridge', worker_host: 'pool-1', updated_at: at(200) })],
  }
  const out = buildActiveWorkers(model({ remotePoolGroups: [pool], config: { repos: [...REPOS, 'sable-ridge'] } as never }))
  const r = out.running.find((x) => x.key === 'worker:r1')
  assert.equal(r?.repo, 'sable-ridge')
  assert.equal(r?.repoHue, REPO_HUE_PALETTE[3])
  assert.equal(r?.host, 'pool-1')
})

test('active workers: helpers are pure formatting', () => {
  assert.equal(elapsedLabel(at(1), T0), '1m')
  assert.equal(elapsedLabel(at(26 * 60), T0), '1d 2h')
  // A timestamp in the future (clock skew) reads as 0m, never negative.
  assert.equal(elapsedLabel(new Date(T0 + 5 * 60_000).toISOString(), T0), '0m')
  assert.equal(elapsedLabel(undefined, T0), '')
  assert.equal(elapsedLabel('not a date', T0), '')
  assert.equal(harnessPill({ delivery_mode: 'agy-acp' } as ReviewTarget), 'agy')
  assert.equal(harnessPill({ delivery_mode: 'opencode-http', model: 'fixture-model' } as ReviewTarget), 'OC')
  assert.equal(modelText({ delivery_mode: 'opencode-http', model: 'fixture-model' } as ReviewTarget), 'fixture-model')
  assert.equal(modelText({ delivery_mode: 'opencode-http' } as ReviewTarget), '')
  assert.equal(harnessPill({ delivery_mode: 'cf-harness' } as ReviewTarget), 'CF')
})

test('active workers: worker rows carry the owner target so a click opens the worker, not the lead', () => {
  const out = buildActiveWorkers(model())
  assert.equal(out.running[1].url, '/session/a')
  assert.equal(out.running[1].ownerTarget, 'lumen-park:oc')
})

test('sidebar: the leads tree is gone and Active Workers sits in its place', () => {
  const sidebar = read('shell/Sidebar.tsx')
  assert.equal(/RepoTree/.test(sidebar), false, 'Sidebar must not render the leads tree')
  // The leads tree and its needs-you leaf rollup are gone; the repo grouping stays only for the collapsed rail's dots.
  assert.equal(/rollupNeedsYou/.test(sidebar), false)
  assert.match(sidebar, /buildRepoGroups/, 'the collapsed rail still groups repo dots')
  assert.equal(/COLLAPSED_REPOS_KEY|collapsedRepos/.test(sidebar), false, 'repo collapse state has no tree to collapse')
  assert.match(sidebar, /<ActiveWorkers/)
  const workers = read('shell/ActiveWorkers.tsx')
  assert.match(workers, /testid="active-workers"/)
  assert.equal(workers.includes('data-testid="repo-tree"'), false)
  assert.equal(sidebar.includes('data-testid="sidebar-repos"'), false)
  assert.equal(sidebar.includes('data-testid="repo-tree"'), false)
})

test('sidebar: the repo hue source stays shared by the collapsed rail and the worker dots', () => {
  const model_ = read('shell/activeWorkersModel.ts')
  assert.match(model_, /from '\.\/sidebarRepoModel\.ts'/)
  const sidebar = read('shell/Sidebar.tsx')
  // The collapsed strip: same class names plus `sb-strip`, the hook for its fixed 48px width and
  // filled repo dots (e2e/sidebarCollapse.e2e.mjs gates the behaviour).
  assert.match(sidebar, /h-full w-12 shrink-0 flex-col items-center gap-1\.5 border-r border-sidebar-border bg-sidebar py-2 text-sidebar-foreground/)
  assert.match(sidebar, /oc-sidebar am-sidebar sb-strip /)
  const css = read('shell/shell.css')
  assert.match(css, /\.sb-strip\s*\{\s*width:\s*48px;/)
  // JSX text/attributes do not process escapes: the shortcut's backslash must be spliced from a
  // constant, never written as `\\` inside JSX (that renders two).
  assert.equal(/="[^"]*⌘\\\\[^"]*"/.test(sidebar), false, 'a literal ⌘\\\\ in a JSX attribute renders two backslashes')
  assert.equal(/<kbd[^>]*>[^<{]*⌘\\\\/.test(sidebar), false, 'a literal ⌘\\\\ in JSX text renders two backslashes')
  assert.equal(/>[^<{]*⌘\\\\[^<{]*</.test(sidebar), false, 'a literal ⌘\\\\ in JSX text renders two backslashes')
  assert.match(sidebar, /const TOGGLE_KEY = '⌘\\\\'/)
  assert.match(sidebar, /data-open="false"/)
  assert.match(sidebar, /className="sb-repo__swatch" aria-hidden/)
})

test('sidebar: no horizontal clipping at the right edge', () => {
  const sidebar = read('shell/Sidebar.tsx')
  const css = read('shell/shell.css')
  // The scrolling middle area cannot grow a horizontal scrollbar and keeps its padding inside the 220px.
  assert.match(sidebar, /overflow-y-auto overscroll-contain/)
  assert.match(css, /\.am-sidebar\s*\{[^}]*overflow-x:\s*hidden/)
  // Text that could outgrow 220px truncates; fixed-width tails (kbd, shortcut keys, badges) never shrink.
  assert.match(sidebar, /<span className="min-w-0 truncate">Quick Search<\/span>/)
  assert.match(sidebar, /<kbd className="shrink-0[^"]*">\s*⌘K\s*<\/kbd>/)
  assert.match(sidebar, /<span className="shrink-0 font-mono text-\[10px\] text-muted-foreground">\{n\.shortcut\}<\/span>/)
  assert.match(sidebar, /<Badge\s+variant="outline"\s+className=\{cn\('h-4 shrink-0 px-1\.5 text-\[10px\]'/)
})

test('sidebar: the collapsed rail keeps its repo dots', () => {
  const sidebar = read('shell/Sidebar.tsx')
  assert.match(sidebar, /groups\.map\(\(g\) => \{/)
})

test('active workers: an unreachable pool host replaces "all healthy" with a named warning', () => {
  const healthy = [oc('lumen-park', [w('a', 'lumen-park'), w('b', 'lumen-park')])]
  const pool = [
    { name: 'pool-a', backend: 'colab', state: 'ACTIVE', reachable: true },
    { name: 'pool-b', backend: 'colab', state: 'ACTIVE', reachable: false },
  ]
  const out = buildActiveWorkers(model({ web: healthy, workerPool: pool }))
  assert.deepEqual(out.unreachableHosts, ['pool-b'])
  assert.equal(out.summaryText, '2 workers · pool-b unreachable')
  assert.equal(out.summaryText.includes('all healthy'), false)

  // Reachable hosts alone keep the healthy summary and the healthy indicator.
  const ok = buildActiveWorkers(model({ web: healthy, workerPool: [pool[0]] }))
  assert.deepEqual(ok.unreachableHosts, [])
  assert.equal(ok.summaryText, '2 workers · all healthy')

  // Attention and an unreachable host both surface; the host is still named.
  const both = buildActiveWorkers(model({ workerPool: [pool[1]] }))
  assert.deepEqual(both.unreachableHosts, ['pool-b'])
  assert.match(both.summaryText, /pool-b unreachable/)
  assert.equal(both.summaryText.includes('all healthy'), false)

  const render = (unreachableHosts: string[], summaryText: string, attention: typeof ok.attention = []) =>
    renderToStaticMarkup(
      createElement(
        RailPrefsProvider as never,
        { prefs: {}, toggle: () => {} } as never,
        createElement(ActiveWorkers as never, {
          running: ok.running,
          attention,
          summaryText,
          unreachableHosts,
          panes: { slots: [], activeSlot: -1, onScreenSlot: () => false } as never,
          onOpenSession: () => {},
          onOpenFleet: () => {},
          emptyText: '',
        } as never),
      ),
    )
  const warning = render(out.unreachableHosts, out.summaryText)
  assert.match(warning, /pool-b unreachable/)
  assert.match(warning, /data-unreachable="pool-b"/)
  assert.doesNotMatch(warning, /title="All healthy"/)
  const fine = render([], ok.summaryText)
  assert.match(fine, /title="All healthy"/)
  assert.doesNotMatch(fine, /data-unreachable/)
})


test('active workers: capacity states are derived from runtime evidence, never manual flags', () => {
  assert.equal(deriveWorkerCapacity(w('p', 'lumen-park', { updated_at: at(2) }), T0), 'producing_work')
  assert.equal(
    deriveWorkerCapacity(w('prov', 'lumen-park', { provider_wait: true, updated_at: at(1) }), T0),
    'waiting_for_provider',
  )
  assert.equal(
    deriveWorkerCapacity(w('ttft', 'lumen-park', { in_flight_inference: true, ttft_ms: 9000, updated_at: at(1) }), T0),
    'waiting_for_provider',
  )
  assert.equal(deriveWorkerCapacity(w('t', 'lumen-park', { running_tests: true, updated_at: at(1) }), T0), 'running_tests')
  assert.equal(deriveWorkerCapacity(w('ci', 'lumen-park', { waiting_on: 'ci', updated_at: at(1) }), T0), 'waiting_external')
  assert.equal(
    deriveWorkerCapacity(w('ask', 'lumen-park', { needs_attention: 'question', updated_at: at(1) }), T0),
    'waiting_external',
  )
  assert.equal(
    deriveWorkerCapacity(w('inv', 'lumen-park', { last_tool: 'grep', updated_at: at(1) }), T0),
    'investigating',
  )
  assert.equal(
    deriveWorkerCapacity(w('rec', 'lumen-park', { recovering: true, updated_at: at(1) }), T0),
    'recovering',
  )
  assert.equal(deriveWorkerCapacity(w('st', 'lumen-park', { worker_state: 'stalled' }), T0), 'stalled')
  assert.equal(
    deriveWorkerCapacity(w('old', 'lumen-park', { updated_at: new Date(T0 - STALE_WORKER_MS - 1000).toISOString() }), T0),
    'stalled',
  )
  // Inactive without evidence stays unknown; active without any timestamp also stays unknown.
  assert.equal(deriveWorkerCapacity(w('off', 'lumen-park', { active: false, updated_at: at(1) }), T0), 'unknown')
  assert.equal(deriveWorkerCapacity(w('none', 'lumen-park', { updated_at: undefined }), T0), 'unknown')
  assert.equal(CAPACITY_STATE_LABELS.producing_work, 'producing')
})

test('active workers: slot-level capacity breakdown shows producing vs provider wait', async () => {
  const { WorkerStats } = (await loadTsx('src/shell/WorkerStats.tsx')) as { WorkerStats: (p: never) => unknown }
  const workers = [
    w('code1', 'lumen-park', { updated_at: at(1) }),
    w('code2', 'lumen-park', { updated_at: at(2) }),
    w('wait', 'lumen-park', { provider_wait: true, updated_at: at(1) }),
  ]
  const out = buildActiveWorkers(model({ web: [oc('lumen-park', workers)] }))
  assert.deepEqual(
    out.capacityBreakdown.map((c) => [c.state, c.count]),
    [
      ['producing_work', 2],
      ['waiting_for_provider', 1],
    ],
  )
  assert.equal(out.capacitySummaryText, '2 producing · 1 waiting on provider')
  assert.deepEqual(
    out.running.map((r) => r.capacityState).sort(),
    ['producing_work', 'producing_work', 'waiting_for_provider'],
  )
  const html = String(
    renderToStaticMarkup(
      createElement(WorkerStats as never, {
        model: out,
        pool: buildQuotaPoolMetrics(null),
        tall: true,
        onOpenUsage: () => {},
      } as never),
    ),
  )
  assert.match(html, /data-stat="capacity-header"/)
  assert.match(html, /data-stat="capacity-producing_work"/)
  assert.match(html, /data-stat="capacity-waiting_for_provider"/)
  assert.match(html, /data-stat-value="capacity-total"[^>]*>3</)
  assert.match(html, /2 producing · 1 waiting on provider/)
  // The row markup carries the evidence-derived disposition for hover/tests.
  const railHtml = String(
    renderToStaticMarkup(
      createElement(
        RailPrefsProvider as never,
        { prefs: { workers: true }, toggle: () => {} } as never,
        createElement(ActiveWorkers as never, {
          running: out.running,
          attention: out.attention,
          summaryText: out.summaryText,
          panes: { slots: [], activeSlot: -1, onScreenSlot: () => false } as never,
          onOpenSession: () => {},
          onOpenFleet: () => {},
        } as never),
      ),
    ),
  )
  assert.match(railHtml, /data-worker-capacity="waiting_for_provider"/)
  assert.match(railHtml, /data-worker-capacity-label[^>]*>waiting on provider</)
})
