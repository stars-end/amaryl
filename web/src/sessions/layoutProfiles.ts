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

// ---- Workspace-scoped profiles ---------------------------------------------------
// One Amaryl, multiple independently addressable workspaces. Each workspace keeps
// its own three viewport profiles, persisted under a workspace-scoped key so two
// browser windows (execution + strategy) never overwrite each other's layout.
//
//   amaryl.cockpit.workspaces.v1 = { version: 1, workspaces: { <id>: ProfilesDoc } }
//
// Existing single-workspace layouts under PROFILES_KEY (v1) seed the execution
// workspace once, then remain untouched as the rollback path.

export const WORKSPACE_PROFILES_KEY = 'amaryl.cockpit.workspaces.v1'
export const WORKSPACE_PROFILES_VERSION = 1
export const DEFAULT_WORKSPACE_ID = 'execution'
export const WORKSPACE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export interface WorkspaceProfilesDoc {
  version: typeof WORKSPACE_PROFILES_VERSION
  workspaces: Record<string, ProfilesDoc>
}

export function normalizeWorkspaceKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const id = raw.trim().toLowerCase()
  return id && WORKSPACE_ID_RE.test(id) ? id : null
}

export function defaultWorkspaceProfiles(): WorkspaceProfilesDoc {
  return { version: WORKSPACE_PROFILES_VERSION, workspaces: {} }
}

/** Normalise a workspace document. Malformed entries are dropped, never thrown. */
export function cleanWorkspaceProfiles(raw: unknown): WorkspaceProfilesDoc {
  const out = defaultWorkspaceProfiles()
  if (!isObject(raw)) return out
  const workspaces = isObject(raw.workspaces) ? raw.workspaces : {}
  for (const [key, value] of Object.entries(workspaces)) {
    const id = normalizeWorkspaceKey(key)
    if (!id) continue
    out.workspaces[id] = cleanProfiles(value)
  }
  return out
}

/** The profiles for one workspace; missing workspaces boot on their defaults. */
export function workspaceProfilesFor(doc: WorkspaceProfilesDoc, workspace: string): ProfilesDoc {
  const id = normalizeWorkspaceKey(workspace) || DEFAULT_WORKSPACE_ID
  return doc.workspaces[id] ?? defaultProfiles()
}

/**
 * Boot one workspace, migrating the legacy single-workspace profiles into the
 * execution workspace when the workspace document has no entry for it yet.
 */
export function migrateWorkspaceProfiles(
  workspace: string,
  legacyProfilesRaw: string | null | undefined,
  workspaceProfilesRaw: string | null | undefined,
  width: number,
  flatRaw?: string | null,
  legacy?: { layout: SlotsLayout },
): { doc: WorkspaceProfilesDoc; workspace: string; profiles: ProfilesDoc } {
  const id = normalizeWorkspaceKey(workspace) || DEFAULT_WORKSPACE_ID
  const parsed = parse(workspaceProfilesRaw)
  const doc = parsed != null ? cleanWorkspaceProfiles(parsed) : defaultWorkspaceProfiles()
  if (!doc.workspaces[id]) {
    doc.workspaces[id] =
      id === DEFAULT_WORKSPACE_ID
        ? migrateProfiles(flatRaw, legacyProfilesRaw, width, legacy)
        : defaultProfiles()
  }
  return { doc, workspace: id, profiles: doc.workspaces[id] as ProfilesDoc }
}

export function serializeWorkspaceProfiles(doc: WorkspaceProfilesDoc): string {
  return JSON.stringify(doc)
}

/**
 * Persist one workspace's profiles while preserving the other workspace entries.
 * Returns the merged document. Storage failures propagate to the caller's guard.
 */
export function persistWorkspaceProfiles(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  workspace: string,
  profiles: ProfilesDoc,
): WorkspaceProfilesDoc {
  const merged = mergeWorkspaceProfiles(storage.getItem(WORKSPACE_PROFILES_KEY), workspace, profiles)
  storage.setItem(WORKSPACE_PROFILES_KEY, serializeWorkspaceProfiles(merged))
  return merged
}

/**
 * Merge one workspace's profiles into the raw stored workspace document,
 * preserving every other workspace entry another window may have written.
 */
