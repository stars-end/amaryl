import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Activity,
  Bell,
  ChevronLeft,
  ChevronRight,
  Fingerprint,
  LayoutGrid,
  Palette,
  Search,
  SlidersHorizontal,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { exportTelemetry, wipeTelemetry } from '../api'
import { ModalDialog } from '../components/ModalDialog'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { useTranscriptSize, TRANSCRIPT_SIZE_OPTIONS, type TranscriptSize } from '../hooks/transcriptSize'
import type { Appearance } from '../hooks/appearance'
import type { WebPushHandle } from '../hooks/useWebPush'
import { SCHEME_LABELS, SCHEMES, TINT_LABELS, TINT_LEVELS, type PaneTint, type SchemeName } from '../lib/schemes'
import { TIERS, defaultProfile, type LayoutTier } from '../sessions/layoutProfiles'
import type { Panes } from '../sessions/usePanes'
import type { InternalsInfo, TelemetryStatus } from '../types'
import { getDisplayTimeZone } from '../utils/time'
import { useRailPrefs } from './ActiveWorkers'
import { PushAlertCard } from './PushNotificationControl'
import {
  SETTINGS_TABS,
  SETTINGS_TAB_GROUPS,
  filterSettingsTabs,
  resolveActiveSettingsTab,
  settingsNavTarget,
  type SettingsTab,
  type SettingsTabId,
} from './settingsTabs'
import { workersDisplayMode, type WorkersDisplayMode } from './sidebarRailModel'

interface SettingsDialogProps {
  open: boolean
  onClose: () => void
  appearance: Appearance
  onAppearanceChange: (patch: Partial<Appearance>) => void
  panes: Panes
  isPhone: boolean
  feedAutoHide: boolean
  onFeedAutoHideChange: (next: boolean) => void
  passkey: boolean
  passkeyEnrolled: boolean
  onEnroll: () => void
  webPush: WebPushHandle
  notificationsEnabled: boolean
  chimeEnabled: boolean
  onToggleNotifications: () => void
  onToggleChime: () => void
  internals?: InternalsInfo
  demo: boolean
  authMode: string
  telemetry?: { status: TelemetryStatus | null; onWiped?: () => void }
}

const TAB_ICONS: Record<SettingsTabId, typeof SlidersHorizontal> = {
  general: SlidersHorizontal,
  layout: LayoutGrid,
  appearance: Palette,
  notifications: Bell,
  security: Fingerprint,
  system: Activity,
}

const segment = (on: boolean) =>
  cn(
    'cursor-pointer rounded-sm border px-2 py-1 text-[11px] transition-colors',
    on
      ? 'border-[var(--color-accent-border)] bg-[var(--accent-ink-bg)] font-medium text-foreground'
      : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
  )

const segmentGroup = 'flex flex-wrap items-center gap-1'

function SettingsHeading({ children }: { children: ReactNode }) {
  return (
    <h3 className="m-0 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
      {children}
    </h3>
  )
}

function SettingsCard({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('overflow-hidden rounded-lg border border-border bg-card', className)}>{children}</div>
}

function SettingsRow({
  title,
  description,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3">
      <div className="min-w-0 flex-1 basis-56">
        <span className="text-xs font-medium text-foreground">{title}</span>
        {description !== undefined && (
          <p className="m-0 mt-0.5 text-[11px] leading-4 text-muted-foreground">{description}</p>
        )}
      </div>
      {children !== undefined && (
        <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-1.5">{children}</div>
      )}
    </div>
  )
}

function DeviceNote() {
  return <p className="m-0 text-[11px] text-muted-foreground">Saved on this device.</p>
}

function SettingsSearch({
  value,
  onChange,
}: {
  value: string
  onChange: (next: string) => void
}) {
  return (
    <div className="relative">
      <Search
        size={12}
        className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground"
        aria-hidden
      />
      <Input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Filter settings"
        aria-label="Filter settings"
        data-testid="settings-search"
        autoComplete="off"
        spellCheck={false}
        className="h-7 pl-7 text-xs"
      />
    </div>
  )
}

