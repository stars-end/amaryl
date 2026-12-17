import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  buildRepoGroups,
  isNeedsYou,
  maxAttention,
  normalizeSidebarRepos,
  parseHue,
  REPO_HUE_PALETTE,
  resolveRepoHue,
  rollupNeedsYou,
  slotBadge,
  type Attention,
} from '../src/shell/sidebarRepoModel.ts'
import { AMBER_ATTENTION, ATTENTION_LABEL, usesAmber } from '../src/shell/sidebarVisual.ts'
import fc from 'fast-check'
import { initialSlotState, slots, isVisible, slotOfSession, type SlotState } from '../src/sessions/slotReducer.ts'
import { defaultLayout, makeSlot, MAX_SLOTS, type SlotsLayout } from '../src/sessions/paneSlots.ts'
import type { SessionModel } from '../src/sessions/model.ts'
import type { LeadRow, ReviewTarget, SidebarConfig, WorkerSession } from '../src/types.ts'

const fastCheck = fc

function oc(name: string, opts: Partial<ReviewTarget> = {}): ReviewTarget {
  return {
    target_name: `${name}:oc`,
    window_label: name,
    block_id: `oc-${name}`,
    app: 'opencode',
    state: 'idle',
    delivery_mode: 'opencode-http',
    session_id: `ses_${name}`,
    session_url: `https://board.example/session/ses_${name}`,
    ...opts,
  }
}
function agy(name: string, opts: Partial<ReviewTarget> = {}): ReviewTarget {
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
function worker(sessionId: string, repo: string, opts: Partial<WorkerSession> = {}): WorkerSession {
  return { session_id: sessionId, title: `worker ${sessionId}`, session_url: `https://board.example/session/${sessionId}`, repo, ...opts }
}
const rowFor = (repo: string, slug: string): LeadRow =>
  ({ lead: slug, slug, state: 'idle', receipt_age: '', active_workers_estimate: false, stale_workers: 0, is_stale: false, repo }) as LeadRow

function groupsFor(web: ReviewTarget[], opts: Partial<Parameters<typeof buildRepoGroups>[0]> = {}) {
  return buildRepoGroups({
    web,
    loneAgy: [],
    cfHarness: [],
    remotePoolGroups: [],
    agyPeer: (n) => web.find((w) => w.target_name === `${n.replace(/:oc$/, '')}:agy`) as ReviewTarget | undefined,
    leadRow: () => undefined,
    ...opts,
  })
}

describe('repo hue: fixed palette by configured order, config override', () => {
  it('resolveRepoHue takes the palette index, and a parsable config override wins', () => {
    assert.equal(resolveRepoHue(0, 'x'), REPO_HUE_PALETTE[0])
    assert.equal(resolveRepoHue(3, 'x'), REPO_HUE_PALETTE[3])
    assert.equal(resolveRepoHue(5, 'x'), REPO_HUE_PALETTE[0], 'wraps')
    assert.equal(resolveRepoHue(0, 'alpha', { alpha: '#00ff00' }), 120)
    assert.equal(resolveRepoHue(1, 'alpha', { alpha: 'not-a-color' }), REPO_HUE_PALETTE[1])
    assert.equal(parseHue('#0f0'), 120)
    assert.equal(parseHue(''), null)
  })

  it('palette neighbours are at least 60° apart so no two repos read as one colour', () => {
    const hs = REPO_HUE_PALETTE
    assert.ok(hs.length >= 5)
    for (let i = 0; i < hs.length; i += 1) {
      for (let j = i + 1; j < hs.length; j += 1) {
        const d = Math.abs(hs[i] - hs[j])
        assert.ok(Math.min(d, 360 - d) >= 60, `${hs[i]} vs ${hs[j]}`)
      }
    }
  })
})

describe('attention: amber only for needs-you', () => {
  it('exports exactly one amber attention and it is needs-you', () => {
    assert.deepEqual([...AMBER_ATTENTION], ['needs-you'])
    assert.equal(usesAmber('idle'), false)
    assert.equal(usesAmber('working'), false)
    assert.equal(usesAmber('unread'), false)
    assert.equal(usesAmber('needs-you'), true)
    assert.equal(isNeedsYou('working'), false)
    assert.equal(isNeedsYou('needs-you'), true)
    assert.deepEqual(Object.keys(ATTENTION_LABEL).sort(), ['idle', 'needs-you', 'unread', 'working'])
  })

  it('maxAttention picks the most urgent and rolls up to the repo header', () => {
    assert.equal(maxAttention('idle', 'working', 'unread'), 'unread')
    assert.equal(maxAttention('unread', 'needs-you', false, null), 'needs-you')
    assert.equal(maxAttention(), 'idle')
  })

  it('the sidebar CSS references the amber token only under needs-you selectors or the single pulse dot', () => {
    const css = readFileSync(fileURLToPath(new URL('../src/shell/shell.css', import.meta.url)), 'utf-8')
    const start = css.indexOf('Repo-grouped sidebar visual language')
    assert.ok(start > 0)
    const block = css.slice(start)
    // Each rule (selector { ... }) that uses an amber token must be a needs-you rule, except the
    // single reconnect pulse dot, which uses the risk token, not amber.
    for (const rule of block.split('\n').join(' ').match(/[^{}]+\{[^{}]*\}/g) ?? []) {
      if (/--color-attn|--attn-bg|--attn-border/.test(rule)) {
        assert.match(rule.slice(0, rule.indexOf('{')), /needs-you/, `amber outside needs-you: ${rule.trim().slice(0, 80)}`)
      }
    }
    assert.doesNotMatch(block, /animate-pulse/)
    assert.match(block, /prefers-reduced-motion/)
    // Working / unread never use amber in the worker rows either: the attn badge is gated on needs-you only.
    const workers = readFileSync(fileURLToPath(new URL('../src/shell/ActiveWorkers.tsx', import.meta.url)), 'utf-8')
    assert.equal(/variant=\{needsYou \? 'attn' : 'risk'\}/g.test(workers) >= 1, true)
    assert.doesNotMatch(workers, /state === 'running'[\s\S]{0,200}variant="attn"/)
  })

  it('derives leaf and repo attention from sessions only (permission / question => needs-you)', () => {
    const g = groupsFor(
      [
        oc('alpha', {
          state: 'working',
          workers: [worker('w1', 'alpha', { needs_attention: 'permission' }), worker('w2', 'alpha', { active: true }), worker('w3', 'alpha', { active: true })],
        }),
        agy('alpha', { state: 'idle' }),
      ],
      { agyPeer: () => agy('alpha') },
    )
    assert.equal(g.length, 1)
    const byKind = Object.fromEntries(g[0].leaves.map((l) => [l.kind, l]))
    assert.equal((byKind.agy as { attention: Attention }).attention, 'idle')
    assert.equal((byKind.opencode as { attention: Attention }).attention, 'working')
    assert.equal((byKind.workers as { attention: Attention }).attention, 'needs-you')
    assert.equal(g[0].attention, 'needs-you')
    assert.equal(g[0].needsYou, 1)
    assert.equal(rollupNeedsYou(g), 1)
  })
})

describe('repo grouping: stable config order, leaf order agy > OpenCode > one workers row, no repo name repeated', () => {
  const web = [
    oc('alpha', { workers: [worker('w1', 'alpha', { active: true }), worker('w2', 'alpha')] }),
    oc('bravo', { workers: [worker('w3', 'bravo')] }),
    oc('charlie'),
  ]
  const peers: Record<string, ReviewTarget> = { 'alpha:oc': agy('alpha'), 'bravo:oc': agy('bravo') }
  const rows: Record<string, LeadRow> = { 'alpha:oc': rowFor('alpha', 'alpha'), 'bravo:oc': rowFor('bravo', 'bravo'), 'charlie:oc': rowFor('charlie', 'charlie') }

  it('keeps config order first and appends unlisted repos in first-seen order', () => {
    const g = groupsFor(web, { agyPeer: (n) => peers[n], leadRow: (n) => rows[n], config: { repos: ['charlie', 'alpha'] } as Partial<SidebarConfig> })
    assert.deepEqual(g.map((x) => x.repo), ['charlie', 'alpha', 'bravo'])
    assert.deepEqual(g.map((x) => x.index), [0, 1, 2])
    const unordered = groupsFor(web, { agyPeer: (n) => peers[n], leadRow: (n) => rows[n] })
    assert.deepEqual(unordered.map((x) => x.repo), ['alpha', 'bravo', 'charlie'])
  })

  it('orders leaves agy, then OpenCode, then exactly one collapsed workers row', () => {
    const g = groupsFor(web, { agyPeer: (n) => peers[n], leadRow: (n) => rows[n] })
    const alpha = g.find((x) => x.repo === 'alpha')!
    assert.deepEqual(alpha.leaves.map((l) => l.kind), ['agy', 'opencode', 'workers'])
    const workers = alpha.leaves.find((l) => l.kind === 'workers') as Extract<typeof alpha.leaves[number], { kind: 'workers' }>
    assert.equal(workers.workers.length, 2)
    assert.equal(g.find((x) => x.repo === 'charlie')!.leaves.map((l) => l.kind).join(','), 'opencode')
  })

  it('renders the repo name only in the stats and tooltips, never as a worker row label', () => {
    const workers = readFileSync(fileURLToPath(new URL('../src/shell/ActiveWorkers.tsx', import.meta.url)), 'utf-8')
    const stats = readFileSync(fileURLToPath(new URL('../src/shell/WorkerStats.tsx', import.meta.url)), 'utf-8')
    // A worker row is labelled by its bead title / id; the repo appears in the tooltip and the per-repo stat.
    const labelStart = workers.indexOf('data-worker-label>')
    const label = workers.slice(labelStart, workers.indexOf('</span>\n          </span>\n          <span className="sb-worker__pill', labelStart))
    assert.match(label, /\{row\.label\}/)
    assert.match(label, /row\.bead/)
    assert.doesNotMatch(label, /row\.repo/)
    assert.match(stats, /data-stat="repo-count"[^>]*data-repo=\{r\.repo\}/)
  })

  it('two leads in one repo share a single workers row and the group lists both leads', () => {
    const rows2: Record<string, LeadRow> = { 'alpha:oc': rowFor('alpha', 'alpha'), 'alpha-2:oc': rowFor('alpha', 'alpha-2') }
    const web2 = [oc('alpha', { workers: [worker('w1', 'alpha')] }), oc('alpha-2', { workers: [worker('w9', 'alpha', { needs_attention: 'question' })] })]
    const g = groupsFor(web2, { leadRow: (n) => rows2[n] })
    assert.equal(g.length, 1)
    assert.deepEqual(g[0].leaves.map((l) => l.kind), ['opencode', 'opencode', 'workers'])
    assert.equal(g[0].leaves.filter((l) => l.kind === 'workers').length, 1)
    assert.equal(g[0].attention, 'needs-you')
  })

  it('groups remote workers by each worker repo and lone agy by lead row / base name', () => {
    const g = buildRepoGroups({
      web: [],
      loneAgy: [agy('orphan')],
      cfHarness: [],
      remotePoolGroups: [{ ...(oc('pool') as ReviewTarget), workers: [worker('r1', 'alpha'), worker('r2', 'bravo')] }],
      agyPeer: () => undefined,
      leadRow: () => undefined,
    })
    assert.deepEqual(g.map((x) => x.repo).sort(), ['alpha', 'bravo', 'orphan'])
    assert.deepEqual(g.find((x) => x.repo === 'bravo')!.leaves.map((l) => l.kind), ['workers'])
  })

  it('hue follows configured repo order (config colour override wins)', () => {
    const g = groupsFor(web, { agyPeer: (n) => peers[n], leadRow: (n) => rows[n], config: { repos: { alpha: { color: '#00ff00' }, bravo: {} } } as unknown as Partial<SidebarConfig> })
    assert.equal(g.find((x) => x.repo === 'alpha')!.hue, 120)
    assert.equal(g.find((x) => x.repo === 'bravo')!.hue, REPO_HUE_PALETTE[1])
  })
})

describe('the open rule always agrees with the reducer (no hover ghost: a click focuses or opens)', () => {
  const fc = fastCheck
  const names = ['a:oc', 'b:oc', 'c:agy', 'd:agy', 'e:oc']
  const filled = (layout: SlotsLayout) => layout.slots.filter((s) => Boolean(s.targetName)).length

  /** Random padded layout with 0..4 filled slots and a visible count of 1, 2 or 4. */
  const layoutArb: fc.Arbitrary<SlotsLayout> = fc
    .tuple(
      fc.constantFrom<[number, number[]]>([1, [0]], [2, [0, 1]], [4, [0, 1, 2, 3]]),
      fc.uniqueArray(fc.constantFrom(...names), { maxLength: 4 }),
      fc.boolean(),
    )
    .map(([vis, ids]) => {
      const slotsArr = Array.from({ length: MAX_SLOTS }, (_, i) => makeSlot('', null))
      vis[1].forEach((slotIndex, k) => {
        if (ids[k]) slotsArr[slotIndex] = makeSlot(ids[k], null)
      })
      // Sessions may also sit in hidden slots; place any leftovers there.
      let hidden = [0, 1, 2, 3].filter((i) => !vis[1].includes(i))
      for (let k = vis[1].length; k < ids.length; k += 1) {
        const slotIndex = hidden.shift()
        if (slotIndex != null) slotsArr[slotIndex] = makeSlot(ids[k], null)
      }
      return { ...defaultLayout(), visible: vis[0] as 1 | 2 | 4, slots: slotsArr }
    })
  const stateArb: fc.Arbitrary<SlotState> = fc.tuple(layoutArb, fc.option(fc.nat(3), { nil: null } as const)).chain(([layout, max]) =>
    fc.constant(fromLayout(layout, max)),
  )
  function fromLayout(layout: SlotsLayout, maximized: number | null): SlotState {
    const base = initialSlotState(layout)
    if (maximized == null || !layout.slots[maximized]?.targetName) return base
    return { ...base, maximized }
  }

  it('table: a click focuses an open session and lands a new one in the column the rule names', () => {
    const cases: Array<{ label: string; layout: SlotsLayout; maximized?: number | null; id: string; slot: number; moved: boolean }> = [
      { label: 'visible, split, already on screen', layout: { ...defaultLayout(), visible: 2, slots: [makeSlot('a:oc', null), makeSlot('b:oc', null), makeSlot('', null), makeSlot('', null)] }, id: 'b:oc', kind: 'focus' as never, slot: 1, moved: false },
      { label: 'hidden by single layout: traded into the active column', layout: { ...defaultLayout(), visible: 1, slots: [makeSlot('a:oc', null), makeSlot('b:oc', null), makeSlot('', null), makeSlot('', null)] }, id: 'b:oc', slot: 0, moved: true },
      { label: 'empty visible slot', layout: { ...defaultLayout(), visible: 2, slots: [makeSlot('a:oc', null), makeSlot('', null), makeSlot('', null), makeSlot('', null)] }, id: 'z', slot: 1, moved: true },
      { label: 'replace when full', layout: { ...defaultLayout(), visible: 2, slots: [makeSlot('a:oc', null), makeSlot('b:oc', null), makeSlot('', null), makeSlot('', null)] }, id: 'z', slot: 0, moved: true },
      { label: 'maximized hides the other slot: the maximized column is replaced', layout: { ...defaultLayout(), visible: 2, slots: [makeSlot('a:oc', null), makeSlot('b:oc', null), makeSlot('', null), makeSlot('', null)] }, maximized: 0, id: 'z', slot: 0, moved: true },
    ]
    for (const c of cases) {
      const state = fromLayout(c.layout, c.maximized ?? null)
      const next = slots(state, { type: 'open', session: { sessionId: c.id, url: null }, now: 1 })
      assert.equal(next.layout.slots[c.slot].targetName, c.id, `${c.label}: reducer must land in slot ${c.slot}`)
      if (!c.moved) assert.deepEqual(next.layout.slots, state.layout.slots, `${c.label}: an open session never moves`)
    }
  })

  it('property: an open session is focused (never moved); a new one lands on screen and never duplicates', () => {
    fc.assert(
      fc.property(stateArb, fc.constantFrom(...names, 'fresh'), (state, id) => {
        const at = slotOfSession(state.layout, id)
        const next = slots(state, { type: 'open', session: { sessionId: id, url: null }, now: 1 })
        if (at >= 0 && isVisible(state, at)) {
          assert.deepEqual(next.layout.slots, state.layout.slots, 'a session on screen never moves')
          assert.equal(next.active, at)
        } else {
          assert.equal(slotOfSession(next.layout, id), slotOfSession(next.layout, id), 'exactly one column holds it')
          assert.equal(next.layout.slots.filter((s) => s.targetName === id).length, 1)
          assert.equal(isVisible(next, slotOfSession(next.layout, id)), true, 'the session lands on screen')
          const emptyOnScreen = state.layout.slots.some((s, i) => isVisible(state, i) && !s.targetName)
          if (at < 0 && emptyOnScreen) assert.equal(filled(next.layout), filled(state.layout) + 1, 'an empty on-screen column was used')
          else assert.equal(filled(next.layout), filled(state.layout), 'a full screen replaces; a hidden-slot click trades')
        }
      }),
      { numRuns: 500 },
    )
  })

  it('property: the slot badge is solid iff the session is on screen, dotted iff in a hidden slot, absent iff unplaced', () => {
    fc.assert(
      fc.property(stateArb, fc.constantFrom(...names), (state, id) => {
        const at = slotOfSession(state.layout, id)
        const b = slotBadge(state, id, state.active === at)
        if (at < 0) assert.equal(b.kind, 'none')
        else if (isVisible(state, at)) {
          assert.equal(b.kind, 'visible')
          if (b.kind === 'visible') assert.equal(b.slot, at)
        } else {
          assert.equal(b.kind, 'hidden')
          if (b.kind === 'hidden') assert.equal(b.slot, at)
        }
      }),
      { numRuns: 500 },
    )
  })

  it('property: after the click, the clicked session is on screen so the badge turns solid', () => {
    fc.assert(
      fc.property(stateArb, fc.constantFrom(...names, 'fresh'), (state, id) => {
        const next = slots(state, { type: 'open', session: { sessionId: id, url: null }, now: 1 })
        const at = slotOfSession(next.layout, id)
        const b = slotBadge(next, id, next.active === at)
        assert.equal(b.kind, 'visible')
      }),
      { numRuns: 500 },
    )
  })
})
