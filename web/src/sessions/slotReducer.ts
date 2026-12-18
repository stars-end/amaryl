/**
 * Uniform slot reducer: ONE pure `slots(state, action)` every sidebar click,
 * drag/drop placement, keyboard shortcut (Cmd+Shift+1-4, Cmd+[, Cmd+W) and
 * layout switch (2x1, 4x1, 2x2) flows through.
 *
 * Model:
 *   - `layout`   the persisted slots document (ordered slots, how many are on
 *                screen, the four-slot arrangement, column widths).
 *   - `active`   the one active slot: the last pane that received focus.
 *   - `back`     a per-slot stack. A replace pushes the session that was there,
 *                so Cmd+[ restores the slot exactly as it was.
 *   - `undo`     the 4s toast describing the last replace (slot + old session).
 *   - `flash`    the 400ms ring flash for "already visible -> focus it".
 *
 * Rules (all pure, all covered by the property tests):
 *   - a session is never in two slots (an open that would duplicate moves it);
 *   - the active slot is always visible;
 *   - shrinking the layout never drops a slot: hidden slots are retained and
 *     come back losslessly when the layout grows again;
 *   - a slot changes only through a user action: nothing swaps slots on its own.
 *
 * Nothing here touches React, storage or the clock: `now` is injected on the
 * actions that need it so the reducer stays trivially testable.
 */
import {
  applyDefaultColumnThemes,
  applyLayoutChoice,
  clearColumnThemes,
  clearDefaultColumnThemes,
  emptySlot,
  makeSlot,
  MAX_SLOTS,
  setSlotTheme,
  slotIndexVisible,
  toggleDistinctColumnThemes,
  type LayoutAction,
  type PaneSlot,
  type SlotsLayout,
} from './paneSlots.ts'
import type { SchemeName } from '../lib/schemes.ts'

export const FLASH_MS = 400
export const UNDO_MS = 4_000
export const BACK_STACK_MAX = 20

/** What a slot holds: identified by its session id (the target name). */
export interface OpenedSession {
  /** Session id: a lead name, a `worker:<id>` key, an agy target. */
  sessionId: string
  url: string | null
  label?: string
}

/** One back-stack entry: the session a slot showed before it was replaced. */
export interface BackEntry extends OpenedSession {
  /** When it was pushed; also distinguishes identical entries. */
  id: number
}

export interface UndoToast {
  slot: number
  entry: BackEntry
  tick: number
}

export interface RingFlash {
  slot: number
  tick: number
}

export interface SlotState {
  layout: SlotsLayout
  /** Index of the active slot. Always a visible slot; filled whenever one is. */
  active: number
  /** Per-slot back stacks; index-aligned with `layout.slots`. */
  back: BackEntry[][]
  undo: UndoToast | null
  flash: RingFlash | null
  /** Reload counters, index-aligned. */
  reloads: number[]
  /** The maximized slot, or null. While set, only it is on screen. */
  maximized: number | null
}

export type SlotAction =
  /** Sidebar click / palette open: focus when already on screen, else replace the active slot. */
  | { type: 'open'; session: OpenedSession; now?: number }
  /** Put a session in a specific slot (Cmd+Shift+1-4, drag/drop, explicit picker). */
  | { type: 'place'; slot: number; session: OpenedSession; now?: number }
  /** Per-column dropdown: show `session` in slot `slot` (trade with its column, or replace only this one). */
  | { type: 'switch'; slot: number; session: OpenedSession; now?: number }
  /** Cmd+[: undo the last replace in a slot (default: the active slot). */
  | { type: 'back'; slot?: number; now?: number }
  /** Cmd+W: empty a slot (default: the active slot). */
  | { type: 'close'; slot?: number }
  /** Layout switch: 1, 2x1, 4x1 or 2x2. */
  | { type: 'layout'; choice: LayoutAction; fill?: readonly OpenedSession[] }
  /** A pane received focus (pointer or keyboard). */
  | { type: 'focus'; slot: number }
  /** Toggle maximize for a slot; the same slot again restores. */
  | { type: 'maximize'; slot: number | null }
  | { type: 'reload'; slot: number }
  /** Column widths from the resizable panel group. */
  | { type: 'panels'; panels: Record<string, unknown>; sizes?: number[] }
  /** Per-column scheme override; null resets the column to match the global scheme. */
  | { type: 'theme'; slot: number; theme: SchemeName | null }
  /** Toggle the four-column distinct-theme preset across slots 1..4. */
  | { type: 'theme-distinct' }
  /** Apply the default distinct-column preset when this device/layout is eligible. */
  | { type: 'theme-default'; eligible: boolean }
  /** Clear per-column overrides and remember an explicit uniform (match global) choice. */
  | { type: 'theme-uniform' }
  /** Clear only a default-applied column preset (an explicit global scheme choice). */
  | { type: 'theme-clear-default' }
  /** Boot healing: rewrite slot content in place (moved URLs, vanished sessions). */
  /** Boot healing: rewrite slot content in place (moved URLs, vanished sessions). The rule
   * reads the layout *at reduce time*, so a seed dispatched earlier in the same effect pass
   * is never healed back to a stale snapshot. */
  | { type: 'heal'; rule: (layout: SlotsLayout) => readonly PaneSlot[] }
  /** Timers elapsed. */
  | { type: 'tick-flash'; now: number }
  | { type: 'dismiss-undo' }

