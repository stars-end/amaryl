/**
 * Layout profiles (one saved pane layout per viewport tier): pure-model tests.
 *
 * Covers the tier boundaries, the 40px hysteresis band, the 250ms settle, the
 * one-way migration from the old flat key, and that a vanished session clears
 * only its own slot. Everything here is pure: no DOM, no storage, no clock.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import {
  cleanProfiles,
  decideTier,
  defaultProfile,
  defaultProfiles,
  LAPTOP_MAX_PX,
  migrateProfiles,
  nextTier,
  PHONE_MAX_PX,
  PROFILES_KEY,
  PROFILES_VERSION,
  serializeProfiles,
  tierForWidth,
  TIERS,
  TIER_HYSTERESIS_PX,
  TIER_SETTLE_MS,
  withProfile,
  type LayoutTier,
  type ProfilesDoc,
  STRATEGY_SETUPS_KEY,
  STRATEGY_SETUPS_VERSION,
  STRATEGY_PROJECTS,
  STRATEGY_PROJECT_IDS,
  defaultStrategySetups,
  cleanStrategySetups,
  isStrategySetupKey,
  strategySetupKey,
  readStrategySetups,
  serializeStrategySetups,
  withStrategySetup,
  removeStrategySetup,
  persistStrategySetups,
  type StrategySetupsDoc,
} from '../src/sessions/layoutProfiles.ts'
import { applyLayoutChoice, cleanLayout, defaultLayout, isModelUrl, makeSlot, SLOTS_KEY, type SlotsLayout } from '../src/sessions/paneSlots.ts'
import { initialSlotState, slots, slotOfSession, isVisible, type SlotState } from '../src/sessions/slotReducer.ts'

const slot = (id: string) => makeSlot(id, `u:${id}`)
const tierVisible = (tier: LayoutTier) => ({ ultrawide: 4, laptop: 2, phone: 1 })[tier]
const TIER_ORDER: Record<LayoutTier, number> = { phone: 0, laptop: 1, ultrawide: 2 }
/** Each tier's near edge, seen from the tier next to it in the direction of travel. */
const LOWER_EDGE: Record<LayoutTier, number> = { laptop: PHONE_MAX_PX + 1, ultrawide: LAPTOP_MAX_PX + 1, phone: 0 }
const UPPER_EDGE: Record<LayoutTier, number> = { phone: PHONE_MAX_PX + 1, laptop: LAPTOP_MAX_PX + 1, ultrawide: 0 }

describe('layoutProfiles: tiers and defaults', () => {
  it('the three tiers split on 1024 and 2200', () => {
    assert.equal(tierForWidth(390), 'phone')
    assert.equal(tierForWidth(PHONE_MAX_PX), 'phone')
    assert.equal(tierForWidth(PHONE_MAX_PX + 1), 'laptop')
    assert.equal(tierForWidth(1440), 'laptop')
    assert.equal(tierForWidth(LAPTOP_MAX_PX), 'laptop')
    assert.equal(tierForWidth(LAPTOP_MAX_PX + 1), 'ultrawide')
    assert.equal(tierForWidth(3440), 'ultrawide')
  })

  it('a non-finite width is the middle tier, never a throw', () => {
    assert.equal(tierForWidth(Number.NaN), 'laptop')
    assert.equal(tierForWidth(Number.POSITIVE_INFINITY), 'laptop')
    assert.equal(tierForWidth(-1), 'phone')
  })

  it('defaults are 4x1 / 2x1 / 1 with empty slots, and the constants are the spec', () => {
    assert.equal(TIER_HYSTERESIS_PX, 40)
    assert.equal(TIER_SETTLE_MS, 250)
    for (const tier of TIERS) {
      const p = defaultProfile(tier)
      assert.equal(p.visible, tierVisible(tier), tier)
      assert.equal(p.slots.length, 4, tier)
      assert.ok(p.slots.every((s) => s.targetName === ''), `${tier} starts empty`)
      assert.equal(p.preset, undefined, tier)
    }
    const doc = defaultProfiles()
    assert.equal(doc.version, PROFILES_VERSION)
    assert.deepEqual(Object.keys(doc.profiles).sort(), [...TIERS].sort())
  })

  it('the storage key is versioned and distinct from the old flat key', () => {
    assert.equal(PROFILES_KEY, 'amaryl.cockpit.profiles.v1')
    assert.notEqual(PROFILES_KEY, SLOTS_KEY)
  })
})

