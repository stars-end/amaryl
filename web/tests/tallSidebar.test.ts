import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  SLOT_MAP_MIN_HEIGHT_PX,
  SLOT_MAP_MIN_TILES,
  SLOT_MAP_QUERY,
  TALL_MIN_HEIGHT_PX,
  TALL_QUERY,
  RAIL_PREFS_KEY,
  loadRailPrefs,
  railPref,
  saveRailPrefs,
  buildSlotTiles,
  collectSlotSources,
  isTallSidebarHeight,
  shouldShowSlotMap,
  sidebarWidthTier,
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

describe('rail section prefs', () => {
  it('falls back to the default until the founder folds or unfolds a section', () => {
    assert.equal(railPref({}, 'workers', false), false, 'workers start collapsed')
    assert.equal(railPref({}, 'stats', true), true)
    assert.equal(railPref({ workers: true }, 'workers', false), true, 'an explicit choice wins')
    assert.equal(railPref({ workers: false }, 'workers', true), false)
  })

  it('persists across reload and ignores corrupt or unknown entries', () => {
    const storage = memoryStorage()
    saveRailPrefs({ workers: true, recent: false }, storage)
    assert.deepEqual(loadRailPrefs(storage), { workers: true, recent: false })
    assert.equal(loadRailPrefs(storage).workers, true, 'the choice survives reload')
    assert.deepEqual(loadRailPrefs(memoryStorage({ [RAIL_PREFS_KEY]: '{nope' })), {})
    const mixed = memoryStorage({ [RAIL_PREFS_KEY]: JSON.stringify({ slots: true, nope: true, recent: 'yes' }) })
    assert.deepEqual(loadRailPrefs(mixed), { slots: true })
    assert.doesNotThrow(() => saveRailPrefs({ slots: true }, null))
    assert.doesNotThrow(() => loadRailPrefs(null))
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
