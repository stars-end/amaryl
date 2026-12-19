import { useEffect, useState, type ReactNode } from 'react'
import { Fingerprint } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { exportTelemetry, wipeTelemetry } from '../api'
import { AgyAccountSwitcher } from '../components/AgyAccountSwitcher'
import { ModalDialog } from '../components/ModalDialog'
import { useTranscriptSize, TRANSCRIPT_SIZE_OPTIONS, type TranscriptSize } from '../hooks/transcriptSize'
import type { Appearance } from '../hooks/appearance'
import type { WebPushHandle } from '../hooks/useWebPush'
import { SCHEME_LABELS, SCHEMES, TINT_LABELS, TINT_LEVELS, type PaneTint, type SchemeName } from '../lib/schemes'
import { TIERS, defaultProfile, type LayoutTier } from '../sessions/layoutProfiles'
import type { Panes } from '../sessions/usePanes'
import type { AgyAccountsResponse, InternalsInfo, TelemetryStatus } from '../types'
import { getDisplayTimeZone } from '../utils/time'
import { useRailPrefs } from './ActiveWorkers'
import { PushAlertCard } from './PushNotificationControl'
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
  agyAccounts?: AgyAccountsResponse | null
  switchingAgyAccount?: string | null
  agySwitchError?: string | null
  onSwitchAgyAccount?: (accountId: string) => Promise<void> | void
  internals?: InternalsInfo
  demo: boolean
  authMode: string
  telemetry?: { status: TelemetryStatus | null; onWiped?: () => void }
}

const segment = (on: boolean) =>
  cn(
    'cursor-pointer rounded-sm border px-2 py-1 text-[11px] transition-colors',
    on
      ? 'border-[var(--color-accent-border)] bg-[var(--accent-ink-bg)] font-medium text-foreground'
      : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
  )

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
  const legend = 'm-0 text-xs font-medium text-foreground'
  const group = 'flex flex-wrap items-center gap-1'
  return (
    <section
      className="flex flex-col gap-2 rounded-md border border-border bg-muted px-2.5 py-2 text-xs"
      aria-label="Appearance"
      data-testid="appearance-section"
    >
      <span className={legend}>Appearance</span>
      <div className={group} role="radiogroup" aria-label="Colour scheme">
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
      <div className={group} role="radiogroup" aria-label="Pane tint">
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
      <div className="flex items-center justify-between gap-3 border-t border-border pt-2">
        <div className="min-w-0">
          <span className="font-medium text-foreground">Distinct theme per column</span>
          <p className="m-0 text-[11px] text-muted-foreground">
            {canDistinctThemes
              ? 'Each column keeps its own palette. On by default on multi-column desktop.'
              : 'Available on desktop with more than one column.'}
          </p>
        </div>
        <Switch
          checked={distinctThemes}
          onCheckedChange={() => {
            if (canDistinctThemes) onToggleDistinctThemes()
          }}
          disabled={!canDistinctThemes}
          aria-label="Distinct theme per column"
          data-testid="settings-distinct-themes"
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-2">
        <span className="font-medium text-foreground">Transcript text size</span>
        <div className={group} role="radiogroup" aria-label="Transcript text size">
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
      </div>
      <p className="m-0 text-[11px] text-muted-foreground">Saved on this device.</p>
    </section>
  )
}

function AlertsAuthSection({
  webPush,
  notificationsEnabled,
  chimeEnabled,
  onToggleNotifications,
  onToggleChime,
  passkey,
  passkeyEnrolled,
  onEnroll,
  agyAccounts,
  switchingAgyAccount,
  agySwitchError,
  onSwitchAgyAccount,
}: {
  webPush: WebPushHandle
  notificationsEnabled: boolean
  chimeEnabled: boolean
  onToggleNotifications: () => void
  onToggleChime: () => void
  passkey: boolean
  passkeyEnrolled: boolean
  onEnroll: () => void
  agyAccounts?: AgyAccountsResponse | null
  switchingAgyAccount?: string | null
  agySwitchError?: string | null
  onSwitchAgyAccount?: (accountId: string) => Promise<void> | void
}): ReactNode {
  return (
    <section
      className="flex flex-col gap-2 rounded-md border border-border bg-muted px-2.5 py-2 text-xs"
      aria-label="Alerts & Auth"
      data-testid="alerts-auth-section"
    >
      <span className="m-0 text-xs font-medium text-foreground">Alerts &amp; Auth</span>
      <PushAlertCard
        webPush={webPush}
        notificationsEnabled={notificationsEnabled}
        chimeEnabled={chimeEnabled}
        onToggleNotifications={onToggleNotifications}
        onToggleChime={onToggleChime}
      />
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-2">
        <div className="min-w-0">
          <span className="font-medium text-foreground">Passkey</span>
          <p className="m-0 text-[11px] text-muted-foreground" data-testid="settings-passkey-status">
            {!passkey
              ? 'Passkey sign-in is disabled on this board.'
              : passkeyEnrolled
                ? 'Passkey enrolled — writes are signed on this device.'
                : 'No passkey enrolled yet — run amaryl web enroll for a token.'}
          </p>
        </div>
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
      </div>
      {onSwitchAgyAccount && (
        <AgyAccountSwitcher
          accounts={agyAccounts?.accounts ?? []}
          variant="card"
          switchingAccountId={switchingAgyAccount}
          error={agySwitchError}
          onSwitch={onSwitchAgyAccount}
        />
      )}
    </section>
  )
}

const TIER_LABELS: Record<LayoutTier, string> = {
  ultrawide: 'Ultrawide',
  laptop: 'Laptop',
  phone: 'Phone',
}

