/**
 * The per-column session dropdown: the one lead/session switcher.
 *
 *   model    grouped by repo, hue per repo, harness pill text, `in M`, needs-you / unread,
 *            type-to-filter, the off-screen roll-up;
 *   reducer  `switch` trades a session open elsewhere with this column, or replaces only
 *            this column (back stack), and never duplicates or blanks a column.
 */
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import { buildSwitcherList, filterSwitcherRows, formatTriggerLabel, HARNESS_PILL, pinnedGroups, switcherRollup, titleRepeatsTrigger, triggerIdentity } from '../src/sessions/sessionSwitcherModel.ts'
import { initialSlotState, slots, isVisible, slotOfSession, type OpenedSession, type SlotState } from '../src/sessions/slotReducer.ts'
import { defaultLayout, makeSlot, MAX_SLOTS, type SlotsLayout } from '../src/sessions/paneSlots.ts'
import { paneMenuItems } from '../src/sessions/paneMenu.ts'
import type { ReviewTarget } from '../src/types.ts'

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
    directory: `/x/${name}`,
    ...opts,
  }
}
function agy(name: string, opts: Partial<ReviewTarget> = {}): ReviewTarget {
  return {
    target_name: `${name}:agy`,
    window_label: name,
    block_id: `acp-${name}`,
    app: 'antigravity',
    state: 'idle',
    delivery_mode: 'agy-acp',
    directory: `/x/${name}`,
    ...opts,
  }
}

const web = [oc('alpha'), oc('bravo'), oc('charlie')]
const lone = [agy('alpha'), agy('bravo'), agy('charlie')]
const model = {
  web,
  loneAgy: lone,
  cfHarness: [],
  remotePoolGroups: [],
  agyPeer: (n: string) => lone.find((t) => t.target_name === `${n.split(':')[0]}:agy`),
  leadRow: () => undefined,
  sidebar: { primary_leads: [], agy_only_leads: [], collapse_secondary_sections: false, repos: ['bravo', 'alpha', 'charlie'] } as never,
  workerLabel: (w: { title: string }) => w.title,
}

function layout(slots: string[], visible: 1 | 2 | 4): SlotsLayout {
  const padded = [...slots, '', '', ''].slice(0, 4).map((n) => (n ? makeSlot(n, `u:${n}`) : makeSlot('', null)))
  return { ...defaultLayout(), slots: padded, visible }
}

describe('lead display_name: group heading label, canonical repo kept as the key', () => {
  const leadRows: Record<string, { slug: string; repo: string; display_name?: string }> = {
    'bravo:oc': { slug: 'bravo', repo: 'bravo', display_name: 'Bravo Prime' },
    'alpha:oc': { slug: 'alpha', repo: 'alpha' }, // unset -> falls back to the repo
  }
  const named = {
    ...model,
    leadRow: (n: string) => (leadRows as never)[n] as never,
  }

  it('labels a group with display_name and keeps `repo` canonical for order, hue and pinning', () => {
    const list = buildSwitcherList(named, layout(['bravo:oc', ''], 1))
    const byRepo = Object.fromEntries(list.groups.map((g) => [g.repo, g]))
    assert.equal(byRepo.bravo.label, 'Bravo Prime')
    assert.equal(byRepo.alpha.label, 'alpha', 'unset display_name falls back to the repo')
    // The key never changes: configured order, hue and pinning all stay on the repo.
    assert.deepEqual(list.groups.map((g) => g.repo), ['bravo', 'alpha', 'charlie'])
    assert.ok(byRepo.bravo.rows.every((r) => r.repo === 'bravo'), 'rows keep the canonical repo')
    assert.equal(pinnedGroups(list.groups, 'bravo')[0], byRepo.bravo, 'pinning resolves by canonical repo')
    assert.equal(pinnedGroups(list.groups, 'Bravo Prime')[0], list.groups[0], 'the display name is not a key')
  })

  it('still finds a renamed lead by typing its canonical repo, and by its display name', () => {
    const list = buildSwitcherList(named, layout(['bravo:oc', ''], 1))
    assert.equal(filterSwitcherRows(list.rows, 'bravo', list.groups).some((r) => r.key === 'bravo:oc'), true)
    assert.equal(filterSwitcherRows(list.rows, 'prime', list.groups).some((r) => r.key === 'bravo:oc'), true)
  })

  it('the trigger prefix shows the display name, while dedup stays on the canonical repo', async () => {
    const { formatTriggerLabel, triggerDisplay, withTriggerDisplay } = await import('../src/sessions/sessionSwitcherModel.ts')
    const list = buildSwitcherList(named, layout(['bravo:oc', ''], 1))
    const identity = triggerIdentity(list.rows, 'bravo:oc')
    assert.equal(identity.repo, 'bravo', 'identity stays on the canonical repo (dedup, hue, pinning)')
    const display = triggerDisplay(list.groups, identity.repo)
    assert.equal(display, 'Bravo Prime')
    // No session title: the trigger collapses to the bare (display) name, with no title part.
    const bare = withTriggerDisplay(formatTriggerLabel(identity.repo, identity.title), display)
    assert.equal(bare.text, 'Bravo Prime')
    assert.equal(bare.title, '')
    // With a session title the `<repo> /` prefix becomes the display name; the title part is untouched.
    const titled = withTriggerDisplay(formatTriggerLabel(identity.repo, 'fix flaky spec'), display)
    assert.equal(titled.prefix, 'Bravo Prime /')
    assert.equal(titled.text, 'Bravo Prime / fix flaky spec')
    assert.equal(titled.title, 'fix flaky spec')
    // A title that merely contains the repo mid-word is not rewritten.
    const midWord = withTriggerDisplay(formatTriggerLabel('bravo', 'fix bravo-web restart'), display)
    assert.equal(midWord.text, 'Bravo Prime / fix bravo-web restart')
    // A lead with no display name: nothing to swap (same object, nothing re-formatted).
    assert.equal(triggerDisplay(list.groups, 'alpha'), '')
    const plain = triggerIdentity(list.rows, 'alpha:oc')
    const plainLabel = formatTriggerLabel(plain.repo, plain.title)
    assert.equal(withTriggerDisplay(plainLabel, ''), plainLabel)
  })

  it('the pane header product badge uses the display name', async () => {
    const { paneIdentity } = await import('../src/sessions/paneIdentity.ts')
    const identity = paneIdentity({ targetName: 'bravo:oc', lead: { ...leadRows['bravo:oc'] } })
    assert.equal(identity.product, 'Bravo Prime')
    assert.equal(identity.label, 'Bravo Prime · OpenCode')
    assert.equal(identity.repo, 'bravo', 'hue / group key stays the canonical repo')
  })
})

