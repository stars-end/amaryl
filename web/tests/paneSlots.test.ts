import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  applyLayoutChoice,
  LEGACY_PANELS_AUTOSAVE_KEY,
  LEGACY_PANES_KEY,
  LEGACY_LAYOUT_KEY,
  MAX_SLOTS,
  SLOTS_KEY,
  SLOTS_VERSION,
  cleanLayout,
  cleanSlot,
  closeRightSlot,
  collapseFourSlots,
  defaultLayout,
  emptySlot,
  fromLegacy,
  makeSlot,
  migrateLayout,
  panelStorageFor,
  sideOf,
  slotAt,
  slotIndexVisible,
  slotKind,
  splitPick,
  toggleMaximizedSlot,
  togglePreset,
  usablePanelDoc,
  withFourSlots,
  withSlot,
  replaceSlotIndex,
  type SlotsLayout,
} from '../src/sessions/paneSlots.ts'

const URLS = {
  lead: 'http://127.0.0.1:1/s/ses_a',
  agy: 'rex-terminal://alpha%3Aagy',
  acp: 'agy-acp://beta',
  cf: 'cf-harness://gamma',
  worker: 'http://127.0.0.1:1/s/ses_w',
}

function storage(init: Record<string, string>): {
  get: (k: string) => string | null
  set: (k: string, v: string) => void
  dump: () => Record<string, string>
} {
  const map = new Map(Object.entries(init))
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => void map.set(k, v),
    dump: () => Object.fromEntries(map),
  }
}

const lead = (targetName: string, url: string | null = URLS.lead, label?: string) => ({ targetName, url, ...(label ? { label } : {}) })

describe('paneSlots: slot kinds', () => {
  it('classifies by route protocol; everything else is an OpenCode slot', () => {
    assert.equal(slotKind('alpha:agy', URLS.agy), 'agy')
    assert.equal(slotKind('beta', URLS.acp), 'agy')
    assert.equal(slotKind('gamma', URLS.cf), 'agy')
    assert.equal(slotKind('alpha', URLS.lead), 'opencode')
    assert.equal(slotKind('worker:x', URLS.worker), 'opencode')
    assert.equal(slotKind('', null), 'opencode')
  })

  it('cleanSlot fills kind when missing and drops malformed fields', () => {
    assert.deepEqual(cleanSlot({ targetName: 'alpha', url: 'rex-terminal://alpha' }, 1), {
      kind: 'agy',
      targetName: 'alpha',
      url: 'rex-terminal://alpha',
    })
    assert.deepEqual(cleanSlot({ targetName: 'alpha', url: 42, label: '' }, 0), { kind: 'opencode', targetName: 'alpha', url: null })
    assert.deepEqual(cleanSlot(null, 1), emptySlot(1))
    assert.deepEqual(cleanSlot('nope', 0), emptySlot(0))
    // An explicit kind is trusted but an empty target is always an empty slot.
    assert.deepEqual(cleanSlot({ kind: 'agy', targetName: '', url: 'rex-terminal://x' }, 1), emptySlot(1))
  })
})

