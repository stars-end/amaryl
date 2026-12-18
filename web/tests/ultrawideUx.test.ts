import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { loadTsx } from './helpers/loadTsx.ts'

const {
  applyLayoutChoice,
  collapseFourSlots,
  makeSlot,
  withFourSlots,
  createSlotMetaStore,
  paneIdentity,
  useSlotPaneMeta,
} = (await loadTsx('tests/helpers/ultrawideEntry.ts')) as {
  applyLayoutChoice: typeof import('../src/sessions/paneSlots.ts').applyLayoutChoice
  collapseFourSlots: typeof import('../src/sessions/paneSlots.ts').collapseFourSlots
  makeSlot: typeof import('../src/sessions/paneSlots.ts').makeSlot
  withFourSlots: typeof import('../src/sessions/paneSlots.ts').withFourSlots
  createSlotMetaStore: typeof import('../src/sessions/paneMetaStore.ts').createSlotMetaStore
  paneIdentity: typeof import('../src/sessions/paneIdentity.ts').paneIdentity
  useSlotPaneMeta: typeof import('../src/sessions/paneMeta.ts').useSlotPaneMeta
}
type SlotsLayout = import('../src/sessions/paneSlots.ts').SlotsLayout

const URLS = {
  leadA: 'http://127.0.0.1:1/s/ses_a',
  leadB: 'http://127.0.0.1:1/s/ses_b',
  agyA: 'rex-terminal://alpha%3Aagy',
  agyB: 'rex-terminal://beta%3Aagy',
  cf: 'cf-harness://gamma',
  acp: 'agy-acp://delta',
}

const slot = (targetName: string, url: string, extra: Record<string, unknown> = {}) =>
  ({ ...makeSlot(targetName, url), ...extra }) as ReturnType<typeof makeSlot>

function four(): SlotsLayout {
  const base = withFourSlots(
    { visible: 2, slots: [slot('alpha:oc', URLS.leadA), slot('alpha:agy', URLS.agyA)], widths: {} },
    [slot('gamma', URLS.cf), slot('delta', URLS.acp)],
  )
  return { ...base, widths: { 0: 30, 1: 20, 2: 25, 3: 25 }, preset: 'grid' }
}