describe('switcher model: grouped by repo, one hue per repo, harness in text', () => {
  it('groups every session under its repo, repos in configured order, each repo one hue', () => {
    const list = buildSwitcherList(model, layout(['bravo:oc', ''], 1))
    assert.deepEqual(list.groups.map((g) => g.repo), ['bravo', 'alpha', 'charlie'], 'configured order, not name order')
    for (const g of list.groups) {
      assert.ok(g.rows.length >= 2, `${g.repo} lists its agy and OpenCode sessions`)
      assert.ok(g.rows.every((r) => r.repo === g.repo && r.hue === g.hue), `${g.repo}: rows wear the group hue`)
    }
    const hues = list.groups.map((g) => g.hue)
    assert.equal(new Set(hues).size, hues.length, 'no two repos share a hue')
    assert.deepEqual(list.rows, list.groups.flatMap((g) => g.rows))
  })

  it('names the harness in text (agy / OC), never a bare shape, and never a raw :oc suffix', () => {
    const list = buildSwitcherList(model, layout([], 1))
    for (const r of list.rows) {
      assert.equal(r.pill, HARNESS_PILL[r.harness])
      assert.ok(r.pill === 'agy' || r.pill === 'OC')
      assert.doesNotMatch(r.label, /:oc\b|:agy\b|ses_/)
    }
  })

  it('marks a session open on screen with its 1-based column and leaves unopened ones unmarked', () => {
    const list = buildSwitcherList(model, layout(['alpha:agy', 'bravo:oc', 'charlie:agy', ''], 4))
    const by = Object.fromEntries(list.rows.map((r) => [r.key, r]))
    assert.equal(by['alpha:agy'].inSlot, 1)
    assert.equal(by['bravo:oc'].inSlot, 2)
    assert.equal(by['charlie:agy'].inSlot, 3)
    assert.equal(by['charlie:oc'].inSlot, null)
    assert.equal(by['alpha:oc'].hiddenSlot, false)
  })

  it('a session in a slot the layout hides is not "in M" (it is kept, not shown)', () => {
    const list = buildSwitcherList(model, layout(['alpha:agy', 'bravo:oc', 'charlie:agy', ''], 2))
    const by = Object.fromEntries(list.rows.map((r) => [r.key, r]))
    assert.equal(by['charlie:agy'].inSlot, null)
    assert.equal(by['charlie:agy'].hiddenSlot, true)
    assert.equal(by['alpha:agy'].hiddenSlot, false)
  })
})

describe('switcher model: needs-you, unread and the off-screen roll-up', () => {
  const peerOf = (lone: ReviewTarget[]) => (n: string) => lone.find((t) => t.target_name === `${n.split(':')[0]}:agy`)

  it('badges needs-you and unread rows', () => {
    const m = {
      ...model,
      web: [oc('alpha', { needs_attention: true }), oc('bravo')],
      loneAgy: [agy('alpha'), agy('bravo', { state: 'working' })],
      agyPeer: peerOf([agy('alpha'), agy('bravo', { state: 'working' })]),
    }
    const list = buildSwitcherList(m, layout([], 1), { unreadTargets: new Set(['bravo:oc']) })
    const by = Object.fromEntries(list.rows.map((r) => [r.key, r]))
    assert.equal(by['alpha:oc'].needsYou, true)
    assert.equal(by['bravo:oc'].unread, true)
    assert.equal(by['bravo:agy'].live, true)
    assert.equal(by['alpha:agy'].needsYou, false)
  })

  it('rolls up only what is NOT on screen; what the user can already see stays quiet', () => {
    const lone = [agy('alpha'), agy('bravo'), agy('charlie')]
    const m = {
      ...model,
      web: [oc('alpha', { needs_attention: true }), oc('bravo', { needs_attention: true }), oc('charlie')],
      loneAgy: lone,
      agyPeer: peerOf(lone),
    }
    const badges = { unreadTargets: new Set(['charlie:oc']) }
    // Only alpha:oc is on screen: bravo needs you (off screen), charlie is unread (off screen).
    const two = buildSwitcherList(m, layout(['alpha:oc', ''], 2), badges)
    assert.deepEqual(switcherRollup(two.rows), { needsYou: 1, unread: 1 })
    // Everything on screen: the trigger goes quiet.
    const four = buildSwitcherList(m, layout(['alpha:oc', 'bravo:oc', 'charlie:oc', ''], 4), badges)
    assert.deepEqual(switcherRollup(four.rows), { needsYou: 0, unread: 0 })
    // A needs-you session in a hidden slot still counts: the user cannot see it.
    const hidden = buildSwitcherList(m, layout(['alpha:oc', 'bravo:oc', 'charlie:oc', ''], 1), badges)
    assert.deepEqual(switcherRollup(hidden.rows), { needsYou: 1, unread: 1 })
  })
})