export const EMPTY_BACK: BackEntry[][] = Array.from({ length: MAX_SLOTS }, () => [])

const padBack = (back: readonly (readonly BackEntry[])[]): BackEntry[][] => {
  const out = back.slice(0, MAX_SLOTS).map((b) => [...b])
  while (out.length < MAX_SLOTS) out.push([])
  return out
}

export function initialSlotState(layoutIn: SlotsLayout, back: readonly (readonly BackEntry[])[] = EMPTY_BACK): SlotState {
  // Always pad to MAX_SLOTS so positions stay stable and every index is defined.
  const slots = layoutIn.slots.slice(0, MAX_SLOTS)
  while (slots.length < MAX_SLOTS) slots.push(emptySlot(slots.length))
  const layout = slots.length === layoutIn.slots.length ? layoutIn : { ...layoutIn, slots }
  return {
    layout,
    active: firstVisibleFilled(layout, null),
    back: padBack(back),
    maximized: null,
    undo: null,
    flash: null,
    reloads: Array.from({ length: MAX_SLOTS }, () => 0),
  }
}

const sessionOf = (slot: PaneSlot | undefined): OpenedSession | null =>
  slot?.targetName ? { sessionId: slot.targetName, url: slot.url, ...(slot.label ? { label: slot.label } : {}) } : null

const toSlot = (s: OpenedSession, theme?: SchemeName): PaneSlot => makeSlot(s.sessionId, s.url, s.label, theme)

/** Index of the slot showing `sessionId`, or -1. */
export function slotOfSession(layout: SlotsLayout, sessionId: string): number {
  return layout.slots.findIndex((s) => s.targetName === sessionId)
}

/** True when `index` is on screen (visible count plus any maximize override). */
export function isVisible(state: SlotState, index: number): boolean {
  return slotIndexVisible(state.layout, index, state.maximized)
}

const visibleIndices = (layout: SlotsLayout, maximized: number | null): number[] => {
  const out: number[] = []
  for (let i = 0; i < MAX_SLOTS; i += 1) if (slotIndexVisible(layout, i, maximized)) out.push(i)
  return out
}

function firstVisibleFilled(layout: SlotsLayout, maximized: number | null): number {
  const vis = visibleIndices(layout, maximized)
  return vis.find((i) => Boolean(layout.slots[i]?.targetName)) ?? vis[0] ?? 0
}

const filledVisible = (state: SlotState): number[] =>
  visibleIndices(state.layout, state.maximized).filter((i) => Boolean(state.layout.slots[i]?.targetName))

const nearest = (xs: number[], to: number): number =>
  xs.reduce((best, x) => (Math.abs(x - to) < Math.abs(best - to) ? x : best))

/** The slot a replace targets when none was named: the active one if it is filled, else the first filled visible one. */
function actionActive(state: SlotState): number {
  const filled = filledVisible(state)
  return filled.includes(state.active) ? state.active : (filled[0] ?? state.active)
}

