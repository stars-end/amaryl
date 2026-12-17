import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_SIDEBAR_CONFIG,
  buildSidebarRailModel,
  isConfiguredAgyOnlyLead,
  normalizeSidebarConfig,
} from '../src/shell/sidebarRailModel.ts'
import { isAgy, leadBase } from '../src/sessions/labels.ts'
import type { LeadRow, ReviewTarget } from '../src/types.ts'

function ocTarget(name: string, opts: Partial<ReviewTarget> = {}): ReviewTarget {
  return {
    target_name: `${name}:oc`,
    window_label: name,
    block_id: `block-${name}-oc`,
    app: 'opencode',
    state: 'idle',
    delivery_mode: 'opencode-http',
    session_id: `ses_${name}`,
    session_url: `https://board.example/session/ses_${name}`,
    ...opts,
  }
}

function agyTarget(name: string, opts: Partial<ReviewTarget> = {}): ReviewTarget {
  return {
    target_name: `${name}:agy`,
    window_label: name,
    block_id: `acp:${name}:agy`,
    app: 'antigravity',
    state: 'idle',
    delivery_mode: 'agy-acp',
    ...opts,
  }
}

describe('Sidebar 3-chair / 3-tier rail model (bd-s4df6.819)', () => {
  it('preserves stock behavior in unconfigured mode while consolidating agy and collapsing More', () => {
    const alpha = ocTarget('alpha-app', {
      workers: [
        {
          session_id: 'ses_w1',
          bead: 'bd-101',
          title: 'worker bd-101',
          active: true,
          session_url: 'https://board.example/session/ses_w1',
        },
        {
          session_id: 'ses_w2',
          bead: 'bd-102',
          title: 'worker bd-102',
          active: false,
          session_url: 'https://board.example/session/ses_w2',
        },
        {
          session_id: 'ses_sock',
          bead: 'bd-sock-9',
          title: 'worker bd-sock-9',
          active: false,
          session_url: 'https://board.example/session/ses_sock',
        },
      ],
    })
    const beta = ocTarget('beta-app', { state: 'working' })
    const alphaAgy = agyTarget('alpha-app', { state: 'working' })
    const loneWorkingAgy = agyTarget('platform-helper', { state: 'working' })
    const adhocActive = agyTarget('adhoc-1', { adhoc: true, state: 'working' })
    const adhocIdle = agyTarget('adhoc-2', { adhoc: true, state: 'idle' })
    const cf = {
      target_name: 'cos-cf',
      window_label: 'cos-cf',
      block_id: 'cf:cos-cf',
      app: 'cf-harness',
      state: 'idle',
      delivery_mode: 'cf-harness',
      session_title: 'cos · CF',
    } as ReviewTarget

    const web = [alpha, beta]
    const agyMap = new Map([[alpha.target_name, alphaAgy]])
    const rail = buildSidebarRailModel({
      web,
      loneAgy: [loneWorkingAgy, adhocActive, adhocIdle],
      cfHarness: [cf],
      remotePoolGroups: [],
      agyPeer: (name) => agyMap.get(name),
      leadRow: () => undefined,
      config: DEFAULT_SIDEBAR_CONFIG,
      unreadAgy: new Set([alphaAgy.target_name]),
    })

    // Unconfigured primary_leads keeps all web leads top-level
    assert.deepEqual(
      rail.primaryLeads.map((c) => c.label),
      ['alpha-app', 'beta-app'],
    )
    assert.equal(rail.secondaryLeads.length, 0)

    // Inline agy consolidated onto the Lead chair (no separate child row)
    assert.equal(rail.primaryLeads[0].agy?.target_name, 'alpha-app:agy')
    assert.equal(rail.primaryLeads[0].agyUnread, true)
    assert.equal(rail.primaryLeads[0].isWorking, true)

    // Workers split into active vs idle (synthetic bd-sock skipped)
    assert.equal(rail.primaryLeads[0].activeWorkers.length, 1)
    assert.equal(rail.primaryLeads[0].idleWorkers.length, 1)
    assert.equal(rail.primaryLeads[0].totalWorkers, 2)

    // Active ad-hoc session stays visible; non-adhoc lone agy, idle ad-hoc, and cfHarness fold into More
    assert.deepEqual(rail.visibleAdhocAgy.map((t) => t.target_name), ['adhoc-1:agy'])
    assert.deepEqual(rail.secondaryAgy.map((t) => t.target_name), ['platform-helper:agy', 'adhoc-2:agy'])
    assert.deepEqual(rail.secondaryCfHarness.map((t) => t.target_name), ['cos-cf'])
    assert.equal(rail.moreCount, 3)
    assert.equal(rail.moreHasWorking, true)
  })

  it('partitions 17-row fleet into ordered 3 primary chairs + agy_only_leads + collapsed More', () => {
    const leads: LeadRow[] = [
      {
        lead: 'CoS',
        slug: 'cos',
        state: 'idle',
        receipt_age: '1m',
        active_workers_estimate: false,
        stale_workers: 0,
        is_stale: false,
        current: null,
        aliases: ['coordinator'],
      },
      {
        lead: 'Alpha App',
        slug: 'alpha-app',
        state: 'working',
        receipt_age: '1m',
        active_workers_estimate: false,
        stale_workers: 0,
        is_stale: false,
        current: null,
      },
      {
        lead: 'Beta App',
        slug: 'beta-app',
        state: 'idle',
        receipt_age: '3m',
        active_workers_estimate: false,
        stale_workers: 0,
        is_stale: false,
        current: null,
      },
      {
        lead: 'Gamma Platform',
        slug: 'gamma-platform',
        state: 'working',
        receipt_age: '2m',
        active_workers_estimate: false,
        stale_workers: 0,
        is_stale: false,
        current: null,
      },
    ]

    // Discovered in arbitrary order; cos has both cos:oc and cos:agy
    const gamma = ocTarget('gamma-platform', { state: 'working' })
    const beta = ocTarget('beta-app')
    const alpha = ocTarget('alpha-app', {
      workers: [
        { session_id: 'ses_a1', bead: 'bd-1', title: 'worker bd-1', active: true, session_url: 'https://board.example/session/ses_a1' },
        { session_id: 'ses_a2', bead: 'bd-2', title: 'worker bd-2', active: true, session_url: 'https://board.example/session/ses_a2' },
      ],
    })
    const cosOc = ocTarget('cos')
    const cosAgy = agyTarget('cos', { state: 'idle' })
    const alphaAgy = agyTarget('alpha-app', { state: 'idle' })
    const betaAgy = agyTarget('beta-app', { state: 'idle' })
    const gammaAgy = agyTarget('gamma-platform', { state: 'idle' })
    const delta = ocTarget('delta-ops')
    const cf = {
      target_name: 'cos-cf',
      window_label: 'cos-cf',
      block_id: 'cf:cos-cf',
      app: 'cf-harness',
      state: 'idle',
      delivery_mode: 'cf-harness',
      session_title: 'cos · CF',
    } as ReviewTarget

    const agyMap = new Map([
      [cosOc.target_name, cosAgy],
      [alpha.target_name, alphaAgy],
      [beta.target_name, betaAgy],
      [gamma.target_name, gammaAgy],
    ])
    const leadMap = new Map(leads.map((l) => [l.slug, l]))

    const rail = buildSidebarRailModel({
      web: [gamma, beta, delta, alpha, cosOc],
      loneAgy: [],
      cfHarness: [cf],
      remotePoolGroups: [],
      agyPeer: (name) => agyMap.get(name),
      leadRow: (name) => leadMap.get(leadBase(name)),
      config: normalizeSidebarConfig({
        primary_leads: ['cos', 'alpha-app', 'beta-app'],
        agy_only_leads: ['cos'],
        collapse_secondary_sections: true,
      }),
    })

    // Exact 3 primary chairs in configured order
    assert.deepEqual(
      rail.primaryLeads.map((c) => c.label),
      ['cos', 'alpha-app', 'beta-app'],
    )

    // cos defaults to single-pane agy full-width, while cos:oc stays reachable via fallback in More
    const cosChair = rail.primaryLeads[0]
    assert.equal(cosChair.agyOnly, true)
    assert.equal(cosChair.configuredAgyOnly, true)
    assert.equal(cosChair.defaultOpenTarget, 'cos:agy')
    assert.deepEqual(rail.agyOnlyOpenCodeFallbacks.map((t) => t.target_name), ['cos:oc'])

    // alpha-app & beta-app default to their OpenCode + agy paired workspace
    assert.equal(rail.primaryLeads[1].agyOnly, false)
    assert.equal(rail.primaryLeads[1].defaultOpenTarget, 'alpha-app:oc')
    assert.equal(rail.primaryLeads[1].totalWorkers, 2)
    assert.equal(rail.primaryLeads[1].activeWorkers.length, 2)
    assert.equal(rail.primaryLeads[2].defaultOpenTarget, 'beta-app:oc')

    // Secondary leads (gamma-platform, delta-ops), cos OpenCode fallback, and cos · CF live inside More
    assert.deepEqual(
      rail.secondaryLeads.map((c) => c.label),
      ['gamma-platform', 'delta-ops'],
    )
    assert.equal(rail.moreCount, 4)
    assert.equal(rail.moreHasWorking, true) // gamma-platform is working

    // Also verify agy-only promotion when a primary lead ONLY has an agy session (no cos:oc)
    const railAgyOnly = buildSidebarRailModel({
      web: [beta, alpha],
      loneAgy: [cosAgy],
      cfHarness: [],
      remotePoolGroups: [],
      agyPeer: (name) => agyMap.get(name),
      leadRow: (name) => leadMap.get(leadBase(name)),
      config: {
        primary_leads: ['cos', 'alpha-app', 'beta-app'],
        agy_only_leads: ['cos'],
        collapse_secondary_sections: true,
      },
    })
    assert.deepEqual(railAgyOnly.primaryLeads.map((c) => c.label), ['cos', 'alpha-app', 'beta-app'])
    assert.equal(railAgyOnly.primaryLeads[0].defaultOpenTarget, 'cos:agy')
    assert.equal(railAgyOnly.primaryLeads[0].agyOnly, true)
    assert.equal(railAgyOnly.secondaryAgy.length, 0)
  })

  it('respects collapse_secondary_sections=false and matches agy_only_leads by alias/base', () => {
    const cos = ocTarget('cos:oc'.replace(':oc', ''), { target_name: 'cos:oc', window_label: 'cos' })
    const cosAgy = agyTarget('cos')
    assert.equal(isConfiguredAgyOnlyLead(cos, ['cos'], undefined, cosAgy), true)
    assert.equal(isConfiguredAgyOnlyLead(cos, ['alpha-app'], undefined, cosAgy), false)
    assert.equal(isAgy(cosAgy), true)

    const lone = agyTarget('platform-ops')
    const cf = {
      target_name: 'cos-cf',
      window_label: 'cos-cf',
      block_id: 'cf:cos-cf',
      app: 'cf-harness',
      state: 'idle',
      delivery_mode: 'cf-harness',
    } as ReviewTarget

    const rail = buildSidebarRailModel({
      web: [cos],
      loneAgy: [lone],
      cfHarness: [cf],
      remotePoolGroups: [],
      agyPeer: () => cosAgy,
      leadRow: () => undefined,
      config: {
        primary_leads: [],
        agy_only_leads: ['cos'],
        collapse_secondary_sections: false,
      },
    })

    assert.equal(rail.uncollapsedAgy.length, 1)
    assert.equal(rail.uncollapsedCfHarness.length, 1)
    assert.equal(rail.secondaryAgy.length, 0)
    assert.equal(rail.secondaryCfHarness.length, 0)
    // Only cos OpenCode fallback remains in More
    assert.equal(rail.moreCount, 1)
  })

  it('wires the repo-grouped flat tree: no More fold, no agy pill, repo header is the only collapsible control', () => {
    const sidebarSrc = readFileSync(fileURLToPath(new URL('../src/shell/Sidebar.tsx', import.meta.url)), 'utf-8')
    const treeSrc = readFileSync(fileURLToPath(new URL('../src/shell/RepoTree.tsx', import.meta.url)), 'utf-8')
    const panesSrc = readFileSync(fileURLToPath(new URL('../src/sessions/usePanes.ts', import.meta.url)), 'utf-8')
    const appSrc = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf-8')

    // Sidebar renders RepoTree; the repo header is the single collapsible control.
    assert.match(sidebarSrc, /<RepoTree/)
    assert.match(sidebarSrc, /w-\[220px\]/)
    assert.equal(sidebarSrc.includes('sidebar-more-toggle'), false)
    assert.match(treeSrc, /data-testid="repo-toggle"/)
    assert.equal(treeSrc.match(/aria-expanded=/g)?.length, 1)
    assert.equal(treeSrc.includes('lead-agy-pill'), false)
    assert.equal(treeSrc.includes('worker-expand-chip'), false)

    // Every repo is an ordinary single-agy repo: no agy_only special case in the pane rules.
    assert.doesNotMatch(panesSrc, /isAgyOnly|agyOnly/)
    assert.equal(panesSrc.includes('openWorkspace'), false)

    // App consumes /api/health sidebar preferences
    assert.match(appSrc, /getHealth/)
    assert.match(appSrc, /buildSidebarRailModel/)
  })

  it('tracks webUnread/worker unread in SidebarRailModel and wires turn-seen hover checkmark, TabBar badge, and active-pane suppression contracts (bd-z77oi)', () => {
    const sidebarSrc = readFileSync(fileURLToPath(new URL('../src/shell/Sidebar.tsx', import.meta.url)), 'utf-8')
    const treeSrc = readFileSync(fileURLToPath(new URL('../src/shell/RepoTree.tsx', import.meta.url)), 'utf-8')
    const tabBarSrc = readFileSync(fileURLToPath(new URL('../src/shell/TabBar.tsx', import.meta.url)), 'utf-8')
    const leadSwitchSrc = readFileSync(fileURLToPath(new URL('../src/sessions/LeadSwitch.tsx', import.meta.url)), 'utf-8')
    const notifHookSrc = readFileSync(fileURLToPath(new URL('../src/hooks/useSessionNotifications.ts', import.meta.url)), 'utf-8')
    const appSrc = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf-8')

    const alpha = ocTarget('alpha-app', {
      workers: [
        {
          session_id: 'ses_w1',
          bead: 'bd-101',
          title: 'worker bd-101',
          active: false,
          session_url: 'https://board.example/session/ses_w1',
        },
      ],
    })
    const beta = ocTarget('beta-app')
    const adhocSettled = agyTarget('adhoc-settled', { adhoc: true, state: 'idle' })
    const rail = buildSidebarRailModel({
      web: [alpha, beta],
      loneAgy: [adhocSettled],
      cfHarness: [],
      remotePoolGroups: [],
      agyPeer: () => undefined,
      leadRow: () => undefined,
      config: normalizeSidebarConfig({
        primary_leads: ['alpha-app'],
        collapse_secondary_sections: true,
      }),
      unreadTargets: new Set(['alpha-app:oc', 'beta-app:oc', 'worker:ses_w1']),
      unseenTargets: new Set(['adhoc-settled:agy']),
      settledAgy: new Set(['adhoc-settled:agy']),
    })

    assert.equal(rail.primaryLeads[0].webUnread, true)
    assert.equal(rail.primaryLeads[0].hasUnreadWorker, true)
    assert.equal(rail.secondaryLeads[0].webUnread, true)
    assert.equal(rail.moreHasUnread, true)
    // Unseen turn wakes settled adhoc session even when active-pane suppression hides badge
    assert.deepEqual(rail.visibleAdhocAgy.map((t) => t.target_name), ['adhoc-settled:agy'])

    // UI contracts: 1-click hover checkmark, mobile TabBar unread badge, LeadSwitch unread cue, no auto-mark on visit
    assert.match(treeSrc, /data-testid="mark-turn-seen"/)
    assert.match(treeSrc, /onMarkTurnSeen/)
    assert.match(sidebarSrc, /onMarkTurnSeen=/)
    assert.match(tabBarSrc, /tabbar-sessions-unread/)
    assert.match(tabBarSrc, /unreadSessionsCount/)
    assert.match(leadSwitchSrc, /unreadTargets/)
    assert.match(notifHookSrc, /loadPendingTurnAlerts/)
    assert.equal(appSrc.includes('markAgySeen'), false)
    assert.match(appSrc, /loadTurnSeenMap/)
    assert.match(appSrc, /unreadSessionsCount=\{notifications\.unreadSessionsCount\}/)
  })
})
