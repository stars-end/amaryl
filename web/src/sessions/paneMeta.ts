import { createContext, useContext, useEffect, useSyncExternalStore } from 'react'
import type { ComposerContextItem } from '../types'
import type { PaneIdentity } from './paneIdentity'
import type { SlotMetaStore, SlotPaneMeta } from './paneMetaStore'
import type { SchemeName } from '../lib/schemes.ts'

/** What a native pane reports to its header: the context window it has used. */
export interface PaneMeta {
  usage?: string
  /** 0..1 */
  fill?: number
}

export interface HandoffDraft {
  cwd: string
  label: string
  prompt: string
}

export interface SlotSwitcherOption {
  targetName: string
  label: string
  url: string | null
}

export interface PaneSlotControls {
  index: number
  currentTarget: string
  options: readonly SlotSwitcherOption[]
  onSelect: (targetName: string, url: string | null) => void
}

export interface PaneChrome {
  name?: string
  /** Session id (target name) this pane shows; the header dropdown names it. */
  targetName?: string
  /** True when the header's switcher trigger already paints this pane's name: Row 1 then drops the
   * adjacent title (it would only truncate beside the trigger); `title` is the full name for tooltips. */
  titleRepeatsTrigger?: boolean
  /** Role/product badge identity, derived from session/product data. */
  badge?: PaneIdentity
  showSplitControls: boolean
  maximized: boolean
  onReload: () => void
  onToggleMaximize: () => void
  onClose?: () => void
  onHandoff?: (draft: HandoffDraft) => void
  /** Watch-pane (slots 2+3) compact session switcher + pin control. */
  slotControls?: PaneSlotControls | null
  /** The overflow ("⋯") menu: every pane action that is not the title lives here. */
  menu?: PaneMenu | null
}

/** One row of the pane overflow menu. `disabled` rows stay visible so the menu has a stable shape. */
export interface PaneMenuItem {
  id: string
  label: string
  /** Hint shown right-aligned (the shortcut, or the destination). */
  hint?: string
  disabled?: boolean
  /** Sub-choices; rendered as a sub-menu. */
  children?: Array<{ label: string; disabled?: boolean; checked?: boolean; value?: string; onSelect: () => void }>
  onSelect?: () => void
}

/** What the overflow menu can do. Every entry is optional: a pane without a peer simply omits `onOpenPeer`. */
export interface PaneMenu {
  onOpenPeer?: () => void
  onHandoff?: () => void
  onDiscuss?: () => void
  /** Move this pane's session to slot `index` (0-based). Grown slots are listed by the caller. */
  onMoveTo?: (index: number) => void
  onCopyId?: () => void
  /** Toggle maximize / restore for this pane (also Cmd+Shift+M). */
  onToggleMaximize?: () => void
  maximized?: boolean
  onClose?: () => void
  /** How many slots "Move to slot" offers; defaults to the visible count. */
  slotCount?: number
  /** The slot this pane is in, so the menu can mark it. */
  slot?: number
  /** The column's scheme override (null = match global). */
  theme?: SchemeName | null
  /** Set or clear this column's scheme override. */
  onSetTheme?: (theme: SchemeName | null) => void
}

export interface QueuedAutoSubmit {
  id: string
  text: string
  chips: ComposerContextItem[]
}

export interface QueuedDraft {
  id: string
  text: string
  label?: string
}

export interface ComposerContextBridge {
  itemsByTarget: Record<string, ComposerContextItem[]>
  pendingAutoSubmitByTarget: Record<string, QueuedAutoSubmit>
  pendingDraftByTarget: Record<string, QueuedDraft>
  focusTick: number
  focusTarget: string | null
  onRemoveItem: (targetName: string, key: string) => void
  onConsumeItems: (targetName: string, keys: string[]) => void
  onRestoreItems: (targetName: string, items: ComposerContextItem[]) => void
  onClaimAutoSubmit: (targetName: string, id: string) => void
  onClaimDraft: (targetName: string, id: string) => void
}

export const PaneMetaContext = createContext<((meta: PaneMeta) => void) | null>(null)
export const PaneChromeContext = createContext<PaneChrome | null>(null)

/** One session list for every pane header dropdown; provided once by SessionCanvas. */
export interface SessionSwitcherContextValue {
  list: ReturnType<typeof import('./sessionSwitcherModel.ts').buildSwitcherList>
  /** Target name per slot (`''` when empty): the phone switcher sits outside any pane frame and
   *  names the active column's session from here. */
  slotNames: readonly string[]
  /** The slot whose dropdown is open, or null. Only one list is open at a time. */
  open: number | null
  setOpen: (slot: number | null) => void
  /** Show `row.key` in slot `slot` (trade with its column, or replace only this one). */
  onPick: (slot: number, row: { key: string }) => void
  /** Below `md` the phone bar replaces the desktop pane headers. Exactly one switcher trigger per
   *  slot exists at a time: the desktop headers mount theirs when false, the phone bar when true. */
  phone: boolean
}
export const PaneSessionSwitcherContext = createContext<SessionSwitcherContextValue | null>(null)
export const ComposerContext = createContext<ComposerContextBridge | null>(null)

/** Subscribe one tiny meter to a single slot's metadata; siblings never re-render. */
export function useSlotPaneMeta(store: SlotMetaStore, slot: number): SlotPaneMeta {
  return useSyncExternalStore(
    store.subscribe[slot] ?? (() => () => {}),
    store.getSnapshot[slot] ?? (() => ({})),
    store.getSnapshot[slot] ?? (() => ({})),
  )
}

/** Report this pane's meta while it is the one on screen. */
export function useReportPaneMeta(meta: PaneMeta, active: boolean) {
  const report = useContext(PaneMetaContext)
  const { usage, fill } = meta
  useEffect(() => {
    if (report && active) report({ usage, fill })
  }, [report, active, usage, fill])
}
