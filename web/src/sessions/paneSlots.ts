/**
 * Session pane slots (storage v3).
 *
 * The session canvas is an ordered list of slots. Each slot holds exactly one
 * thing: either a native agy pane (Rex terminal, ACP or Cloudflare harness
 * route) or an OpenCode lead (a web lead conversation or a `worker:` pane).
 * `left` is slot 0 and `right` is slot 1; slots 2 and 3 exist only when a
 * four-across or 2x2 preset is active (ultrawide). `visible` is 1, 2 or 4.
 *
 * Migrations handled here:
 *   v2  `amaryl.cockpit.panes.v2` + `amaryl.cockpit.layout.v2` ({ left, right }, { paneCount })
 *   v4  `react-resizable-panels:amaryl-cockpit-v4` (react-resizable-panels autoSaveId state)
 * Both collapse into the single v3 key `amaryl.cockpit.slots.v3`.
 */
import { DISTINCT_COLUMN_THEMES, SCHEMES, type SchemeName } from '../lib/schemes.ts'

export const SLOTS_KEY = 'amaryl.cockpit.slots.v3'
export const SLOTS_VERSION = 3
export const LEGACY_PANES_KEY = 'amaryl.cockpit.panes.v2'
export const LEGACY_LAYOUT_KEY = 'amaryl.cockpit.layout.v2'
export const LEGACY_PANELS_AUTOSAVE_KEY = 'react-resizable-panels:amaryl-cockpit-v4'

/** Maximum number of slots the current build will ever render or persist. */
export const MAX_SLOTS = 4

export type SlotKind = 'agy' | 'opencode'

/** One pane on screen: which kind of surface it is, and which target it points at. */
export interface PaneSlot {
  /** Discriminator so consumers never sniff URLs to learn what a slot is. */
  kind: SlotKind
  /** Target name: a lead name, a `worker:<id>` key, or `''` for an empty slot. */
  targetName: string
  url: string | null
  label?: string
  /** Per-column scheme override; omitted means inherit the global scheme. */
  theme?: SchemeName
}

export type PanePreset = 'row' | 'grid'
/** Column-theme state: default-applied preset, explicitly chosen preset, uniform match-global, or user-picked columns. */
export type ColumnThemeChoice = 'default' | 'distinct' | 'uniform' | 'custom'

export interface SlotsLayout {
  version: typeof SLOTS_VERSION
  /** Ordered; index 0 renders leftmost. Empty slots are kept so positions stay stable. */
  slots: PaneSlot[]
  /** How many slots are on screen: 1, 2, or 4. */
  visible: 1 | 2 | 4
  /** Set once column themes were chosen (or defaulted); omitted on untouched layouts. */
  themeChoice?: ColumnThemeChoice
  /** Indices with explicit pane-menu column choices; default-assigned presets are not listed. */
  themeOverrides?: number[]
  /** Percent width of each visible slot, in order; omitted when untouched. */
  sizes?: number[]
  /**
   * Opaque react-resizable-panels autoSave document, keyed by its own panel
   * key, so the PanelGroup can read/write its layout through v3 instead of a
   * parallel localStorage key. Not interpreted by Amaryl.
   */
  panels?: Record<string, unknown>
  /** Four-slot arrangement: a single row (default) or a 2x2 grid. Omitted when row. */
  preset?: PanePreset
}

export type PaneSide = 'left' | 'right'
export const SIDES: readonly PaneSide[] = ['left', 'right']
export const sideOf = (index: number): PaneSide => (index === 0 ? 'left' : 'right')
export const indexOf = (side: PaneSide): number => (side === 'left' ? 0 : 1)

const AGY_PROTOCOLS = ['rex-terminal://', 'agy-acp://', 'cf-harness://']

/**
 * Classify a slot by route. Every agy surface (Rex terminal, ACP, Cloudflare
 * harness) renders through a dedicated protocol URL, so the URL is the exact
 * discriminator; anything else (OpenCode web session, `worker:` pane) is an
 * OpenCode slot. Kept as a 2-arg function so call sites never need the model.
 */
export function slotKind(_targetName: string, url: string | null): SlotKind {
  if (url && AGY_PROTOCOLS.some((p) => url.startsWith(p))) return 'agy'
  return 'opencode'
}

