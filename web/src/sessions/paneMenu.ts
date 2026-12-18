/** The rows of a pane's overflow menu, in order. Pure so the palette and tests share one list. */
import type { PaneMenu, PaneMenuItem } from './paneMeta.ts'
import { SCHEME_LABELS, SCHEMES } from '../lib/schemes.ts'

export function paneMenuItems(menu: PaneMenu | null | undefined): PaneMenuItem[] {
  if (!menu) return []
  const items: PaneMenuItem[] = []
  if (menu.onOpenPeer) items.push({ id: 'open-peer', label: 'Open peer', onSelect: menu.onOpenPeer })
  if (menu.onHandoff) items.push({ id: 'handoff', label: 'Handoff', hint: '→ Neon', onSelect: menu.onHandoff })
  if (menu.onDiscuss) items.push({ id: 'discuss', label: 'Discuss with agy', onSelect: menu.onDiscuss })
  if (menu.onMoveTo) {
    const count = Math.max(1, Math.min(4, menu.slotCount ?? 1))
    items.push({
      id: 'move',
      label: 'Move to slot',
      children: Array.from({ length: count }, (_, i) => ({
        label: `Slot ${i + 1}${i === menu.slot ? ' · current' : ''}`,
        disabled: i === menu.slot,
        onSelect: () => menu.onMoveTo!(i),
      })),
    })
  }
  if (menu.onSetTheme) {
    items.push({
      id: 'column-theme',
      label: 'Column theme',
      children: [
        { label: 'Match global', value: 'global', checked: !menu.theme, onSelect: () => menu.onSetTheme!(null) },
        ...SCHEMES.map((s) => ({
          label: SCHEME_LABELS[s],
          value: s,
          checked: menu.theme === s,
          onSelect: () => menu.onSetTheme!(s),
        })),
      ],
    })
  }
  if (menu.onCopyId) items.push({ id: 'copy-id', label: 'Copy session ID', onSelect: menu.onCopyId })
  if (menu.onToggleMaximize && (menu.slotCount ?? 1) > 1) items.push({ id: 'maximize', label: menu.maximized ? 'Restore split' : 'Maximize pane', hint: '⌘⇧M', onSelect: menu.onToggleMaximize })
  if (menu.onClose) items.push({ id: 'close', label: 'Close', onSelect: menu.onClose })
  return items
}

