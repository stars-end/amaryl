import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { normalizeWorkspaceId, parseHash, routeHash, workspaceForRoute, workspaceRouteFor, STRATEGY_WORKSPACE } from '../src/app/route.ts'
import {
  formatWorkspaceShortcut,
  hasWorkspaceChordPrefix,
  normalizeWorkspaceSnapshot,
  orderedWorkspaceSections,
  orderedWorkspaces,
  parseWorkspaceShortcut,
  shortcutMatches,
  strategySectionForPanelKind,
  workspaceById,
  workspaceConfigBannerCopy,
  workspaceConfigNeedsAttention,
  workspaceKindForRoute,
  workspaceShortcutTarget,
  workspaceSnapshotEqual,
} from '../src/workspaces/workspaceConfig.ts'
import {
  DEFAULT_WORKSPACE_ID,
  WORKSPACE_PROFILES_KEY,
  cleanWorkspaceProfiles,
  defaultProfiles,
  defaultWorkspaceProfiles,
  migrateWorkspaceProfiles,
  persistWorkspaceProfiles,
  serializeProfiles,
  withWorkspaceProfile,
  workspaceProfilesFor,
} from '../src/sessions/layoutProfiles.ts'
import {
  NOTIFY_CLAIMS_STORAGE_KEY,
  NOTIFY_CLAIM_TTL_MS,
  claimNotificationDelivery,
} from '../src/hooks/sessionNotificationModel.ts'

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem(key: string) {
      return map.has(key) ? (map.get(key) as string) : null
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
  }
}

describe('workspace routes: directly addressable windows', () => {
  it('parses #/w/execution, #/w/strategy, strategy subsections and unknown ids', () => {
    assert.deepEqual(parseHash('#/w/execution'), { name: 'workspace', workspace: 'execution' })
    assert.deepEqual(parseHash('#/w/strategy'), { name: 'workspace', workspace: 'strategy' })
    assert.deepEqual(parseHash('#/w/strategy/decisions'), {
      name: 'workspace',
      workspace: 'strategy',
      section: 'decisions',
    })
    assert.deepEqual(parseHash('#/w/strategy/discussions/topic%201'), {
      name: 'workspace',
      workspace: 'strategy',
      section: 'discussions',
      topicId: 'topic 1',
    })
    assert.deepEqual(parseHash('#/w/research-lab'), { name: 'workspace', workspace: 'research-lab' })
    assert.deepEqual(parseHash('#/w/Bad!'), { name: 'home' })
    assert.deepEqual(parseHash('#/w/'), { name: 'home' })
  })

  it('serializes workspace routes and normalizes ids', () => {
    assert.equal(routeHash({ name: 'workspace', workspace: 'execution' }), '#/w/execution')
    assert.equal(routeHash({ name: 'workspace', workspace: 'strategy' }), '#/w/strategy')
    assert.equal(
      routeHash({ name: 'workspace', workspace: 'strategy', section: 'discussions', topicId: 't 1' }),
      '#/w/strategy/discussions/t%201',
    )
    assert.equal(routeHash({ name: 'workspace', workspace: 'strategy', section: 'research' }), '#/w/strategy/research')
    assert.equal(normalizeWorkspaceId(' Research-Lab '), 'research-lab')
    assert.equal(normalizeWorkspaceId('bad id'), null)
    assert.equal(normalizeWorkspaceId(''), null)
  })

  it('maps every route to its layout/notification workspace', () => {
    assert.equal(workspaceForRoute({ name: 'home' }), DEFAULT_WORKSPACE_ID)
    assert.equal(workspaceForRoute({ name: 'session' }), DEFAULT_WORKSPACE_ID)
    assert.equal(workspaceForRoute({ name: 'strategy' }), STRATEGY_WORKSPACE)
    assert.equal(workspaceForRoute({ name: 'workspace', workspace: 'strategy' }), 'strategy')
    assert.equal(workspaceForRoute({ name: 'workspace', workspace: 'research' }), 'research')
  })
})