/**
 * True when `url` is one of the app's own pane routes: an OpenCode session path
 * or a native agy protocol. These are the addresses the session model derives
 * itself, so the model's list is their authority: when a saved target with such
 * a URL drops out of the list, the session is gone. Any other address (one the
 * user typed, or an outside link) is not the list's to judge and is kept.
 */
export function isModelUrl(url: string | null | undefined): boolean {
  if (!url) return false
  return url.startsWith('/session/') || AGY_PROTOCOLS.some((p) => url.startsWith(p))
}

/** A valid per-column scheme override, or undefined for "match global". */
export function cleanSlotTheme(raw: unknown): SchemeName | undefined {
  if (typeof raw !== 'string') return undefined
  const v = raw.trim().toLowerCase()
  return (SCHEMES as readonly string[]).includes(v) ? (v as SchemeName) : undefined
}

/** An empty slot has no surface; its kind is the neutral default until something is placed in it. */
export const emptySlot = (_index: number, theme?: SchemeName): PaneSlot => ({
  kind: 'opencode',
  targetName: '',
  url: null,
  ...(theme ? { theme } : {}),
})

export function defaultLayout(): SlotsLayout {
  return { version: SLOTS_VERSION, slots: [emptySlot(0), emptySlot(1), emptySlot(2), emptySlot(3)], visible: 1 }
}

const cleanTarget = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Normalise any saved slot object. Never throws; returns an empty slot for garbage. */
export function cleanSlot(raw: unknown, index: number): PaneSlot {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const targetName = cleanTarget(v.targetName)
  const theme = cleanSlotTheme(v.theme)
  // No target means no surface: an empty slot, whatever else was saved alongside it.
  // Its column theme is kept: the theme belongs to the column, not the session in it.
  if (!targetName) return emptySlot(index, theme)
  const url = typeof v.url === 'string' && v.url ? v.url : null
  const label = typeof v.label === 'string' && v.label ? v.label : undefined
  // Re-derive the kind from the route so it can never disagree with what renders.
  return {
    kind: slotKind(targetName, url),
    targetName,
    url,
    ...(label ? { label } : {}),
    ...(theme ? { theme } : {}),
  }
}

const clampVisible = (v: unknown, fallback: 1 | 2 | 4): 1 | 2 | 4 => (v === 4 ? 4 : v === 2 ? 2 : v === 1 ? 1 : fallback)

function cleanSizes(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const sizes = raw.slice(0, MAX_SLOTS).map((n) => (typeof n === 'number' && Number.isFinite(n) ? n : NaN))
  if (sizes.some((n) => Number.isNaN(n)) || sizes.some((n) => n < 0 || n > 100)) return undefined
  return sizes
}

/** Normalise a v3 document. Partial documents keep whatever valid fields they have. */
export function cleanLayout(raw: unknown): SlotsLayout {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const rawSlots = Array.isArray(v.slots) ? v.slots : []
  const slots: PaneSlot[] = []
  for (let i = 0; i < MAX_SLOTS; i += 1) {
    slots.push(i < rawSlots.length ? cleanSlot(rawSlots[i], i) : emptySlot(i))
  }
  const visible = clampVisible(v.visible, slots[1].targetName ? 2 : 1)
  const sizes = cleanSizes(v.sizes)
  const panels = v.panels && typeof v.panels === 'object' && !Array.isArray(v.panels) ? (v.panels as Record<string, unknown>) : undefined
  // A four-slot document without a preset is the default row; grid is only persisted when chosen.
  const preset: PanePreset | undefined = v.preset === 'grid' ? 'grid' : undefined
  const themeChoice: ColumnThemeChoice | undefined =
    v.themeChoice === 'default' || v.themeChoice === 'distinct' || v.themeChoice === 'uniform' || v.themeChoice === 'custom'
      ? v.themeChoice
      : undefined
  const themeOverrides = Array.isArray(v.themeOverrides)
    ? [...new Set(v.themeOverrides.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < MAX_SLOTS))].sort(
        (a, b) => a - b,
      )
    : []
  // Three slots on screen is not a layout we render: fall back to the nearest lower count.
  const fixedVisible = visible === 4 && slots.slice(2).every((s) => !s.targetName) ? 2 : visible
  return {
    version: SLOTS_VERSION,
    slots,
    visible: fixedVisible,
    ...(themeChoice ? { themeChoice } : {}),
    ...(themeOverrides.length ? { themeOverrides } : {}),
    ...(sizes ? { sizes } : {}),
    ...(panels ? { panels } : {}),
    ...(preset && fixedVisible === 4 ? { preset } : {}),
  }
}