describe('the linked left-pair rule and pins are gone (one active slot, one reducer)', () => {
  it('paneSlots no longer exports replaceLeftPair / setPinned / slotIsPinned', () => {
    const src = readFileSync(new URL('../src/sessions/paneSlots.ts', import.meta.url), 'utf8')
    assert.doesNotMatch(src, /replaceLeftPair|setPinned|slotIsPinned|pinned\?:|auto\?:/)
    const canvas = readFileSync(new URL('../src/sessions/SessionCanvas.tsx', import.meta.url), 'utf8')
    assert.doesNotMatch(canvas, /data-pinned|onTogglePin|panes\.pin\(/)
  })

  it('usePanes routes every slot mutation through the one reducer', () => {
    const src = readFileSync(new URL('../src/sessions/usePanes.ts', import.meta.url), 'utf8')
    assert.match(src, /setState\(\(cur\) => slots\(cur, action\)\)/)
    assert.doesNotMatch(src, /setLayout\(\(cur\) =>/) // no parallel layout writes
  })
})

describe('explicit 1 | 2x1 | 4x1 | 2x2 layout switcher', () => {
  const fill = () => [slot('gamma', URLS.cf), slot('delta', URLS.acp)]

  it('2x1 -> 4x1 opens four in a row and fills the watch slots', () => {
    const two: SlotsLayout = { visible: 2, slots: [slot('a', URLS.leadA), slot('b', URLS.agyA)] }
    const row = applyLayoutChoice(two, '4x1', fill)
    assert.equal(row.visible, 4)
    assert.equal(row.preset, undefined)
    assert.deepEqual(row.slots.map((s) => s.targetName), ['a', 'b', 'gamma', 'delta'])
  })

  it('4x1 -> 2x2 -> 4x1 only flips the preset; slots and widths survive', () => {
    const row = applyLayoutChoice({ visible: 2, slots: [slot('a', URLS.leadA), slot('b', URLS.agyA)] }, '4x1', fill)
    const grid = applyLayoutChoice(row, '2x2', fill)
    assert.equal(grid.visible, 4)
    assert.equal(grid.preset, 'grid')
    assert.deepEqual(grid.slots, row.slots)
    const back = applyLayoutChoice(grid, '4x1', fill)
    assert.equal(back.visible, 4)
    assert.equal(back.preset, undefined)
    assert.deepEqual(back.slots, row.slots)
  })

  it('-> 2x1 collapses to two and 4x1 restores Slots 2 + 3 from the retained layout', () => {
    const grid = applyLayoutChoice(four(), '2x2', fill)
    const two = applyLayoutChoice(grid, '2x1', fill)
    assert.equal(two.visible, 2)
    assert.deepEqual(two.slots, grid.slots, 'slots are retained while collapsed')
    const row = applyLayoutChoice(two, '4x1', fill)
    assert.equal(row.visible, 4)
    assert.deepEqual(row.slots.map((s) => s.targetName), ['alpha:oc', 'alpha:agy', 'gamma', 'delta'])
    assert.equal(row.preset, undefined)
  })

  it("'1' collapses to a single pane and keeps slot 1 for the next split", () => {
    const two: SlotsLayout = { visible: 2, slots: [slot('a', URLS.leadA), slot('b', URLS.agyA)] }
    const one = applyLayoutChoice(two, '1', fill)
    assert.equal(one.visible, 1)
    assert.deepEqual(one.slots, two.slots, 'right slot retained')
    assert.equal(applyLayoutChoice(one, '1', fill), one)
    assert.equal(applyLayoutChoice(applyLayoutChoice(four(), '4x1', fill), '1', fill).visible, 1)
  })

  it('re-selecting the active choice is a no-op', () => {
    const grid = applyLayoutChoice(four(), '2x2', fill)
    assert.equal(applyLayoutChoice(grid, '2x2', fill), grid)
    const two = collapseFourSlots(grid)
    assert.equal(applyLayoutChoice(two, '2x1', fill), two)
  })

  it('SessionCanvas renders a labelled segmented radiogroup with a glyph per choice', () => {
    const src = readFileSync(new URL('../src/sessions/SessionCanvas.tsx', import.meta.url), 'utf8')
    assert.match(src, /role="radiogroup"[^>]*aria-label="Pane layout"/)
    assert.match(src, /LAYOUT_CHOICES\.map\(\(choice\) =>/)
    assert.match(src, /<LayoutSwitcher value=\{layoutChoice\} onChange=\{panes\.setLayoutChoice\} \/>/)
    assert.match(src, /panes\.layout\.visible === 1 \? '1' : panes\.layout\.visible === 2 \? '2x1' : panes\.preset === 'grid' \? '2x2' : '4x1'/)
    assert.match(readFileSync(new URL('../src/sessions/paneSlots.ts', import.meta.url), 'utf8'), /LAYOUT_CHOICES: readonly LayoutChoice\[\] = \['1', '2x1', '4x1', '2x2'\]/)
  })
})

describe('per-slot pane metadata isolation', () => {
  it('a report from one slot notifies only that slot, and identical reports are ignored', () => {
    const store = createSlotMetaStore(4)
    const hits = [0, 0, 0, 0]
    const unsubs = [0, 1, 2, 3].map((slot) => store.subscribe[slot](() => (hits[slot] += 1)))
    store.reporters[2]({ usage: '41%', fill: 0.41 })
    assert.deepEqual(hits, [0, 0, 1, 0])
    store.reporters[2]({ usage: '41%', fill: 0.41 })
    assert.deepEqual(hits, [0, 0, 1, 0], 'unchanged metadata does not wake the subscriber')
    store.reporters[2]({ usage: '42%', fill: 0.42 })
    assert.deepEqual(hits, [0, 0, 2, 0])
    assert.deepEqual(store.getSnapshot[2](), { usage: '42%', fill: 0.42 })
    assert.deepEqual(store.getSnapshot[0](), {})
    for (const u of unsubs) u()
    store.reporters[2]({ usage: '43%', fill: 0.43 })
    assert.deepEqual(hits, [0, 0, 2, 0], 'unsubscribed meters are not woken')
    assert.equal(store.report(9, { usage: '1%' }), false)
  })

  it('SessionCanvas keeps pane metadata out of canvas state and feeds each slot its own reporter', () => {
    const src = readFileSync(new URL('../src/sessions/SessionCanvas.tsx', import.meta.url), 'utf8')
    assert.match(src, /const metaStore = useMemo\(\(\) => createSlotMetaStore\(4\), \[\]\)/)
    assert.doesNotMatch(src, /useState<Record<PaneSide, PaneMeta>>/)
    assert.match(src, /<PaneMetaContext\.Provider value=\{reportMeta\[index\]\}>/)
  })

  it('a streaming meta tick in one slot re-renders only that slot\'s meter, not its siblings', async () => {
    const { installDomGlobals } = await import('./helpers/installDom.ts')
    installDomGlobals()
    const React = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { act } = await import('react')

    const store = createSlotMetaStore(4)
    const renders = [0, 0, 0, 0]
    function Meter({ slot }: { slot: number }) {
      const meta = useSlotPaneMeta(store, slot)
      renders[slot] += 1
      return React.createElement('span', { 'data-slot': slot }, meta.usage ?? '')
    }
    const host = (globalThis as { document: Document }).document.createElement('div')
    ;(globalThis as { document: Document }).document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(React.createElement('div', { children: [0, 1, 2, 3].map((slot) => React.createElement(Meter, { key: slot, slot })) }))
    })
    assert.deepEqual(renders, [1, 1, 1, 1], 'initial mount renders each meter once')
    await act(async () => {
      store.reporters[2]({ usage: '50%', fill: 0.5 })
    })
    assert.deepEqual(renders, [1, 1, 2, 1], 'only slot 2 re-rendered')
    await act(async () => {
      store.reporters[2]({ usage: '51%', fill: 0.51 })
      store.reporters[2]({ usage: '52%', fill: 0.52 })
    })
    assert.deepEqual(renders, [1, 1, 3, 1], 'batched ticks still never touch siblings')
    assert.equal(host.textContent, '52%')
    await act(async () => {
      root.unmount()
    })
  })
})

describe('pane header identity is derived from session/product data', () => {
  it('builds `<product> · <harness>` from lead repo/role and the slot url', () => {
    const oc = paneIdentity({ targetName: 'alpha:oc', url: URLS.leadA, lead: { repo: 'greenfield', role: 'worker', tone: 'teal' } })
    assert.equal(oc.label, 'greenfield · OpenCode')
    assert.equal(oc.harness, 'opencode')
    assert.equal(oc.tone, 'teal')
    const agy = paneIdentity({ targetName: 'alpha:agy', url: URLS.agyA, lead: { repo: 'greenfield', role: 'worker' } })
    assert.equal(agy.label, 'greenfield · agy')
    assert.equal(agy.harness, 'agy')
    const cf = paneIdentity({ targetName: 'gamma', url: URLS.cf })
    assert.equal(cf.harness, 'cf')
    assert.equal(cf.label, 'gamma · Cloudflare')
  })

  it('falls back to the model tone and never bakes in a product name', () => {
    const src = readFileSync(new URL('../src/sessions/paneIdentity.ts', import.meta.url), 'utf8')
    assert.doesNotMatch(src, /workerHostTag|127\.0\.0\.1|epyc/)
    const p = paneIdentity({ targetName: 'x:oc', url: URLS.leadB, tone: 'amber' })
    assert.equal(p.tone, 'amber')
  })

  it('every pane header leads with the session dropdown and a prominent Row 1 title; the focus ring covers all four slots', () => {
    const canvas = readFileSync(new URL('../src/sessions/SessionCanvas.tsx', import.meta.url), 'utf8')
    assert.match(canvas, /data-active=\{panes\.layout\.visible > 1 && activeIndex === index\}/)
    assert.doesNotMatch(canvas, /data-active=\{paneCount === 2 && activeIndex === index\}/)
    assert.match(canvas, /data-slot-group=\{index < 2 \? 'lead' : 'watch'\}/)
    const oc = readFileSync(new URL('../src/components/OpenCodeSessionPane.tsx', import.meta.url), 'utf8')
    // `.agy-bar__title` stays as the stable smoke/test hook, now on Row 1's prominent 15px semibold title.
    const demoted = /<PaneSessionSwitcher slot=\{chrome\?\.menu\?\.slot \?\? 0\} \/>\s*\n\s*<span\s*\n\s*className="agy-bar__title inline-flex min-w-0 items-center gap-1\.5 text-\[15px\] font-semibold leading-tight text-foreground am-pane-hd__title"/
    assert.match(oc, demoted)
    assert.match(oc, /<PaneOverflowMenu menu=\{chrome\.menu\} name=\{displayName\} \/>/)
    const agy = readFileSync(new URL('../src/components/AgySessionPane.tsx', import.meta.url), 'utf8')
    assert.match(agy, /<PaneSessionSwitcher slot=\{chrome\?\.menu\?\.slot \?\? 0\} \/>/)
    assert.match(agy, demoted)
    assert.match(agy, /<PaneOverflowMenu menu=\{menuChrome\?\.menu\} name=\{label\} \/>/)
  })
})