describe('paneSlots: v2 migration (amaryl.cockpit.panes.v2 + layout.v2)', () => {
  it('migrates a two-pane layout without loss and folds in the cockpit-v4 drag width', () => {
    const s = storage({
      [LEGACY_PANES_KEY]: JSON.stringify({ left: lead('alpha', URLS.lead, 'Alpha'), right: lead('alpha:agy', URLS.agy) }),
      [LEGACY_LAYOUT_KEY]: JSON.stringify({ paneCount: 2 }),
      [LEGACY_PANELS_AUTOSAVE_KEY]: JSON.stringify({ 'oc-left,oc-right': { expandToSizes: { 'oc-left': 65 }, layout: [58.5, 41.5] } }),
    })
    const { layout, legacyKeys } = migrateLayout(s.get)
    assert.equal(layout.version, SLOTS_VERSION)
    assert.equal(layout.visible, 2)
    assert.deepEqual(layout.slots.slice(0, 2), [
      { kind: 'opencode', targetName: 'alpha', url: URLS.lead, label: 'Alpha' },
      { kind: 'agy', targetName: 'alpha:agy', url: URLS.agy },
    ])
    assert.deepEqual(layout.sizes, [58.5, 41.5])
    assert.deepEqual(layout.panels, { 'oc-left,oc-right': { expandToSizes: { 'oc-left': 65 }, layout: [58.5, 41.5] } })
    assert.deepEqual(legacyKeys.sort(), [LEGACY_LAYOUT_KEY, LEGACY_PANELS_AUTOSAVE_KEY, LEGACY_PANES_KEY].sort())
  })

  it('migrates a single-pane layout with a stale right slot exactly as v2 rendered it (paneCount wins)', () => {
    const s = storage({
      [LEGACY_PANES_KEY]: JSON.stringify({ left: lead('worker:abc', URLS.worker), right: lead('alpha:agy', URLS.agy) }),
      [LEGACY_LAYOUT_KEY]: JSON.stringify({ paneCount: 1 }),
    })
    const { layout } = migrateLayout(s.get)
    assert.equal(layout.visible, 1)
    assert.equal(layout.slots[0].targetName, 'worker:abc')
    assert.equal(layout.slots[0].kind, 'opencode')
    // The right slot is retained but hidden, which is what the v2 UI did.
    assert.equal(layout.slots[1].targetName, 'alpha:agy')
    assert.equal(layout.sizes, undefined)
  })

  it('round-trips a worker key, an ACP route and a CF harness route with their kinds', () => {
    const s = storage({
      [LEGACY_PANES_KEY]: JSON.stringify({
        left: { targetName: 'worker:ses_1', url: URLS.worker, label: 'W' },
        right: { targetName: 'beta', url: URLS.acp },
      }),
      [LEGACY_LAYOUT_KEY]: JSON.stringify({ paneCount: 2 }),
    })
    const { layout } = migrateLayout(s.get)
    assert.deepEqual(layout.slots.slice(0, 2).map((x) => x.kind), ['opencode', 'agy'])
    assert.equal(layout.slots[0].label, 'W')
    assert.deepEqual(fromLegacy({ left: { targetName: 'g', url: URLS.cf }, right: {} }, 2).slots.slice(0, 2).map((x) => x.kind), ['agy', 'opencode'])
    // A stale kind on a saved slot is corrected from its route.
    assert.equal(cleanSlot({ kind: 'opencode', targetName: 'alpha:agy', url: URLS.agy }, 1).kind, 'agy')
  })
})

