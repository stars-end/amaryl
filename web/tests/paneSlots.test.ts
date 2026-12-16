import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  LEGACY_PANELS_AUTOSAVE_KEY,
  LEGACY_PANES_KEY,
  LEGACY_LAYOUT_KEY,
  MAX_SLOTS,
  SLOTS_KEY,
  SLOTS_VERSION,
  cleanLayout,
  cleanSlot,
  closeRightSlot,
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
  usablePanelDoc,
  withSlot,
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
    assert.deepEqual(layout.slots, [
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
    assert.deepEqual(layout.slots.map((x) => x.kind), ['opencode', 'agy'])
    assert.equal(layout.slots[0].label, 'W')
    assert.deepEqual(fromLegacy({ left: { targetName: 'g', url: URLS.cf }, right: {} }, 2).slots.map((x) => x.kind), ['agy', 'opencode'])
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
      assert.deepEqual(layout.slots, [emptySlot(0), emptySlot(1)], `panes=${bad}`)
    }
  })

  it('keeps a partial v2 document: a missing layout key means one pane, a missing right means empty slot 1', () => {
    const s = storage({ [LEGACY_PANES_KEY]: JSON.stringify({ left: lead('alpha') }) })
    const { layout } = migrateLayout(s.get)
    assert.equal(layout.visible, 1)
    assert.deepEqual(layout.slots, [{ kind: 'opencode', targetName: 'alpha', url: URLS.lead }, emptySlot(1)])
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
      slots: [{ kind: 'opencode', targetName: 'a', url: URLS.lead }, emptySlot(1)],
      visible: 1,
    })
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }, { targetName: 'b' }] }).visible, 2)
    // An explicit visible count is honoured verbatim, as v2 honoured paneCount (an empty right shows the empty canvas).
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }], visible: 2 }).visible, 2)
    // A missing or invalid visible count is inferred from slot 1.
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }] }).visible, 1)
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }, { targetName: 'b' }], visible: 'x' }).visible, 2)
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }], visible: 3 }).visible, 1)
    assert.equal(cleanLayout({ version: 3, slots: [{ targetName: 'a' }], visible: 2 }).slots.length, 2)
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
    assert.equal(l.slots.length, 2)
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

  it('v3 is the only pane/layout key the hook persists; v2 keys are consumed and removed', () => {
    assert.match(hook, /migrateLayout\(\(k\) => window\.localStorage\.getItem\(k\)\)/)
    assert.match(hook, /saveLayout\(\(k, v\) => window\.localStorage\.setItem\(k, v\), layout\)/)
    for (const k of [LEGACY_PANES_KEY, LEGACY_LAYOUT_KEY, LEGACY_PANELS_AUTOSAVE_KEY]) {
      assert.match(hook, new RegExp(`window\\.localStorage\\.removeItem\\(k\\)`))
    }
    assert.doesNotMatch(hook, /localStorage\.setItem\('(amaryl\.cockpit\.panes\.v2|amaryl\.cockpit\.layout\.v2)'/)
  })

  it('exposes panes/paneCount as aliases of slot 0 / slot 1 and never more than two', () => {
    assert.match(hook, /const paneCount: 1 \| 2 = layout\.visible/)
    assert.match(hook, /left: toState\(slotAt\(layout, 'left'\)\)/)
    assert.match(hook, /right: toState\(slotAt\(layout, 'right'\)\)/)
    assert.equal(MAX_SLOTS, 2)
  })

  it('close-right and split go through the slots reducers; phone opens one slot', () => {
    assert.match(hook, /setLayout\(\(cur\) => closeRightSlot\(cur\)\)/)
    assert.match(hook, /splitPick\(\{/)
    assert.match(hook, /if \(isPhone \|\| !web \|\| \(agyOnly && !opts\?\.forceAgy\)\) \{\s*resetTo\('left'/)
    assert.match(hook, /const wantAgy = !isPhone && Boolean\(peer\)/)
  })

  it('the PanelGroup persists its widths through the v3 document, not its own localStorage key', () => {
    assert.match(canvas, /storage=\{panes\.panelStorage\}/)
    assert.match(canvas, /autoSaveId=\{PANELS_AUTOSAVE_KEY\}/)
    assert.match(hook, /panelStorageFor\(/)
  })

  it('a full workspace swap keeps the user column widths', () => {
    assert.match(hook, /function keepWidths\(cur: SlotsLayout\)/)
    assert.match(hook, /setLayout\(\(cur\) => \(\{ \.\.\.keepWidths\(cur\), version: 3, slots, visible \}\)\)/)
  })
})