describe('layoutProfiles: hysteresis (40px) and settle (250ms)', () => {
  it('crossing a threshold by less than 40px does not switch, in either direction', () => {
    const boundary = LAPTOP_MAX_PX + 1
    for (const w of [boundary, boundary + 1, boundary + TIER_HYSTERESIS_PX - 1]) {
      assert.equal(nextTier('laptop', w), null, `laptop at ${w}`)
    }
    assert.equal(nextTier('laptop', boundary + TIER_HYSTERESIS_PX), 'ultrawide')
    for (const w of [boundary - 1, boundary - TIER_HYSTERESIS_PX + 1]) {
      assert.equal(nextTier('ultrawide', w), null, `ultrawide at ${w}`)
    }
    assert.equal(nextTier('ultrawide', boundary - TIER_HYSTERESIS_PX), 'laptop')
    const low = PHONE_MAX_PX + 1
    assert.equal(nextTier('laptop', low - 1), null)
    assert.equal(nextTier('laptop', low - TIER_HYSTERESIS_PX + 1), null)
    assert.equal(nextTier('laptop', low - TIER_HYSTERESIS_PX), 'phone')
    assert.equal(nextTier('phone', low + TIER_HYSTERESIS_PX - 1), null)
    assert.equal(nextTier('phone', low + TIER_HYSTERESIS_PX), 'laptop')
  })

  it('a width inside its own tier never switches, however far past the band', () => {
    assert.equal(nextTier('ultrawide', 100_000), null)
    assert.equal(nextTier('phone', 1), null)
  })

  it('a two-tier jump must clear both thresholds by the margin', () => {
    // phone -> ultrawide has to clear the laptop threshold too, which the phone threshold implies going up.
    assert.equal(nextTier('phone', LAPTOP_MAX_PX + 1 + TIER_HYSTERESIS_PX - 1), null)
    assert.equal(nextTier('phone', LAPTOP_MAX_PX + 1 + TIER_HYSTERESIS_PX), 'ultrawide')
    // ultrawide -> phone has to undercut the phone threshold, which the laptop one implies going down.
    assert.equal(nextTier('ultrawide', PHONE_MAX_PX + 1 - TIER_HYSTERESIS_PX + 1), null)
    assert.equal(nextTier('ultrawide', PHONE_MAX_PX + 1 - TIER_HYSTERESIS_PX), 'phone')
  })

  it('property: a width inside the current tier, or within the band, never leaves it', () => {
    fc.assert(
      fc.property(fc.constantFrom(...TIERS), fc.integer({ min: 0, max: 6000 }), (tier: LayoutTier, w: number) => {
        const want = tierForWidth(w)
        // Distance past every threshold between the two tiers; only meaningful when they differ.
        if (want !== tier) return true
        assert.equal(nextTier(tier, w), null)
        return true
      }),
    )
  })

  it('property: a switch is only ever proposed at least 40px beyond a threshold', () => {
    fc.assert(
      fc.property(fc.constantFrom(...TIERS), fc.integer({ min: 0, max: 6000 }), (tier: LayoutTier, w: number) => {
        const next = nextTier(tier, w)
        if (next == null) return true
        // The width is at least 40px inside the destination tier, measured from its near edge.
        const up = TIER_ORDER[next] > TIER_ORDER[tier]
        const nearEdge = up ? LOWER_EDGE[next] : UPPER_EDGE[next]
        assert.ok(up ? w >= nearEdge + TIER_HYSTERESIS_PX : w <= nearEdge - TIER_HYSTERESIS_PX, `${tier}->${next} at ${w}`)
        return true
      }),
    )
  })

  it('no flapping: oscillating a narrow band around a threshold never switches', () => {
    let tier: LayoutTier = 'laptop'
    const boundary = LAPTOP_MAX_PX + 1
    // Swing 39px either side: always inside the sticky band from one side or the other.
    for (let i = 0; i < 200; i += 1) {
      const w = boundary + (i % 2 === 0 ? TIER_HYSTERESIS_PX - 1 : -(TIER_HYSTERESIS_PX - 1))
      const d = decideTier(tier, null, w, i * 1000)
      tier = d.tier
      assert.equal(tier, 'laptop', `switched on sample ${i} at ${w}`)
    }
  })

  it('a switch waits for the width to hold for the settle time', () => {
    const far = LAPTOP_MAX_PX + 1 + TIER_HYSTERESIS_PX + 100
    const d0 = decideTier('laptop', null, far, 1000)
    assert.deepEqual(d0, { tier: 'laptop', pending: { tier: 'ultrawide', since: 1000 }, switched: false })
    const d1 = decideTier('laptop', d0.pending, far, 1000 + TIER_SETTLE_MS - 1)
    assert.equal(d1.switched, false)
    assert.equal(d1.tier, 'laptop')
    const d2 = decideTier('laptop', d1.pending, far, 1000 + TIER_SETTLE_MS)
    assert.deepEqual(d2, { tier: 'ultrawide', pending: null, switched: true })
  })

  it('any observation back in the safe zone abandons the pending switch', () => {
    const far = LAPTOP_MAX_PX + 1 + TIER_HYSTERESIS_PX + 100
    const d0 = decideTier('laptop', null, far, 0)
    assert.ok(d0.pending)
    const d1 = decideTier('laptop', d0.pending, 1440, 100)
    assert.deepEqual(d1, { tier: 'laptop', pending: null, switched: false })
    // The clock restarts from the next leaving observation.
    const d2 = decideTier('laptop', d1.pending, far, 200)
    assert.equal(d2.pending?.since, 200)
    assert.equal(decideTier('laptop', d2.pending, far, 200 + TIER_SETTLE_MS - 1).switched, false)
    assert.equal(decideTier('laptop', d2.pending, far, 200 + TIER_SETTLE_MS).switched, true)
  })

  it('a different destination restarts the settle clock', () => {
    const farUp = LAPTOP_MAX_PX + 1 + TIER_HYSTERESIS_PX + 100
    const farDown = PHONE_MAX_PX + 1 - TIER_HYSTERESIS_PX - 100
    const d0 = decideTier('laptop', null, farUp, 0)
    const d1 = decideTier('laptop', d0.pending, farDown, 200)
    assert.equal(d1.pending?.tier, 'phone')
    assert.equal(d1.pending?.since, 200)
  })

  it('property: after a settled sequence, the tier always matches the final width once it is far enough in', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...TIERS),
        fc.array(fc.integer({ min: 0, max: 6000 }), { minLength: 1, maxLength: 30 }),
        (start: LayoutTier, ws: number[]) => {
          let tier = start
          let pending: ReturnType<typeof decideTier>['pending'] = null
          // Each sample is held for well over the settle time, so every proposed switch lands.
          ws.forEach((w, i) => {
            const d = decideTier(tier, pending, w, i * 10_000)
            tier = d.tier
            pending = d.pending
          })
          const last = ws[ws.length - 1] as number
          if (nextTier(tier, last) == null) return true
          const d = decideTier(tier, pending, last, ws.length * 10_000)
          assert.equal(d.switched, true)
          return true
        },
      ),
    )
  })
})