describe('paneSlots: malformed and partial saved data falls back safely', () => {
  it('returns the default layout when nothing is saved', () => {
    const s = storage({})
    const { layout, legacyKeys } = migrateLayout(s.get)
    assert.deepEqual(layout, defaultLayout())
    assert.deepEqual(legacyKeys, [])
  })

  it('returns the default layout when every legacy key is malformed JSON', () => {
    const s = storage({ [LEGACY_PANES_KEY]: '{not json', [LEGACY_LAYOUT_KEY]: '[]', [LEGACY_PANELS_AUTOSAVE_KEY]: 'null' })
    const { layout } = migrateLayout(s.get)
    assert.deepEqual(layout, defaultLayout())
  })

  it('falls back to default when v2 panes is a non-object or has no usable left slot', () => {
    for (const bad of ['"str"', '42', 'null', '[1,2]', '{"left":null,"right":null}', '{}']) {
      const s = storage({ [LEGACY_PANES_KEY]: bad, [LEGACY_LAYOUT_KEY]: '{"paneCount":2}' })
      const { layout } = migrateLayout(s.get)
      assert.deepEqual(layout.slots.slice(0, 2), [emptySlot(0), emptySlot(1)], `panes=${bad}`)
      assert.equal(layout.slots.length, MAX_SLOTS, `panes=${bad}`)
    }
  })

  it('keeps a partial v2 document: a missing layout key means one pane, a missing right means empty slot 1', () => {
    const s = storage({ [LEGACY_PANES_KEY]: JSON.stringify({ left: lead('alpha') }) })
    const { layout } = migrateLayout(s.get)
    assert.equal(layout.visible, 1)
    assert.deepEqual(layout.slots.slice(0, 2), [{ kind: 'opencode', targetName: 'alpha', url: URLS.lead }, emptySlot(1)])
  })

  it('ignores a corrupt cockpit-v4 autosave and still migrates the panes', () => {
    const s = storage({
      [LEGACY_PANES_KEY]: JSON.stringify({ left: lead('alpha'), right: lead('alpha:agy', URLS.agy) }),
      [LEGACY_LAYOUT_KEY]: JSON.stringify({ paneCount: 2 }),
      [LEGACY_PANELS_AUTOSAVE_KEY]: JSON.stringify({ 'oc-left,oc-right': { layout: ['a', null] } }),
    })
    const { layout } = migrateLayout(s.get)
    assert.equal(layout.visible, 2)
    assert.equal(layout.sizes, undefined)
  })

  it('falls back to legacy keys when a v3 document exists but is not an object', () => {
    const s = storage({
      [SLOTS_KEY]: '"garbage"',
      [LEGACY_PANES_KEY]: JSON.stringify({ left: lead('alpha') }),
    })
    const { layout, legacyKeys } = migrateLayout(s.get)
    assert.equal(layout.slots[0].targetName, 'alpha')
    assert.ok(legacyKeys.includes(SLOTS_KEY))
  })

  it('prefers a valid v3 document and never touches legacy keys again', () => {
    const v3: SlotsLayout = { version: 3, slots: [makeSlot('alpha', URLS.lead), emptySlot(1)], visible: 1 }
    const s = storage({
      [SLOTS_KEY]: JSON.stringify(v3),
      [LEGACY_PANES_KEY]: JSON.stringify({ left: lead('zzz') }),
    })
    const { layout, legacyKeys } = migrateLayout(s.get)
    assert.equal(layout.slots[0].targetName, 'alpha')
    assert.deepEqual(legacyKeys, [])
  })

  it('cleans a partial v3 document: pads slots, fixes visible, drops bad sizes', () => {
    assert.deepEqual(cleanLayout({ version: 3, slots: [{ targetName: 'a', url: URLS.lead }] }), {
      version: 3,
      slots: [{ kind: 'opencode', targetName: 'a', url: URLS.lead }, emptySlot(1), emptySlot(2), emptySlot(3)],
      visible: 1,
    })
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }, { targetName: 'b' }] }).visible, 2)
    // An explicit visible count is honoured verbatim, as v2 honoured paneCount (an empty right shows the empty canvas).
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }], visible: 2 }).visible, 2)
    // A missing or invalid visible count is inferred from slot 1.
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }] }).visible, 1)
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }, { targetName: 'b' }], visible: 'x' }).visible, 2)
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }], visible: 3 }).visible, 1)
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }], visible: 2 }).slots.length, MAX_SLOTS)
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }], sizes: [50, 'x'] }).sizes, undefined)
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }], sizes: [50, 120] }).sizes, undefined)
    assert.deepEqual(cleanLayout({ version: 3, slots: [{ targetName: 'a' }], sizes: [50, 50] }).sizes, [50, 50])
    assert.equal(cleanLayout(null).slots.length, MAX_SLOTS)
    assert.equal(cleanLayout('x').slots.length, MAX_SLOTS)
    assert.equal(cleanLayout({ version: 3, slots: 'x' }).visible, 1)
    assert.equal(cleanLayout({ version: 3, slots: [emptySlot(0)], panels: [] }).panels, undefined)
    assert.deepEqual(cleanLayout({ version: 3, slots: [emptySlot(0)], panels: { k: 1 } }).panels, { k: 1 })
  })

  it('usablePanelDoc accepts only plain objects', () => {
    assert.deepEqual(usablePanelDoc({ a: 1 }), { a: 1 })
    assert.equal(usablePanelDoc([1]), undefined)
    assert.equal(usablePanelDoc('x'), undefined)
    assert.equal(usablePanelDoc(null), undefined)
  })
})