/** Enforce "the active slot is always visible" (and filled whenever a visible slot is). */
function withActive(state: SlotState, preferred?: number): SlotState {
  let next = state.active
  if (preferred != null && isVisible(state, preferred)) next = preferred
  if (!isVisible(state, next)) next = firstVisibleFilled(state.layout, state.maximized)
  else if (!state.layout.slots[next]?.targetName) {
    const filled = filledVisible(state)
    if (filled.length > 0 && !filled.includes(next)) next = nearest(filled, next)
  }
  return next === state.active ? state : { ...state, active: next }
}

const withLayout = (state: SlotState, layout: SlotsLayout, active?: number): SlotState =>
  layout === state.layout ? withActive(state, active) : withActive({ ...state, layout }, active)

const pushBack = (state: SlotState, slot: number, replaced: OpenedSession, now: number): BackEntry[][] => {
  const stack = [...state.back[slot], { ...replaced, id: now }].slice(-BACK_STACK_MAX)
  const back = state.back.slice()
  back[slot] = stack
  return back
}

/**
 * Replace `slot` with `session`. Pushes the old session on that slot's back
 * stack and records the undo toast. The opened slot becomes active.
 */
function replaceInSlot(state: SlotState, slot: number, session: OpenedSession, now: number): SlotState {
  const cur = state.layout.slots[slot]
  if (cur?.targetName === session.sessionId) return withActive({ ...state, flash: { slot, tick: now } }, slot)
  const slots = state.layout.slots.slice()
  // No session in two slots: a move pulls it out of wherever it was.
  const from = slotOfSession(state.layout, session.sessionId)
  if (from >= 0 && from !== slot) slots[from] = emptySlot(from, slots[from]?.theme)
  // The column keeps its own theme when its session changes.
  slots[slot] = toSlot(session, cur?.theme)
  const replaced = sessionOf(cur)
  const back = replaced ? pushBack(state, slot, replaced, now) : state.back
  const undo: UndoToast | null = replaced ? { slot, entry: back[slot][back[slot].length - 1], tick: now } : null
  return withActive({ ...state, layout: { ...state.layout, slots }, back, undo, flash: { slot, tick: now } }, slot)
}

