import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  SLOT_MAP_MIN_HEIGHT_PX,
  SLOT_MAP_MIN_TILES,
  SLOT_MAP_QUERY,
  TALL_MIN_HEIGHT_PX,
  TALL_QUERY,
  WORKERS_EXPANDED_KEY,
  buildSlotTiles,
  collectSlotSources,
  isTallSidebarHeight,
  loadWorkerExpandPrefs,
  saveWorkerExpandPrefs,
  shouldShowSlotMap,
  sidebarWidthTier,
  summarizeHostWorkers,
  workersExpandedFor,
} from '../src/shell/sidebarRailModel.ts'
import { ULTRA_PX, WIDE_PX } from '../src/lib/feedDock.ts'
import type { UsageResponse } from '../src/types.ts'

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial))
  return {
    get length() {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, String(v)),
  }
}

const usage = {
  compute: {
    host: {
      available: true,
      label: 'studio',
      memory: { available: true, used_pct: 41.4, free_gb: 90.2, total_gb: 128 },
      cpu: { available: true, used_pct: 12.2 },
    },
    colab: { available: true, remote_active_workers: 2 },
  },
} as unknown as UsageResponse

describe('tall sidebar breakpoints', () => {
  it('uses height thresholds 950 (tall) and 1200 (slot map)', () => {
    assert.equal(TALL_MIN_HEIGHT_PX, 950)
    assert.equal(SLOT_MAP_MIN_HEIGHT_PX, 1200)
    assert.equal(TALL_QUERY, '(min-height: 950px)')
    assert.equal(SLOT_MAP_QUERY, '(min-height: 1200px)')
    assert.equal(isTallSidebarHeight(949), false)
    assert.equal(isTallSidebarHeight(950), true)
    assert.equal(isTallSidebarHeight(1440), true)
  })

  it('slot map needs >=1200px height and >=3 tiles', () => {
    assert.equal(SLOT_MAP_MIN_TILES, 3)
    assert.equal(shouldShowSlotMap(1440, 2), false)
    assert.equal(shouldShowSlotMap(900, 4), false)
    assert.equal(shouldShowSlotMap(1200, 3), true)
    assert.equal(shouldShowSlotMap(1440, 4), true)
  })

  it('width tiers reuse WIDE_PX / ULTRA_PX from feedDock without redefining them', () => {
    assert.equal(sidebarWidthTier(WIDE_PX - 1), 'compact')
    assert.equal(sidebarWidthTier(WIDE_PX), 'wide')
    assert.equal(sidebarWidthTier(ULTRA_PX - 1), 'wide')
    assert.equal(sidebarWidthTier(ULTRA_PX), 'ultra')
  })
})

describe('worker expansion prefs', () => {
  it('keeps routine healthy workers collapsed by default on tall and short viewports', () => {
    assert.equal(workersExpandedFor('a:oc', true, 2, {}), false)
    assert.equal(workersExpandedFor('a:oc', true, 0, {}), false)
    assert.equal(workersExpandedFor('a:oc', false, 2, {}), false)
  })

  it('user toggle wins in both directions and is independent of the tall flag', () => {
    assert.equal(workersExpandedFor('a:oc', true, 2, { 'a:oc': false }), false)
    assert.equal(workersExpandedFor('a:oc', false, 0, { 'a:oc': true }), true)
  })

  it('persists across reload and ignores corrupt storage', () => {
    const storage = memoryStorage()
    saveWorkerExpandPrefs({ 'a:oc': false }, storage)
    assert.deepEqual(loadWorkerExpandPrefs(storage), { 'a:oc': false })
    assert.equal(loadWorkerExpandPrefs(storage)['a:oc'], false, 'collapse survives reload')

    const bad = memoryStorage({ [WORKERS_EXPANDED_KEY]: '{nope' })
    assert.deepEqual(loadWorkerExpandPrefs(bad), {})
    const mixed = memoryStorage({ [WORKERS_EXPANDED_KEY]: JSON.stringify({ a: true, b: 'yes', c: false }) })
    assert.deepEqual(loadWorkerExpandPrefs(mixed), { a: true, c: false })
    assert.doesNotThrow(() => saveWorkerExpandPrefs({ a: true }, null))
  })
})

