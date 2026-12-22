/**
 * Settings navigation model: the functional-area tabs, their groups, the
 * lightweight client-side filter over titles/descriptions, and the roving
 * arrow-key target. No React or storage here so the unit tests can pin it.
 */
export type SettingsTabGroupId = 'preferences' | 'security' | 'system'

export type SettingsTabId =
  | 'general'
  | 'layout'
  | 'appearance'
  | 'notifications'
  | 'security'
  | 'system'

export interface SettingsTabGroup {
  id: SettingsTabGroupId
  label: string
}

export interface SettingsTab {
  id: SettingsTabId
  group: SettingsTabGroupId
  label: string
  subtitle: string
  /** Extra searchable setting names so the filter finds controls by their labels. */
  description: string
}

export const SETTINGS_TAB_GROUPS: readonly SettingsTabGroup[] = [
  { id: 'preferences', label: 'Preferences' },
  { id: 'security', label: 'Security' },
  { id: 'system', label: 'System' },
] as const

export const SETTINGS_TABS: readonly SettingsTab[] = [
  {
    id: 'general',
    group: 'preferences',
    label: 'General',
    subtitle: 'Sidebar workers and feed rail behaviour on this device.',
    description:
      'Active workers display Needs attention only All Feed rail auto-hide sidebar rail workspace',
  },
  {
    id: 'layout',
    group: 'preferences',
    label: 'Workspace & Layout',
    subtitle: 'Per-viewport pane layouts and per-tier defaults.',
    description: 'Per-viewport layout resets Ultrawide Laptop Phone columns workspace',
  },
  {
    id: 'appearance',
    group: 'preferences',
    label: 'Appearance',
    subtitle: 'Colour scheme, pane tint, per-column themes and transcript text size.',
    description:
      'Colour scheme Color scheme Pane tint Distinct theme per column Transcript text size theme appearance',
  },
  {
    id: 'notifications',
    group: 'preferences',
    label: 'Notifications',
    subtitle: 'Push alerts, in-tab alerts and the chime for this device.',
    description: 'Push alerts Send test alert In-tab alerts Chime notifications',
  },
  {
    id: 'security',
    group: 'security',
    label: 'Passkey',
    subtitle: 'Passkey enrollment and write-signing status for this board.',
    description: 'Passkey enrollment signing status auth security',
  },
  {
    id: 'system',
    group: 'system',
    label: 'Diagnostics & Telemetry',
    subtitle: 'Version, refresh cadence, board timezone and local usage telemetry.',
    description:
      'Version refresh cadence Board timezone Usage telemetry export wipe diagnostics system',
  },
] as const

export function normalizeSettingsQuery(query: string): string {
  return query.trim().toLowerCase()
}

export function settingsTabMatches(tab: SettingsTab, query: string): boolean {
  const normalized = normalizeSettingsQuery(query)
  if (!normalized) return true
  const haystack = `${tab.label} ${tab.subtitle} ${tab.description}`.toLowerCase()
  return normalized.split(/\s+/).every((term) => haystack.includes(term))
}

export function filterSettingsTabs(
  query: string,
  tabs: readonly SettingsTab[] = SETTINGS_TABS,
): SettingsTab[] {
  return tabs.filter((tab) => settingsTabMatches(tab, query))
}

/**
 * The visible tab to show for an active id: keep the active tab when the
 * filter still includes it, otherwise show the first matching tab.
 */
export function resolveActiveSettingsTab(
  activeId: string,
  visibleTabs: readonly SettingsTab[],
): SettingsTab | null {
  return visibleTabs.find((tab) => tab.id === activeId) ?? visibleTabs[0] ?? null
}

/** Next tab id for a roving-tablist key press, wrapping at both ends. */
export function settingsNavTarget(
  currentId: string,
  key: string,
  visibleIds: readonly string[],
): string | null {
  if (visibleIds.length === 0) return null
  const index = visibleIds.indexOf(currentId)
  const current = index >= 0 ? index : 0
  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return visibleIds[(current + 1) % visibleIds.length]
    case 'ArrowUp':
    case 'ArrowLeft':
      return visibleIds[(current - 1 + visibleIds.length) % visibleIds.length]
    case 'Home':
      return visibleIds[0]
    case 'End':
      return visibleIds[visibleIds.length - 1]
    default:
      return null
  }
}
