/**
 * Layout profiles: one saved pane layout per viewport tier (device-local).
 *
 * A browser moved between a 34-inch monitor and a laptop screen restores each
 * screen's own layout. Three tiers:
 *
 *   ultrawide  >= 2200px   default 4x1
 *   laptop     1024-2199   default 2x1
 *   phone      < 1024      default 1
 *
 * Storage is one versioned localStorage key:
 *
 *   amaryl.cockpit.profiles.v1 = { version: 1, profiles: { ultrawide, laptop, phone } }
 *
 * each profile being the slots document (`layout`, slot session ids, column
 * widths). The previous single flat key (`amaryl.cockpit.slots.v3`) seeds only
 * the tier the window is in when it is first read; the other tiers get their
 * defaults. The flat key is then left untouched, so an older build still finds
 * its layout: that is the rollback path.
 *
 * A tier switch needs the width to cross a threshold by at least
 * TIER_HYSTERESIS_PX *and* hold there for TIER_SETTLE_MS, so a drag-resize
 * across a boundary does not flap between layouts. Nothing here touches React,
 * storage or the clock: all of it is pure and injected.
 */
import { cleanLayout, defaultLayout, type SlotsLayout } from './paneSlots.ts'

export const PROFILES_KEY = 'amaryl.cockpit.profiles.v1'
export const PROFILES_VERSION = 1

export type LayoutTier = 'ultrawide' | 'laptop' | 'phone'
export const TIERS: readonly LayoutTier[] = ['ultrawide', 'laptop', 'phone']

/** Upper edge (inclusive) of the phone and laptop tiers, in CSS px of window width. */
export const PHONE_MAX_PX = 1023
export const LAPTOP_MAX_PX = 2199

/** A tier switch needs the width this far past a threshold... */
export const TIER_HYSTERESIS_PX = 40
/** ...and to hold there this long before it counts. */
export const TIER_SETTLE_MS = 250

export interface ProfilesDoc {
  version: typeof PROFILES_VERSION
  /** Keyed by tier; every tier is always present. */
  profiles: Record<LayoutTier, SlotsLayout>
}

/** The width thresholds, ascending: phone | laptop | ultrawide. */
const THRESHOLDS: readonly number[] = [PHONE_MAX_PX + 1, LAPTOP_MAX_PX + 1]
const TIER_INDEX: Record<LayoutTier, number> = { phone: 0, laptop: 1, ultrawide: 2 }

/** The tier a window of `width` CSS px belongs to, with no hysteresis. */
/** Upper edge (inclusive) of the phone shell: below it App swaps the sidebar for the tab bar. */
export const PHONE_SHELL_MAX_PX = 767

/** The tier a window of `width` CSS px belongs to, with no hysteresis. */
export function tierForWidth(width: number): LayoutTier {
  if (!Number.isFinite(width)) return 'laptop'
  if (width >= THRESHOLDS[1]) return 'ultrawide'
  if (width >= THRESHOLDS[0]) return 'laptop'
  return 'phone'
}

/** Default layout for a tier: 4x1 on ultrawide, 2x1 on laptop, 1 on phone. Slots start empty. */
export function defaultProfile(tier: LayoutTier): SlotsLayout {
  const visible: SlotsLayout['visible'] = tier === 'ultrawide' ? 4 : tier === 'laptop' ? 2 : 1
  return { ...defaultLayout(), visible }
}