export function slots(state: SlotState, action: SlotAction): SlotState {
  switch (action.type) {
    case 'open': {
      const now = action.now ?? 0
      const { session } = action
      const at = slotOfSession(state.layout, session.sessionId)
      // Already on screen: focus it. A session that is on screen never moves.
      if (at >= 0 && isVisible(state, at)) return { ...state, active: at, undo: null, flash: { slot: at, tick: now } }
      if (at >= 0) {
        // In a hidden slot: trade it with the active slot so it comes on screen. The displaced
        // session moves to the hidden slot (nothing is lost, so nothing is pushed).
        const target = actionActive(state)
        const displaced = sessionOf(state.layout.slots[target])
        const slotsArr = state.layout.slots.slice()
        slotsArr[target] = toSlot(session, slotsArr[target]?.theme)
        slotsArr[at] = displaced ? toSlot(displaced, slotsArr[at]?.theme) : emptySlot(at, slotsArr[at]?.theme)
        // A swap loses nothing (the displaced session moves to the hidden slot), so it
        // is not a replace: nothing is pushed and any earlier toast is spent.
        return withActive({ ...state, layout: { ...state.layout, slots: slotsArr }, undo: null, flash: { slot: target, tick: now } }, target)
      }
      const empty = state.layout.slots.findIndex((s, i) => isVisible(state, i) && !s.targetName)
      if (empty >= 0) return replaceInSlot({ ...state, undo: null }, empty, session, now)
      return replaceInSlot(state, actionActive(state), session, now)
    }
    case 'switch': {
      // The per-column dropdown: put `session` in slot `slot`, whichever slot it is in today.
      // Open elsewhere (any slot, also a hidden one): the two columns trade, nothing is lost,
      // nothing is pushed. Not open: exactly that column is replaced (pushed on its back stack,
      // so Cmd+[ restores it). The column widths are never touched.
      const slot = Math.max(0, Math.min(MAX_SLOTS - 1, Math.trunc(Number.isFinite(action.slot) ? action.slot : 0)))
      const now = action.now ?? 0
      const { session } = action
      const at = slotOfSession(state.layout, session.sessionId)
      const grown = slot < state.layout.visible ? state : { ...state, layout: { ...state.layout, visible: 4 as const }, maximized: null }
      if (at === slot) return { ...state, active: slot, undo: null, flash: { slot, tick: now } }
      if (at >= 0) {
        const slotsArr = state.layout.slots.slice()
        const displaced = state.layout.slots[slot]
        slotsArr[slot] = toSlot(session)
        slotsArr[at] = displaced?.targetName ? displaced : emptySlot(at)
        return withActive({ ...state, layout: { ...state.layout, slots: slotsArr }, undo: null, flash: { slot, tick: now } }, slot)
      }
      const cur = grown.layout.slots[slot]
      const next = replaceInSlot(cur?.targetName ? grown : { ...grown, undo: null }, slot, session, now)
      return next.active === slot ? next : { ...next, active: slot }
    }
    case 'place': {
      const slot = Math.max(0, Math.min(MAX_SLOTS - 1, Math.trunc(Number.isFinite(action.slot) ? action.slot : 0)))
      // Naming a hidden slot (Cmd+Shift+3/4 while split) means "show it there": grow the layout
      // so the slot is on screen, then place. The placed slot becomes the active slot.
      const visible = slot < state.layout.visible ? state.layout : { ...state.layout, visible: 4 as const }
      const grown = visible === state.layout ? state : withActive({ ...state, layout: visible, maximized: null })
      return replaceInSlot(grown, slot, action.session, action.now ?? 0)
    }
    case 'back': {
      const slot = action.slot ?? state.active
      const stack = state.back[slot]
      if (!stack || stack.length === 0) return state
      const entry = stack[stack.length - 1]
      const slotsArr = state.layout.slots.slice()
      const from = slotOfSession(state.layout, entry.sessionId)
      if (from >= 0 && from !== slot) slotsArr[from] = emptySlot(from, slotsArr[from]?.theme)
      slotsArr[slot] = toSlot(entry, slotsArr[slot]?.theme)
      const back = state.back.slice()
      back[slot] = stack.slice(0, -1)
      // Back is an undo, not a new replace: nothing is pushed, the toast clears.
      return withActive({ ...state, layout: { ...state.layout, slots: slotsArr }, back, undo: null }, slot)
    }
    case 'close': {
      const slot = action.slot ?? state.active
      if (!state.layout.slots[slot]?.targetName) return state
      const slotsArr = state.layout.slots.slice()
      slotsArr[slot] = emptySlot(slot, slotsArr[slot]?.theme)
      return withActive({ ...state, layout: { ...state.layout, slots: slotsArr }, undo: null })
    }
    case 'layout': {
      const next = applyLayoutChoice(state.layout, action.choice, () => (action.fill ?? []).map((s) => toSlot(s)))
      // Hidden slots are kept in `layout.slots`, so growing back restores them.
      return withLayout(state, next)
    }
    case 'focus': {
      if (!isVisible(state, action.slot)) return state
      return { ...state, active: action.slot }
    }
    case 'maximize': {
      if (action.slot == null) return withActive({ ...state, maximized: null })
      if (!isVisible(state, action.slot)) return state
      if (state.maximized === action.slot) return withActive({ ...state, maximized: null })
      return withActive({ ...state, maximized: action.slot }, action.slot)
    }
    case 'reload': {
      const reloads = state.reloads.slice()
      reloads[action.slot] = (reloads[action.slot] ?? 0) + 1
      return { ...state, reloads }
    }
    case 'panels': {
      return { ...state, layout: { ...state.layout, panels: action.panels, ...(action.sizes ? { sizes: action.sizes } : {}) } }
    }
    case 'theme': {
      const next = setSlotTheme(state.layout, action.slot, action.theme)
      return next === state.layout ? state : { ...state, layout: next }
    }
    case 'theme-distinct': {
      return { ...state, layout: toggleDistinctColumnThemes(state.layout) }
    }
    case 'theme-default': {
      const next = applyDefaultColumnThemes(state.layout, action.eligible)
      return next === state.layout ? state : { ...state, layout: next }
    }
    case 'theme-uniform': {
      const next = clearColumnThemes(state.layout)
      return next === state.layout ? state : { ...state, layout: next }
    }
    case 'theme-clear-default': {
      const next = clearDefaultColumnThemes(state.layout)
      return next === state.layout ? state : { ...state, layout: next }
    }
    case 'heal': {
      let changed = false
      const next = action.rule(state.layout)
      const slotsArr = state.layout.slots.map((s, i) => {
        const n = next[i]
        if (n && n !== s) {
          changed = true
          return n
        }
        return s
      })
      return changed ? withLayout(state, { ...state.layout, slots: slotsArr }) : state
    }
    case 'tick-flash': {
      if (!state.flash || action.now - state.flash.tick >= FLASH_MS) return { ...state, flash: null }
      return state
    }
    case 'dismiss-undo': {
      return state.undo ? { ...state, undo: null } : state
    }
  }
}