describe('workspace-scoped layout profiles', () => {
  it('migrates the legacy single-workspace layout into execution only, once', () => {
    const legacy = defaultProfiles()
    legacy.profiles.laptop = { ...legacy.profiles.laptop, visible: 1 }
    const legacyRaw = serializeProfiles(legacy)

    const executionBoot = migrateWorkspaceProfiles('execution', legacyRaw, null, 1600)
    assert.equal(executionBoot.workspace, 'execution')
    assert.equal(executionBoot.profiles.profiles.laptop.visible, 1)
    assert.ok(executionBoot.doc.workspaces.execution)

    const strategyBoot = migrateWorkspaceProfiles('strategy', legacyRaw, null, 1600)
    assert.equal(strategyBoot.workspace, 'strategy')
    assert.equal(strategyBoot.profiles.profiles.laptop.visible, 2)
    assert.equal(strategyBoot.profiles.profiles.laptop.visible, defaultProfiles().profiles.laptop.visible)
  })

  it('persists one workspace without clobbering another window workspace', () => {
    const storage = memoryStorage()
    const execution = defaultProfiles()
    execution.profiles.laptop = { ...execution.profiles.laptop, visible: 1 }
    const strategy = defaultProfiles()
    strategy.profiles.ultrawide = { ...strategy.profiles.ultrawide, visible: 1 }

    persistWorkspaceProfiles(storage, 'execution', execution)
    persistWorkspaceProfiles(storage, 'strategy', strategy)
    const stored = JSON.parse(storage.getItem(WORKSPACE_PROFILES_KEY) || '{}')
    assert.ok(stored.workspaces.execution)
    assert.ok(stored.workspaces.strategy)
    assert.equal(workspaceProfilesFor(cleanWorkspaceProfiles(stored), 'execution').profiles.laptop.visible, 1)
    assert.equal(workspaceProfilesFor(cleanWorkspaceProfiles(stored), 'strategy').profiles.ultrawide.visible, 1)
    assert.equal(workspaceProfilesFor(defaultWorkspaceProfiles(), 'research').profiles.laptop.visible, 2)
  })

  it('replaces only one workspace tier and tolerates malformed stored documents', () => {
    const base = defaultWorkspaceProfiles()
    const updated = withWorkspaceProfile(base, 'research', 'phone', defaultProfiles().profiles.phone)
    assert.ok(updated.workspaces.research)
    assert.equal(Object.keys(base.workspaces).length, 0)
    assert.deepEqual(cleanWorkspaceProfiles({ version: 1, workspaces: { 'BAD ID': {}, research: { profiles: {} } } }), {
      version: 1,
      workspaces: { research: defaultProfiles() },
    })
    assert.deepEqual(cleanWorkspaceProfiles(null), defaultWorkspaceProfiles())
  })
})

describe('two-window notification claims', () => {
  it('lets the first window claim a tag and suppresses the duplicate from another window', () => {
    const storage = memoryStorage()
    const now = 1_000_000
    assert.equal(claimNotificationDelivery('turn:lead:1', now, storage, 'win-a'), true)
    assert.equal(claimNotificationDelivery('turn:lead:1', now + 50, storage, 'win-b'), false)
    // The same owner re-delivering is not blocked.
    assert.equal(claimNotificationDelivery('turn:lead:1', now + 60, storage, 'win-a'), true)
    // Claims expire after the TTL, so a closed window never silences the tag forever.
    assert.equal(claimNotificationDelivery('turn:lead:1', now + 60 + NOTIFY_CLAIM_TTL_MS + 1, storage, 'win-b'), true)
    const raw = JSON.parse(storage.getItem(NOTIFY_CLAIMS_STORAGE_KEY) || '{}')
    assert.equal(raw['turn:lead:1'].owner, 'win-b')
  })

  it('fails open when storage is missing or refuses to write', () => {
    assert.equal(claimNotificationDelivery('tag', 1, null, 'win-a'), true)
    const broken = {
      getItem() {
        throw new Error('blocked')
      },
      setItem() {
        throw new Error('blocked')
      },
    }
    assert.equal(claimNotificationDelivery('tag', 1, broken, 'win-a'), true)
  })
})

describe('workspaceRouteFor keeps StrategyView inside #/w/strategy', () => {
  it('rewrites strategy section navigation to the workspace route', () => {
    assert.deepEqual(
      workspaceRouteFor(
        { name: 'workspace', workspace: 'strategy', section: 'overview' },
        { name: 'strategy', section: 'decisions' },
      ),
      { name: 'workspace', workspace: 'strategy', section: 'decisions' },
    )
    assert.deepEqual(
      workspaceRouteFor(
        { name: 'workspace', workspace: 'strategy' },
        { name: 'strategy', section: 'discussions', topicId: 't 1' },
      ),
      { name: 'workspace', workspace: 'strategy', section: 'discussions', topicId: 't 1' },
    )
  })

  it('leaves non-strategy routes and legacy strategy navigation untouched', () => {
    const next = { name: 'strategy', section: 'research' } as const
    assert.equal(workspaceRouteFor({ name: 'strategy' }, next), next)
    assert.equal(workspaceRouteFor({ name: 'workspace', workspace: 'execution' }, next), next)
    assert.equal(workspaceRouteFor({ name: 'home' }, next), next)
  })
})