export function mergeWorkspaceProfiles(
  raw: string | null | undefined,
  workspace: string,
  profiles: ProfilesDoc,
): WorkspaceProfilesDoc {
  const id = normalizeWorkspaceKey(workspace) || DEFAULT_WORKSPACE_ID
  const parsed = parse(raw)
  const doc = parsed != null ? cleanWorkspaceProfiles(parsed) : defaultWorkspaceProfiles()
  doc.workspaces[id] = cleanProfiles(profiles)
  return doc
}

/** Replace one workspace's tier layout in a document. Pure. */
export function withWorkspaceProfile(
  doc: WorkspaceProfilesDoc,
  workspace: string,
  tier: LayoutTier,
  layout: SlotsLayout,
): WorkspaceProfilesDoc {
  const id = normalizeWorkspaceKey(workspace) || DEFAULT_WORKSPACE_ID
  const current = doc.workspaces[id] ?? defaultProfiles()
  const next = withProfile(current, tier, layout)
  if (next === current && doc.workspaces[id] === current) return doc
  return {
    ...doc,
    version: WORKSPACE_PROFILES_VERSION,
    workspaces: { ...doc.workspaces, [id]: next },
  }
}
// ---- Paired strategy setups ------------------------------------------------------
// Strategy keeps device-local setup state (rail width/collapse, focus, drafts) keyed
// by project + client + opaque destination reference, never by pane position:
//
//   amaryl.strategy.setups.v1 = { version: 1, setups: { [key]: StrategySetupRecord } }
//
// The destination reference is an opaque handle (`sh1_…`/`hk1_…`/`agh1_…`) or the private
// `project:client` token when no conversation is linked yet. Malformed keys and
// values are dropped, never thrown.

export const STRATEGY_SETUPS_KEY = 'amaryl.strategy.setups.v1'
export const STRATEGY_SETUPS_VERSION = 1
export const STRATEGY_PROJECTS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'domain-alpha', label: 'Alpha' },
  { id: 'domain-beta', label: 'Beta' },
  { id: 'domain-gamma', label: 'Gamma' },
]
export const STRATEGY_PROJECT_IDS: ReadonlyArray<string> = STRATEGY_PROJECTS.map((p) => p.id)
export const STRATEGY_CLIENTS = ['opencode', 'agy'] as const
export type StrategyClient = (typeof STRATEGY_CLIENTS)[number]
export const STRATEGY_RAIL_TABS = ['discussions', 'artifacts', 'decisions'] as const
export type StrategyRailTab = (typeof STRATEGY_RAIL_TABS)[number]

export interface StrategySetupRecord {
  draft?: string
  scroll?: Record<string, number>
  widths?: Record<string, number>
  focus?: string
  railTab?: StrategyRailTab
  railCollapsed?: boolean
  updatedAt?: number
}

export interface StrategySetupsDoc {
  version: typeof STRATEGY_SETUPS_VERSION
  setups: Record<string, StrategySetupRecord>
}

const STRATEGY_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const STRATEGY_CLIENT_RE = /^(opencode|agy)$/
const STRATEGY_DEST_HANDLE_RE = /^(?:sh1|hk1|agh1)_[0-9a-f]{32}$/
const STRATEGY_DEST_TOKEN_RE = /^[a-z0-9][a-z0-9-]{0,63}:(?:opencode|agy)$/
const STRATEGY_SETUP_KEY_RE =
  /^[a-z0-9][a-z0-9-]{0,63}:(?:opencode|agy):(?:(?:sh1|hk1|agh1)_[0-9a-f]{32}|[a-z0-9][a-z0-9-]{0,63}:(?:opencode|agy))$/
const STRATEGY_FIELD_TOKEN_RE = /^[a-z][a-z0-9-]{0,31}$/
const STRATEGY_MAX_DRAFT_CHARS = 20000
const STRATEGY_MAX_MAP_KEYS = 24

export function defaultStrategySetups(): StrategySetupsDoc {
  return { version: STRATEGY_SETUPS_VERSION, setups: {} }
}

/**
 * Key one private setup by project, client and opaque destination reference.
 * Returns '' for anything that is not a known project, client and safe reference.
 */