function SidebarLayoutSection({
  workersMode,
  onWorkersModeChange,
  feedAutoHide,
  onFeedAutoHideChange,
  panes,
}: {
  workersMode: WorkersDisplayMode
  onWorkersModeChange: (next: WorkersDisplayMode) => void
  feedAutoHide: boolean
  onFeedAutoHideChange: (next: boolean) => void
  panes: Panes
}): ReactNode {
  const legend = 'm-0 text-xs font-medium text-foreground'
  const group = 'flex flex-wrap items-center gap-1'
  // Never read storage here: App and the Sidebar own the stores; this section only edits them.
  const layoutDefault = (tier: LayoutTier) => {
    const visible = defaultProfile(tier).visible
    return visible === 1 ? 'Single column default' : `${visible}×1 columns default`
  }
  return (
    <section
      className="flex flex-col gap-2 rounded-md border border-border bg-muted px-2.5 py-2 text-xs"
      aria-label="Sidebar & Layout"
      data-testid="sidebar-layout-section"
    >
      <span className={legend}>Sidebar &amp; Layout</span>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <span className="font-medium text-foreground">Active workers display</span>
          <p className="m-0 text-[11px] text-muted-foreground">
            Needs attention only folds the rail to its summary plus exception rows; All lists every running worker.
          </p>
        </div>
        <div className={group} role="radiogroup" aria-label="Active workers display">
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
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-border pt-2">
        <div className="min-w-0">
          <span className="font-medium text-foreground">Feed rail auto-hide</span>
          <p className="m-0 text-[11px] text-muted-foreground">
            Clicking outside the rail closes it below 1600px. Escape always closes it.
          </p>
        </div>
        <Switch
          checked={feedAutoHide}
          onCheckedChange={onFeedAutoHideChange}
          aria-label="Auto-hide the feed rail"
          data-testid="settings-feed-auto-hide"
        />
      </div>
      <div className="flex flex-col gap-1.5 border-t border-border pt-2">
        <div className="min-w-0">
          <span className="font-medium text-foreground">Per-viewport layout</span>
          <p className="m-0 text-[11px] text-muted-foreground">
            Each screen size remembers its own panes. Reset one tier to its default without touching the others.
          </p>
        </div>
        {TIERS.map((tier) => (
          <div
            key={tier}
            className="flex items-center justify-between gap-2 rounded-sm border border-border bg-card px-2 py-1"
            data-testid={`settings-layout-tier-${tier}`}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="font-medium text-foreground">{TIER_LABELS[tier]}</span>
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
      <p className="m-0 text-[11px] text-muted-foreground">Saved on this device.</p>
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
      className="flex flex-col gap-1.5 rounded-md border border-border bg-card px-2.5 py-2 text-xs"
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
  const legend = 'm-0 text-xs font-medium text-foreground'
  const refresh = internals
    ? `asks every ${internals.refresh_seconds ?? 15}s, board every ${internals.full_refresh_seconds ?? 60}s`
    : 'refresh cadence unavailable'
  return (
    <section
      className="flex flex-col gap-2 rounded-md border border-border bg-muted px-2.5 py-2 text-xs"
      aria-label="System"
      data-testid="system-section"
    >
      <span className={legend}>System</span>
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground">Version &amp; refresh</span>
          <span className="font-mono text-[11px] text-muted-foreground" data-testid="settings-internals">
            {`Amaryl ${internals?.version || ''} · ${demo ? 'demo' : 'live'} · auth ${authMode} · ${refresh}`}
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground">Board timezone</span>
          <span className="font-mono text-[11px] text-muted-foreground" data-testid="settings-timezone">
            {getDisplayTimeZone()}
          </span>
        </div>
      </div>
      {telemetry && <TelemetrySection status={telemetry.status} onWiped={telemetry.onWiped} />}
    </section>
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
  agyAccounts,
  switchingAgyAccount,
  agySwitchError,
  onSwitchAgyAccount,
  internals,
  demo,
  authMode,
  telemetry,
}: SettingsDialogProps) {
  const [transcriptSize, setTranscriptSize] = useTranscriptSize()
  const [railPrefs, toggleRailPref] = useRailPrefs()
  const workersMode = workersDisplayMode(railPrefs)
  const onWorkersModeChange = (next: WorkersDisplayMode) => toggleRailPref('workers', next === 'all')
  const canDistinctThemes = !isPhone && panes.layout.visible > 1
  return (
    <ModalDialog
      size="lg"
      title="Settings"
      subtitle="Device preferences and workspace defaults."
      open={open}
      onClose={onClose}
    >
      <div className="flex flex-col gap-3" data-testid="settings-dialog">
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
        <AlertsAuthSection
          webPush={webPush}
          notificationsEnabled={notificationsEnabled}
          chimeEnabled={chimeEnabled}
          onToggleNotifications={onToggleNotifications}
          onToggleChime={onToggleChime}
          passkey={passkey}
          passkeyEnrolled={passkeyEnrolled}
          onEnroll={onEnroll}
          agyAccounts={agyAccounts}
          switchingAgyAccount={switchingAgyAccount}
          agySwitchError={agySwitchError}
          onSwitchAgyAccount={onSwitchAgyAccount}
        />
        <SidebarLayoutSection
          workersMode={workersMode}
          onWorkersModeChange={onWorkersModeChange}
          feedAutoHide={feedAutoHide}
          onFeedAutoHideChange={onFeedAutoHideChange}
          panes={panes}
        />
        <SystemSection internals={internals} demo={demo} authMode={authMode} telemetry={telemetry} />
      </div>
    </ModalDialog>
  )
}