describe('host + worker summary', () => {
  it('summarises host RAM and running/total workers on one line', () => {
    const rail = {
      primaryLeads: [{ key: 'l1', activeWorkers: [{ active: true }], totalWorkers: 3 }],
      secondaryLeads: [],
      primaryRemoteGroups: [],
      secondaryRemoteGroups: [],
    } as unknown as Parameters<typeof summarizeHostWorkers>[1]
    const s = summarizeHostWorkers(usage, rail)
    assert.equal(s.hostLabel, 'studio')
    assert.equal(s.memoryUsedPct, 41)
    assert.equal(s.runningWorkers, 1)
    assert.equal(s.totalWorkers, 3)
    assert.equal(s.remoteWorkers, 2)
    assert.equal(s.text, 'studio · RAM 41% · 1 of 3 workers running')
    assert.ok(!s.text.includes('\n'))
  })

  it('degrades gracefully without usage or workers', () => {
    const empty = { primaryLeads: [], secondaryLeads: [], primaryRemoteGroups: [], secondaryRemoteGroups: [] } as unknown as Parameters<typeof summarizeHostWorkers>[1]
    const s = summarizeHostWorkers(null, empty)
    assert.equal(s.text, 'Host · RAM n/a · no workers')
    assert.equal(s.memoryUsedPct, null)
  })
})

describe('slot map', () => {
  it('collects open panes from the two-pane model and honours maximized', () => {
    const panes = {
      paneCount: 2,
      maximized: null,
      panes: {
        left: { targetName: 'session-a:oc', label: 'A' },
        right: { targetName: 'session-b:agy', label: 'B' },
      },
    }
    assert.deepEqual(collectSlotSources(panes).map((s) => s.targetName), ['session-a:oc', 'session-b:agy'])
    assert.deepEqual(collectSlotSources({ ...panes, maximized: 'right' }).map((s) => s.targetName), ['session-b:agy'])
    assert.deepEqual(collectSlotSources({ ...panes, paneCount: 1 }).map((s) => s.targetName), ['session-a:oc'])
    assert.deepEqual(collectSlotSources(null), [])
  })

  it('reads the v3 slots model: skips padded empty slots and honours layout.visible', () => {
    const layout = (visible: 1 | 2) => ({
      slots: [
        { kind: 'opencode', targetName: 'session-a:oc', url: null },
        { kind: 'opencode', targetName: 'session-b:agy', url: null },
      ],
      visible,
    })
    const v3 = (visible: 1 | 2) => ({ slots: layout(visible).slots, layout: layout(visible) })
    assert.deepEqual(collectSlotSources(v3(2)).map((s) => [s.side, s.targetName]), [
      ['left', 'session-a:oc'],
      ['right', 'session-b:agy'],
    ])
    assert.deepEqual(collectSlotSources(v3(1)).map((s) => s.targetName), ['session-a:oc'])
    assert.deepEqual(collectSlotSources({ ...v3(2), maximizedSlot: 1 }).map((s) => s.targetName), ['session-b:agy'])
    assert.deepEqual(
      collectSlotSources({ slots: [layout(2).slots[0], { kind: 'opencode', targetName: '', url: null }], layout: { visible: 2 } }).map((s) => s.targetName),
      ['session-a:oc'],
    )
  })

  it('accepts ordered slots beyond two so 3+ tiles can be reached (height >=1200 rule)', () => {
    const sources = collectSlotSources({
      layout: { visible: 3 },
      slots: [
        { kind: 'opencode', targetName: 'a:oc', url: null },
        { kind: 'agy', targetName: 'b:agy', url: 'agy-acp://b' },
        { kind: 'opencode', targetName: 'c:oc', url: null },
      ],
    })
    assert.equal(sources.length, 3)
    assert.equal(shouldShowSlotMap(1440, sources.length), true)
    assert.equal(shouldShowSlotMap(1199, sources.length), false)
  })

  it('accepts a future multi-slot collection so 3+ tiles can be reached', () => {
    const slots = [{ targetName: 'a' }, { targetName: 'b' }, { targetName: 'c' }]
    assert.equal(collectSlotSources({ slots }).length, 3)
    assert.equal(collectSlotSources({ slots, maximized: 'left' }).length, 1)
  })

  it('builds tiles with glyph, tone, label and running state', () => {
    const tiles = buildSlotTiles(
      [{ side: 'left', targetName: 'a:oc', state: 'working' }, { key: 'k2', target_name: 'b:agy' }],
      (n) => ({ glyph: n.slice(0, 1), tone: 'live' }),
      (n) => `label ${n}`,
    )
    assert.deepEqual(tiles.map((t) => [t.side, t.glyph, t.running, t.label]), [
      ['left', 'a', true, 'label a:oc'],
      ['right', 'b', false, 'label b:agy'],
    ])
  })
})
