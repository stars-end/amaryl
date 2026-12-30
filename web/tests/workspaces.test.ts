import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { normalizeWorkspaceId, parseHash, routeHash, workspaceForRoute, STRATEGY_WORKSPACE } from '../src/app/route.ts'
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

describe('App window wiring and notification hygiene source contracts', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const usePanes = readFileSync(new URL('../src/sessions/usePanes.ts', import.meta.url), 'utf8')
  const canvas = readFileSync(new URL('../src/sessions/SessionCanvas.tsx', import.meta.url), 'utf8')
  const notif = readFileSync(new URL('../src/hooks/useSessionNotifications.ts', import.meta.url), 'utf8')

  it('opens workspace windows with native window.open, never a custom OS window manager', () => {
    assert.match(app, /window\.open\(url\.toString\(\), '_blank', 'noopener'\)/)
    assert.match(app, /routeHash\(\{ name: 'workspace', workspace \}\)/)
    assert.match(app, /data-workspace=\{workspaceId\}/)
    assert.match(app, /<SessionCanvas[\s\S]*?workspace=\{workspaceId\}/)
    assert.equal(/electron|BrowserWindow|new Window\(/i.test(app), false)
  })

  it('persists workspace layouts under the workspace-scoped key, not a new per-window key', () => {
    assert.match(usePanes, /persistWorkspaceProfiles\(window\.localStorage, activeWorkspace, profiles\)/)
    assert.match(usePanes, /migrateWorkspaceProfiles\(/)
    assert.equal(/BroadcastChannel|SharedWorker/.test(app + usePanes + notif + canvas), false)
  })
})