function GeneralSection({
  workersMode,
  onWorkersModeChange,
  feedAutoHide,
  onFeedAutoHideChange,
}: {
  workersMode: WorkersDisplayMode
  onWorkersModeChange: (next: WorkersDisplayMode) => void
  feedAutoHide: boolean
  onFeedAutoHideChange: (next: boolean) => void
}): ReactNode {
  return (
    <section className="flex flex-col gap-3" aria-label="General" data-testid="general-section">
      <SettingsHeading>Sidebar &amp; feed</SettingsHeading>
      <SettingsCard className="divide-y divide-border">
        <SettingsRow
          title="Active workers display"
          description="Needs attention only folds the rail to its summary plus exception rows; All lists every running worker."
        >
          <div className={segmentGroup} role="radiogroup" aria-label="Active workers display">
            <button
              type="button"
              role="radio"
              aria-checked={workersMode === 'attention'}
              data-workers-display="attention"
              className={segment(workersMode === 'attention')}
              onClick={() => onWorkersModeChange('attention')}
            >
              Needs attention only
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={workersMode === 'all'}
              data-workers-display="all"
              className={segment(workersMode === 'all')}
              onClick={() => onWorkersModeChange('all')}
            >All</button>
          </div>
        </SettingsRow>
        <SettingsRow
          title="Feed rail auto-hide"
          description="Clicking outside the rail closes it below 1600px. Escape always closes it."
        >
          <Switch
            checked={feedAutoHide}
            onCheckedChange={onFeedAutoHideChange}
            aria-label="Auto-hide the feed rail"
            data-testid="settings-feed-auto-hide"
          />
        </SettingsRow>
      </SettingsCard>
      <DeviceNote />
    </section>
  )
}

const TIER_LABELS: Record<LayoutTier, string> = {
  ultrawide: 'Ultrawide',
  laptop: 'Laptop',
  phone: 'Phone',
}

function WorkspaceLayoutSection({ panes }: { panes: Panes }): ReactNode {
  // Never read storage here: App and the Sidebar own the stores; this section only edits them.
  const layoutDefault = (tier: LayoutTier) => {
    const visible = defaultProfile(tier).visible
    return visible === 1 ? 'Single column default' : `${visible}×1 columns default`
  }
  return (
    <section
      className="flex flex-col gap-3"
      aria-label="Workspace & Layout"
      data-testid="sidebar-layout-section"
    >
      <SettingsHeading>Workspace &amp; Layout</SettingsHeading>
      <SettingsCard>
        <div className="px-3.5 py-3">
          <span className="text-xs font-medium text-foreground">Per-viewport layout</span>
          <p className="m-0 mt-0.5 text-[11px] leading-4 text-muted-foreground">
            Each screen size remembers its own panes. Reset one tier to its default without touching the others.
          </p>
          <div className="mt-2.5 flex flex-col gap-1.5">
            {TIERS.map((tier) => (
              <div
                key={tier}
                className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted px-2.5 py-2"
                data-testid={`settings-layout-tier-${tier}`}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="text-xs font-medium text-foreground">{TIER_LABELS[tier]}</span>
                  <span className="text-[11px] text-muted-foreground">{layoutDefault(tier)}</span>
                  {panes.tier === tier && (
                    <span
                      className="rounded-sm border border-[var(--color-accent-border)] bg-[var(--accent-ink-bg)] px-1 text-[10px] font-medium text-foreground"
                      data-testid="settings-layout-current-tier"
                    >
                      Current
                    </span>
                  )}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid={`settings-reset-layout-${tier}`}
                  onClick={() => panes.resetLayout(tier)}
                >
                  Reset
                </Button>
              </div>
            ))}
          </div>
        </div>
      </SettingsCard>
      <DeviceNote />
    </section>
  )
}

