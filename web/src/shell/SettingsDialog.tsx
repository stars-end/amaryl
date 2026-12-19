import type { ReactNode } from 'react'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { ModalDialog } from '../components/ModalDialog'
import { useTranscriptSize, TRANSCRIPT_SIZE_OPTIONS, type TranscriptSize } from '../hooks/transcriptSize'
import type { Appearance } from '../hooks/appearance'
import { SCHEME_LABELS, SCHEMES, TINT_LABELS, TINT_LEVELS, type PaneTint, type SchemeName } from '../lib/schemes'
import type { Panes } from '../sessions/usePanes'

interface SettingsDialogProps {
  open: boolean
  onClose: () => void
  appearance: Appearance
  onAppearanceChange: (patch: Partial<Appearance>) => void
  panes: Panes
  isPhone: boolean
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

/** One Settings dialog for the whole app: opaque modal above every view and the phone sheet. */
export function SettingsDialog({
  open,
  onClose,
  appearance,
  onAppearanceChange,
  panes,
  isPhone,
}: SettingsDialogProps) {
  const [transcriptSize, setTranscriptSize] = useTranscriptSize()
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
      </div>
    </ModalDialog>
  )
}