describe('layoutProfiles: migration from the old flat key', () => {
  const flat: SlotsLayout = {
    ...defaultLayout(),
    visible: 2,
    slots: [slot('a'), slot('b'), slot('c'), slot('d')],
    sizes: [38, 62],
    preset: 'row',
  }
  const flatRaw = JSON.stringify(flat)

  it('the old key seeds only the tier the window is in; the other tiers get defaults', () => {
    for (const [width, tier] of [
      [3440, 'ultrawide'],
      [1440, 'laptop'],
      [390, 'phone'],
    ] as const) {
      const doc = migrateProfiles(flatRaw, null, width)
      assert.deepEqual(doc.profiles[tier], cleanLayout(flat), `${tier} at ${width}`)
      for (const other of TIERS) {
        if (other === tier) continue
        assert.deepEqual(doc.profiles[other], defaultProfile(other), `${other} when booting ${tier}`)
      }
    }
  })

  it('migration is lossless: layout, slot ids, URLs and widths all come across', () => {
    const doc = migrateProfiles(flatRaw, null, 1440)
    const p = doc.profiles.laptop
    assert.equal(p.visible, 2)
    assert.deepEqual(p.slots.map((s) => s.targetName), ['a', 'b', 'c', 'd'])
    assert.deepEqual(p.slots.map((s) => s.url), ['u:a', 'u:b', 'u:c', 'u:d'])
    assert.deepEqual(p.sizes, [38, 62])
    assert.equal(p.version, 3)
  })

  it('a profiles document wins over the flat key once it exists (the flat key is stale from then on)', () => {
    // A saved doc whose tiers hold sessions the flat key has never heard of.
    const saved = defaultProfiles()
    saved.profiles.ultrawide = cleanLayout({ ...flat, visible: 4, slots: [slot('u1'), slot('u2'), slot('u3'), slot('u4')] })
    saved.profiles.laptop = cleanLayout({ ...flat, visible: 2, slots: [slot('l1'), slot('l2'), slot(''), slot('')] })
    const doc = migrateProfiles(flatRaw, serializeProfiles(saved), 1440)
    assert.deepEqual(doc, saved)
    // The flat key's sessions (a, b, c, d) did not leak into any tier.
    for (const t of TIERS) assert.ok(doc.profiles[t].slots.every((s) => !['a', 'b', 'c', 'd'].includes(s.targetName)), t)
  })

  it('a malformed profiles document falls back to the flat key, then to defaults', () => {
    const fromFlat = migrateProfiles(flatRaw, '{not json', 1440)
    assert.deepEqual(fromFlat.profiles.laptop, cleanLayout(flat))
    const fresh = migrateProfiles(null, '{not json', 1440)
    assert.deepEqual(fresh, defaultProfiles())
    assert.deepEqual(migrateProfiles(null, null, 1440), defaultProfiles())
    assert.deepEqual(migrateProfiles('garbage', null, 1440), defaultProfiles())
  })

  it('an empty flat layout (no sessions) does not override a tier default', () => {
    // An old build that saved "1" with nothing open must not turn the ultrawide default into 1x1.
    const doc = migrateProfiles(JSON.stringify(defaultLayout()), null, 3440)
    assert.equal(doc.profiles.ultrawide.visible, 4)
  })

  it('a document missing a tier is repaired: that tier gets its default, the others are kept', () => {
    const doc = cleanProfiles({ version: 1, profiles: { laptop: { ...flat, visible: 2 } } })
    assert.equal(doc.profiles.laptop.slots[0]?.targetName, 'a')
    assert.deepEqual(doc.profiles.ultrawide, defaultProfile('ultrawide'))
    assert.deepEqual(doc.profiles.phone, defaultProfile('phone'))
    assert.equal(doc.version, PROFILES_VERSION)
  })

  it('serialising and cleaning round-trips a document', () => {
    const doc = defaultProfiles()
    doc.profiles.phone = cleanLayout({ ...flat, visible: 1 })
    assert.deepEqual(cleanProfiles(JSON.parse(serializeProfiles(doc))), doc)
  })

  it('property: migration never loses a slot, a width or a visible count of the saved tier', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }).filter((n) => n !== 3),
        fc.array(fc.string({ minLength: 1, maxLength: 12 }), { minLength: 4, maxLength: 4 }),
        fc.integer({ min: 0, max: 6000 }),
        (visible: number, ids: string[], width: number) => {
          const uniq = ids.map((id, i) => `${id}-${i}`)
          const layout: SlotsLayout = {
            ...defaultLayout(),
            visible: visible as 1 | 2 | 4,
            slots: uniq.map((id) => slot(id)),
          }
          const doc = migrateProfiles(JSON.stringify(layout), null, width)
          const tier = tierForWidth(width)
          const p = doc.profiles[tier]
          assert.equal(p.visible, visible)
          assert.deepEqual(p.slots.map((s) => s.targetName), uniq)
          return true
        },
      ),
    )
  })
})