describe('paneSlots: aliases and slot editing', () => {
  it('left and right are slot 0 and slot 1', () => {
    assert.equal(sideOf(0), 'left')
    assert.equal(sideOf(1), 'right')
    const l = withSlot(defaultLayout(), 'right', makeSlot('r', URLS.agy))
    assert.equal(slotAt(l, 'right').targetName, 'r')
    assert.equal(slotAt(l, 'left').targetName, '')
    assert.equal(l.slots.length, MAX_SLOTS)
  })

  it('withSlot pads a short slot list and never exceeds MAX_SLOTS', () => {
    const short: SlotsLayout = { version: 3, slots: [], visible: 1 }
    const l = withSlot(short, 'right', makeSlot('r', URLS.agy))
    assert.equal(l.slots.length, MAX_SLOTS)
    assert.deepEqual(l.slots[0], emptySlot(0))
    const over = withSlot({ version: 3, slots: [emptySlot(0), emptySlot(1), emptySlot(2)], visible: 1 }, 'left', makeSlot('x', null))
    assert.equal(over.slots.length, MAX_SLOTS)
  })
})

describe('paneSlots: split, close-right, maximize and phone behave as before', () => {
  const two: SlotsLayout = {
    version: 3,
    slots: [makeSlot('alpha', URLS.lead), makeSlot('alpha:agy', URLS.agy)],
    visible: 2,
    sizes: [60, 40],
  }

  it('close-right (⌘\\) collapses to one visible slot, keeps slot 1 content and the widths', () => {
    const out = closeRightSlot(two)
    assert.equal(out.visible, 1)
    assert.equal(out.slots[1].targetName, 'alpha:agy')
    assert.deepEqual(out.sizes, [60, 40])
    assert.equal(closeRightSlot(out), out, 'idempotent when already single')
  })

  it('maximize toggles per slot and restoring shows both again', () => {
    assert.equal(toggleMaximizedSlot(null, 1), 1)
    assert.equal(toggleMaximizedSlot(1, 1), null)
    assert.equal(toggleMaximizedSlot(1, 0), 0)
    assert.equal(slotIndexVisible(two, 0, 1), false)
    assert.equal(slotIndexVisible(two, 1, 1), true)
    assert.equal(slotIndexVisible(two, 0, null), true)
    assert.equal(slotIndexVisible(two, 1, null), true)
    assert.equal(slotIndexVisible({ ...two, visible: 1 }, 1, null), false)
    assert.equal(slotIndexVisible({ ...two, visible: 1 }, 0, null), true)
  })

  it('split picks the paired agy buddy for a lead on slot 0', () => {
    const pick = splitPick({
      slot0: makeSlot('alpha', URLS.lead),
      webPeer: () => undefined,
      agyPeer: (leadName) => (leadName === 'alpha' ? { target_name: 'alpha:agy' } : undefined),
      ownerLead: 'alpha',
      cfHarness: [],
      web: [],
      agy: [],
      urlOf: (n) => (n === 'alpha:agy' ? URLS.agy : null),
      isAgy: () => false,
    })
    assert.deepEqual(pick?.slots, [makeSlot('alpha', URLS.lead), makeSlot('alpha:agy', URLS.agy)])
  })

  it('split with an agy on slot 0 moves its web lead left and the agy right', () => {
    const pick = splitPick({
      slot0: makeSlot('alpha:agy', URLS.agy),
      webPeer: (n) => (n === 'alpha:agy' ? { target_name: 'alpha' } : undefined),
      agyPeer: () => undefined,
      ownerLead: 'alpha',
      cfHarness: [],
      web: [],
      agy: [],
      urlOf: (n) => (n === 'alpha' ? URLS.lead : URLS.agy),
      isAgy: (n) => n === 'alpha:agy',
    })
    assert.deepEqual(pick?.slots, [makeSlot('alpha', URLS.lead), makeSlot('alpha:agy', URLS.agy)])
  })

  it('split pick order is agy peer, then CF harness, then another web lead, then any agy, else nothing', () => {
    const base = {
      slot0: makeSlot('alpha', URLS.lead),
      webPeer: () => undefined,
      agyPeer: () => undefined,
      ownerLead: 'alpha',
      web: [{ target_name: 'alpha' }, { target_name: 'beta' }],
      agy: [{ target_name: 'gamma:agy' }],
      urlOf: (n: string) => (n === 'beta' ? URLS.lead : URLS.agy),
      isAgy: () => false,
    }
    assert.equal(splitPick({ ...base, cfHarness: [] })?.slots[1].targetName, 'beta')
    assert.equal(splitPick({ ...base, cfHarness: [{ target_name: 'cf' }] })?.slots[1].targetName, 'cf')
    assert.equal(splitPick({ ...base, cfHarness: [], web: [{ target_name: 'alpha' }] })?.slots[1].targetName, 'gamma:agy')
    assert.equal(splitPick({ ...base, cfHarness: [], web: [{ target_name: 'alpha' }], agy: [] }), null)
  })
})

