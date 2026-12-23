import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

describe('unified Settings modal shell (slice: Appearance + openers)', () => {
  it('renders the Appearance section inside one opaque ModalDialog that stacks above the phone sheet', () => {
    const settings = read('../src/shell/SettingsDialog.tsx')
    assert.match(settings, /from '\.\.\/components\/ModalDialog'/)
    assert.match(settings, /<ModalDialog[\s\S]*?size="xl"[\s\S]*?title="Settings"[\s\S]*?open=\{open\}[\s\S]*?onClose=\{onClose\}/)
    assert.match(settings, /data-testid="settings-dialog"/)
    assert.match(settings, /contentClassName="h-\[min\(640px,calc\(100dvh-48px\)\)\]"/)
    assert.match(settings, /bodyClassName="flex min-h-0 flex-1 overflow-hidden p-0"/)

    const modal = read('../src/components/ModalDialog.tsx')
    assert.match(modal, /Dialog open=\{open\} onOpenChange=/)
    assert.match(modal, /onOpenAutoFocus=\{handleOpenAutoFocus\}/)

    const dialog = read('../src/components/ui/dialog.tsx')
    assert.match(dialog, /DialogPrimitive\.Root/)
    assert.match(dialog, /DialogPrimitive\.Overlay/)
    assert.match(dialog, /DialogPrimitive\.Content/)
    const zOf = (marker: string) =>
      Number(/z-(\d+)/.exec(dialog.slice(dialog.indexOf(marker), dialog.indexOf(marker) + 400))?.[1])
    assert.equal(zOf('data-slot="dialog-overlay"'), 80)
    assert.equal(zOf('data-slot="dialog-content"'), 80)
    assert.match(dialog, /bg-popover/)

    const app = read('../src/App.tsx')
    const sheetZ = Number(/am-sheet[^"]*z-(\d+)/.exec(app)?.[1])
    assert.ok(sheetZ > 0 && sheetZ < 80, `phone sheet z-${sheetZ} sits under the z-80 dialog`)
  })

  it('reuses the device appearance, column-theme and transcript-size preferences', () => {
    const settings = read('../src/shell/SettingsDialog.tsx')
    assert.match(settings, /SCHEME_LABELS, SCHEMES, TINT_LABELS, TINT_LEVELS/)
    assert.match(settings, /data-testid="appearance-section"/)
    assert.match(settings, /role="radiogroup" aria-label="Colour scheme"/)
    assert.match(settings, /role="radiogroup" aria-label="Pane tint"/)
    assert.match(settings, /data-swatch=\{name\}/)
    assert.match(settings, /Saved on this device\./)

    // Distinct theme per column rides on the pane layout store, gated to multi-column desktop.
    assert.match(settings, /Distinct theme per column/)
    assert.match(settings, /panes\.distinctThemes/)
    assert.match(settings, /panes\.toggleDistinctColumnThemes/)
    assert.match(settings, /!isPhone && panes\.layout\.visible > 1/)

    // Transcript text size uses the shared persisted hook and its S/M/L labels.
    assert.match(settings, /useTranscriptSize/)
    assert.match(settings, /TRANSCRIPT_SIZE_OPTIONS/)
    assert.match(settings, /Transcript text size/)
    assert.doesNotMatch(settings, /localStorage/)

    // The dialog reads appearance state through props rather than a second local copy.
    assert.match(settings, /appearance: Appearance/)
    assert.match(settings, /onAppearanceChange: \(patch: Partial<Appearance>\) => void/)

    const app = read('../src/App.tsx')
    assert.match(
      app,
      /<SettingsDialog[\s\S]*?open=\{settingsOpen\}[\s\S]*?onClose=\{\(\) => setSettingsOpen\(false\)\}[\s\S]*?appearance=\{appearance\}[\s\S]*?onAppearanceChange=\{handleAppearanceChange\}[\s\S]*?panes=\{panes\}[\s\S]*?isPhone=\{isPhone\}/,
    )
  })

  it('moves the Appearance controls out of the Shortcuts dialog without duplicating them', () => {
    const dialogs = read('../src/dialogs/ActionDialogs.tsx')
    assert.doesNotMatch(dialogs, /function AppearanceSection/)
    assert.doesNotMatch(dialogs, /SCHEME_LABELS, SCHEMES, TINT_LABELS, TINT_LEVELS/)
    assert.doesNotMatch(dialogs, /<AppearanceSection/)
  })
})

describe('Settings openers', () => {
  it('replaces the sidebar footer fingerprint enroll button with one Settings gear', () => {
    const sidebar = read('../src/shell/Sidebar.tsx')
    assert.match(sidebar, /import\s*\{[\s\S]*?\bSettings\b[\s\S]*?\}\s*from 'lucide-react'/)
    assert.doesNotMatch(sidebar, /\bFingerprint\b/)
    assert.doesNotMatch(sidebar, /onEnroll/)
    assert.doesNotMatch(sidebar, /Enroll a passkey/)
    assert.match(sidebar, /onSettings: \(\) => void/)
    assert.match(sidebar, /aria-label="Settings"/)
    assert.match(sidebar, /data-testid="settings-open-footer"/)
    assert.match(sidebar, /data-testid="settings-open-footer"[\s\S]{0,160}onClick=\{props\.onSettings\}/)
    // The existing Sync and Help controls stay in the footer.
    assert.match(sidebar, /aria-label="Sync now"/)
    assert.match(sidebar, /aria-label="Shortcuts and help"/)
  })

  it('closes the phone sheet before opening Settings and wires the sidebar onSettings opener', () => {
    const app = read('../src/App.tsx')
    assert.match(app, /const \[settingsOpen, setSettingsOpen\] = useState\(false\)/)
    assert.match(
      app,
      /const openSettings = useCallback\(\(\) => \{[\s\S]{0,300}?setSheetOpen\(false\)[\s\S]{0,120}?setSettingsOpen\(true\)[\s\S]{0,40}?\}, \[\]\)/,
    )
    assert.match(app, /onSettings: openSettings/)
    assert.doesNotMatch(app, /onEnroll: \(\) => setEnroll/)
  })

  it('places a Settings gear in each view header right cluster on desktop', () => {
    // The Home inbox's header lives in the list component; the view forwards the opener.
    const inboxView = read('../src/inbox/UnifiedInboxView.tsx')
    assert.match(inboxView, /onSettings\?: \(\) => void/)
    // The split layout (Home) forwards the opener; the stacked one (the rail) sits under
    // chrome that already carries Settings and renders no title bar to put a gear in.
    assert.match(inboxView, /onSettings=\{stacked \? undefined : onSettings\}/)
    assert.match(inboxView, /titleBar=\{!stacked\}/)
    // The rail is always stacked, so it takes none of the bar's props and passes none on.
    const rail = read('../src/shell/InboxRail.tsx')
    assert.doesNotMatch(rail, /onSettings|onToggleFeed|webPush|unreadFeed|alertsCount/)
    assert.match(rail, /layout="stacked"/)
    const inbox = read('../src/inbox/UnifiedInboxList.tsx')
    assert.match(inbox, /onSettings\?: \(\) => void/)
    assert.match(inbox, /ml-auto hidden items-center gap-1 md:flex/)
    assert.match(inbox, /titleBar\?: boolean/)
    assert.match(inbox, /titleBar = true/)
    assert.match(inbox, /\{titleBar && \(\s*<div className="flex items-center gap-2 px-2 pb-2">\s*<h1 className="m-0 text-sm font-bold tracking-tight text-foreground">Home<\/h1>/)
    assert.match(inbox, /data-testid="settings-open-header"/)
    assert.match(inbox, /aria-label="Settings"/)
    assert.match(inbox, /import\s*\{[\s\S]*?\bSettings\b[\s\S]*?\}\s*from 'lucide-react'/)

    const issues = read('../src/views/IssuesView.tsx')
    assert.match(issues, /onSettings\?: \(\) => void/)
    assert.match(issues, /data-testid="settings-open-header"/)
    assert.match(issues, /aria-label="Settings"/)
    assert.match(issues, /import\s*\{[\s\S]*?\bSettings\b[\s\S]*?\}\s*from 'lucide-react'/)

    const fleet = read('../src/views/FleetView.tsx')
    assert.match(fleet, /onSettings\?: \(\) => void/)
    assert.match(fleet, /data-testid="settings-open-header"/)
    assert.match(fleet, /aria-label="Settings"/)
    assert.match(fleet, /import\s*\{[\s\S]*?\bSettings\b[\s\S]*?\}\s*from 'lucide-react'/)
  })

  it('places visible Settings gears in the SessionCanvas desktop toolbar and phone bars', () => {
    const canvas = read('../src/sessions/SessionCanvas.tsx')
    assert.match(canvas, /onSettings\?: \(\) => void/)
    assert.match(canvas, /import\s*\{[\s\S]*?\bSettings\b[\s\S]*?\}\s*from 'lucide-react'/)
    assert.match(canvas, /data-testid="settings-open-header"/)
    assert.match(canvas, /data-testid="settings-open-header-phone"/)
    assert.match(canvas, /aria-label="Settings"/)
  })

  it('passes the Settings opener to every top-level view and the phone top bar', () => {
    const app = read('../src/App.tsx')
    assert.match(app, /<UnifiedInboxView[\s\S]*?onSettings=\{openSettings\}/)
    assert.match(app, /<IssuesView[\s\S]*?onSettings=\{openSettings\}/)
    assert.match(app, /<FleetView[\s\S]*?onSettings=\{openSettings\}/)
    assert.match(app, /<SessionCanvas[\s\S]*?onSettings=\{openSettings\}/)
    const phoneBar = /am-phonebar[\s\S]*?<\/header>/.exec(app)?.[0] ?? ''
    assert.ok(phoneBar, 'phone top bar markup present')
    assert.match(phoneBar, /data-testid="settings-open-header-phone"/)
    assert.match(phoneBar, /aria-label="Settings"/)
    assert.match(phoneBar, /onClick=\{openSettings\}/)
  })
})

describe('Settings keyboard shortcut and Cmd+K command', () => {
  it('binds Cmd/Ctrl+, before the dialog-open guard and exposes a Settings palette command', () => {
    const app = read('../src/App.tsx')
    const comma = app.indexOf("e.key === ','")
    const guard = app.indexOf("document.querySelector('dialog[open]')")
    assert.ok(comma > 0, "missing Cmd/Ctrl+, gate on e.key === ','")
    assert.ok(guard > 0, 'missing dialog-open guard')
    assert.ok(comma < guard, 'Cmd/Ctrl+, must run before the dialog-open guard')
    const commaBlock = app.slice(Math.max(0, comma - 120), comma + 220)
    assert.match(commaBlock, /preventDefault\(\)/)
    assert.match(commaBlock, /openSettings\(\)/)

    assert.match(
      app,
      /id: 'act:settings'[\s\S]{0,240}?label: 'Settings'[\s\S]{0,160}?shortcut: '⌘,'[\s\S]{0,260}?run: \(\) => openSettings\(\)/,
    )
    // The Shortcuts command stays its own action.
    assert.match(app, /id: 'act:help'[\s\S]{0,120}?label: 'Keyboard shortcuts'[\s\S]{0,160}?run: \(\) => setHelpOpen\(true\)/)
  })
})

describe('Settings Notifications and Passkey sections', () => {
  it('splits push alerts into Notifications and passkey enrollment into Security, with no account switcher', () => {
    const settings = read('../src/shell/SettingsDialog.tsx')
    assert.match(settings, /from '\.\/PushNotificationControl'/)
    assert.match(settings, /data-testid="notifications-section"/)
    assert.match(settings, /aria-label="Notifications"/)
    assert.match(settings, /data-testid="security-section"/)
    assert.match(settings, /aria-label="Security"/)

    // Push status and controls: the full card, wired to the existing notification hook.
    assert.match(settings, /webPush: WebPushHandle/)
    assert.match(settings, /notificationsEnabled: boolean/)
    assert.match(settings, /chimeEnabled: boolean/)
    assert.match(settings, /onToggleNotifications: \(\) => void/)
    assert.match(settings, /onToggleChime: \(\) => void/)
    assert.match(
      settings,
      /<PushAlertCard[\s\S]*?webPush=\{webPush\}[\s\S]*?notificationsEnabled=\{notificationsEnabled\}[\s\S]*?chimeEnabled=\{chimeEnabled\}[\s\S]*?onToggleNotifications=\{onToggleNotifications\}[\s\S]*?onToggleChime=\{onToggleChime\}/,
    )

    // Passkey enrollment reuses the existing EnrollDialog handler; status follows the queue auth state.
    assert.match(settings, /passkey: boolean/)
    assert.match(settings, /passkeyEnrolled: boolean/)
    assert.match(settings, /onEnroll: \(\) => void/)
    assert.match(settings, /data-testid="settings-passkey-status"/)
    assert.match(settings, /Passkey enrolled/)
    assert.match(settings, /data-testid="settings-enroll-passkey"[\s\S]{0,160}onClick=\{onEnroll\}/)
    assert.match(settings, /Enroll a passkey/)

    // Switching Antigravity accounts is a quota/pool operation, not a device preference: the
    // switcher and its props have left Settings entirely.
    assert.doesNotMatch(settings, /AgyAccountSwitcher/)
    assert.doesNotMatch(settings, /agyAccounts|switchingAgyAccount|agySwitchError|onSwitchAgyAccount/)
    assert.doesNotMatch(settings, /AgyAccountsResponse/)
  })

  it('wires the section from App through existing state and handlers and removes the persistent Feed card', () => {
    const app = read('../src/App.tsx')
    const dialog = /<SettingsDialog[\s\S]*?\/>/.exec(app)?.[0] ?? ''
    assert.ok(dialog, 'SettingsDialog mount present')
    assert.match(dialog, /passkey=\{passkey\}/)
    assert.match(dialog, /passkeyEnrolled=\{Boolean\(queue\?\.passkey_enrolled\)\}/)
    assert.match(dialog, /onEnroll=\{\(\) => setEnroll\(\(s\) => \(\{ \.\.\.s, open: true \}\)\)\}/)
    assert.match(dialog, /webPush=\{webPush\}/)
    assert.match(dialog, /notificationsEnabled=\{notifications\.browserEnabled\}/)
    assert.match(dialog, /chimeEnabled=\{notifications\.chimeEnabled\}/)
    assert.match(dialog, /onToggleNotifications=\{\(\) => void notifications\.toggleBrowserNotifications\(\)\}/)
    assert.match(dialog, /onToggleChime=\{notifications\.toggleChime\}/)
    assert.doesNotMatch(dialog, /agyAccounts|switchingAgyAccount|agySwitchError|onSwitchAgyAccount/)

    const feed = read('../src/shell/FeedDrawer.tsx')
    assert.doesNotMatch(feed, /PushAlertCard/)
    assert.doesNotMatch(feed, /webPush\?: WebPushHandle/)

    const control = read('../src/shell/PushNotificationControl.tsx')
    assert.match(control, /data-testid="push-alert-card"/)
  })

  it('renders the Antigravity account switcher only in Fleet usage, not Settings, the sidebar usage card or the host popover', () => {
    const settings = read('../src/shell/SettingsDialog.tsx')
    assert.doesNotMatch(settings, /AgyAccountSwitcher/)
    assert.match(read('../src/views/FleetUsageView.tsx'), /<AgyAccountSwitcher/)
    for (const rel of [
      '../src/shell/UsageCard.tsx',
      '../src/shell/HostStatusPopover.tsx',
    ]) {
      assert.doesNotMatch(read(rel), /AgyAccountSwitcher/, `${rel} still renders the account switcher`)
    }
    // FleetView only forwards the props; the sidebar never learns about them.
    assert.doesNotMatch(read('../src/shell/Sidebar.tsx'), /onSwitchAgyAccount/)
    assert.match(read('../src/views/FleetView.tsx'), /onSwitchAgyAccount=\{onSwitchAgyAccount\}/)
  })
})

describe('Settings General and Workspace & Layout sections', () => {
  it('hosts active workers display, feed rail auto-hide in General and per-viewport layout resets in Workspace & Layout', () => {
    const settings = read('../src/shell/SettingsDialog.tsx')
    assert.match(settings, /data-testid="general-section"/)
    assert.match(settings, /aria-label="General"/)
    assert.match(settings, /data-testid="sidebar-layout-section"/)
    assert.match(settings, /aria-label="Workspace & Layout"/)
    assert.match(settings, /Workspace &amp; Layout/)

    // Active workers display reuses the existing rail fold store; Needs attention only is the default.
    assert.match(settings, /useRailPrefs/)
    assert.match(settings, /workersDisplayMode/)
    assert.match(settings, /role="radiogroup" aria-label="Active workers display"/)
    assert.match(settings, /data-workers-display="attention"/)
    assert.match(settings, /data-workers-display="all"/)
    assert.match(settings, /Needs attention only/)
    assert.match(settings, />All</)
    assert.doesNotMatch(settings, /localStorage/)

    // Feed rail auto-hide is a switch owned by App and persisted in feedDock.
    assert.match(settings, /feedAutoHide: boolean/)
    assert.match(settings, /onFeedAutoHideChange: \(next: boolean\) => void/)
    assert.match(settings, /Auto-hide the feed rail/)
    assert.match(settings, /data-testid="settings-feed-auto-hide"/)

    // Per-viewport defaults and a reset control for each tier.
    assert.match(settings, /from '\.\.\/sessions\/layoutProfiles'/)
    assert.match(settings, /TIERS\.map/)
    assert.match(settings, /defaultProfile\(tier\)/)
    assert.match(settings, /panes\.tier/)
    assert.match(settings, /panes\.resetLayout\(tier\)/)
    assert.match(settings, /data-testid=\{`settings-reset-layout-\$\{tier\}`\}/)
  })

  it('wires the section from App through the rail prefs, feed prefs and pane stores', () => {
    const settings = read('../src/shell/SettingsDialog.tsx')
    assert.match(settings, /feedAutoHide=\{feedAutoHide\}/)
    assert.match(settings, /onFeedAutoHideChange=\{onFeedAutoHideChange\}/)

    const app = read('../src/App.tsx')
    assert.match(app, /const \[feedAutoHide, setFeedAutoHide\] = useState\(\(\) => loadFeedAutoHide\(\)\)/)
    assert.match(app, /saveFeedAutoHide\(next\)/)
    assert.match(app, /feedAutoHide=\{feedAutoHide\}[\s\S]{0,160}onFeedAutoHideChange=\{updateFeedAutoHide\}/)
    assert.match(app, /<InboxRail[\s\S]*?autoHide=\{feedAutoHide\}/)

    // Same-tab changes from Settings reach the mounted sidebar without a reload.
    const active = read('../src/shell/ActiveWorkers.tsx')
    assert.match(active, /RAIL_PREFS_EVENT/)
    assert.match(active, /addEventListener\(RAIL_PREFS_EVENT, sync\)/)

    const rail = read('../src/shell/InboxRail.tsx')
    assert.match(rail, /autoHide\?: boolean/)
    assert.match(rail, /if \(!overlay \|\| !autoHide\) return/)
  })

  it('resets per-viewport layouts through usePanes using the pure reset helper', () => {
    const panes = read('../src/sessions/usePanes.ts')
    assert.match(panes, /resetLayout: \(tier: LayoutTier\) => void/)
    assert.match(panes, /resetProfile/)
    assert.match(panes, /const resetLayout = useCallback/)
    assert.match(panes, /setState\(initialSlotState\(/)
    assert.match(panes, /if \(tierRef\.current === targetTier\)/)
    assert.match(panes, /resetLayout,/)
  })
})

describe('Settings System section', () => {
  it('hosts board timezone, version/refresh internals and usage telemetry controls', () => {
    const settings = read('../src/shell/SettingsDialog.tsx')
    assert.match(settings, /data-testid="system-section"/)
    assert.match(settings, /aria-label="System"/)
    assert.match(read('../src/shell/settingsTabs.ts'), /label: 'Diagnostics & Telemetry'/)

    // Board timezone reads the configured display zone, never storage or a raw host clock.
    assert.match(settings, /from '\.\.\/utils\/time'/)
    assert.match(settings, /getDisplayTimeZone/)
    assert.match(settings, /Board timezone/)
    assert.match(settings, /data-testid="settings-timezone"/)

    // Version and refresh cadence internals live beside it.
    assert.match(settings, /internals\?: InternalsInfo/)
    assert.match(settings, /data-testid="settings-internals"/)
    assert.match(settings, /internals\?\.version/)
    assert.match(settings, /internals\.refresh_seconds \?\? 15/)
    assert.match(settings, /internals\.full_refresh_seconds \?\? 60/)
    assert.match(settings, /demo: boolean/)
    assert.match(settings, /authMode: string/)

    // Usage telemetry export/wipe moves here from the Shortcuts dialog.
    assert.match(settings, /exportTelemetry/)
    assert.match(settings, /wipeTelemetry/)
    assert.match(settings, /data-testid="settings-telemetry"/)
    assert.match(settings, /aria-label="Usage telemetry"/)
    assert.match(settings, /Export my data/)
    assert.match(settings, /Wipe stored events/)
    assert.doesNotMatch(settings, /localStorage/)
  })

  it('wires System state from App and leaves the Shortcuts dialog with keyboard shortcuts only', () => {
    const app = read('../src/App.tsx')
    const settings = /<SettingsDialog[\s\S]*?\/>/.exec(app)?.[0] ?? ''
    assert.ok(settings, 'SettingsDialog mount present')
    assert.match(settings, /internals=\{board\?\.internals\}/)
    assert.match(settings, /demo=\{!!queue\?\.demo\}/)
    assert.match(settings, /authMode=\{queue\?\.auth_mode \|\| 'webauthn'\}/)
    assert.match(settings, /telemetry=\{\{ status: telemetry\.status, onWiped: \(\) => setOverdue\(\[\]\) \}\}/)

    const help = /<HelpDialog[\s\S]*?\/>/.exec(app)?.[0] ?? ''
    assert.ok(help, 'HelpDialog mount present')
    assert.match(help, /open=\{helpOpen\}/)
    assert.match(help, /onClose=\{\(\) => setHelpOpen\(false\)\}/)
    assert.doesNotMatch(help, /internals=/)
    assert.doesNotMatch(help, /telemetry=/)
    assert.doesNotMatch(help, /authMode=/)

    const dialogs = read('../src/dialogs/ActionDialogs.tsx')
    assert.match(dialogs, /const SHORTCUTS:/)
    for (const gone of [
      /TelemetrySection/,
      /exportTelemetry/,
      /wipeTelemetry/,
      /getDisplayTimeZone/,
      /refresh_seconds/,
      /full_refresh_seconds/,
      /internals\?:/,
      /authMode/,
      /Screen \$\{screen\.width\}/,
      /Usage telemetry/,
      /Export my data/,
      /Wipe stored events/,
    ]) {
      assert.doesNotMatch(dialogs, gone, `Shortcuts dialog still carries ${gone}`)
    }
    assert.match(dialogs, /title="Shortcuts"/)
    assert.match(dialogs, /Keys work when focus is in Amaryl/)
  })
})

describe('Stacked ModalDialog Escape handling', () => {
  it('hands Escape from a lower Radix layer to the topmost ModalDialog', () => {
    const modal = read('../src/components/ModalDialog.tsx')
    assert.match(modal, /const openLayers: ModalLayer\[\] = \[\]/)
    assert.match(modal, /useLayoutEffect\(\(\) => \{\s*if \(!open\) return\s*const layer: ModalLayer[\s\S]*?openLayers\.push\(layer\)/)
    assert.match(modal, /const top = openLayers\[openLayers\.length - 1\]/)
    assert.match(modal, /if \(!top \|\| !layer \|\| top === layer\) return/)
    assert.match(modal, /event\.preventDefault\(\)\s*top\.close\(\)/)
    assert.equal((modal.match(/onEscapeKeyDown=\{handleEscapeKeyDown\}/g) ?? []).length, 2)
    assert.doesNotMatch(modal, /addEventListener\('keydown'/)
  })
})