describe('layoutProfiles: writing one tier never disturbs another', () => {
  it('withProfile replaces only the named tier and returns the same object when nothing changes', () => {
    const doc = defaultProfiles()
    const ultra = applyLayoutChoice(doc.profiles.ultrawide, '2x2', () => [slot('x'), slot('y'), slot('z'), slot('w')])
    const next = withProfile(doc, 'ultrawide', ultra)
    assert.equal(next.profiles.ultrawide, ultra)
    assert.equal(next.profiles.laptop, doc.profiles.laptop)
    assert.equal(next.profiles.phone, doc.profiles.phone)
    assert.notEqual(next, doc)
    assert.equal(withProfile(next, 'ultrawide', ultra), next, 'no-op write keeps identity')
  })

  it('property: a random sequence of per-tier writes leaves every other tier byte-identical', () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.constantFrom(...TIERS),
          fc.integer({ min: 1, max: 4 }).filter((n) => n !== 3),
          { minKeys: 3, maxKeys: 3 },
        ),
        (visible: Record<LayoutTier, number>) => {
          let doc: ProfilesDoc = defaultProfiles()
          const written: Partial<Record<LayoutTier, SlotsLayout>> = {}
          for (const tier of TIERS) {
            const layout = applyLayoutChoice(doc.profiles[tier], tier === 'ultrawide' ? '4x1' : '2x1', () => [slot(`s-${tier}`)])
            doc = withProfile(doc, tier, { ...layout, visible: visible[tier] as 1 | 2 | 4 })
            written[tier] = doc.profiles[tier]
            // Every tier written so far is exactly what was put there.
            for (const [t, l] of Object.entries(written)) assert.equal(doc.profiles[t as LayoutTier], l)
          }
          return true
        },
      ),
    )
  })
})