describe('workspace config normalization, ordering and banner state', () => {
  const raw = {
    ok: true,
    revision: 'rev-1',
    source: 'config',
    workspace_order: ['strategy', 'review-desk', 'missing'],
    workspaces: {
      'review-desk': {
        id: 'review-desk',
        title: 'Review Desk',
        kind: 'execution',
        shortcut: 'g 7',
        order: 2,
        groups: ['g2', 'g1'],
        panels: [
          { id: 'p1', kind: 'Sessions', title: 'Sessions', target: 'lead', group: 'g2', order: 2 },
          { id: 'p2', kind: 'strategy-overview', title: 'Overview', group: '', order: 0 },
          { id: 'p3', kind: 'strategy-decisions', title: 'Decisions', group: 'g1', order: 1 },
          { id: '', kind: 'ignored' },
        ],
      },
      strategy: {
        id: 'strategy',
        title: 'Strategy',
        kind: 'strategy',
        shortcut: '',
        order: 1,
        groups: [],
        panels: [],
      },
    },
    groups: {
      g1: { id: 'g1', title: 'Alpha', order: 2, panels: ['p3'] },
      g2: { id: 'g2', title: 'Zeta', order: 1, panels: ['p1'] },
    },
    targets: { lead: { kind: 'execution' } },
    history_depth: 1,
  }

  it('normalizes untrusted payloads and preserves server workspace order', () => {
    const snapshot = normalizeWorkspaceSnapshot(raw)
    assert.ok(snapshot)
    assert.equal(snapshot.revision, 'rev-1')
    assert.deepEqual(
      orderedWorkspaces(snapshot).map((ws) => ws.id),
      ['strategy', 'review-desk'],
    )
    const desk = workspaceById(snapshot, ' REVIEW-DESK ')
    assert.ok(desk)
    assert.equal(desk.title, 'Review Desk')
    assert.equal(desk.panels.length, 3)
    assert.equal(desk.panels[0].kind, 'sessions')
    assert.equal(workspaceConfigNeedsAttention(snapshot), false)
    assert.equal(normalizeWorkspaceSnapshot(null), null)
    assert.equal(normalizeWorkspaceSnapshot('not-an-object'), null)
  })

  it('orders panels into ungrouped first then groups by order and id', () => {
    const snapshot = normalizeWorkspaceSnapshot(raw)
    assert.ok(snapshot)
    const desk = workspaceById(snapshot, 'review-desk')
    const sections = orderedWorkspaceSections(desk, snapshot.groups)
    assert.deepEqual(
      sections.map((s) => ({
        group: s.group?.id ?? null,
        panels: s.panels.map((p) => p.id),
      })),
      [
        { group: null, panels: ['p2'] },
        { group: 'g2', panels: ['p1'] },
        { group: 'g1', panels: ['p3'] },
      ],
    )
  })

  it('reflects a moved panel and reordered panels in the section layout', () => {
    const snapshot = normalizeWorkspaceSnapshot(raw)
    assert.ok(snapshot)
    const desk = workspaceById(snapshot, 'review-desk')
    assert.ok(desk)
    const moved = {
      ...desk,
      panels: desk.panels.map((panel) =>
        panel.id === 'p1' ? { ...panel, group: 'g1', order: 0 } : panel,
      ),
    }
    const sections = orderedWorkspaceSections(moved, snapshot.groups)
    assert.deepEqual(
      sections.map((s) => ({ group: s.group?.id ?? null, panels: s.panels.map((p) => p.id) })),
      [
        { group: null, panels: ['p2'] },
        { group: 'g2', panels: [] },
        { group: 'g1', panels: ['p1', 'p3'] },
      ].filter((s) => s.panels.length > 0),
    )
    // Panel.group creates the group reference even when workspace.groups omits it.
    const loose = { ...desk, groups: [], panels: desk.panels.map((p) => (p.id === 'p2' ? { ...p, group: 'g2' } : p)) }
    assert.deepEqual(
      orderedWorkspaceSections(loose, snapshot.groups).map((s) => ({
        group: s.group?.id ?? null,
        panels: s.panels.map((p) => p.id),
      })),
      [
        { group: 'g2', panels: ['p2', 'p1'] },
        { group: 'g1', panels: ['p3'] },
      ],
    )
  })

  it('surfaces invalid/stale snapshots and builds banner copy from the first error', () => {
    const snapshot = normalizeWorkspaceSnapshot({
      ...raw,
      ok: false,
      stale: true,
      errors: [{ code: 'invalid', message: 'bad panel kind', path: 'config.toml' }],
      placeholders: [{ title: 'Fix config', message: 'Save a valid TOML', path: 'config.toml', action: 'Reload' }],
    })
    assert.ok(snapshot)
    assert.equal(workspaceConfigNeedsAttention(snapshot), true)
    const copy = workspaceConfigBannerCopy(snapshot)
    assert.equal(copy.title, 'Fix config')
    assert.equal(copy.message, 'Save a valid TOML')
    assert.equal(copy.path, 'config.toml')
    assert.equal(copy.action, 'Reload')
    const errorsOnly = normalizeWorkspaceSnapshot({
      ...raw,
      ok: false,
      errors: [{ code: 'invalid', message: 'bad panel kind', path: 'config.toml' }],
    })
    assert.ok(errorsOnly)
    assert.equal(workspaceConfigBannerCopy(errorsOnly).message, 'bad panel kind')
  })

  it('maps panel kinds to StrategyView sections and routes to workspace kinds', () => {
    assert.equal(strategySectionForPanelKind('strategy-overview'), 'overview')
    assert.equal(strategySectionForPanelKind('decisions'), 'decisions')
    assert.equal(strategySectionForPanelKind('research'), 'research')
    assert.equal(strategySectionForPanelKind('sessions'), null)
    const snapshot = normalizeWorkspaceSnapshot(raw)
    assert.equal(workspaceKindForRoute(snapshot, { name: 'strategy' }), 'strategy')
    assert.equal(workspaceKindForRoute(snapshot, { name: 'workspace', workspace: 'strategy' }), 'strategy')
    assert.equal(workspaceKindForRoute(snapshot, { name: 'workspace', workspace: 'execution' }), 'execution')
    assert.equal(workspaceKindForRoute(snapshot, { name: 'workspace', workspace: 'review-desk' }), 'execution')
    assert.equal(workspaceKindForRoute(snapshot, { name: 'home' }), 'execution')
  })
})

