/**
 * Settings tab model and two-pane shell contracts.
 *
 * The Settings dialog is grouped into functional-area tabs (Preferences,
 * Security, System) with a left sidebar on desktop and a list -> detail flow
 * with a Back button on phone. These tests pin the tab metadata, the
 * client-side filter over titles and descriptions, the arrow-key navigation
 * model, and the markup hooks the e2e gate drives.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  SETTINGS_TAB_GROUPS,
  SETTINGS_TABS,
  filterSettingsTabs,
  normalizeSettingsQuery,
  resolveActiveSettingsTab,
  settingsNavTarget,
  settingsTabMatches,
} from '../src/shell/settingsTabs.ts'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

describe('Settings tab model', () => {
  it('groups six functional tabs under Preferences, Security and System in a stable order', () => {
    assert.deepEqual(SETTINGS_TAB_GROUPS.map((g) => [g.id, g.label]), [
      ['preferences', 'Preferences'],
      ['security', 'Security'],
      ['system', 'System'],
    ])
    assert.deepEqual(SETTINGS_TABS.map((t) => [t.id, t.label, t.group]), [
      ['general', 'General', 'preferences'],
      ['layout', 'Workspace & Layout', 'preferences'],
      ['appearance', 'Appearance', 'preferences'],
      ['notifications', 'Notifications', 'preferences'],
      ['security', 'Passkey', 'security'],
      ['system', 'Diagnostics & Telemetry', 'system'],
    ])
    for (const tab of SETTINGS_TABS) {
      assert.ok(tab.subtitle.length > 0, `${tab.id} needs a one-line subtitle`)
      assert.ok(tab.description.length > 0, `${tab.id} needs filterable description text`)
      assert.ok(SETTINGS_TAB_GROUPS.some((g) => g.id === tab.group), `${tab.id} group exists`)
    }
  })

  it('filters tabs case-insensitively by title and description keywords', () => {
    assert.equal(normalizeSettingsQuery('  Passkey '), 'passkey')
    assert.deepEqual(filterSettingsTabs('').map((t) => t.id), SETTINGS_TABS.map((t) => t.id))
    assert.deepEqual(filterSettingsTabs('   ').map((t) => t.id), SETTINGS_TABS.map((t) => t.id))
    assert.deepEqual(filterSettingsTabs('passkey').map((t) => t.id), ['security'])
    assert.deepEqual(filterSettingsTabs('chime').map((t) => t.id), ['notifications'])
    assert.deepEqual(filterSettingsTabs('timezone').map((t) => t.id), ['system'])
    assert.deepEqual(filterSettingsTabs('workers').map((t) => t.id), ['general'])
    assert.deepEqual(filterSettingsTabs('viewport').map((t) => t.id), ['layout'])
    assert.deepEqual(filterSettingsTabs('colour scheme').map((t) => t.id), ['appearance'])
    assert.deepEqual(filterSettingsTabs('push alerts').map((t) => t.id), ['notifications'])
    assert.deepEqual(filterSettingsTabs('telemetry export').map((t) => t.id), ['system'])
    assert.deepEqual(filterSettingsTabs('no-such-setting'), [])
    assert.equal(settingsTabMatches(SETTINGS_TABS[2], 'TRANSCRIPT'), true)
    assert.equal(settingsTabMatches(SETTINGS_TABS[0], 'passkey'), false)
  })

  it('moves between visible tabs with arrow keys, Home and End, wrapping at the ends', () => {
    const ids = SETTINGS_TABS.map((t) => t.id)
    assert.equal(settingsNavTarget('general', 'ArrowDown', ids), 'layout')
    assert.equal(settingsNavTarget('general', 'ArrowRight', ids), 'layout')
    assert.equal(settingsNavTarget('system', 'ArrowDown', ids), 'general')
    assert.equal(settingsNavTarget('general', 'ArrowUp', ids), 'system')
    assert.equal(settingsNavTarget('general', 'ArrowLeft', ids), 'system')
    assert.equal(settingsNavTarget('layout', 'Home', ids), 'general')
    assert.equal(settingsNavTarget('general', 'End', ids), 'system')
    assert.equal(settingsNavTarget('missing', 'ArrowDown', ['general', 'layout']), 'layout')
    assert.equal(settingsNavTarget('general', 'Enter', ids), null)
    assert.equal(settingsNavTarget('general', 'ArrowDown', []), null)
  })

  it('falls back to the first visible tab when the active one is filtered out', () => {
    const visible = filterSettingsTabs('passkey')
    assert.equal(resolveActiveSettingsTab('general', visible)?.id, 'security')
    assert.equal(resolveActiveSettingsTab('security', visible)?.id, 'security')
    assert.equal(resolveActiveSettingsTab('general', []), null)
  })
})

describe('Settings two-pane tabbed dialog source contracts', () => {
  const settings = read('../src/shell/SettingsDialog.tsx')
  const modal = read('../src/components/ModalDialog.tsx')

  it('uses a wider fixed-height modal with a two-pane body', () => {
    assert.match(settings, /size="xl"/)
    assert.match(settings, /contentClassName="h-\[min\(640px,calc\(100dvh-48px\)\)\]"/)
    assert.match(settings, /bodyClassName="flex min-h-0 flex-1 overflow-hidden p-0"/)
    assert.match(modal, /size\?: 'md' \| 'lg' \| 'xl'/)
    assert.match(modal, /size === 'xl' \? 'sm:max-w-4xl'/)
    assert.match(modal, /contentClassName/)
    assert.match(modal, /bodyClassName/)
  })

  it('renders a grouped left sidebar with icons, uppercase group headers and a filter input', () => {
    assert.match(settings, /from 'lucide-react'/)
    for (const icon of [
      'SlidersHorizontal',
      'LayoutGrid',
      'Palette',
      'Bell',
      'Fingerprint',
      'Activity',
      'Search',
      'ChevronLeft',
      'ChevronRight',
    ]) {
      assert.match(settings, new RegExp(`\\b${icon}\\b`), `missing ${icon} icon`)
    }
    assert.match(settings, /SETTINGS_TAB_GROUPS/)
    assert.match(settings, /SETTINGS_TABS/)
    assert.match(settings, /filterSettingsTabs\(/)
    assert.match(settings, /data-testid="settings-sidebar"/)
    assert.match(settings, /data-testid="settings-search"/)
    assert.match(settings, /placeholder="Filter settings"/)
    assert.match(settings, /aria-label="Filter settings"/)
    assert.match(settings, /role="tablist"/)
    assert.match(settings, /aria-orientation="vertical"/)
    assert.match(settings, /aria-label="Settings sections"/)
    assert.match(settings, /role="tab"/)
    assert.match(settings, /aria-selected=\{/)
    assert.match(settings, /aria-controls=\{`settings-panel-\$\{tab\.id\}`\}/)
    assert.match(settings, /data-testid=\{`settings-tab-\$\{tab\.id\}`\}/)
    assert.match(settings, /data-testid=\{`settings-group-\$\{group\.id\}`\}/)
    assert.match(settings, /uppercase/)
    assert.match(settings, /data-testid="settings-pane-title"/)
    assert.match(settings, /data-testid="settings-pane-subtitle"/)
    assert.match(settings, /role="tabpanel"/)
    assert.match(settings, /data-testid="settings-panel"/)
    assert.match(settings, /data-testid="settings-no-matches"/)
  })

  it('moves between tabs with arrow keys and keeps focus on the selected tab', () => {
    assert.match(settings, /settingsNavTarget\(/)
    assert.match(settings, /onKeyDown=\{/)
    assert.match(settings, /preventDefault\(\)/)
    assert.match(settings, /\.focus\(\)/)
    assert.match(settings, /tabIndex=\{/)
  })

  it('turns the sidebar into a phone list that opens one section at a time with a clear Back', () => {
    assert.match(settings, /useMediaQuery\('\(max-width: 640px\)'\)/)
    assert.match(settings, /data-testid="settings-phone-list"/)
    assert.match(settings, /data-testid="settings-phone-back"/)
    assert.match(settings, /aria-label="Back to settings sections"/)
    assert.match(settings, />Back</)
    assert.match(settings, /min-h-\[44px\]/)
    assert.match(settings, /setPhoneView\('list'\)/)
    assert.match(settings, /setPhoneView\('detail'\)/)
  })

  it('wraps row controls and the version/refresh internals inside their cards', () => {
    assert.match(settings, /ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-1\.5/)
    assert.match(settings, /font-mono text-\[11px\] break-words text-muted-foreground" data-testid="settings-internals"/)
  })

  it('keeps every existing section and control testid in its new functional tab', () => {
    assert.match(settings, /data-testid="general-section"/)
    assert.match(settings, /aria-label="General"/)
    assert.match(settings, /data-testid="sidebar-layout-section"/)
    assert.match(settings, /aria-label="Workspace & Layout"/)
    assert.match(settings, /data-testid="appearance-section"/)
    assert.match(settings, /data-testid="notifications-section"/)
    assert.match(settings, /data-testid="security-section"/)
    assert.match(settings, /data-testid="system-section"/)
    for (const testid of [
      'settings-distinct-themes',
      'settings-feed-auto-hide',
      'settings-enroll-passkey',
      'settings-passkey-status',
      'settings-internals',
      'settings-timezone',
      'settings-telemetry',
      'settings-layout-current-tier',
    ]) {
      assert.match(settings, new RegExp(`data-testid="${testid}"`), `missing ${testid}`)
    }
    assert.match(settings, /data-testid=\{`settings-layout-tier-\$\{tier\}`\}/)
    assert.match(settings, /data-testid=\{`settings-reset-layout-\$\{tier\}`\}/)
    assert.match(settings, /PushAlertCard/)
    assert.match(settings, /Saved on this device\./)
    assert.match(settings, /Active workers display/)
    assert.match(settings, /Feed rail auto-hide/)
    assert.match(settings, /Per-viewport layout/)
    assert.match(settings, /Colour scheme/)
    assert.match(settings, /Pane tint/)
    assert.match(settings, /Distinct theme per column/)
    assert.match(settings, /Transcript text size/)
    assert.match(settings, /Passkey enrolled/)
    assert.match(settings, /Board timezone/)
    assert.match(settings, /Usage telemetry/)
    assert.doesNotMatch(settings, /localStorage/)
  })

  it('keeps the active panel mounted alone so switching tabs cannot jump the modal height', () => {
    assert.match(settings, /activeTab &&/)
    assert.match(settings, /<AppearanceSection/)
    assert.match(settings, /<GeneralSection/)
    assert.match(settings, /<NotificationsSection/)
    assert.match(settings, /<SecuritySection/)
    assert.match(settings, /<WorkspaceLayoutSection/)
    assert.match(settings, /<SystemSection/)
  })
})