describe('layoutProfiles: a saved session that no longer exists becomes an empty slot', () => {
  /** The boot-heal rule usePanes runs: clear a target the model no longer knows, keep everything else. */
  const heal =
    (known: ReadonlySet<string>) =>
    (layout: SlotsLayout): SlotsLayout => {
      // The reducer's `heal` takes a bare slot array, index-aligned with the layout.
      return layout.slots.map((s) => (s.targetName && !known.has(s.targetName) ? { ...s, targetName: '', url: null } : s))
    }

  it('clears only the vanished slot; siblings, visible count and widths are untouched', () => {
    const layout: SlotsLayout = {
      ...defaultLayout(),
      visible: 2,
      slots: [slot('keep-a'), slot('gone'), slot('keep-b'), slot('keep-c')],
      sizes: [41, 59],
    }
    const state = initialSlotState(layout)
    const healed = slots(state, { type: 'heal', rule: heal(new Set(['keep-a', 'keep-b', 'keep-c'])) })
    assert.equal(healed.layout.slots[0]?.targetName, 'keep-a')
    assert.equal(healed.layout.slots[1]?.targetName, '')
    assert.equal(healed.layout.slots[2]?.targetName, 'keep-b')
    assert.equal(healed.layout.slots[3]?.targetName, 'keep-c')
    assert.equal(healed.layout.visible, 2)
    assert.deepEqual(healed.layout.sizes, [41, 59])
    assert.equal(slotOfSession(healed.layout, 'gone'), -1)
    // The active slot stays valid and on screen after the clear.
    assert.ok(isVisible(healed, healed.active))
  })

  it('the clear lives in one tier only: the other tiers keep the same session', () => {
    const doc = defaultProfiles()
    doc.profiles.laptop = { ...doc.profiles.laptop, visible: 2, slots: [slot('a'), slot('gone'), slot(''), slot('')] }
    doc.profiles.ultrawide = { ...doc.profiles.ultrawide, slots: [slot('a'), slot('gone'), slot('b'), slot('c')] }
    const healedSlots = heal(new Set(['a']))(doc.profiles.laptop)
    const next = withProfile(doc, 'laptop', { ...doc.profiles.laptop, slots: healedSlots })
    assert.equal(next.profiles.laptop.slots[1]?.targetName, '')
    assert.equal(next.profiles.ultrawide.slots[1]?.targetName, 'gone')
  })

  it('property: clearing any subset of unknown targets never touches a known one', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 999 }), { minLength: 4, maxLength: 4 }),
        fc.nat(),
        (ids: number[], seed: number) => {
          const layout: SlotsLayout = { ...defaultLayout(), visible: 2, slots: ids.map((id) => slot(`t${id}`)) }
          const goneIdx = seed % 4
          const known = new Set(ids.filter((_, i) => i !== goneIdx).map((id) => `t${id}`))
          const out = heal(known)(layout)
          assert.equal(out.length, 4)
          assert.equal(out[goneIdx]?.targetName, '')
          ids.forEach((id, i) => {
            if (i !== goneIdx) assert.equal(out[i]?.targetName, `t${id}`)
          })
          return true
        },
      ),
    )
  })
})