describe('workspace snapshot equality', () => {
  const baseRaw = {
    ok: true,
    revision: 'rev-1',
    source: 'config',
    workspace_order: ['strategy', 'review-desk'],
    workspaces: {
      'review-desk': {
        id: 'review-desk',
        title: 'Review Desk',
        kind: 'execution',
        panels: [{ id: 'p1', kind: 'Sessions', title: 'Sessions', target: 'lead', group: 'g2', order: 2 }],
      },
      strategy: { id: 'strategy', title: 'Strategy', kind: 'strategy', panels: [] },
    },
    groups: { g1: { id: 'g1', title: 'Alpha', order: 2, panels: ['p1'] } },
    participants: {
      lead: {
        id: 'lead',
        kind: 'execution',
        display: 'Lead',
        role: 'lead',
        lead: '',
        target: '',
        workspace: 'execution',
        aliases: [],
      },
    },
    targets: { lead: { kind: 'execution' } },
    history_depth: 1,
  }

  it('ignores observed_at so unchanged polls keep the same snapshot reference', () => {
    const a = normalizeWorkspaceSnapshot({ ...baseRaw, observed_at: '2026-01-01T00:00:00Z' })
    const b = normalizeWorkspaceSnapshot({ ...baseRaw, observed_at: '2026-01-01T00:00:02Z' })
    assert.ok(a)
    assert.ok(b)
    assert.notEqual(a.observed_at, b.observed_at)
    assert.equal(workspaceSnapshotEqual(a, b), true)
    assert.equal(workspaceSnapshotEqual(a, a), true)
    assert.equal(workspaceSnapshotEqual(null, null), true)
    assert.equal(workspaceSnapshotEqual(undefined, null), true)
    assert.equal(workspaceSnapshotEqual(a, null), false)
    assert.equal(workspaceSnapshotEqual(null, a), false)
  })

  it('detects changes to every non-volatile field', () => {
    const snapshot = normalizeWorkspaceSnapshot(baseRaw)
    assert.ok(snapshot)
    const variants = [
      { ...snapshot, revision: 'rev-2' },
      { ...snapshot, ok: false },
      { ...snapshot, stale: true },
      { ...snapshot, source: 'last-good' },
      { ...snapshot, config_path: '/other/config.toml' },
      { ...snapshot, workspace_order: ['review-desk', 'strategy'] },
      {
        ...snapshot,
        workspaces: {
          ...snapshot.workspaces,
          strategy: { ...snapshot.workspaces.strategy, title: 'Renamed' },
        },
      },
      { ...snapshot, groups: { ...snapshot.groups, g1: { ...snapshot.groups.g1, title: 'Renamed' } } },
      {
        ...snapshot,
        participants: {
          lead: { ...snapshot.participants!.lead, kind: 'strategy' },
        },
      },
      { ...snapshot, targets: { lead: { kind: 'strategy' } } },
      { ...snapshot, errors: [{ code: 'invalid', message: 'bad', path: 'config.toml' }] },
      { ...snapshot, placeholders: [{ title: 'Fix', message: 'Save', path: 'config.toml' }] },
      { ...snapshot, history_depth: 9 },
      { ...snapshot, last_reload_ms: 12 },
      { ...snapshot, warning: 'changed' },
    ]
    for (const variant of variants) {
      assert.equal(workspaceSnapshotEqual(snapshot, variant), false)
    }
  })
})