describe('phone sheet model: every repo, the open session\'s repo pinned first', () => {
  it('lists every group; the open session\'s repo moves to the top, the rest keep sidebar order', () => {
    const list = buildSwitcherList(model, layout(['charlie:oc', ''], 1))
    // Sidebar order is bravo, alpha, charlie; the open session lives in charlie.
    assert.deepEqual(pinnedGroups(list.groups, 'charlie').map((g) => g.repo), ['charlie', 'bravo', 'alpha'])
    // The groups are the very same objects (no row is rebuilt or reordered inside a repo).
    const by = Object.fromEntries(list.groups.map((g) => [g.repo, g]))
    assert.equal(pinnedGroups(list.groups, 'charlie')[0], by.charlie)
    assert.deepEqual(pinnedGroups(list.groups, 'charlie')[1].rows, by.bravo.rows)
  })

  it('a repo already first stays first, and the row order inside each repo never changes', () => {
    const list = buildSwitcherList(model, layout(['bravo:oc', ''], 1))
    assert.deepEqual(pinnedGroups(list.groups, 'bravo'), list.groups)
    const pinned = pinnedGroups(list.groups, 'charlie')
    assert.deepEqual(pinned.flatMap((g) => g.rows.map((r) => r.key)), ['charlie:agy', 'charlie:oc', 'bravo:agy', 'bravo:oc', 'alpha:agy', 'alpha:oc'])
  })

  it('an unknown or empty repo (a worker, a closing session) leaves the sidebar order untouched', () => {
    const list = buildSwitcherList(model, layout([], 1))
    assert.deepEqual(pinnedGroups(list.groups, '').map((g) => g.repo), ['bravo', 'alpha', 'charlie'])
    assert.deepEqual(pinnedGroups(list.groups, 'nowhere'), list.groups)
    assert.deepEqual(pinnedGroups([], 'bravo'), [])
  })

  it('never mutates the input: the desktop dropdown and the phone sheet share one list', () => {
    const list = buildSwitcherList(model, layout(['alpha:agy', 'bravo:oc'], 2))
    const before = list.groups.map((g) => g.repo)
    pinnedGroups(list.groups, 'alpha')
    assert.deepEqual(list.groups.map((g) => g.repo), before)
  })

  it('property: pinning is a permutation that puts the named repo first and keeps the relative order of the rest', () => {
    const repo = fc.stringMatching(/^[a-z]{1,6}$/)
    fc.assert(
      fc.property(fc.uniqueArray(repo, { maxLength: 6 }), fc.oneof(repo, fc.constant(''), fc.constant('nowhere')), (names, pin) => {
        const groups = names.map((r) => ({ repo: r, hue: 1, rows: [] }))
        const out = pinnedGroups(groups, pin)
        assert.deepEqual([...out].map((g) => g.repo).sort(), [...names].sort(), 'a permutation')
        if (!names.includes(pin)) {
          // Unknown, empty, or simply absent from the list: the sidebar order is handed back untouched.
          assert.deepEqual(out.map((g) => g.repo), names, 'an unknown repo changes nothing')
          return
        }
        assert.equal(out[0].repo, pin, 'the named repo is first')
        assert.deepEqual(out.slice(1).map((g) => g.repo), names.filter((n) => n !== pin), 'the other repos keep sidebar order')
      }),
      { numRuns: 300 },
    )
  })
})

describe('switcher model: type-to-filter', () => {
  it('every word must appear in repo, label or pill; an empty query shows all', () => {
    const list = buildSwitcherList(model, layout([], 1))
    assert.equal(filterSwitcherRows(list.rows, '').length, list.rows.length)
    const r = filterSwitcherRows(list.rows, 'ALPHA oc')
    assert.deepEqual(r.map((x) => x.key), ['alpha:oc'])
    assert.deepEqual(filterSwitcherRows(list.rows, 'bravo agy').map((x) => x.key), ['bravo:agy'])
    assert.deepEqual(filterSwitcherRows(list.rows, 'bravo charlie'), [], 'all words must match one row')
    assert.deepEqual(filterSwitcherRows(list.rows, 'nothing-here'), [])
  })
})

// ---- reducer: the `switch` action ------------------------------------------------

const S = (sessionId: string): OpenedSession => ({ sessionId, url: `agy-acp://${sessionId}` })
const QUAD = ['a:agy', 'b:oc', 'c:agy', 'd:agy']

function quad(): SlotState {
  let s = initialSlotState(defaultLayout())
  s = slots(s, { type: 'layout', choice: '4x1', fill: QUAD.map(S) })
  return s
}
const names = (s: SlotState) => s.layout.slots.map((x) => x.targetName)
const distinct = (s: SlotState) => new Set(names(s).filter(Boolean)).size