/** Build a layout from the old v2 pair. `paneCount` is kept verbatim, as the old UI did (an empty right shows the empty canvas). */
export function fromLegacy(panes: unknown, paneCount: unknown): SlotsLayout {
  const v = (panes && typeof panes === 'object' ? panes : {}) as Record<string, unknown>
  const left = cleanSlot(v.left, 0)
  const right = cleanSlot(v.right, 1)
  return { ...defaultLayout(), slots: [left, right, emptySlot(2), emptySlot(3)], visible: paneCount === 2 ? 2 : 1 }
}

/** Extract a usable two-panel percentage layout from react-resizable-panels autoSave state. */
export function sizesFromPanelAutosave(raw: unknown): number[] | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  for (const entry of Object.values(raw as Record<string, unknown>)) {
    const layout = (entry as { layout?: unknown } | null)?.layout
    if (Array.isArray(layout) && layout.length === 2) {
      const sizes = cleanSizes(layout)
      if (sizes) return sizes
    }
  }
  return undefined
}

/**
 * Migrate whatever is in storage to v3. Pure: `getItem` is injected so it can run in tests.
 *   - v3 present and well-formed: returned as-is (after cleaning).
 *   - v3 missing: v2 panes + layout, plus widths from the cockpit-v4 panel autosave, are folded in.
 *   - Everything missing or malformed: the default layout.
 * Keys that were consumed are returned in `legacyKeys` so the caller can delete them.
 */
