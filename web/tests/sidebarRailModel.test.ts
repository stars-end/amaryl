import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_SIDEBAR_CONFIG,
  buildSidebarRailModel,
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
      target_name: 'lumen-park-cf',
      window_label: 'lumen-park-cf',
      block_id: 'cf:lumen-park-cf',
      app: 'cf-harness',
      state: 'idle',
      delivery_mode: 'cf-harness',
      session_title: 'lumen-park · CF',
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
    assert.deepEqual(rail.secondaryCfHarness.map((t) => t.target_name), ['lumen-park-cf'])
    assert.equal(rail.moreCount, 3)
    assert.equal(rail.moreHasWorking, true)
  })

  it('partitions 17-row fleet into ordered 3 primary chairs + collapsed More', () => {
    const leads: LeadRow[] = [
      {
        lead: 'Lumen Park',
        slug: 'lumen-park',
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

    // Discovered in arbitrary order; lumen-park has both lumen-park:oc and lumen-park:agy
    const gamma = ocTarget('gamma-platform', { state: 'working' })
    const beta = ocTarget('beta-app')
    const alpha = ocTarget('alpha-app', {
      workers: [
        { session_id: 'ses_a1', bead: 'bd-1', title: 'worker bd-1', active: true, session_url: 'https://board.example/session/ses_a1' },
        { session_id: 'ses_a2', bead: 'bd-2', title: 'worker bd-2', active: true, session_url: 'https://board.example/session/ses_a2' },
      ],
    })
    const lumenOc = ocTarget('lumen-park')
    const lumenAgy = agyTarget('lumen-park', { state: 'idle' })
    const alphaAgy = agyTarget('alpha-app', { state: 'idle' })
    const betaAgy = agyTarget('beta-app', { state: 'idle' })
    const gammaAgy = agyTarget('gamma-platform', { state: 'idle' })
    const delta = ocTarget('delta-ops')
    const cf = {
      target_name: 'lumen-park-cf',
      window_label: 'lumen-park-cf',
      block_id: 'cf:lumen-park-cf',
      app: 'cf-harness',
      state: 'idle',
      delivery_mode: 'cf-harness',
      session_title: 'lumen-park · CF',
    } as ReviewTarget

    const agyMap = new Map([
      [lumenOc.target_name, lumenAgy],
      [alpha.target_name, alphaAgy],
      [beta.target_name, betaAgy],
      [gamma.target_name, gammaAgy],
    ])
    const leadMap = new Map(leads.map((l) => [l.slug, l]))

    const rail = buildSidebarRailModel({
      web: [gamma, beta, delta, alpha, lumenOc],
      loneAgy: [],
      cfHarness: [cf],
      remotePoolGroups: [],
      agyPeer: (name) => agyMap.get(name),
      leadRow: (name) => leadMap.get(leadBase(name)),
      config: normalizeSidebarConfig({
        primary_leads: ['lumen-park', 'alpha-app', 'beta-app'],
        agy_only_leads: ['lumen-park'],
        collapse_secondary_sections: true,
      }),
    })

    // Exact 3 primary chairs in configured order
    assert.deepEqual(
      rail.primaryLeads.map((c) => c.label),
      ['lumen-park', 'alpha-app', 'beta-app'],
    )

    // `agy_only_leads` is parsed for compatibility and ignored: a lead with a web surface opens it,
    // exactly like any other repo; nothing is parked in More on its behalf.
    const lumenChair = rail.primaryLeads[0]
    assert.equal(lumenChair.web?.target_name, 'lumen-park:oc')
    assert.equal(lumenChair.defaultOpenTarget, 'lumen-park:oc')

    // alpha-app & beta-app default to their OpenCode + agy paired workspace
    assert.equal(rail.primaryLeads[1].defaultOpenTarget, 'alpha-app:oc')
    assert.equal(rail.primaryLeads[1].totalWorkers, 2)
    assert.equal(rail.primaryLeads[1].activeWorkers.length, 2)
    assert.equal(rail.primaryLeads[2].defaultOpenTarget, 'beta-app:oc')

    // Secondary leads (gamma-platform, delta-ops) and lumen-park · CF live inside More
    assert.deepEqual(
      rail.secondaryLeads.map((c) => c.label),
      ['gamma-platform', 'delta-ops'],
    )
    assert.equal(rail.moreCount, 3)
    assert.equal(rail.moreHasWorking, true) // gamma-platform is working

    // Also verify promotion when a primary lead ONLY has an agy session (no lumen-park:oc): it opens that agy
    const railAgyOnly = buildSidebarRailModel({
      web: [beta, alpha],
      loneAgy: [lumenAgy],
      cfHarness: [],
      remotePoolGroups: [],
      agyPeer: (name) => agyMap.get(name),
      leadRow: (name) => leadMap.get(leadBase(name)),
      config: {
        primary_leads: ['lumen-park', 'alpha-app', 'beta-app'],
        agy_only_leads: ['lumen-park'],
        collapse_secondary_sections: true,
      },
    })
    assert.deepEqual(railAgyOnly.primaryLeads.map((c) => c.label), ['lumen-park', 'alpha-app', 'beta-app'])
    assert.equal(railAgyOnly.primaryLeads[0].defaultOpenTarget, 'lumen-park:agy')
    assert.equal(railAgyOnly.primaryLeads[0].web, undefined)
    assert.equal(railAgyOnly.secondaryAgy.length, 0)
  })

  it('respects collapse_secondary_sections=false (agy_only_leads still parses, is ignored)', () => {
    const lumen = ocTarget('lumen-park:oc'.replace(':oc', ''), { target_name: 'lumen-park:oc', window_label: 'lumen-park' })
    const lumenAgy = agyTarget('lumen-park')
    assert.deepEqual(normalizeSidebarConfig({ agy_only_leads: ['lumen-park'] }).agy_only_leads, ['lumen-park'])
    assert.equal(isAgy(lumenAgy), true)

    const lone = agyTarget('platform-ops')
    const cf = {
      target_name: 'lumen-park-cf',
      window_label: 'lumen-park-cf',
      block_id: 'cf:lumen-park-cf',
      app: 'cf-harness',
      state: 'idle',
      delivery_mode: 'cf-harness',
    } as ReviewTarget

    const rail = buildSidebarRailModel({
      web: [lumen],
      loneAgy: [lone],
      cfHarness: [cf],
      remotePoolGroups: [],
      agyPeer: () => lumenAgy,
      leadRow: () => undefined,
      config: {
        primary_leads: [],
        agy_only_leads: ['lumen-park'],
        collapse_secondary_sections: false,
      },
    })

    assert.equal(rail.uncollapsedAgy.length, 1)
    assert.equal(rail.uncollapsedCfHarness.length, 1)
    assert.equal(rail.secondaryAgy.length, 0)
    assert.equal(rail.secondaryCfHarness.length, 0)
    assert.equal(rail.moreCount, 0)
  })

  it('wires the sidebar without a leads tree: Active Workers replaces it, nothing folds, no agy pill', () => {
    const sidebarSrc = readFileSync(fileURLToPath(new URL('../src/shell/Sidebar.tsx', import.meta.url)), 'utf-8')
    const workersSrc = readFileSync(fileURLToPath(new URL('../src/shell/ActiveWorkers.tsx', import.meta.url)), 'utf-8')
    const panesSrc = readFileSync(fileURLToPath(new URL('../src/sessions/usePanes.ts', import.meta.url)), 'utf-8')
    const appSrc = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf-8')

    // The sidebar renders Active Workers; there is no collapsible tree and no legacy More fold.
    assert.match(sidebarSrc, /<ActiveWorkers/)
    assert.equal(/RepoTree/.test(sidebarSrc), false)
    assert.match(sidebarSrc, /w-\[220px\]/)
    assert.equal(sidebarSrc.includes('sidebar-more-toggle'), false)
    assert.equal(sidebarSrc.includes('aria-expanded'), false)
    assert.equal(workersSrc.includes('lead-agy-pill'), false)
    assert.equal(workersSrc.includes('worker-expand-chip'), false)
    // Every harness is a text pill, never a colour.
    assert.match(workersSrc, /data-worker-pill/)

    // Every repo is an ordinary single-agy repo: no agy_only special case in the pane rules.
    assert.doesNotMatch(panesSrc, /isAgyOnly|agyOnly/)
    assert.equal(panesSrc.includes('openWorkspace'), false)

    // App consumes /api/health sidebar preferences
    assert.match(appSrc, /getHealth/)
    assert.match(appSrc, /buildSidebarRailModel/)
  })

  it('tracks webUnread/worker unread in SidebarRailModel and wires turn-seen hover checkmark, TabBar badge, and active-pane suppression contracts (bd-z77oi)', () => {
    const sidebarSrc = readFileSync(fileURLToPath(new URL('../src/shell/Sidebar.tsx', import.meta.url)), 'utf-8')
    const tabBarSrc = readFileSync(fileURLToPath(new URL('../src/shell/TabBar.tsx', import.meta.url)), 'utf-8')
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

    // UI contracts: 1-click hover checkmark, mobile TabBar unread badge, header-dropdown unread cue, no auto-mark on visit
    // Mark-turn-seen moved out of the sidebar with the leads tree; it lives in the pane chrome.
    assert.doesNotMatch(sidebarSrc, /mark-turn-seen/)
    assert.equal(/slot-preview|previewText|hoverKey|previewOpen/.test(sidebarSrc), false, 'no hover ghost in the Sidebar')
    assert.match(tabBarSrc, /tabbar-sessions-unread/)
    assert.match(tabBarSrc, /unreadSessionsCount/)
    // The header dropdown (the one switcher) badges the same unread sets.
    assert.match(readFileSync(fileURLToPath(new URL('../src/sessions/sessionSwitcherModel.ts', import.meta.url)), 'utf-8'), /unreadTargets/)
    assert.match(notifHookSrc, /loadPendingTurnAlerts/)
    assert.equal(appSrc.includes('markAgySeen'), false)
    assert.match(appSrc, /loadTurnSeenMap/)
    assert.match(appSrc, /unreadSessionsCount=\{notifications\.unreadSessionsCount\}/)
  })
})
