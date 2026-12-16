import { createContext, useContext, useEffect, useSyncExternalStore } from 'react'
import type { ComposerContextItem } from '../types'
import type { PaneIdentity } from './paneIdentity'
import type { SlotMetaStore, SlotPaneMeta } from './paneMetaStore'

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
  /** True while the slot is stable/held; false when explicitly unpinned for auto ranking. */
  pinned: boolean
  currentTarget: string
  options: readonly SlotSwitcherOption[]
  onSelect: (targetName: string, url: string | null) => void
  onTogglePin: () => void
}

export interface PaneChrome {
  name?: string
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