describe('switch: a session open in column M trades places with this column', () => {
  it('swaps the two columns, keeps four distinct sessions, touches no other column, pushes nothing', () => {
    const s0 = slots(quad(), { type: 'focus', slot: 1 })
    const s1 = slots(s0, { type: 'switch', slot: 0, session: S('c:agy'), now: 1 })
    assert.equal(s1.layout.slots[0].targetName, 'c:agy')
    assert.equal(s1.layout.slots[2].targetName, 'a:agy', 'the displaced session takes the other column')
    assert.equal(s1.layout.slots[1].targetName, 'b:oc')
    assert.equal(s1.layout.slots[3].targetName, 'd:agy')
    assert.equal(distinct(s1), 4)
    assert.equal(s1.layout.visible, 4, 'the layout preset is untouched')
    assert.equal(s1.active, 0, 'the picking column is the active one')
    assert.equal(s1.undo, null, 'a trade is not a replace')
    // Cmd+[ does nothing: nothing was lost, nothing was pushed.
    const s2 = slots(s1, { type: 'back', slot: 0, now: 2 })
    assert.deepEqual(names(s2), names(s1))
  })

  it('picking the session already in this column only focuses it', () => {
    const s0 = slots(quad(), { type: 'focus', slot: 3 })
    const s1 = slots(s0, { type: 'switch', slot: 1, session: S('b:oc'), now: 1 })
    assert.deepEqual(names(s1), names(s0))
    assert.equal(s1.active, 1)
  })

  it('a session in a hidden slot trades into the visible column and keeps the hidden one filled', () => {
    const s0 = slots(quad(), { type: 'layout', choice: '2x1' }) // c and d hidden
    const s1 = slots(s0, { type: 'switch', slot: 0, session: S('c:agy'), now: 1 })
    assert.equal(s1.layout.slots[0].targetName, 'c:agy')
    assert.equal(s1.layout.slots[2].targetName, 'a:agy')
    assert.equal(s1.layout.visible, 2)
    assert.equal(distinct(s1), 4)
    assert.equal(isVisible(s1, 0), true)
  })

  it('into an empty column: nothing is displaced, nothing is pushed', () => {
    const s0 = slots(initialSlotState(defaultLayout()), { type: 'layout', choice: '4x1' })
    const s1 = slots(s0, { type: 'switch', slot: 2, session: S('x:oc'), now: 1 })
    assert.equal(s1.layout.slots[2].targetName, 'x:oc')
    assert.equal(s1.undo, null)
    assert.equal(s1.back[2].length, 0)
  })
})

describe('switch: an unopened session replaces only this column, and Cmd+[ restores', () => {
  it('replaces exactly the named column; the displaced session goes on its back stack', () => {
    const s0 = quad()
    const s1 = slots(s0, { type: 'switch', slot: 1, session: S('z:oc'), now: 1 })
    assert.equal(s1.layout.slots[1].targetName, 'z:oc')
    for (const i of [0, 2, 3]) assert.equal(s1.layout.slots[i].targetName, s0.layout.slots[i].targetName, `slot ${i} untouched`)
    assert.equal(distinct(s1), 4)
    assert.ok(s1.undo && s1.undo.slot === 1, 'the undo toast names the column')
    const s2 = slots(s1, { type: 'back', slot: 1, now: 2 })
    assert.deepEqual(names(s2), names(s0), 'Cmd+[ puts the displaced session back')
    assert.equal(s2.undo, null)
  })

  it('on the phone (one column) a replace stays one column and is undoable', () => {
    const s0 = initialSlotState(layout(['a:agy', ''], 1))
    const s1 = slots(s0, { type: 'switch', slot: 0, session: S('b:oc'), now: 1 })
    assert.equal(s1.layout.visible, 1)
    assert.equal(s1.layout.slots[0].targetName, 'b:oc')
    const s2 = slots(s1, { type: 'back', slot: 0, now: 2 })
    assert.equal(s2.layout.slots[0].targetName, 'a:agy')
  })
})

describe('switch: properties', () => {
  const ids = ['a:agy', 'b:oc', 'c:agy', 'd:agy', 'e:oc', 'f:agy']
  /** Random layout: 1, 2 or 4 visible, any 0..4 of the ids placed anywhere. */
  const layoutArb: fc.Arbitrary<SlotsLayout> = fc
    .tuple(fc.constantFrom<1 | 2 | 4>(1, 2, 4), fc.uniqueArray(fc.constantFrom(...ids), { maxLength: 4 }), fc.nat(23))
    .map(([visible, placed, seed]) => {
      const slotsArr = Array.from({ length: MAX_SLOTS }, () => makeSlot('', null))
      placed.forEach((id, k) => {
        slotsArr[(k + seed) % 4] = makeSlot(id, `u:${id}`)
      })
      return { ...defaultLayout(), visible, slots: slotsArr }
    })

  it('a switch never duplicates a session, never blanks a filled column, and leaves every other column alone', () => {
    fc.assert(
      fc.property(layoutArb, fc.nat(3), fc.constantFrom(...ids, 'fresh:oc'), (layoutIn, slot, id) => {
        const s0 = initialSlotState(layoutIn)
        const s1 = slots(s0, { type: 'switch', slot, session: S(id), now: 1 })
        const after = names(s1)
        assert.equal(new Set(after.filter(Boolean)).size, after.filter(Boolean).length, 'no session in two columns')
        assert.equal(after[slot], id, 'the picked session is in the picked column')
        const at = slotOfSession(s0.layout, id)
        for (let i = 0; i < 4; i += 1) {
          if (i === slot || i === at) continue
          assert.equal(after[i], names(s0)[i], `column ${i + 1} untouched`)
        }
        if (at >= 0) {
          // A trade: the same set of sessions, and the other column is filled if it was.
          assert.deepEqual([...after].sort(), [...names(s0)].sort(), 'a trade loses nothing')
          assert.equal(s1.undo, null)
        } else {
          assert.equal(after.filter(Boolean).length, names(s0).filter(Boolean).length + (names(s0)[slot] ? 0 : 1))
          assert.equal(s1.back[slot].length, names(s0)[slot] ? 1 : 0, 'a replace pushes the displaced session, an empty column pushes nothing')
          if (names(s0)[slot]) {
            // Replace: Cmd+[ restores the column exactly.
            const s2 = slots(s1, { type: 'back', slot, now: 2 })
            assert.equal(names(s2)[slot], names(s0)[slot], 'Cmd+[ restores the column')
          }
        }
      }),
      { numRuns: 600 },
    )
  })
})