export function strategySetupKey(project: string, client: string, destinationRef: string): string {
  const pid = typeof project === 'string' ? project.trim() : ''
  const cid = typeof client === 'string' ? client.trim() : ''
  const ref = typeof destinationRef === 'string' ? destinationRef.trim() : ''
  if (!STRATEGY_ID_RE.test(pid) || !STRATEGY_CLIENT_RE.test(cid)) return ''
  if (STRATEGY_DEST_HANDLE_RE.test(ref)) return `${pid}:${cid}:${ref}`
  if (ref === `${pid}:${cid}` && STRATEGY_DEST_TOKEN_RE.test(ref)) return `${pid}:${cid}:${ref}`
  return ''
}

export function isStrategySetupKey(raw: unknown): raw is string {
  return typeof raw === 'string' && STRATEGY_SETUP_KEY_RE.test(raw)
}

function cleanStrategyNumberMap(raw: unknown): Record<string, number> | undefined {
  if (!isObject(raw)) return undefined
  const out: Record<string, number> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (count >= STRATEGY_MAX_MAP_KEYS) break
    if (!STRATEGY_FIELD_TOKEN_RE.test(key)) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
    out[key] = Math.round(value * 100) / 100
    count += 1
  }
  return Object.keys(out).length ? out : undefined
}

/** Normalise a strategy setups document. Malformed entries are dropped, never thrown. */
export function cleanStrategySetups(raw: unknown): StrategySetupsDoc {
  const out = defaultStrategySetups()
  if (!isObject(raw)) return out
  const setups = isObject(raw.setups) ? raw.setups : {}
  for (const [key, value] of Object.entries(setups)) {
    if (!isStrategySetupKey(key) || !isObject(value)) continue
    const record: StrategySetupRecord = {}
    if (typeof value.draft === 'string' && value.draft) {
      record.draft = value.draft.slice(0, STRATEGY_MAX_DRAFT_CHARS)
    }
    const scroll = cleanStrategyNumberMap(value.scroll)
    if (scroll) record.scroll = scroll
    const widths = cleanStrategyNumberMap(value.widths)
    if (widths) record.widths = widths
    if (typeof value.focus === 'string' && STRATEGY_FIELD_TOKEN_RE.test(value.focus)) record.focus = value.focus
    if (
      typeof value.railTab === 'string' &&
      (STRATEGY_RAIL_TABS as ReadonlyArray<string>).includes(value.railTab)
    ) {
      record.railTab = value.railTab as StrategyRailTab
    }
    if (typeof value.railCollapsed === 'boolean') record.railCollapsed = value.railCollapsed
    if (typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) && value.updatedAt >= 0) {
      record.updatedAt = value.updatedAt
    }
    if (Object.keys(record).length === 0) continue
    out.setups[key] = record
  }
  return out
}

export function readStrategySetups(raw: string | null | undefined): StrategySetupsDoc {
  const parsed = parse(raw)
  return parsed != null ? cleanStrategySetups(parsed) : defaultStrategySetups()
}

export function serializeStrategySetups(doc: StrategySetupsDoc): string {
  return JSON.stringify(doc)
}

/** Merge one setup patch into the document, keeping every other setup untouched. Pure. */
export function withStrategySetup(
  doc: StrategySetupsDoc,
  key: string,
  patch: Partial<StrategySetupRecord>,
): StrategySetupsDoc {
  if (!isStrategySetupKey(key)) return doc
  const current = doc.setups[key] ?? {}
  const merged: StrategySetupRecord = { ...current, ...patch }
  for (const field of Object.keys(patch) as Array<keyof StrategySetupRecord>) {
    if (patch[field] === undefined) delete merged[field]
  }
  const next = cleanStrategySetups({ version: STRATEGY_SETUPS_VERSION, setups: { ...doc.setups, [key]: merged } })
  if (JSON.stringify(doc.setups[key] ?? null) === JSON.stringify(next.setups[key] ?? null)) return doc
  return next
}

export function removeStrategySetup(doc: StrategySetupsDoc, key: string): StrategySetupsDoc {
  if (!isStrategySetupKey(key) || !(key in doc.setups)) return doc
  const setups = { ...doc.setups }
  delete setups[key]
  return { version: STRATEGY_SETUPS_VERSION, setups }
}

export function persistStrategySetups(
  storage: Pick<Storage, 'setItem'>,
  doc: StrategySetupsDoc,
): StrategySetupsDoc {
  storage.setItem(STRATEGY_SETUPS_KEY, serializeStrategySetups(doc))
  return doc
}