describe('paneSlots: panel storage adapter', () => {
  it('reads the migrated widths and writes new ones back as a plain object', () => {
    let doc: Record<string, unknown> | undefined = { 'oc-left,oc-right': { layout: [60, 40], expandToSizes: {} } }
    const sizes: number[][] = []
    const adapter = panelStorageFor(
      () => doc,
      (d) => {
        doc = d
        const l = (d['oc-left,oc-right'] as { layout?: number[] } | undefined)?.layout
        if (l) sizes.push(l)
      },
    )
    assert.deepEqual(JSON.parse(adapter.getItem('x')!), doc)
    adapter.setItem('x', JSON.stringify({ 'oc-left,oc-right': { layout: [55, 45], expandToSizes: {} } }))
    assert.deepEqual(sizes, [[55, 45]])
    adapter.setItem('x', '[1]')
    assert.deepEqual(doc, {})
    adapter.setItem('x', '{bad')
    assert.deepEqual(doc, {})
    doc = undefined
    assert.equal(adapter.getItem('x'), null)
  })
})

describe('paneSlots: wired into usePanes and SessionCanvas with left/right as aliases', () => {
  const hook = readFileSync(new URL('../src/sessions/usePanes.ts', import.meta.url), 'utf8')
  const canvas = readFileSync(new URL('../src/sessions/SessionCanvas.tsx', import.meta.url), 'utf8')

  it('the profiles key is the only pane/layout key the hook persists; older keys are read, never written', () => {
    // One versioned key holds every tier's layout. The flat v3 key and the v2/v4 keys are
    // read once to seed the current tier and are never written or removed afterwards, so an
    // older build still finds its own layout (the rollback path).
    assert.match(hook, /migrateProfiles\(flat, read\(PROFILES_KEY\), bootWidth\(\), legacy \?\? undefined\)/)
    assert.match(hook, /window\.localStorage\.setItem\(PROFILES_KEY, serializeProfiles\(profiles\)\)/)
    assert.equal((hook.match(/localStorage\.setItem\(/g) ?? []).length, 1)
    assert.doesNotMatch(hook, /localStorage\.removeItem\(/)
    for (const k of [LEGACY_PANES_KEY, LEGACY_LAYOUT_KEY, LEGACY_PANELS_AUTOSAVE_KEY, SLOTS_KEY]) {
      assert.equal(hook.includes(`setItem(${k}`), false)
    }
  })

  it('exposes panes/paneCount as aliases of slot 0 / slot 1, capped at two for legacy consumers', () => {
    assert.match(hook, /const paneCount: 1 \| 2 = layout\.visible === 1 \? 1 : 2/)
    assert.match(hook, /left: toState\(slotAt\(layout, 'left'\)\)/)
    assert.match(hook, /right: toState\(slotAt\(layout, 'right'\)\)/)
    assert.equal(MAX_SLOTS, 4)
  })

  it('close-right and split go through the slot reducer; phone opens one slot', () => {
    assert.match(hook, /const \[state, setState\] = useState<SlotState>/)
    assert.match(hook, /const dispatch = useCallback\(\(action: SlotAction\) => setState\(\(cur\) => slots\(cur, action\)\), \[\]\)/)
    assert.match(hook, /if \(cur\.visible === 4 \|\| cur\.visible === 2\) \{\s*dispatch\(\{ type: 'layout', choice: '2x1' \}\)/)
    // Every sidebar open is one reducer `open`: the legacy pair planner is gone.
    assert.equal(hook.includes('planWorkspace'), false)
    assert.equal(hook.includes('openWorkspace'), false)
    assert.doesNotMatch(hook, /workspacePlan/)
    // No agy_only special case: every repo is an ordinary single-agy repo.
    assert.doesNotMatch(hook, /isAgyOnly|agyOnly/)
    // Pins, the separate target index and the linked left-pair rule are gone.
    assert.doesNotMatch(hook, /replaceLeftPair|setPinned|slotIsPinned|lockSlot|lockedSlots/)
    assert.doesNotMatch(readFileSync(new URL('../src/sessions/paneSlots.ts', import.meta.url), 'utf8'), /export function (replaceLeftPair|setPinned|slotIsPinned)/)
  })

  it('the PanelGroup persists its widths through the v3 document, not its own localStorage key', () => {
    assert.match(canvas, /storage=\{panes\.panelStorage\}/)
    assert.match(canvas, /autoSaveId=\{PANELS_AUTOSAVE_KEY\}/)
    assert.match(hook, /panelStorageFor\(/)
  })

  it('four-slot presets only seed at ultrawide from config-derived agy sessions; nothing auto-swaps a slot', () => {
    assert.match(hook, /export function usePanes\([\s\S]*opts\?: \{ isUltra\?: boolean; isWide\?: boolean; unreadTargets\?: ReadonlySet<string> \}/)
    assert.match(hook, /if \(!isUltra \|\| quadSeededRef\.current\) return/)
    // A saved four-wide layout is the user's: never re-seeded. The one exception is the ultrawide
    // tier's own fresh default (four wide, nothing open), which is filled in place.
    assert.match(hook, /if \(!freshStart \|\| stateRef\.current\.layout\.visible === 4\) \{/)
    assert.match(hook, /if \(freshStart && visible === 4 && current\.every\(\(s\) => !s\.targetName\)\) \{/)
    assert.match(hook, /choice: 'fill-empty'/)
    assert.match(hook, /read\(SLOTS_KEY\) == null && read\(PROFILES_KEY\) == null/)
    assert.match(hook, /rankByAttention\(attentionCandidates\(model, unreadRef\.set\), Date\.now\(\)\)/)
    // The unread set reaches the ranker through a ref + content version, never through state (no render loop).
    assert.match(hook, /unreadVersionRef\.current = \{ set: unreadTargets, version: same \? prev\.version : prev\.version \+ 1 \}/)
    // No attention auto-swap: a slot only changes when the user changes it.
    assert.equal(hook.includes('auto-swap'), false)
    assert.equal(hook.includes('decideSwaps'), false)
    // No lead names, host names or paths in the default selection: it walks the model only.
    assert.doesNotMatch(hook, /:\s*'\/?[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]*'/)
    assert.match(canvas, /planQuad\(\{ preset: panes\.preset \}\)/)
  })

  it('a full workspace swap keeps the user column widths (the reducer spreads the layout, never rebuilds it)', () => {
    assert.match(readFileSync(new URL('../src/sessions/slotReducer.ts', import.meta.url), 'utf8'), /layout: \{ \.\.\.state\.layout, slots \}/)
  })
})

describe('paneSlots: four-slot presets (ultrawide)', () => {
  const quad: SlotsLayout = {
    ...defaultLayout(),
    slots: [makeSlot('a:agy', URLS.agy), makeSlot('b', URLS.lead), makeSlot('c:agy', URLS.acp), makeSlot('d:agy', URLS.agy)],
    visible: 4,
  }

  it('a fresh layout has four padded slots, only one visible, and no preset persisted', () => {
    const l = defaultLayout()
    assert.equal(l.slots.length, 4)
    assert.equal(l.visible, 1)
    assert.equal(l.preset, undefined)
    assert.equal(JSON.stringify(l).includes('"slots":[{},'), false)
  })

  it('withFourSlots fills empty trailing slots without duplicating a session already on screen', () => {
    const l = withFourSlots(defaultLayout(), [makeSlot('x:agy', URLS.agy), makeSlot('a:agy', URLS.agy), makeSlot('y', URLS.lead), makeSlot('z:agy', URLS.agy), makeSlot('w:agy', URLS.agy)])
    assert.equal(l.visible, 4)
    assert.deepEqual(l.slots.map((s) => s.targetName), ['x:agy', 'a:agy', 'y', 'z:agy'])
  })

  it('collapse keeps slots 2-3 and the grid preset so re-entering restores them', () => {
    const grid = togglePreset(quad)
    assert.equal(grid.preset, 'grid')
    const out = collapseFourSlots(grid)
    assert.equal(out.visible, 2)
    assert.equal(out.slots[3].targetName, 'd:agy')
    assert.equal(out.preset, 'grid')
    assert.equal(togglePreset(grid).preset, undefined)
    assert.equal(collapseFourSlots(out), out)
  })

  it('saved pin fields from the previous design are dropped on load', () => {
    const legacy = { ...quad, slots: [{ ...quad.slots[0], pinned: true, auto: true }, ...quad.slots.slice(1)] }
    const cleaned = cleanLayout(JSON.parse(JSON.stringify(legacy)))
    assert.equal('pinned' in cleaned.slots[0], false)
    assert.equal('auto' in cleaned.slots[0], false)
    assert.equal(cleaned.slots[0].targetName, 'a:agy')
  })

  it('cleans a saved four-slot document: preset kept only while four are visible, a lone slot 3 is hidden', () => {
    const doc = JSON.parse(JSON.stringify(quad))
    assert.equal(cleanLayout(doc).visible, 4)
    assert.equal(cleanLayout({ ...doc, preset: 'grid', visible: 2 }).preset, undefined)
    assert.equal(cleanLayout({ ...doc, preset: 'hex' }).preset, undefined)
    assert.deepEqual(cleanLayout({ ...doc, slots: [quad.slots[0], quad.slots[1]], visible: 4 }).visible, 2)
    assert.equal('pinned' in cleanLayout({ ...doc, slots: [{ ...quad.slots[2], pinned: true }, ...quad.slots.slice(0, 2)] }).slots[0], false)
  })
})

describe('paneSlots: filling an empty four-wide layout (the ultrawide fresh default)', () => {
  const quadEmpty = (): SlotsLayout => ({ ...defaultLayout(), visible: 4 })
  const fill = () => [makeSlot('a:agy', URLS.agy), makeSlot('b:agy', URLS.acp), makeSlot('c:agy', URLS.cf), makeSlot('d:agy', URLS.agy)]

  it('fill-empty puts the sessions into the empty slots and keeps the layout four wide in a row', () => {
    const out = applyLayoutChoice(quadEmpty(), 'fill-empty', fill)
    assert.equal(out.visible, 4)
    assert.equal(out.preset, undefined)
    assert.deepEqual(out.slots.map((s) => s.targetName), ['a:agy', 'b:agy', 'c:agy', 'd:agy'])
  })

  it('fill-empty leaves a layout with anything open alone: that one is the user\'s', () => {
    const taken = withFourSlots(quadEmpty(), [makeSlot('mine:agy', URLS.agy)])
    const out = applyLayoutChoice(taken, 'fill-empty', fill)
    assert.equal(out, taken)
    // Neither does it drop the user's slot to make room.
    assert.deepEqual(out.slots.map((s) => s.targetName), ['mine:agy', '', '', ''])
  })

  it('fill-empty never widens a one- or two-wide layout (that is the 4x1 choice, not a seed)', () => {
    for (const visible of [1, 2] as const) {
      const layout = { ...defaultLayout(), visible }
      assert.equal(applyLayoutChoice(layout, 'fill-empty', fill), layout)
    }
  })

  it('choosing 4x1 on an empty four-wide layout is still a no-op: only fill-empty seeds it', () => {
    const empty = quadEmpty()
    assert.equal(applyLayoutChoice(empty, '4x1', fill), empty)
    // 2x2 on an empty four-wide layout only sets the preset; the sessions still come from fill-empty.
    const grid = applyLayoutChoice(empty, '2x2', fill)
    assert.equal(grid.preset, 'grid')
    assert.ok(grid.slots.every((s) => !s.targetName))
  })

  it('a shorter list fills only as many slots as it has sessions; the rest stay empty', () => {
    const out = applyLayoutChoice(quadEmpty(), 'fill-empty', () => [makeSlot('a:agy', URLS.agy), makeSlot('b:agy', URLS.acp)])
    assert.equal(out.visible, 4)
    assert.deepEqual(out.slots.map((s) => s.targetName), ['a:agy', 'b:agy', '', ''])
  })
})