describe('the dropdown is the only switcher', () => {
  it('no pane action offers a slot placement other than the overflow "Move to slot"', () => {
    // paneMenuItems stays the single source of the pane menu; the dropdown is not a menu row.
    const items = paneMenuItems({ slot: 0, slotCount: 2 })
    assert.deepEqual(items, [])
  })
})

describe('the dropdown is legible: one trigger per slot, an opaque anchored list, a trigger that never overlaps', () => {
  const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8')
  const canvas = read('sessions/SessionCanvas.tsx')
  const switcher = read('sessions/PaneSessionSwitcher.tsx')
  const shellCss = read('shell/shell.css')

  it('exactly one trigger per slot is mounted: the phone mounts none', () => {
    // The open state is per slot, so two mounted triggers of one slot open together and the portalled
    // list anchors to the last-mounted one (a hidden trigger at the viewport origin). Four sites mount
    // the desktop trigger (three pane kinds and the unmerged pane), so the gate lives in the switcher
    // itself: it mounts only outside the phone shell. It sits after every hook, since the width can
    // change under a mounted component.
    assert.match(switcher, /if \(!ctx \|\| ctx\.phone\) return null/)
    const gate = switcher.indexOf('if (!ctx || ctx.phone) return null')
    const lastHook = Math.max(switcher.lastIndexOf('useMemo(', gate), switcher.lastIndexOf('useState(', gate), switcher.lastIndexOf('useContext(', gate))
    assert.ok(gate > lastHook, 'the mount gate comes after every hook')
    assert.match(canvas, /phone: isPhone,/)
    assert.match(canvas, /<PaneSessionSwitcher slot=\{index\} \/>/)
    // The same component is the only desktop switcher: nothing else renders a Popover with the switcher list.
    assert.match(switcher, /data-testid="session-switcher-list"/)
    for (const f of ['components/AgySessionPane.tsx', 'components/OpenCodeSessionPane.tsx', 'components/CfHarnessPane.tsx']) {
      const src = read(f)
      assert.match(src, /<PaneSessionSwitcher slot=\{chrome\?\.menu\?\.slot \?\? 0\} \/>/, `${f} mounts the gated switcher`)
      assert.doesNotMatch(src, /Popover/, `${f} opens no popover of its own`)
    }
  })

  it('the phone title and its sessions sheet name the open slot from the switcher context, not from pane chrome it does not have', () => {
    assert.match(canvas, /slotNames: panes\.slots\.map\(\(s\) => s\?\.targetName \?\? ''\)/)
    assert.match(canvas, /<PhoneRepoSheetTrigger onOpen=\{\(\) => setRepoSheetOpen\(true\)\} \/>/)
    assert.match(canvas, /const targetName = ctx\.slotNames\[active\] \?\? ''/)
    assert.match(canvas, /triggerIdentity\(ctx\.list\.rows, targetName\)/)
    // The sheet offers every repo's sessions (the desktop list), the open session's repo first; a pick
    // goes through the one switch handler.
    const sheet = canvas.slice(canvas.indexOf('const SHEET_HEIGHT'), canvas.indexOf('const ActiveSlotContext'))
    assert.match(sheet, /pinnedGroups\(/, 'the groups are pinned on the open session\'s repo')
    assert.doesNotMatch(sheet, /rows\.filter\(\(r\) => r\.repo === repo\)/, 'the sheet no longer hides the other repos')
    assert.match(canvas, /switcherCtx\.onPick\(activeIndex, row\)/)
    assert.doesNotMatch(canvas, /<PaneSessionSwitcher slot=\{active\} phone/, 'the phone mounts no per-column dropdown trigger')
  })

  it('the phone sessions sheet is headed "Sessions", describes itself as the switcher and scrolls taller than the old sibling sheet', () => {
    const sheet = canvas.slice(canvas.indexOf('const SHEET_HEIGHT'), canvas.indexOf('const ActiveSlotContext'))
    assert.match(sheet, /data-testid="phone-repo-sheet-title"[^>]*>\s*Sessions\s*<\/DrawerTitle>/, 'the title is "Sessions", not the repo name')
    assert.match(sheet, /<DrawerDescription>Switch session<\/DrawerDescription>/)
    assert.match(sheet, /aria-label="Sessions"/, 'the listbox carries the matching aria-label')
    assert.match(sheet, /data-testid="phone-repo-sheet-group"[^>]*data-repo=\{g\.repo\}/, 'each repo is its own group')
    // The sheet is a real list on a phone: at least 65dvh tall, capped below the full screen (the title
    // bar stays visible above it), and its body scrolls.
    const height = /const SHEET_HEIGHT = '([^']+)'/.exec(sheet)?.[1] ?? ''
    const min = /h-\[(\d+)dvh\]/.exec(height)
    assert.ok(min && Number(min[1]) >= 65, `the sheet is tall enough to read as a list (${height || 'no height'})`)
    assert.match(height, /\bmax-h-\[(\d+dvh|calc\(100dvh-[^)]+\))\]/, 'the sheet leaves the title bar visible')
    assert.doesNotMatch(height, /\bh-\[45dvh\]/, 'the old sibling-sheet height is gone')
    // Only the list body scrolls, smoothly, and its own bottom padding travels with the rows so the
    // last one never sits under a home indicator (the drawer's safe-area padding is outside the scroll).
    assert.match(sheet, /scroll-smooth overflow-y-auto overscroll-contain p-1 pb-\[max\(0\.75rem,env\(safe-area-inset-bottom\)\)\]/, 'the list body scrolls and pads its own end')
    assert.match(sheet, /overflow-y-auto overscroll-contain/, 'the list body scrolls')
    assert.doesNotMatch(sheet, /No other session in this repo\./, 'the sibling-only empty copy is gone')
  })

  it('the phone title trigger names the sheet a sessions switcher, not a repo-only list', () => {
    const trigger = canvas.slice(canvas.indexOf('function PhoneRepoSheetTrigger('), canvas.indexOf('function PhoneRepoSheet('))
    assert.match(trigger, /aria-label="Sessions\. Switch session"/)
    assert.match(trigger, /title="Switch session"/)
    assert.doesNotMatch(trigger, /Sessions in \$\{repo/, 'the trigger no longer promises only this repo')
  })

  it('the list opens at once as an opaque top-layer surface, anchored and kept inside the viewport', () => {
    assert.match(switcher, /avoidCollisions/)
    assert.match(switcher, /collisionPadding=\{8\}/)
    assert.match(switcher, /sticky="always"/)
    assert.match(switcher, /'am-switcher__list z-\[100\] p-0'/)
    assert.match(switcher, /'bg-popover data-\[state=open\]:animate-none data-\[state=closed\]:animate-none'/)
    assert.doesNotMatch(switcher, /am-switcher__list[^\n]*animate-in/, 'no fade or zoom on the list')
  })

  it('repo group dots in the portalled list carry the repo chroma (filled, never transparent)', () => {
    assert.match(shellCss, /\.am-switcher__list \{ --repo-c: 0\.12; \}/)
  })

  it('a dot outside any repo-hued frame (the phone trigger) still fills: the chroma comes from the scheme', () => {
    // The dot's colour is a scheme token (src/schemes/pane.css) built on the shared repo chroma and the
    // inline hue, declared on the dot itself, so it is valid with no pane frame setting --repo-c.
    assert.match(shellCss, /\.am-switcher__dot \{ background: var\(--repo-dot\); box-shadow: inset 0 0 0 1px var\(--repo-dot-ring\); \}/)
    const paneCss = read('../src/schemes/pane.css')
    assert.match(paneCss, /\.am-switcher__dot \{[^}]*--repo-dot: oklch\(0\.72 var\(--repo-c\) var\(--repo-h\)\);/s)
    assert.match(paneCss, /--repo-dot-ring: oklch\(0\.82 0\.05 var\(--repo-h\) \/ 0\.6\);/)
  })
  it('the trigger never shrinks below its content', () => {
    // A shrunk trigger paints its dot, label and caret through the header's title.
    assert.match(switcher, /'am-switcher inline-flex max-w-full min-w-0 shrink-0 /)
    assert.match(shellCss, /\.am-pane-frame \.am-pane-hd__lead \.am-switcher \{ flex: 0 0 auto; max-width: 100%; \}/)
    assert.doesNotMatch(shellCss, /\.am-switcher \{ flex: 0 1 auto;/)
    // The title is Row 1 of the two-row header and is never hidden; the trigger keeps its box and the
    // title gives way with an ellipsis inside its own box instead.
    assert.doesNotMatch(shellCss, /\.am-pane-hd__title \{ display: none; \}/)
    assert.match(shellCss, /\.am-pane-hd__title \{ max-width: 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/)
  })

  it('only the title gives way inside a trigger; `<repo> /` stays shrink-0 and number, dot, pill, badge and caret keep their box', () => {
    for (const cls of ['am-switcher__n', 'am-switcher__dot', 'am-switcher__pill', 'am-switcher__needs']) {
      const tag = switcher.slice(switcher.indexOf(`className="${cls}`))
      const own = tag.slice(0, tag.indexOf('>'))
      assert.match(own, /\bshrink-0\b/, `${cls} keeps its size`)
    }
    const label = switcher.slice(switcher.indexOf('className="am-switcher__repo'), switcher.indexOf('data-testid="switcher-label"'))
    assert.match(label, /min-w-0 flex-1 truncate font-semibold/, 'the label shrinks as a whole')
    // The repo prefix is shrink-0, never truncated; the title alone gives way with an ellipsis.
    assert.match(switcher, /am-switcher__repo-name shrink-0 whitespace-nowrap/)
    assert.match(switcher, /am-switcher__title min-w-0 flex-1 truncate/)
    // One formatter on the canonical repo (dedup), wrapped by the display-only label swap.
    assert.match(switcher, /withTriggerDisplay\(formatTriggerLabel\(identity\.repo, identity\.title\), triggerDisplay\(list\.groups, identity\.repo\)\)/)
    // The desktop pane header and the phone title use the same formatter and structure.
    assert.match(canvas, /import \{ formatTriggerLabel, triggerDisplay, withTriggerDisplay \} from '\.\/sessionSwitcherModel'/)
    assert.match(canvas, /withTriggerDisplay\(formatTriggerLabel\(repo, title\), triggerDisplay\(ctx\.list\.groups, repo\)\)/)
    const phone = canvas.slice(canvas.indexOf('function PhoneRepoSheetTrigger('), canvas.indexOf('function PhoneRepoSheet('))
    assert.match(phone, /am-switcher__repo-name shrink-0 whitespace-nowrap/)
    assert.match(phone, /am-switcher__title min-w-0 flex-1 truncate/)
    assert.match(phone, /data-testid="switcher-label"/)
    // The trigger is Row 1's primary identity (15px semibold, h-7). The phone has no trigger here:
    // its title opens the sessions sheet (SessionCanvas).
    assert.match(switcher, /'h-\[28px\] px-1\.5 text-\[15px\] font-semibold'/)
    assert.doesNotMatch(switcher, /phone \?/, 'the dropdown has no phone branch (the phone switches through its sessions sheet)')
    assert.match(switcher, /am-switcher__n shrink-0 font-mono text-\[11px\]/)
    assert.match(switcher, /am-switcher__pill shrink-0 rounded-sm border border-border bg-muted px-1 font-mono text-\[11px\]/)
    assert.match(switcher, /px-2 text-left text-\[14px\] text-foreground/, 'dropdown row titles are 14px')
    assert.match(switcher, /data-testid="switcher-label"/)
  })

  it('the phone trigger shows the harness pill (the phone no longer hides it)', () => {
    assert.doesNotMatch(shellCss, /\.am-switcher--phone \.am-switcher__pill \{ display: none; \}/)
  })
})

describe('trigger label formatter: always `<repo> / <title>` before the harness pill', () => {
  it('spells out the repo, then the title; a missing title falls back to the repo alone', () => {
    assert.deepEqual(formatTriggerLabel('acme-web', 'Catppuccin PR Testing And Amaryl Lead'), {
      repo: 'acme-web',
      title: 'Catppuccin PR Testing And Amaryl Lead',
      prefix: 'acme-web /',
      text: 'acme-web / Catppuccin PR Testing And Amaryl Lead',
    })
    assert.deepEqual(formatTriggerLabel('amaryl', 'Catppuccin PR Testing And Amaryl Lead'), {
      repo: 'amaryl',
      title: 'Catppuccin PR Testing And Amaryl Lead',
      prefix: 'amaryl /',
      text: 'amaryl / Catppuccin PR Testing And Amaryl Lead',
    })
    assert.deepEqual(formatTriggerLabel('lumen-park', ''), { repo: 'lumen-park', title: '', prefix: 'lumen-park', text: 'lumen-park' })
    assert.deepEqual(formatTriggerLabel('lumen-park', '   '), { repo: 'lumen-park', title: '', prefix: 'lumen-park', text: 'lumen-park' })
  })

  it('removes the repo only as a whole leading or trailing segment separated by a separator', () => {
    assert.deepEqual(formatTriggerLabel('acme-web', 'lead-acme · acme-web'), {
      repo: 'acme-web',
      title: 'lead-acme',
      prefix: 'acme-web /',
      text: 'acme-web / lead-acme',
    })
    assert.deepEqual(formatTriggerLabel('acme-web', 'acme-web / fix tests'), {
      repo: 'acme-web',
      title: 'fix tests',
      prefix: 'acme-web /',
      text: 'acme-web / fix tests',
    })
    assert.deepEqual(formatTriggerLabel('lumen-park', 'lumen-park lead'), {
      repo: 'lumen-park',
      title: 'lead',
      prefix: 'lumen-park /',
      text: 'lumen-park / lead',
    })
    assert.deepEqual(formatTriggerLabel('lumen-park', 'lumen-park buddy'), {
      repo: 'lumen-park',
      title: 'buddy',
      prefix: 'lumen-park /',
      text: 'lumen-park / buddy',
    })
    for (const sep of ['·', '•', '/', '|', '—', '–', ':']) {
      assert.equal(formatTriggerLabel('acme-web', `acme-web ${sep} fix tests`).title, 'fix tests', `leading ${sep}`)
      assert.equal(formatTriggerLabel('acme-web', `fix tests ${sep} acme-web`).title, 'fix tests', `trailing ${sep}`)
    }
    for (const sep of [' - ', ' ']) {
      assert.equal(formatTriggerLabel('acme-web', `acme-web${sep}fix tests`).title, 'fix tests', `leading ${JSON.stringify(sep)}`)
      assert.equal(formatTriggerLabel('acme-web', `fix tests${sep}acme-web`).title, 'fix tests', `trailing ${JSON.stringify(sep)}`)
    }
    // Case does not matter, and a title that is only the repo shows just the repo.
    assert.deepEqual(formatTriggerLabel('acme-web', 'Lead-Acme · ACME-WEB'), {
      repo: 'acme-web',
      title: 'Lead-Acme',
      prefix: 'acme-web /',
      text: 'acme-web / Lead-Acme',
    })
    assert.deepEqual(formatTriggerLabel('lumen-park', 'Lumen-Park'), { repo: 'lumen-park', title: '', prefix: 'lumen-park', text: 'lumen-park' })
    assert.deepEqual(formatTriggerLabel('acme-web', 'acme-web'), { repo: 'acme-web', title: '', prefix: 'acme-web', text: 'acme-web' })
    assert.deepEqual(formatTriggerLabel('amaryl', 'AMARYL'), { repo: 'amaryl', title: '', prefix: 'amaryl', text: 'amaryl' })
  })

  it('leaves a repo in the middle of a title or inside another word intact', () => {
    assert.deepEqual(formatTriggerLabel('amaryl', 'amaryl-web restart'), {
      repo: 'amaryl',
      title: 'amaryl-web restart',
      prefix: 'amaryl /',
      text: 'amaryl / amaryl-web restart',
    })
    assert.deepEqual(formatTriggerLabel('acme-web', 'fix · acme-web · tests'), {
      repo: 'acme-web',
      title: 'fix · acme-web · tests',
      prefix: 'acme-web /',
      text: 'acme-web / fix · acme-web · tests',
    })
    assert.deepEqual(formatTriggerLabel('acme-web', 'lead-acme · acme-web extra'), {
      repo: 'acme-web',
      title: 'lead-acme · acme-web extra',
      prefix: 'acme-web /',
      text: 'acme-web / lead-acme · acme-web extra',
    })
  })

  it('property: the output starts with the repo and the title is a substring of the raw title', () => {
    const word = fc.stringMatching(/^[A-Za-z][A-Za-z-]{0,10}$/)
    const textArb = fc.string({ maxLength: 40 })
    fc.assert(
      fc.property(word, textArb, (repo, rawTitle) => {
        const label = formatTriggerLabel(repo, rawTitle)
        assert.ok(label.text.startsWith(repo), `${JSON.stringify(label)} starts with ${JSON.stringify(repo)}`)
        assert.ok(label.title === '' || rawTitle.includes(label.title), `${JSON.stringify(label.title)} is not a substring of ${JSON.stringify(rawTitle)}`)
        if (label.title) {
          assert.equal(label.prefix, `${repo} /`)
          assert.equal(label.text, `${repo} / ${label.title}`)
        } else {
          assert.equal(label.prefix, repo)
          assert.equal(label.text, repo)
        }
      }),
      { numRuns: 400 },
    )
  })
})

describe('header trigger identity', () => {
  const rows = [
    { key: 'lumen-park:oc', repo: 'lumen-park', hue: 40, label: 'lumen-park lead', harness: 'opencode' as const, pill: 'OC', inSlot: 1, hiddenSlot: false, needsYou: false, unread: false, live: false },
    { key: 'quill-ferry:agy', repo: 'quill-ferry', hue: 120, label: 'Ship the switcher', harness: 'agy' as const, pill: 'agy', inSlot: null, hiddenSlot: false, needsYou: false, unread: false, live: false },
    { key: 'orchid-bay:agy', repo: 'orchid-bay', hue: 200, label: 'orchid-bay', harness: 'agy' as const, pill: 'agy', inSlot: null, hiddenSlot: false, needsYou: false, unread: false, live: false },
  ]

  it('names the session title when the row has one, else nothing extra (the trigger falls back to the repo)', () => {
    assert.deepEqual(triggerIdentity(rows, 'quill-ferry:agy'), { repo: 'quill-ferry', hue: 120, pill: 'agy', title: 'Ship the switcher' })
    // A row label that is only the repo name adds nothing: the trigger shows the repo either way.
    assert.equal(triggerIdentity(rows, 'orchid-bay:agy').title, '')
    // Not in the list (a worker, a closing session): the lead base, no hue, no pill, no title.
    assert.deepEqual(triggerIdentity(rows, 'sable-ridge:oc'), { repo: 'sable-ridge', hue: null, pill: '', title: '' })
  })

  it('the adjacent title is redundant exactly when it repeats the trigger (its title, or the repo it falls back to)', () => {
    assert.equal(titleRepeatsTrigger('lumen-park lead', triggerIdentity(rows, 'lumen-park:oc')), true)
    assert.equal(titleRepeatsTrigger(' Lumen-Park Lead ', triggerIdentity(rows, 'lumen-park:oc')), true, 'case and surrounding space do not matter')
    assert.equal(titleRepeatsTrigger('Fix the login bug', triggerIdentity(rows, 'lumen-park:oc')), false, 'a different session title is not a repeat')
    assert.equal(titleRepeatsTrigger('orchid-bay', triggerIdentity(rows, 'orchid-bay:agy')), true, 'the repo, when the trigger falls back to it')
    assert.equal(titleRepeatsTrigger('lumen-park', triggerIdentity(rows, 'orchid-bay:agy')), false, 'another repo is not a repeat')
    assert.equal(titleRepeatsTrigger('something else', triggerIdentity(rows, 'orchid-bay:agy')), false)
    assert.equal(titleRepeatsTrigger(undefined, triggerIdentity(rows, 'lumen-park:oc')), false, 'no title: nothing to drop')
    assert.equal(titleRepeatsTrigger('', triggerIdentity(rows, 'lumen-park:oc')), false)
    assert.equal(titleRepeatsTrigger('sable-ridge', triggerIdentity(rows, 'sable-ridge:oc')), true)
  })

  it('property: the title is redundant iff it repeats the raw title, the formatted trigger title/text, or the repo', () => {
    const word = fc.stringMatching(/^[A-Za-z-]{0,12}$/)
    fc.assert(
      fc.property(word, word, word, (repo, label, title) => {
        const id = triggerIdentity([{ ...rows[0], repo, label }], `${repo}:oc`)
        const shown = formatTriggerLabel(id.repo, id.title)
        const t = title.trim().toLowerCase()
        const candidates = [id.title, shown.title, shown.text, id.repo].map((x) => x.trim().toLowerCase()).filter(Boolean)
        assert.equal(titleRepeatsTrigger(title, id), t !== '' && candidates.includes(t))
      }),
      { numRuns: 300 },
    )
  })
})