function AppearanceSection({
  scheme,
  paneTint,
  onChange,
  distinctThemes,
  onToggleDistinctThemes,
  canDistinctThemes,
  transcriptSize,
  onTranscriptSizeChange,
}: {
  scheme: string
  paneTint: string
  onChange: (patch: { scheme?: SchemeName; paneTint?: PaneTint }) => void
  distinctThemes: boolean
  onToggleDistinctThemes: () => void
  canDistinctThemes: boolean
  transcriptSize: TranscriptSize
  onTranscriptSizeChange: (next: TranscriptSize) => void
}): ReactNode {
  return (
    <section className="flex flex-col gap-3" aria-label="Appearance" data-testid="appearance-section">
      <SettingsHeading>Theme &amp; tint</SettingsHeading>
      <SettingsCard className="divide-y divide-border">
        <SettingsRow
          title="Colour scheme"
          description="The palette applied across every surface and pane."
        >
          <div className={segmentGroup} role="radiogroup" aria-label="Colour scheme">
            {SCHEMES.map((name) => (
              <button
                key={name}
                type="button"
                role="radio"
                aria-checked={scheme === name}
                data-swatch={name}
                className={segment(scheme === name)}
                onClick={() => onChange({ scheme: name })}
              >
                {SCHEME_LABELS[name]}
              </button>
            ))}
          </div>
        </SettingsRow>
        <SettingsRow
          title="Pane tint"
          description="Tint pane surfaces so columns stay visually separate without changing the scheme."
        >
          <div className={segmentGroup} role="radiogroup" aria-label="Pane tint">
            {TINT_LEVELS.map((level) => (
              <button
                key={level.id}
                type="button"
                role="radio"
                aria-checked={paneTint === level.id}
                className={segment(paneTint === level.id)}
                onClick={() => onChange({ paneTint: level.id })}
              >
                {TINT_LABELS[level.id]}
              </button>
            ))}
          </div>
        </SettingsRow>
        <SettingsRow
          title="Distinct theme per column"
          description={
            canDistinctThemes
              ? 'Each column keeps its own palette. On by default on multi-column desktop.'
              : 'Available on desktop with more than one column.'
          }
        >
          <Switch
            checked={distinctThemes}
            onCheckedChange={() => {
              if (canDistinctThemes) onToggleDistinctThemes()
            }}
            disabled={!canDistinctThemes}
            aria-label="Distinct theme per column"
            data-testid="settings-distinct-themes"
          />
        </SettingsRow>
      </SettingsCard>
      <SettingsHeading>Transcript</SettingsHeading>
      <SettingsCard>
        <SettingsRow
          title="Transcript text size"
          description="Reading size for transcript text on this device."
        >
          <div className={segmentGroup} role="radiogroup" aria-label="Transcript text size">
            {TRANSCRIPT_SIZE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={transcriptSize === opt.id}
                data-transcript-size={opt.id}
                title={opt.title}
                className={segment(transcriptSize === opt.id)}
                onClick={() => onTranscriptSizeChange(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </SettingsRow>
      </SettingsCard>
      <DeviceNote />
    </section>
  )
}

function NotificationsSection({
  webPush,
  notificationsEnabled,
  chimeEnabled,
  onToggleNotifications,
  onToggleChime,
}: {
  webPush: WebPushHandle
  notificationsEnabled: boolean
  chimeEnabled: boolean
  onToggleNotifications: () => void
  onToggleChime: () => void
}): ReactNode {
  return (
    <section className="flex flex-col gap-3" aria-label="Notifications" data-testid="notifications-section">
      <SettingsHeading>Push alerts</SettingsHeading>
      <PushAlertCard
        webPush={webPush}
        notificationsEnabled={notificationsEnabled}
        chimeEnabled={chimeEnabled}
        onToggleNotifications={onToggleNotifications}
        onToggleChime={onToggleChime}
      />
      <DeviceNote />
    </section>
  )
}

function SecuritySection({
  passkey,
  passkeyEnrolled,
  onEnroll,
}: {
  passkey: boolean
  passkeyEnrolled: boolean
  onEnroll: () => void
}): ReactNode {
  return (
    <section className="flex flex-col gap-3" aria-label="Security" data-testid="security-section">
      <SettingsHeading>Passkey</SettingsHeading>
      <SettingsCard>
        <SettingsRow
          title="Passkey"
          description={
            <span data-testid="settings-passkey-status">
              {!passkey
                ? 'Passkey sign-in is disabled on this board.'
                : passkeyEnrolled
                  ? 'Passkey enrolled — writes are signed on this device.'
                  : 'No passkey enrolled yet — run amaryl web enroll for a token.'}
            </span>
          }
        >
          {passkey && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="settings-enroll-passkey"
              onClick={onEnroll}
            >
              <Fingerprint size={12} aria-hidden />
              <span>Enroll a passkey</span>
            </Button>
          )}
        </SettingsRow>
      </SettingsCard>
    </section>
  )
}

/** Local usage telemetry controls, moved from the Shortcuts dialog into Settings > System. */
function TelemetrySection({
  status,
  onWiped,
}: {
  status: TelemetryStatus | null
  onWiped?: () => void
}): ReactNode {
  const [exported, setExported] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const enabled = status?.enabled === true
  let downloadUrl = ''
  if (exported) downloadUrl = URL.createObjectURL(new Blob([exported], { type: 'application/json' }))
  useEffect(() => () => {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl)
  }, [downloadUrl])
  return (
    <section
      className="flex flex-col gap-2 rounded-lg border border-border bg-card px-3.5 py-3 text-xs"
      aria-label="Usage telemetry"
      data-testid="settings-telemetry"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">Usage telemetry</span>
        <span className="font-mono text-[11px] text-muted-foreground">{enabled ? 'on' : 'off'}</span>
      </div>
      <p className="m-0 text-muted-foreground">
        Counts which views you open, for how long, and which actions you take. Stored only on this computer for{' '}
        {status?.retention_days ?? 90} days. No page contents, titles, or addresses leave this device.
        {!enabled && (status?.demo ? ' Off in demo mode.' : ' Off (AMARYL_UI_TELEMETRY=0).')}
      </p>
      {enabled && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={() => {
              setError(null)
              void exportTelemetry()
                .then((data) => setExported(JSON.stringify(data, null, 2)))
                .catch((e: Error) => setError(e.message))
            }}
          >
            Export my data
          </Button>
          {exported && (
            <a href={downloadUrl} download="amaryl-ui-telemetry.json" className="text-[var(--color-accent-ink)] underline">
              Download
            </a>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 text-xs"
            onClick={() => {
              setError(null)
              void wipeTelemetry()
                .then(() => {
                  setExported(null)
                  onWiped?.()
                })
                .catch((e: Error) => setError(e.message))
            }}
          >
            Wipe stored events
          </Button>
        </div>
      )}
      {error && <p className="m-0 text-destructive">{error}</p>}
    </section>
  )
}

function SystemSection({
  internals,
  demo,
  authMode,
  telemetry,
}: {
  internals?: InternalsInfo
  demo: boolean
  authMode: string
  telemetry?: { status: TelemetryStatus | null; onWiped?: () => void }
}): ReactNode {
  const refresh = internals
    ? `asks every ${internals.refresh_seconds ?? 15}s, board every ${internals.full_refresh_seconds ?? 60}s`
    : 'refresh cadence unavailable'
  return (
    <section className="flex flex-col gap-3" aria-label="System" data-testid="system-section">
      <SettingsHeading>Diagnostics</SettingsHeading>
      <SettingsCard className="divide-y divide-border">
        <SettingsRow title="Version &amp; refresh">
          <span className="font-mono text-[11px] break-words text-muted-foreground" data-testid="settings-internals">
            {`Amaryl ${internals?.version || ''} · ${demo ? 'demo' : 'live'} · auth ${authMode} · ${refresh}`}
          </span>
        </SettingsRow>
        <SettingsRow title="Board timezone">
          <span className="font-mono text-[11px] text-muted-foreground" data-testid="settings-timezone">
            {getDisplayTimeZone()}
          </span>
        </SettingsRow>
      </SettingsCard>
      {telemetry && (
        <>
          <SettingsHeading>Telemetry</SettingsHeading>
          <TelemetrySection status={telemetry.status} onWiped={telemetry.onWiped} />
        </>
      )}
    </section>
  )
}

function SettingsPaneHeader({ tab, leading }: { tab: SettingsTab; leading?: ReactNode }) {
  return (
    <header className="flex flex-col gap-1 border-b border-border px-4 py-3">
      {leading}
      <h2 className="m-0 text-sm font-semibold text-foreground" data-testid="settings-pane-title">
        {tab.label}
      </h2>
      <p className="m-0 text-xs text-muted-foreground" data-testid="settings-pane-subtitle">
        {tab.subtitle}
      </p>
    </header>
  )
}

function SettingsPanel({
  tab,
  labelledBy,
  children,
}: {
  tab: SettingsTab
  labelledBy?: string
  children: ReactNode
}) {
  return (
    <div
      role="tabpanel"
      id={`settings-panel-${tab.id}`}
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : tab.label}
      data-testid="settings-panel"
      className="focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {children}
    </div>
  )
}

/** One Settings dialog for the whole app: opaque modal above every view and the phone sheet. */
export function SettingsDialog({
  open,
  onClose,
  appearance,
  onAppearanceChange,
  panes,
  isPhone,
  feedAutoHide,
  onFeedAutoHideChange,
  passkey,
  passkeyEnrolled,
  onEnroll,
  webPush,
  notificationsEnabled,
  chimeEnabled,
  onToggleNotifications,
  onToggleChime,
  internals,
  demo,
  authMode,
  telemetry,
}: SettingsDialogProps) {
  const isCompact = useMediaQuery('(max-width: 640px)')
  const [transcriptSize, setTranscriptSize] = useTranscriptSize()
  const [railPrefs, toggleRailPref] = useRailPrefs()
  const workersMode = workersDisplayMode(railPrefs)
  const onWorkersModeChange = (next: WorkersDisplayMode) => toggleRailPref('workers', next === 'all')
  const canDistinctThemes = !isPhone && panes.layout.visible > 1
  const [activeTabId, setActiveTabId] = useState<SettingsTabId>('general')
  const [query, setQuery] = useState('')
  const [phoneView, setPhoneView] = useState<'list' | 'detail'>('list')
  const tabRefs = useRef<Partial<Record<SettingsTabId, HTMLButtonElement | null>>>({})
  const phoneBackRef = useRef<HTMLButtonElement | null>(null)
  const previousPhoneView = useRef<'list' | 'detail'>('list')
  const filteredTabs = useMemo(() => filterSettingsTabs(query, SETTINGS_TABS), [query])
  const activeTab = resolveActiveSettingsTab(activeTabId, filteredTabs)

  useEffect(() => {
    if (!open) {
      setActiveTabId('general')
      setQuery('')
      setPhoneView('list')
    }
  }, [open])

  useEffect(() => {
    if (!isCompact) {
      previousPhoneView.current = phoneView
      return
    }
    if (phoneView === 'detail') {
      phoneBackRef.current?.focus()
    } else if (previousPhoneView.current === 'detail') {
      tabRefs.current[activeTabId]?.focus()
    }
    previousPhoneView.current = phoneView
  }, [isCompact, phoneView, activeTabId])

  const selectTab = (id: SettingsTabId) => {
    setActiveTabId(id)
    if (isCompact) setPhoneView('detail')
  }

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentId: SettingsTabId) => {
    const targetId = settingsNavTarget(
      currentId,
      event.key,
      filteredTabs.map((tab) => tab.id),
    )
    if (!targetId) return
    event.preventDefault()
    setActiveTabId(targetId as SettingsTabId)
    tabRefs.current[targetId as SettingsTabId]?.focus()
  }

  const renderTabNav = (compact: boolean) => (
    <>
      {SETTINGS_TAB_GROUPS.map((group) => {
        const tabs = filteredTabs.filter((tab) => tab.group === group.id)
        if (tabs.length === 0) return null
        return (
          <div key={group.id} role="presentation" className="flex flex-col gap-0.5 pb-2 last:pb-0">
            <div
              className="px-2 pt-1 pb-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase"
              data-testid={`settings-group-${group.id}`}
            >
              {group.label}
            </div>
            {tabs.map((tab) => {
              const Icon = TAB_ICONS[tab.id]
              const selected = activeTab?.id === tab.id
              return (
                <button
                  key={tab.id}
                  ref={(element) => {
                    tabRefs.current[tab.id] = element
                  }}
                  type="button"
                  role="tab"
                  id={`settings-tab-${tab.id}`}
                  aria-selected={selected}
                  aria-controls={`settings-panel-${tab.id}`}
                  tabIndex={selected ? 0 : -1}
                  data-testid={`settings-tab-${tab.id}`}
                  data-active={selected ? 'true' : 'false'}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md text-left text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                    compact ? 'min-h-[44px] px-3 py-2.5' : 'min-h-8 px-2 py-1.5',
                    selected
                      ? 'bg-accent text-foreground'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                  onClick={() => selectTab(tab.id)}
                  onKeyDown={(event) => onTabKeyDown(event, tab.id)}
                >
                  <Icon size={compact ? 16 : 14} className="shrink-0" aria-hidden />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{tab.label}</span>
                    {compact && (
                      <span className="truncate text-[11px] font-normal text-muted-foreground">{tab.subtitle}</span>
                    )}
                  </span>
                  {compact && <ChevronRight size={14} className="shrink-0 text-muted-foreground" aria-hidden />}
                </button>
              )
            })}
          </div>
        )
      })}
    </>
  )

  const renderPanel = (tab: SettingsTab) => {
    switch (tab.id) {
      case 'general':
        return (
          <GeneralSection
            workersMode={workersMode}
            onWorkersModeChange={onWorkersModeChange}
            feedAutoHide={feedAutoHide}
            onFeedAutoHideChange={onFeedAutoHideChange}
          />
        )
      case 'layout':
        return <WorkspaceLayoutSection panes={panes} />
      case 'appearance':
        return (
          <AppearanceSection
            scheme={appearance.scheme}
            paneTint={appearance.paneTint}
            onChange={onAppearanceChange}
            distinctThemes={panes.distinctThemes}
            onToggleDistinctThemes={panes.toggleDistinctColumnThemes}
            canDistinctThemes={canDistinctThemes}
            transcriptSize={transcriptSize}
            onTranscriptSizeChange={setTranscriptSize}
          />
        )
      case 'notifications':
        return (
          <NotificationsSection
            webPush={webPush}
            notificationsEnabled={notificationsEnabled}
            chimeEnabled={chimeEnabled}
            onToggleNotifications={onToggleNotifications}
            onToggleChime={onToggleChime}
          />
        )
      case 'security':
        return <SecuritySection passkey={passkey} passkeyEnrolled={passkeyEnrolled} onEnroll={onEnroll} />
      case 'system':
        return <SystemSection internals={internals} demo={demo} authMode={authMode} telemetry={telemetry} />
    }
  }

  const emptyMatches = (
    <p className="m-0 px-2 py-3 text-[11px] text-muted-foreground" data-testid="settings-no-matches">
      No settings match "{query.trim()}".
    </p>
  )

  return (
    <ModalDialog
      size="xl"
      title="Settings"
      subtitle="Device preferences and workspace defaults."
      open={open}
      onClose={onClose}
      contentClassName="h-[min(640px,calc(100dvh-48px))]"
      bodyClassName="flex min-h-0 flex-1 overflow-hidden p-0"
    >
      {isCompact ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="settings-dialog">
          {phoneView === 'list' || !activeTab ? (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="settings-phone-list">
              <div className="border-b border-border p-3">
                <SettingsSearch value={query} onChange={setQuery} />
              </div>
              <div
                role="tablist"
                aria-orientation="vertical"
                aria-label="Settings sections"
                data-testid="settings-sidebar"
                className="min-h-0 flex-1 overflow-y-auto px-2 py-2"
              >
                {filteredTabs.length === 0 ? emptyMatches : renderTabNav(true)}
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="settings-phone-detail">
              <SettingsPaneHeader
                tab={activeTab}
                leading={
                  <button
                    ref={phoneBackRef}
                    type="button"
                    onClick={() => setPhoneView('list')}
                    data-testid="settings-phone-back"
                    aria-label="Back to settings sections"
                    className="-ml-1.5 inline-flex min-h-[44px] w-fit items-center gap-1 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <ChevronLeft size={14} aria-hidden />
                    <span>Back</span>
                  </button>
                }
              />
              <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4" data-testid="settings-detail">
                <SettingsPanel tab={activeTab}>{renderPanel(activeTab)}</SettingsPanel>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1" data-testid="settings-dialog">
          <aside
            className="flex w-[216px] shrink-0 flex-col border-r border-border bg-muted/40"
            data-testid="settings-sidebar"
          >
            <div className="border-b border-border p-2.5">
              <SettingsSearch value={query} onChange={setQuery} />
            </div>
            <div
              role="tablist"
              aria-orientation="vertical"
              aria-label="Settings sections"
              className="min-h-0 flex-1 overflow-y-auto px-2 py-2"
            >
              {filteredTabs.length === 0 ? emptyMatches : renderTabNav(false)}
            </div>
          </aside>
          {activeTab && (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <SettingsPaneHeader tab={activeTab} />
              <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4" data-testid="settings-detail">
                <SettingsPanel tab={activeTab} labelledBy={`settings-tab-${activeTab.id}`}>
                  {renderPanel(activeTab)}
                </SettingsPanel>
              </div>
            </div>
          )}
          {!activeTab && (
            <div
              className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
              data-testid="settings-empty"
            >
              <p className="m-0 text-xs font-medium text-foreground">No matching settings</p>
              <p className="m-0 text-[11px] text-muted-foreground">Try a different word, or clear the filter.</p>
            </div>
          )}
        </div>
      )}
    </ModalDialog>
  )
}