// ---- Open peer ------------------------------------------------------------------
// "Open peer" from a pane header or the palette: put a peer session of the pane on
// screen without ever evicting the pane the user is looking at. No placement rule of
// its own: the decision is a slot index, and the caller dispatches the same
// `open` / `place` actions every other open goes through.

/** What "Open peer" decided, given the layout and the pane it was invoked from. */
export type OpenPeerPlan =
  /** The peer is already on screen: just focus it (`focus`). */
  | { kind: 'focus'; slot: number; session: OpenedSession }
  /** Exactly one candidate: open it (`open`, reducer click rules) into a slot that is not `from`. */
  | { kind: 'open'; slot: number; session: OpenedSession }
  /** Several candidates: ask the user which one (`place` once chosen, same slot rule as `open`). */
  | { kind: 'picker'; slot: number; sessions: readonly OpenedSession[] }
  | { kind: 'none' }

/**
 * The slot a peer of the pane in `from` should land in: the first empty visible slot
 * (scanning right from `from`, wrapping), else the slot adjacent to the right of `from`
 * when that is visible, else the first visible slot that is not `from`. Never `from`,
 * never a hidden slot. Pure.
 */
export function peerSlotFor(state: SlotState, from: number): number {
  const vis = visibleIndices(state.layout, state.maximized).filter((i) => i !== from)
  if (vis.length === 0) return from
  const ordered = [...vis.filter((i) => i > from), ...vis.filter((i) => i < from)]
  const empty = ordered.find((i) => !state.layout.slots[i]?.targetName)
  if (empty != null) return empty
  return ordered.includes(from + 1) ? from + 1 : ordered[0]
}

/**
 * Plan "Open peer" for the pane in slot `from` given the candidate peer `sessions`.
 * A peer already visible is a focus (the user can see it; flashing it is enough).
 */
export function planOpenPeer(state: SlotState, from: number, sessions: readonly OpenedSession[]): OpenPeerPlan {
  if (sessions.length === 0) return { kind: 'none' }
  const visiblePeer = sessions.find((s) => {
    const at = slotOfSession(state.layout, s.sessionId)
    return at >= 0 && isVisible(state, at)
  })
  if (visiblePeer) return { kind: 'focus', slot: slotOfSession(state.layout, visiblePeer.sessionId), session: visiblePeer }
  const slot = peerSlotFor(state, from)
  if (sessions.length === 1) return { kind: 'open', slot, session: sessions[0] }
  return { kind: 'picker', slot, sessions }
}

/** Apply an `OpenPeerPlan`. The picker is the caller's job; the plan only names the slot. */
export function applyOpenPeer(state: SlotState, plan: OpenPeerPlan, now = 0): SlotState {
  if (plan.kind === 'focus') return { ...state, active: plan.slot, undo: null, flash: { slot: plan.slot, tick: now } }
  if (plan.kind === 'open') {
    // The plan names a visible slot that is not the invoking pane; the replace rule does the rest
    // (no duplicate anywhere, back-stack entry when it displaced something, the slot becomes active).
    const cur = state.layout.slots[plan.slot]
    return replaceInSlot(cur?.targetName ? state : { ...state, undo: null }, plan.slot, plan.session, now)
  }
  return state
}

/** True while the undo toast is still within its 4s window. */
export function undoLive(toast: UndoToast | null, now: number): boolean {
  return Boolean(toast) && now - (toast as UndoToast).tick < UNDO_MS
}

/** The hidden slots of a layout, in order, with their index (used by shrink/regrow tests). */
export function hiddenSlots(state: SlotState): Array<{ index: number; slot: PaneSlot }> {
  return state.layout.slots.map((slot, index) => ({ index, slot })).filter(({ index }) => !isVisible(state, index))
}