describe('configured workspace shortcuts', () => {
  const snapshot = normalizeWorkspaceSnapshot({
    ok: true,
    revision: 'r',
    workspace_order: ['execution', 'strategy', 'review-desk'],
    workspaces: {
      execution: { id: 'execution', title: 'Execution', kind: 'execution', shortcut: '', order: 0, panels: [] },
      strategy: { id: 'strategy', title: 'Strategy', kind: 'strategy', shortcut: 'Alt+2', order: 1, panels: [] },
      'review-desk': { id: 'review-desk', title: 'Review Desk', kind: 'execution', shortcut: 'g 7', order: 2, panels: [] },
    },
    groups: {},
  })

  it('parses single combos and two-key chords', () => {
    assert.deepEqual(parseWorkspaceShortcut('Alt+7'), { chord: '', key: '7', mod: false, alt: true, shift: false })
    assert.deepEqual(parseWorkspaceShortcut('Cmd+Shift+K'), { chord: '', key: 'k', mod: true, alt: false, shift: true })
    assert.deepEqual(parseWorkspaceShortcut('g 7'), { chord: 'g', key: '7', mod: false, alt: false, shift: false })
    assert.equal(parseWorkspaceShortcut('Ctrl+Foo'), null)
    assert.equal(parseWorkspaceShortcut('a b c'), null)
    assert.equal(parseWorkspaceShortcut(''), null)
  })

  it('matches exact modifiers and chord state', () => {
    assert.equal(shortcutMatches('Alt+7', { key: '7', altKey: true }), true)
    assert.equal(shortcutMatches('Alt+7', { key: '7', altKey: true, metaKey: true }), false)
    assert.equal(shortcutMatches('Alt+7', { key: '7' }), false)
    assert.equal(shortcutMatches('g 7', { key: '7' }, 'g'), true)
    assert.equal(shortcutMatches('g 7', { key: '7' }, 'x'), false)
    assert.equal(shortcutMatches('g 7', { key: '7' }), false)
    assert.equal(shortcutMatches('g 7', { key: '7', altKey: true }, 'g'), false)
  })

  it('resolves the configured workspace target and chord prefixes', () => {
    assert.equal(workspaceShortcutTarget(snapshot, { key: '2', altKey: true })?.id, 'strategy')
    assert.equal(workspaceShortcutTarget(snapshot, { key: '7' }, 'g')?.id, 'review-desk')
    assert.equal(workspaceShortcutTarget(snapshot, { key: '7' }, false), null)
    assert.equal(hasWorkspaceChordPrefix(snapshot, 'g'), true)
    assert.equal(hasWorkspaceChordPrefix(snapshot, 'x'), false)
    assert.equal(formatWorkspaceShortcut('g 7'), 'G 7')
    assert.equal(formatWorkspaceShortcut('Alt+7'), '⌥7')
    assert.equal(formatWorkspaceShortcut('Cmd+Shift+K'), '⌘⇧K')
  })
})