export function migrateLayout(getItem: (key: string) => string | null): { layout: SlotsLayout; legacyKeys: string[] } {
  const parse = (key: string): unknown => {
    try {
      const raw = getItem(key)
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  }
  const legacyKeys: string[] = []
  const v3raw = parse(SLOTS_KEY)
  if (v3raw && typeof v3raw === 'object') {
    return { layout: cleanLayout(v3raw), legacyKeys }
  }
  // Not a usable v3 document: fall through to the legacy keys if any exist.
  if (getItem(SLOTS_KEY) != null) legacyKeys.push(SLOTS_KEY)
  const panesRaw = parse(LEGACY_PANES_KEY)
  const layoutRaw = parse(LEGACY_LAYOUT_KEY)
  const panelsRaw = parse(LEGACY_PANELS_AUTOSAVE_KEY)
  const touched = [LEGACY_PANES_KEY, LEGACY_LAYOUT_KEY, LEGACY_PANELS_AUTOSAVE_KEY].filter((k) => getItem(k) != null)
  if (touched.length === 0) return { layout: defaultLayout(), legacyKeys }
  legacyKeys.push(...touched)
  const layout = fromLegacy(panesRaw, (layoutRaw as { paneCount?: unknown } | null)?.paneCount)
  const sizes = sizesFromPanelAutosave(panelsRaw)
  const panels = usablePanelDoc(panelsRaw)
  return {
    layout: { ...layout, ...(sizes ? { sizes } : {}), ...(panels ? { panels } : {}) },
    legacyKeys,
  }
}

/** The library's autoSave document is reusable only if it is a plain object. */
export function usablePanelDoc(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
}

/** Storage adapter for react-resizable-panels backed by the v3 document's `panels` field. */
export function panelStorageFor(
  get: () => Record<string, unknown> | undefined,
  set: (doc: Record<string, unknown>) => void,
): { getItem(name: string): string | null; setItem(name: string, value: string): void } {
  return {
    getItem: () => {
      const doc = get()
      return doc ? JSON.stringify(doc) : null
    },
    setItem: (_name, value) => {
      try {
        set(usablePanelDoc(JSON.parse(value)) ?? {})
      } catch {
        /* ignore malformed writes from the library */
      }
    },
  }
}

export function saveLayout(setItem: (key: string, value: string) => void, layout: SlotsLayout): void {
  setItem(SLOTS_KEY, JSON.stringify(layout))
}

/** The slot a side alias points at. Always defined for left/right. */
export function slotAt(layout: SlotsLayout, side: PaneSide): PaneSlot {
  return layout.slots[indexOf(side)] ?? emptySlot(indexOf(side))
}

/** Replace one slot by side alias, keeping the list ordered and padded to MAX_SLOTS. */
export function withSlot(layout: SlotsLayout, side: PaneSide, slot: PaneSlot): SlotsLayout {
  const i = indexOf(side)
  const slots = layout.slots.slice()
  while (slots.length < MAX_SLOTS) slots.push(emptySlot(slots.length))
  slots[i] = slot
  return { ...layout, slots: slots.slice(0, MAX_SLOTS) }
}

/** True when a side is on screen given the visible count and a maximized override. */
export function slotVisible(layout: SlotsLayout, side: PaneSide, maximized: PaneSide | null = null): boolean {
  if (maximized) return maximized === side
  return side === 'left' || layout.visible === 2
}

export function slotKey(kind: SlotKind, targetName: string): string {
  return `${kind}:${targetName}`
}

// ---- Behaviour reducers (pure; the hook calls these) -------------------------
// These encode the split / close-right / maximize / phone rules so they can be
// unit-tested without React. Each returns the same object when nothing changes.

/** ⌘\ when split: collapse to slot 0 and make it active. Keeps slot 1's content, as before. */
export function closeRightSlot(layout: SlotsLayout): SlotsLayout {
  if (layout.visible === 1) return layout
  return { ...layout, visible: 1 }
}

/** Maximize toggling: `null` restores the split. */
export function toggleMaximizedSlot(current: number | null, index: number): number | null {
  return current === index ? null : index
}

/**
 * Phone path: the phone has no slot layouts. Only one session is ever on screen, so the
 * layout is always a single slot. The session that was active comes along to slot 0 (the
 * phone shows the first slot); every other slot is kept as it was, untouched, so the
 * laptop and ultrawide profiles lose nothing. Returns the same object when nothing changes.
 */
export function phoneLayout(layout: SlotsLayout, active = 0): SlotsLayout {
  if (layout.visible === 1) return layout
  const at = layout.slots.findIndex((s, i) => i < layout.visible && s.targetName)
  const from = layout.slots[active]?.targetName ? active : at >= 0 ? at : -1
  const slots = from > 0 ? [layout.slots[from], ...layout.slots.slice(1)] : layout.slots
  return { ...layout, visible: 1, slots }
}

/** Whether slot `index` is shown, given a maximize override. */
export function slotIndexVisible(layout: SlotsLayout, index: number, maximized: number | null = null): boolean {
  if (maximized != null) return maximized === index
  // `visible` is a count: slots at or beyond it are hidden but retained.
  return index >= 0 && index < layout.visible
}

// ---- Four-slot presets (ultrawide) -------------------------------------------
// These only ever touch slots 2 and 3 plus `visible`/`preset`, so the two-pane
// pair and its saved widths are untouched when the user collapses back.

/** Fill slots 2..3 from `fill` (targets not already on screen), preserving anything already placed. */
export function withFourSlots(layout: SlotsLayout, fill: PaneSlot[]): SlotsLayout {
  const slots = layout.slots.slice()
  while (slots.length < MAX_SLOTS) slots.push(emptySlot(slots.length))
  const taken = new Set(slots.map((s) => s.targetName).filter(Boolean))
  for (const slot of fill) {
    if (taken.has(slot.targetName)) continue
    const i = slots.findIndex((s) => !s.targetName)
    if (i < 0) break
    // The column's own theme survives the session being placed into it.
    slots[i] = slots[i]?.theme && !slot.theme ? { ...slot, theme: slots[i].theme } : slot
    taken.add(slot.targetName)
  }
  return { ...layout, slots: slots.slice(0, MAX_SLOTS), visible: 4 }
}

/** Leave the four-slot preset: slots 2..3 are hidden but kept, so re-entering restores them. */
export function collapseFourSlots(layout: SlotsLayout): SlotsLayout {
  return layout.visible === 4 ? { ...layout, visible: 2 } : layout
}

export function togglePreset(layout: SlotsLayout): SlotsLayout {
  return { ...layout, preset: layout.preset === 'grid' ? undefined : 'grid' }
}

export type LayoutChoice = '1' | '2x1' | '4x1' | '2x2'
/** A layout choice, plus the one internal verb: fill an empty four-wide layout. */
export type LayoutAction = LayoutChoice | 'fill-empty'

/** Every choice the segmented layout switcher shows, left to right. */
export const LAYOUT_CHOICES: readonly LayoutChoice[] = ['1', '2x1', '4x1', '2x2']

/** Explicit 1 | 2x1 | 4x1 | 2x2 switcher transitions. Re-entering four slots restores/keeps Slots 2 + 3. */
export function applyLayoutChoice(
  layout: SlotsLayout,
  choice: LayoutAction,
  fill: () => PaneSlot[] = () => [],
): SlotsLayout {
  if (choice === '1') {
    return layout.visible === 1 ? layout : { ...layout, visible: 1 }
  }
  if (choice === '2x1') {
    if (layout.visible === 4) return collapseFourSlots(layout)
    if (layout.visible === 1) return { ...layout, visible: 2 }
    return layout
  }
  if (choice === '4x1') {
    if (layout.visible === 4) return layout.preset === 'grid' ? { ...layout, preset: undefined } : layout
    return withFourSlots({ ...layout, preset: undefined }, fill())
  }
  // fill-empty: a four-wide layout with nothing open takes the given sessions (the ultrawide
  // fresh start). A layout with anything already open, or fewer than four slots, is left alone.
  if (choice === 'fill-empty') {
    if (layout.visible !== 4 || layout.slots.some((s) => s.targetName)) return layout
    return withFourSlots({ ...layout, preset: undefined }, fill())
  }
  if (layout.visible === 4) return layout.preset === 'grid' ? layout : { ...layout, preset: 'grid' }
  return withFourSlots({ ...layout, preset: 'grid' }, fill())
}

/** Replace the target of slot `index`. */
export function replaceSlotIndex(layout: SlotsLayout, index: number, slot: PaneSlot): SlotsLayout {
  const slots = layout.slots.slice()
  while (slots.length < MAX_SLOTS) slots.push(emptySlot(slots.length))
  slots[index] = slot
  return { ...layout, slots: slots.slice(0, MAX_SLOTS) }
}

/** Pick what slot 1 should hold when the user hits split, given slot 0. Mirrors the old toggleSplit pick order. */
export function splitPick(args: {
  slot0: PaneSlot
  webPeer: (agyName: string) => { target_name: string } | undefined
  agyPeer: (lead: string) => { target_name: string } | undefined
  ownerLead: string | null
  cfHarness: ReadonlyArray<{ target_name: string }>
  web: ReadonlyArray<{ target_name: string }>
  agy: ReadonlyArray<{ target_name: string }>
  urlOf: (name: string) => string | null
  isAgy: (name: string) => boolean
}): { slots: [PaneSlot, PaneSlot] } | null {
  const { slot0 } = args
  const left = slot0.targetName
  if (left && args.isAgy(left)) {
    const web = args.webPeer(left)
    if (web) {
      return { slots: [makeSlot(web.target_name, args.urlOf(web.target_name)), makeSlot(left, args.urlOf(left))] }
    }
  }
  const pick =
    args.agyPeer(args.ownerLead || left) || args.cfHarness[0] || args.web.find((t) => t.target_name !== left) || args.agy[0]
  if (!pick) return null
  return { slots: [slot0, makeSlot(pick.target_name, args.urlOf(pick.target_name))] }
}

export function makeSlot(targetName: string, url: string | null, label?: string, theme?: SchemeName): PaneSlot {
  return {
    kind: slotKind(targetName, url),
    targetName,
    url,
    ...(label ? { label } : {}),
    ...(theme ? { theme } : {}),
  }
}

/** True when the layout carries an explicit theme choice or any per-column override. */
export function hasColumnThemeChoice(layout: SlotsLayout): boolean {
  return Boolean(layout.themeChoice) || Boolean(layout.themeOverrides?.length) || layout.slots.some((s) => Boolean(s.theme))
}

/** Apply the default distinct-per-column preset to an untouched multi-column desktop layout. */
export function applyDefaultColumnThemes(layout: SlotsLayout, eligible: boolean): SlotsLayout {
  if (!eligible || layout.visible <= 1 || hasColumnThemeChoice(layout)) return layout
  const slots = layout.slots.slice()
  while (slots.length < MAX_SLOTS) slots.push(emptySlot(slots.length))
  for (let i = 0; i < MAX_SLOTS; i += 1) {
    slots[i] = { ...slots[i], theme: DISTINCT_COLUMN_THEMES[i] }
  }
  const { themeOverrides: _overrides, ...rest } = layout
  return { ...rest, slots: slots.slice(0, MAX_SLOTS), themeChoice: 'default' }
}

/** Clear the default-applied preset when a global scheme is chosen; explicit choices stay. */
export function clearDefaultColumnThemes(layout: SlotsLayout): SlotsLayout {
  if (layout.themeChoice === 'default') return clearColumnThemes(layout)
  const pinned = new Set(layout.themeOverrides ?? [])
  if (layout.themeChoice !== 'custom' || pinned.size === 0) return layout
  let changed = false
  const slots = layout.slots.map((slot, i) => {
    if (pinned.has(i) || !slot.theme) return slot
    changed = true
    const copy: PaneSlot = { ...slot }
    delete copy.theme
    return copy
  })
  return changed ? { ...layout, slots } : layout
}

/** Clear every per-column override and remember the explicit uniform (match global) choice. */
export function clearColumnThemes(layout: SlotsLayout): SlotsLayout {
  const none = layout.slots.every((s) => !s.theme)
  if (none && layout.themeChoice === 'uniform' && !layout.themeOverrides?.length) return layout
  const slots = layout.slots.map((s) => {
    const copy: PaneSlot = { ...s }
    delete copy.theme
    return copy
  })
  const { themeOverrides: _overrides, ...rest } = layout
  return { ...rest, slots, themeChoice: 'uniform' }
}

/** Set or clear one column's scheme override. Returns the same layout when nothing changes. */
export function setSlotTheme(layout: SlotsLayout, index: number, theme: SchemeName | null): SlotsLayout {
  if (index < 0 || index >= MAX_SLOTS) return layout
  const slots = layout.slots.slice()
  while (slots.length < MAX_SLOTS) slots.push(emptySlot(slots.length))
  const cur = slots[index]
  const next = theme ?? undefined
  if ((cur.theme ?? undefined) === next) return layout
  const copy: PaneSlot = { ...cur }
  if (next) copy.theme = next
  else delete copy.theme
  slots[index] = copy
  const overrides = new Set(layout.themeOverrides ?? [])
  if (next) overrides.add(index)
  else overrides.delete(index)
  const themeOverrides = [...overrides].sort((a, b) => a - b)
  const trimmed = slots.slice(0, MAX_SLOTS)
  const anyTheme = trimmed.some((s) => Boolean(s.theme))
  const preset = trimmed.every((s, i) => s.theme === DISTINCT_COLUMN_THEMES[i])
  const themeChoice: ColumnThemeChoice = !anyTheme
    ? 'uniform'
    : preset
      ? themeOverrides.length
        ? 'distinct'
        : 'default'
      : 'custom'
  const { themeOverrides: _old, ...rest } = layout
  return {
    ...rest,
    slots,
    themeChoice,
    ...(themeOverrides.length ? { themeOverrides } : {}),
  }
}

/** True when every column already carries the four distinct preset palettes. */
export function distinctColumnThemesActive(layout: SlotsLayout): boolean {
  return layout.slots.slice(0, MAX_SLOTS).every((s, i) => s.theme === DISTINCT_COLUMN_THEMES[i])
}

/** One click: assign four distinct palettes across slots 1..4, or clear them back to global. */
export function toggleDistinctColumnThemes(layout: SlotsLayout): SlotsLayout {
  const clear = distinctColumnThemesActive(layout)
  const slots = layout.slots.slice()
  while (slots.length < MAX_SLOTS) slots.push(emptySlot(slots.length))
  for (let i = 0; i < MAX_SLOTS; i += 1) {
    const copy: PaneSlot = { ...slots[i] }
    if (clear) delete copy.theme
    else copy.theme = DISTINCT_COLUMN_THEMES[i]
    slots[i] = copy
  }
  const { themeOverrides: _overrides, ...rest } = layout
  return { ...rest, slots: slots.slice(0, MAX_SLOTS), themeChoice: clear ? 'uniform' : 'distinct' }
}