/** Default document: every tier on its default layout. */
export function defaultProfiles(): ProfilesDoc {
  return {
    version: PROFILES_VERSION,
    profiles: {
      ultrawide: defaultProfile('ultrawide'),
      laptop: defaultProfile('laptop'),
      phone: defaultProfile('phone'),
    },
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

const parse = (raw: string | null | undefined): unknown => {
  if (raw == null) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

/** Normalise a whole document. Missing or malformed tiers fall back to their defaults; never throws. */
export function cleanProfiles(raw: unknown): ProfilesDoc {
  const out = defaultProfiles()
  if (!isObject(raw)) return out
  const profiles = isObject(raw.profiles) ? raw.profiles : {}
  for (const tier of TIERS) {
    const p = profiles[tier]
    // A missing or garbage tier is simply "never saved": it keeps its default.
    if (!isObject(p)) continue
    const layout = cleanLayout(p)
    // cleanLayout collapses an empty four-wide layout to two (a rule from the single-layout
    // days, when `visible` counted filled slots). Under profiles a tier's default is
    // authoritative: an untouched ultrawide tier stays 4x1 across a save and load instead
    // of quietly degrading to 2x1.
    const empty = layout.slots.every((s) => !s.targetName)
    const wasVisible = typeof p.visible === 'number' ? (p.visible as SlotsLayout['visible']) : undefined
    if (empty && wasVisible != null && [1, 2, 4].includes(wasVisible)) out.profiles[tier] = { ...layout, visible: wasVisible }
    else out.profiles[tier] = layout
  }
  return out
}

/**
 * Read the previously saved single layout, normalised, or null when there is none.
 *
 * Tries the flat v3 key first. When that is absent, the older v2/v4 keys are
 * folded in exactly as they used to be, so a device that skipped versions is
 * not reset. Nothing is ever written or removed here.
 */
export function readFlatLayout(
  flatRaw: string | null | undefined,
  legacy?: { layout: SlotsLayout },
): SlotsLayout | null {
  const parsed = parse(flatRaw)
  if (isObject(parsed)) return cleanLayout(parsed)
  return legacy ? legacy.layout : null
}

/**
 * The document to boot on, given what storage holds and the window it opens in.
 *
 *   - a profiles document is present: it is used (after cleaning);
 *   - otherwise the flat key, when usable, seeds *only* the current tier and
 *     every other tier starts on its default;
 *   - nothing usable: every tier on its default.
 *
 * The flat key itself is never written or removed here: the caller leaves it
 * in place so an older build can still restore the user's layout.
 */
export function migrateProfiles(
  flatRaw: string | null | undefined,
  profilesRaw: string | null | undefined,
  width: number,
  legacy?: { layout: SlotsLayout },
): ProfilesDoc {
  const saved = parse(profilesRaw)
  if (saved != null) return cleanProfiles(saved)
  const doc = defaultProfiles()
  const flat = readFlatLayout(flatRaw, legacy)
  if (flat && flat.slots.some((s) => s.targetName)) doc.profiles[tierForWidth(width)] = flat
  return doc
}

/** Serialise a document for storage. */
export function serializeProfiles(doc: ProfilesDoc): string {
  return JSON.stringify(doc)
}

/** Replace one tier's layout in a document. Pure; returns the same object when nothing changes. */
export function withProfile(doc: ProfilesDoc, tier: LayoutTier, layout: SlotsLayout): ProfilesDoc {
  if (doc.profiles[tier] === layout) return doc
  return { ...doc, version: PROFILES_VERSION, profiles: { ...doc.profiles, [tier]: layout } }
}

/** Restore one viewport tier to its default layout, leaving every other tier untouched. Pure. */
export function resetProfile(doc: ProfilesDoc, tier: LayoutTier): ProfilesDoc {
  return withProfile(doc, tier, defaultProfile(tier))
}

// ---- Tier switching with hysteresis + settle ------------------------------------
// One rule, stated once. A tier is left only when the width is clearly on the
// far side of *every* threshold between the current tier and the one it is
// heading for; "clearly" means TIER_HYSTERESIS_PX past it. The 40px band on
// either side of a threshold is therefore sticky: inside it the current tier
// holds, whichever direction the window arrived from.

/** The tier to switch to for `width`, or null when `current` should hold. Pure. */
export function nextTier(current: LayoutTier, width: number): LayoutTier | null {
  const from = TIER_INDEX[current]
  const want = tierForWidth(width)
  const to = TIER_INDEX[want]
  if (want === current) return null
  // Going up, every threshold in between must be cleared by the margin; going down, undercut by it.
  const up = to > from
  for (let i = Math.min(from, to); i < Math.max(from, to); i += 1) {
    const t = THRESHOLDS[i] as number
    if (up ? width < t + TIER_HYSTERESIS_PX : width > t - TIER_HYSTERESIS_PX) return null
  }
  return want
}

/** A switch in flight: the tier being aimed for, and when this run of leaving-observations began. */
export interface PendingTier {
  tier: LayoutTier
  since: number
}

/**
 * Decide a tier change for one resize observation. A switch is only committed
 * once the window has aimed at the same other tier for TIER_SETTLE_MS; any
 * observation back inside the current tier's safe zone abandons it. `now` is
 * injected so tests never wait. The caller keeps `pending` for the next call.
 */
export function decideTier(
  current: LayoutTier,
  pending: PendingTier | null,
  width: number,
  now: number,
): { tier: LayoutTier; pending: PendingTier | null; switched: boolean } {
  const want = nextTier(current, width)
  if (want == null) return { tier: current, pending: null, switched: false }
  // A different destination restarts the settle clock.
  const next = pending && pending.tier === want ? pending : { tier: want, since: now }
  if (now - next.since < TIER_SETTLE_MS) return { tier: current, pending: next, switched: false }
  return { tier: want, pending: null, switched: true }
}