describe('layoutProfiles: which saved URLs the session list may clear', () => {
  it('the app\'s own pane routes are the model\'s to judge; outside addresses are not', () => {
    assert.equal(isModelUrl('/session/ses_example'), true)
    assert.equal(isModelUrl('agy-acp://example%3Aagy'), true)
    assert.equal(isModelUrl('rex-terminal://example%3Aagy'), true)
    assert.equal(isModelUrl('cf-harness://example'), true)
    // Not routes the model derives: kept even when the target is not listed.
    assert.equal(isModelUrl('https://example.invalid/notes'), false)
    assert.equal(isModelUrl('/issues'), false)
    assert.equal(isModelUrl('session/relative-without-slash'), false)
    assert.equal(isModelUrl(null), false)
    assert.equal(isModelUrl(''), false)
    assert.equal(isModelUrl(undefined), false)
  })

  it('property: a route is only ever cleared for an exact model prefix, never a look-alike', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 24 }), (tail: string) => {
        assert.equal(isModelUrl(`/session/${tail}`), true)
        assert.equal(isModelUrl(`/sessions/${tail}`), false)
        assert.equal(isModelUrl(`x/session/${tail}`), false)
        return true
      }),
    )
  })
})

describe('layoutProfiles: paired strategy setups', () => {
  const handle = 'sh1_' + 'a'.repeat(32)
  const handoff = 'hk1_' + 'b'.repeat(32)
  const key = strategySetupKey('domain-alpha', 'opencode', handle)
  const railKey = strategySetupKey('domain-beta', 'opencode', 'domain-beta:opencode')

  it('keys a private setup by project, client and opaque destination, never pane position', () => {
    assert.equal(STRATEGY_SETUPS_KEY, 'amaryl.strategy.setups.v1')
    assert.equal(STRATEGY_SETUPS_VERSION, 1)
    assert.deepEqual(
      STRATEGY_PROJECTS.map((p) => p.id),
      ['domain-alpha', 'domain-beta', 'domain-gamma'],
    )
    assert.deepEqual(STRATEGY_PROJECT_IDS, ['domain-alpha', 'domain-beta', 'domain-gamma'])
    assert.equal(key, 'domain-alpha:opencode:' + handle)
    assert.equal(strategySetupKey('domain-gamma', 'agy', handoff), 'domain-gamma:agy:' + handoff)
    assert.equal(railKey, 'domain-beta:opencode:domain-beta:opencode')
    assert.equal(isStrategySetupKey(key), true)
    assert.equal(isStrategySetupKey(railKey), true)
    // Unsafe or mismatched references never become a key.
    assert.equal(strategySetupKey('domain-alpha', 'opencode', ''), '')
    assert.equal(strategySetupKey('domain-alpha', 'opencode', 'ses_abc123'), '')
    assert.equal(strategySetupKey('domain-alpha', 'opencode', 'sh1_' + 'A'.repeat(32)), '')
    assert.equal(strategySetupKey('domain-alpha', 'opencode', 'sh1_short'), '')
    assert.equal(strategySetupKey('domain-alpha', 'opencode', 'domain-beta:opencode'), '')
    assert.equal(strategySetupKey('domain-alpha', 'opencode', 'domain-alpha:agy'), '')
    assert.equal(strategySetupKey('../etc', 'opencode', handle), '')
    assert.equal(strategySetupKey('domain-alpha', 'other', handle), '')
    assert.equal(strategySetupKey('domain-alpha', 'opencode', 'domain-alpha:opencode:extra'), '')
    assert.equal(isStrategySetupKey('not a key'), false)
    assert.equal(isStrategySetupKey(''), false)
    assert.equal(isStrategySetupKey(42), false)
  })

  it('property: arbitrary references never yield a key outside the documented shapes', () => {
    const valid = /^[a-z0-9][a-z0-9-]{0,63}:(?:opencode|agy):(?:(?:sh1|hk1)_[0-9a-f]{32}|[a-z0-9][a-z0-9-]{0,63}:(?:opencode|agy))$/
    fc.assert(
      fc.property(
        fc.string({ maxLength: 80 }),
        fc.constantFrom('domain-alpha', 'domain-beta', 'domain-gamma', '', 'bad id', 'x:y'),
        fc.constantFrom('opencode', 'agy', 'other', ''),
        fc.string({ maxLength: 80 }),
        (ref, project, client, extra) => {
          const out = strategySetupKey(project, client, ref + extra)
          if (out !== '') {
            assert.match(out, valid)
            assert.equal(isStrategySetupKey(out), true)
            assert.ok(out.startsWith(project + ':' + client + ':'))
          } else {
            assert.equal(isStrategySetupKey(project + ':' + client + ':' + ref + extra), false)
          }
          return true
        },
      ),
    )
  })

  it('cleans malformed documents and fields without throwing', () => {
    assert.deepEqual(defaultStrategySetups(), { version: 1, setups: {} })
    for (const garbage of [null, undefined, 42, 'x', [], {}, { setups: 'nope' }]) {
      assert.deepEqual(cleanStrategySetups(garbage), defaultStrategySetups())
    }
    const cleaned = cleanStrategySetups({
      version: 99,
      setups: {
        [key]: {
          draft: 'x'.repeat(25000),
          scroll: { opencode: 120.456, bad: -1, other: 'nope', '../x': 5 },
          widths: { rail: 420 },
          focus: 'opencode',
          railTab: 'artifacts',
          railCollapsed: true,
          updatedAt: 1700000000000,
          unexpected: 'dropped',
        },
        [railKey]: { railTab: 'bogus', focus: 'Bad Focus', scroll: {} },
        'not-a-key': { draft: 'kept out' },
        ['domain-beta:agy:sh1_' + 'c'.repeat(32)]: { railCollapsed: 'yes' },
      },
    })
    assert.equal(cleaned.version, STRATEGY_SETUPS_VERSION)
    const record = cleaned.setups[key]
    assert.ok(record)
    assert.equal(record?.draft?.length, 20000)
    assert.deepEqual(record?.scroll, { opencode: 120.46 })
    assert.deepEqual(record?.widths, { rail: 420 })
    assert.equal(record?.focus, 'opencode')
    assert.equal(record?.railTab, 'artifacts')
    assert.equal(record?.railCollapsed, true)
    assert.equal(record?.updatedAt, 1700000000000)
    assert.equal('unexpected' in (record as object), false)
    assert.equal(cleaned.setups[railKey], undefined)
    assert.equal(cleaned.setups['not-a-key'], undefined)
    assert.equal(cleaned.setups['domain-beta:agy:sh1_' + 'c'.repeat(32)], undefined)
  })

  it('withStrategySetup merges, preserves other keys and stays immutable', () => {
    const base = defaultStrategySetups()
    const one = withStrategySetup(base, key, { draft: 'hello', focus: 'opencode' })
    assert.notEqual(one, base)
    assert.deepEqual(base.setups, {})
    assert.deepEqual(one.setups[key], { draft: 'hello', focus: 'opencode' })
    const two = withStrategySetup(one, key, { widths: { rail: 380 } })
    assert.deepEqual(two.setups[key], { draft: 'hello', focus: 'opencode', widths: { rail: 380 } })
    assert.deepEqual(one.setups[key], { draft: 'hello', focus: 'opencode' })
    const three = withStrategySetup(two, railKey, { railCollapsed: true })
    assert.deepEqual(three.setups[key], two.setups[key])
    assert.deepEqual(three.setups[railKey], { railCollapsed: true })
    // Clearing a field with undefined drops it; clearing the last field drops the record.
    const four = withStrategySetup(three, key, { focus: undefined })
    assert.deepEqual(four.setups[key], { draft: 'hello', widths: { rail: 380 } })
    const cleared = withStrategySetup(defaultStrategySetups(), key, { focus: 'opencode' })
    const emptied = withStrategySetup(cleared, key, { focus: undefined })
    assert.equal(emptied.setups[key], undefined)
    // Invalid keys and no-op patches return the same document.
    assert.equal(withStrategySetup(one, 'bad', { draft: 'x' }), one)
    assert.equal(withStrategySetup(one, key, { draft: 'hello', focus: 'opencode' }), one)
    assert.equal(withStrategySetup(one, key, {}), one)
  })

  it('removeStrategySetup removes only the named setup', () => {
    const doc = withStrategySetup(withStrategySetup(defaultStrategySetups(), key, { draft: 'a' }), railKey, {
      railCollapsed: false,
    })
    const removed = removeStrategySetup(doc, key)
    assert.equal(removed.setups[key], undefined)
    assert.deepEqual(removed.setups[railKey], { railCollapsed: false })
    assert.equal(removeStrategySetup(doc, 'bad'), doc)
    assert.equal(removeStrategySetup(doc, 'domain-beta:agy:sh1_' + 'd'.repeat(32)), doc)
  })

  it('persists and reads back the versioned document; malformed storage reads as empty', () => {
    const writes: Array<[string, string]> = []
    const storage = {
      setItem: (k: string, v: string) => {
        writes.push([k, v])
      },
    }
    const doc: StrategySetupsDoc = withStrategySetup(defaultStrategySetups(), key, {
      draft: 'private draft',
      widths: { rail: 400 },
    })
    persistStrategySetups(storage, doc)
    assert.equal(writes.length, 1)
    assert.equal(writes[0]?.[0], STRATEGY_SETUPS_KEY)
    assert.equal(writes[0]?.[1], serializeStrategySetups(doc))
    assert.deepEqual(readStrategySetups(writes[0]?.[1]), doc)
    assert.deepEqual(readStrategySetups(null), defaultStrategySetups())
    assert.deepEqual(readStrategySetups('{not json'), defaultStrategySetups())
    assert.deepEqual(readStrategySetups('{"version":1,"setups":{"bad":{"draft":"x"}}}'), defaultStrategySetups())
  })
})

