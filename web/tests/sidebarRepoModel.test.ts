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
  resolveRepoHue,
  repoHue,
  rollupNeedsYou,
  slotBadge,
  type Attention,
} from '../src/shell/sidebarRepoModel.ts'
import { AMBER_ATTENTION, ATTENTION_LABEL, usesAmber } from '../src/shell/sidebarVisual.ts'
import fc from 'fast-check'
import { initialSlotState, previewOpen, slots, isVisible, slotOfSession, type SlotState } from '../src/sessions/slotReducer.ts'
import { defaultLayout, makeSlot, MAX_SLOTS, type SlotsLayout } from '../src/sessions/paneSlots.ts'
import { planWorkspace } from '../src/sessions/workspacePlan.ts'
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

describe('repo hue: stable hash, config override, no hard-coded repo map', () => {
  it('is deterministic across calls and independent of process state', () => {
    for (const name of ['alpha', 'beta', 'gamma-app', 'x', '', 'Ünïcödé', 'a'.repeat(500)]) {
      assert.equal(repoHue(name), repoHue(name))
      assert.ok(Number.isFinite(repoHue(name)))
      assert.ok(repoHue(name) >= 0 && repoHue(name) < 360)
    }
    assert.equal(repoHue('alpha'), repoHue('alpha'.toUpperCase() === 'ALPHA' ? 'alpha' : 'alpha'))
  })

  it('lands on 24 well-spaced spokes with a small jitter, and the hash is well mixed', () => {
    for (const name of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel']) {
      const h = repoHue(name)
      const spoke = Math.round(h / 15) % 24
      assert.ok(Math.abs(h - spoke * 15) <= 4.5 || Math.abs(h - spoke * 15 + 360) <= 4.5, `${name}: ${h} off its spoke`)
    }
    // A hundred generic names should cover most of the wheel (not all bunched on one tone).
    const seen = new Set<string>()
    for (let i = 0; i < 100; i += 1) seen.add(String(Math.round(repoHue(`repo-${i}`) / 15) % 24))
    assert.ok(seen.size >= 18, `hues bunched: ${seen.size} spokes`)
  })

  it('resolveRepoHue prefers a parsable config override and falls back to the hash otherwise', () => {
    assert.equal(resolveRepoHue('alpha', { alpha: '#ff0000' }), 0)
    assert.equal(resolveRepoHue('alpha', { alpha: 'hsl(120 50% 50%)' }), 120)
    assert.equal(resolveRepoHue('alpha', { alpha: 'oklch(0.7 0.1 240)' }), 240)
    assert.equal(resolveRepoHue('alpha', { alpha: 'teal' }), 185)
    assert.equal(resolveRepoHue('alpha', { alpha: 'not-a-color' }), repoHue('alpha'))
    assert.equal(resolveRepoHue('alpha', {}), repoHue('alpha'))
    assert.equal(parseHue('#0f0'), 120)
    assert.equal(parseHue(''), null)
  })

  it('normalizeSidebarRepos accepts a list or an ordered table with colors', () => {
    assert.deepEqual(normalizeSidebarRepos(['b', 'a', 'b']), { repos: ['b', 'a'], colors: {} })
    assert.deepEqual(normalizeSidebarRepos({ order: ['z', 'y'], y: { color: '#00ff00' }, z: {} }), { repos: ['z', 'y'], colors: { y: '#00ff00' } })
    assert.deepEqual(normalizeSidebarRepos({ b: { color: 'teal' }, a: {} }), { repos: ['b', 'a'], colors: { b: 'teal' } })
    assert.deepEqual(normalizeSidebarRepos(undefined), { repos: [], colors: {} })
  })

  it('no repo or lead name is hard-coded in the sidebar sources', () => {
    const files = ['shell/sidebarRepoModel.ts', 'shell/sidebarVisual.ts', 'shell/RepoTree.tsx', 'shell/Sidebar.tsx', 'sessions/model.ts', 'sessions/usePanes.ts']
    // Words that only appear as a real roster entry would be a hidden map. Generic UI vocabulary is fine.
    const banned = ['aria-cos', 'atlas-core', 'helios', 'vega-ui', 'orion', "'cos'", '"cos"', 'session-a', 'session-b', 'session-c', 'alpha-app', 'beta-app', 'gamma-platform']
    for (const f of files) {
      const src = readFileSync(fileURLToPath(new URL(`../src/${f}`, import.meta.url)), 'utf-8')
      for (const w of banned) assert.equal(src.includes(w), false, `${f} mentions ${w}`)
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
    // Working / unread never use amber in the tree component either.
    const tree = readFileSync(fileURLToPath(new URL('../src/shell/RepoTree.tsx', import.meta.url)), 'utf-8')
    assert.equal(/variant="attn"/g.test(tree) >= 1, true)
    assert.doesNotMatch(tree, /attention === 'working'[\s\S]{0,200}variant="attn"/)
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

  it('never renders the repo name on a leaf row inside its own group (the header is the only place it appears)', () => {
    const tree = readFileSync(fileURLToPath(new URL('../src/shell/RepoTree.tsx', import.meta.url)), 'utf-8')
    // The only place a group's `g.repo` is rendered as text is the header button.
    const headerStart = tree.indexOf('sb-repo__header')
    const headerEnd = tree.indexOf('</button>', headerStart)
    const header = tree.slice(headerStart, headerEnd)
    assert.match(header, /\{g\.repo\}/)
    // Leaves are labelled from session titles / target labels / worker counts, never `leaf.repo`.
    const leaves = tree.slice(tree.indexOf('const leafRow'), tree.indexOf('return (', tree.indexOf('const leafRow')))
    assert.equal(/\{leaf\.repo\}/.test(leaves), false)
    assert.equal(/label: (leaf|g)\.repo/.test(leaves), false)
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

  it('hue is resolved per repo from config, falling back to the hash', () => {
    const g = groupsFor(web, { agyPeer: (n) => peers[n], leadRow: (n) => rows[n], config: { repos: { alpha: { color: '#00ff00' }, bravo: {} } } as unknown as Partial<SidebarConfig> })
    assert.equal(g.find((x) => x.repo === 'alpha')!.hue, 120)
    assert.equal(g.find((x) => x.repo === 'bravo')!.hue, repoHue('bravo'))
  })
})

describe('hover preview always agrees with the reducer (ghost vs previewOpen vs slots(open) vs badge)', () => {
  const fc = fastCheck
  const names = ['a:oc', 'b:oc', 'c:agy', 'd:agy', 'e:oc']
  const sessionOf = (slot: ReturnType<typeof makeSlot>) => (slot.targetName ? { sessionId: slot.targetName, url: slot.url ?? null } : null)
  const filled = (layout: SlotsLayout) => layout.slots.filter((s) => Boolean(s.targetName)).length

  /** Random padded layout with 0..4 filled slots and a visible count of 1, 2 or 4. */
  const layoutArb: fc.Arbitrary<SlotsLayout> = fc
    .tuple(
      fc.constantFrom<[number, number[]]>([1, [0]], [2, [0, 1]], [4, [0, 1, 2, 3]]),
      fc.uniqueArray(fc.constantFrom(...names), { maxLength: 4 }),
      fc.boolean(),
    )
    .map(([vis, ids]) => {
      const slots = Array.from({ length: MAX_SLOTS }, (_, i) => makeSlot('', null))
      vis[1].forEach((slotIndex, k) => {
        if (ids[k]) slots[slotIndex] = makeSlot(ids[k], null)
      })
      // Sessions may also sit in hidden slots; place any leftovers there.
      let hidden = [0, 1, 2, 3].filter((i) => !vis[1].includes(i))
      for (let k = vis[1].length; k < ids.length; k += 1) {
        const slotIndex = hidden.shift()
        if (slotIndex != null) slots[slotIndex] = makeSlot(ids[k], null)
      }
      return { ...defaultLayout(), visible: vis[0] as 1 | 2 | 4, slots }
    })
  const stateArb: fc.Arbitrary<SlotState> = fc.tuple(layoutArb, fc.option(fc.nat(3), { nil: null } as const)).chain(([layout, max]) =>
    fc.constant(fromLayout(layout, max)),
  )
  function fromLayout(layout: SlotsLayout, maximized: number | null): SlotState {
    const base = initialSlotState(layout)
    if (maximized == null || !layout.slots[maximized]?.targetName) return base
    return { ...base, maximized }
  }

  it('table: every preview kind lands the session in the previewed slot on click', () => {
    const cases: Array<{ label: string; layout: SlotsLayout; maximized?: number | null; id: string; kind: string; slot: number }> = [
      { label: 'visible, split, already on screen', layout: { ...defaultLayout(), visible: 2, slots: [makeSlot('a:oc', null), makeSlot('b:oc', null), makeSlot('', null), makeSlot('', null)] }, id: 'b:oc', kind: 'focus', slot: 1 },
      { label: 'hidden by single layout', layout: { ...defaultLayout(), visible: 1, slots: [makeSlot('a:oc', null), makeSlot('b:oc', null), makeSlot('', null), makeSlot('', null)] }, id: 'b:oc', kind: 'swap', slot: 0 },
      { label: 'empty visible slot', layout: { ...defaultLayout(), visible: 2, slots: [makeSlot('a:oc', null), makeSlot('', null), makeSlot('', null), makeSlot('', null)] }, id: 'z', kind: 'empty', slot: 1 },
      { label: 'replace when full', layout: { ...defaultLayout(), visible: 2, slots: [makeSlot('a:oc', null), makeSlot('b:oc', null), makeSlot('', null), makeSlot('', null)] }, id: 'z', kind: 'replace', slot: 0 },
      { label: 'maximized hides the other slot', layout: { ...defaultLayout(), visible: 2, slots: [makeSlot('a:oc', null), makeSlot('b:oc', null), makeSlot('', null), makeSlot('', null)] }, maximized: 0, id: 'b:oc', kind: 'swap', slot: 0 },
    ]
    for (const c of cases) {
      const state = fromLayout(c.layout, c.maximized ?? null)
      const p = previewOpen(state, c.id)
      assert.equal(p.kind, c.kind, c.label)
      assert.equal(p.slot, c.slot, c.label)
      const next = slots(state, { type: 'open', session: { sessionId: c.id, url: null }, now: 1 })
      assert.equal(next.layout.slots[p.slot].targetName, c.id, `${c.label}: reducer must land in the previewed slot`)
    }
  })

  it('property: the ghost slot is exactly the slot the reducer opens into, and a focus keeps the layout', () => {
    fc.assert(
      fc.property(stateArb, fc.constantFrom(...names, 'fresh'), (state, id) => {
        const p = previewOpen(state, id)
        const next = slots(state, { type: 'open', session: { sessionId: id, url: null }, now: 1 })
        assert.equal(next.layout.slots[p.slot].targetName, id)
        if (p.kind === 'focus') {
          assert.equal(next.active, p.slot)
          assert.deepEqual(next.layout.slots, state.layout.slots)
        }
        if (p.kind === 'empty') assert.equal(filled(next.layout), filled(state.layout) + 1)
        if (p.kind === 'replace' || p.kind === 'swap') assert.equal(filled(next.layout), filled(state.layout))
        // Every preview names a slot that is on screen now.
        assert.equal(isVisible(state, p.slot), true)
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

describe('sidebar click rules: the hover ghost (planWorkspace) is what the click places', () => {
  // A minimal model with one paired lead + agy, a worker under it, a lone agy and a CF companion.
  const ocT = oc('alpha', { workers: [worker('w1', 'alpha')] })
  const agyT = agy('alpha')
  const lone = agy('orphan')
  const cf: ReviewTarget = { target_name: 'alpha-cf', window_label: 'alpha-cf', block_id: 'cf', app: 'cf-harness', state: 'idle', delivery_mode: 'cf-harness' }
  const web = [ocT]
  const all = [ocT, agyT, lone, cf]
  const byName = new Map(all.map((t) => [t.target_name, t]))
  const webPeer = (n: string) => (n.endsWith(':agy') ? web.find((w) => w.target_name === `${n.replace(/:agy$/, '')}:oc`) : undefined)
  const agyPeer = (n: string) => all.find((t) => t.target_name === `${n.replace(/:oc$/, '')}:agy`)
  const model = {
    byName,
    webPeer,
    agyPeer,
    workerLead: (k: string) => (k.startsWith('worker:') ? web.find((t) => (t.workers ?? []).some((w) => w.session_id === k.slice(7))) : undefined),
  }
  const urlOf = (t: ReviewTarget | undefined) => t?.session_url ?? (t?.delivery_mode === 'agy-acp' ? `acp:${t.target_name}` : null)
  const planFor = (id: string, opts: {}) => planWorkspace(model, id, opts, undefined, 1, urlOf)

  function apply(state: SlotState, plan: ReturnType<typeof planWorkspace>): SlotState {
    let next = slots(state, { type: 'maximize', slot: null })
    next = slots(next, { type: 'place', slot: 0, session: plan.left, now: 1 })
    if (plan.right) next = slots(next, { type: 'place', slot: 1, session: plan.right, now: 2 })
    else if (next.layout.slots[1].targetName) next = slots(next, { type: 'close', slot: 1 })
    const cur = next.layout.visible
    if (cur !== 4) {
      if (plan.visible === 2 && cur === 1) next = slots(next, { type: 'layout', choice: '2x1' })
      else if (plan.visible === 1 && cur === 2) next = slots(next, { type: 'close', slot: 1 })
    }
    return next
  }

  it('table: each row lands in the slot the ghost names, and the pair is exactly what is shown', () => {
    const cases: Array<[string, string, 0 | 1, string | null]> = [
      ['alpha:oc', 'alpha:oc', 0, 'alpha:agy'],
      ['alpha:agy', 'alpha:agy', 1, 'alpha:oc'],
      ['worker:w1', 'worker:w1', 0, null], // one pane showing: the worker opens alone
      ['orphan:agy', 'orphan:agy', 0, null],
      ['alpha-cf', 'alpha-cf', 0, null],
    ]
    for (const [id, landsIn, slot, other] of cases) {
      const plan = planFor(id)
      assert.equal(plan.slot, slot, id)
      assert.equal(plan[plan.slot === 0 ? 'left' : 'right'].sessionId, landsIn, id)
      assert.equal(plan.slot === 0 ? plan.right?.sessionId ?? null : plan.left.sessionId, other, id)
      const next = apply(initialSlotState(defaultLayout()), plan)
      assert.equal(next.layout.slots[plan.slot].targetName, id, `${id}: reducer landed elsewhere`)
      assert.equal(isVisible(next, plan.slot), true, `${id}: landed in a hidden slot`)
    }
  })

  it('property: for random starting layouts the ghost slot is on screen after the click and holds the clicked session', () => {
    const ids = ['alpha:oc', 'alpha:agy', 'worker:w1', 'orphan:agy', 'alpha-cf']
    const layoutArb: fc.Arbitrary<SlotsLayout> = fc
      .tuple(fc.constantFrom<[number, number[]]>([1, [0]], [2, [0, 1]], [4, [0, 1, 2, 3]]), fc.uniqueArray(fc.constantFrom(...ids), { maxLength: 4 }))
      .map(([vis, picked]) => {
        const sl = Array.from({ length: MAX_SLOTS }, (_, i) => makeSlot('', null))
        vis[1].forEach((slotIndex, k) => { if (picked[k]) sl[slotIndex] = makeSlot(picked[k], null) })
        let hidden = [0, 1, 2, 3].filter((i) => !vis[1].includes(i))
        for (let k = vis[1].length; k < picked.length; k += 1) { const h = hidden.shift(); if (h != null) sl[h] = makeSlot(picked[k], null) }
        return { ...defaultLayout(), visible: vis[0] as 1 | 2 | 4, slots: sl }
      })
    fc.assert(
      fc.property(layoutArb, fc.constantFrom(...ids), fc.boolean(), (layout, id, isPhone) => {
        const state = initialSlotState(layout)
        const plan = planFor(id, { isPhone })
        const next = apply(state, plan)
        assert.equal(next.layout.slots[plan.slot].targetName, id)
        assert.equal(isVisible(next, plan.slot), true)
        // Phone never opens the agy buddy: slot 1 is either empty or holds something that was already there.
        if (isPhone) assert.notEqual(next.layout.slots[1].targetName, 'alpha:agy')
      }),
      { numRuns: 300 },
    )
  })
})
