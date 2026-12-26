// The Right Rail's Stage tab: the focused session's newest published artifact,
// or the widgets of its latest assistant turn, following the focused pane on
// its own.
//
// The Stage lives inside the one right rail (Inbox | Stage | Feed), so it has
// the rail's own width and the same 460px <-> 720px expand toggle. Its header
// stays compact: the pane/session label, a quick switcher when the session has
// more than one thing to show (newest owned artifact first, then recent widget
// turns), a one-click expand, and a jump to the full-screen artifact viewer.
// When the focused session has nothing, an understated empty state offers
// quick jumps to the other open panes that do.
//
// Artifacts are drawn by the gallery's own ViewerBody (the one place HTML
// reaches the page, inside the sandboxed frame), never a third renderer;
// widgets use the inbox's own WidgetList.
import { useMemo } from 'react'
import { Check, ChevronDown, ExternalLink, FileText, LayoutGrid, Maximize2, Minimize2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { primaryArtifactFile, type ArtifactManifest } from '@/lib/artifactsGallery'
import {
  stageModelOptionKey,
  stageOptionKey,
  type StageJump,
  type StageModel,
  type StageOption,
} from '@/lib/stage'
import { WidgetList, type WidgetChoiceHandler } from '@/inbox/WidgetView'
import { WidgetKindIcon } from '@/inbox/widgetKind'
import { useArtifactText, ViewerBody } from '@/views/ArtifactsView'

export interface StagePanelProps {
  /** What the focused session puts on stage; null when it has nothing. */
  model: StageModel | null
  /** The slot's pane label (e.g. Lead, Worker), shown before the session name. */
  paneLabel?: string
  /** The focused session's label, as the Inbox names it. */
  sessionLabel: string
  /** Quick-switch options: newest owned artifact first, then recent widget turns. */
  options: readonly StageOption[]
  onSelectOption: (option: StageOption) => void
  /** Quick jumps offered when the stage is empty: other open panes with content. */
  jumps: readonly StageJump[]
  onJump: (jump: StageJump) => void
  /** A pick in a choices widget composes an ordinary message to the owning session. */
  onWidgetChoice?: WidgetChoiceHandler
  /** Open the artifact on stage in the full-screen Artifacts viewer. */
  onOpenArtifactFull?: (manifest: ArtifactManifest) => void
  /** The rail's expand state (460px <-> 720px), mirrored from the rail header. */
  expanded?: boolean
  canExpand?: boolean
  onToggleExpanded?: () => void
}

const optionIcon = (option: StageOption) =>
  option.kind === 'artifact' ? (
    <FileText size={13} className="shrink-0 text-muted-foreground" aria-hidden />
  ) : (
    <WidgetKindIcon kind={option.widgetKind} className="size-3.5 shrink-0 text-muted-foreground" />
  )

const optionLabel = (option: StageOption) => option.title || (option.kind === 'artifact' ? 'Artifact' : 'Widgets')

export function StagePanel({
  model,
  paneLabel,
  sessionLabel,
  options,
  onSelectOption,
  jumps,
  onJump,
  onWidgetChoice,
  onOpenArtifactFull,
  expanded = false,
  canExpand = false,
  onToggleExpanded,
}: StagePanelProps) {
  const manifest = model?.kind === 'artifact' ? model.manifest : null
  const file = useMemo(() => (manifest ? primaryArtifactFile(manifest) : null), [manifest])
  const { text, loading: textLoading, error: textError } = useArtifactText(manifest, file)
  const activeKey = stageModelOptionKey(model)
  const activeOption = options.find((o) => stageOptionKey(o) === activeKey) ?? options[0] ?? null
  const showSwitcher = options.length > 1 && activeOption !== null

  return (
    <div
      data-testid="stage-panel"
      data-content={model ? model.kind : 'empty'}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <header
        data-testid="stage-header"
        className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {paneLabel && (
            <span
              data-testid="stage-pane"
              className="shrink-0 rounded-sm border border-border bg-secondary px-1.5 py-0 font-mono text-[10px] font-medium leading-4 text-muted-foreground"
            >
              {paneLabel}
            </span>
          )}
          <span
            data-testid="stage-session"
            className="min-w-0 truncate text-xs font-medium text-foreground"
            title={sessionLabel || undefined}
          >
            {sessionLabel}
          </span>
        </div>
        {showSwitcher && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="stage-switcher"
                aria-label="Switch what the Stage shows"
                className="h-6 min-w-0 max-w-44 shrink gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              >
                {optionIcon(activeOption)}
                <span className="min-w-0 truncate">{optionLabel(activeOption)}</span>
                <ChevronDown size={11} className="shrink-0" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-w-72">
              {options.map((option) => {
                const active = stageOptionKey(option) === activeKey
                const idAttr = option.kind === 'artifact' ? option.artifactId : option.messageId
                return (
                  <DropdownMenuItem
                    key={option.key}
                    data-testid={option.kind === 'artifact' ? 'stage-switch-artifact' : 'stage-switch-widget'}
                    {...(option.kind === 'artifact'
                      ? { 'data-artifact-id': idAttr }
                      : { 'data-message-id': idAttr })}
                    data-active={active ? 'true' : undefined}
                    onSelect={() => onSelectOption(option)}
                    className="min-w-0"
                  >
                    {optionIcon(option)}
                    <span className="min-w-0 flex-1 truncate">{optionLabel(option)}</span>
                    {option.kind === 'widgets' && option.count > 1 && (
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                        {option.count}
                      </span>
                    )}
                    {active && <Check size={12} className="shrink-0 text-[var(--color-accent-ink)]" aria-hidden />}
                  </DropdownMenuItem>
                )
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {manifest && onOpenArtifactFull && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
            data-testid="stage-open-artifact"
            title="Open full viewer"
            aria-label="Open full viewer"
            onClick={() => onOpenArtifactFull(manifest)}
          >
            <ExternalLink size={13} />
          </Button>
        )}
        {canExpand && onToggleExpanded && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
            data-testid="stage-expand"
            title={expanded ? 'Restore rail width (Esc)' : 'Expand rail'}
            aria-label={expanded ? 'Restore rail width' : 'Expand rail'}
            aria-pressed={expanded}
            onClick={onToggleExpanded}
          >
            {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </Button>
        )}
      </header>

      <div data-testid="stage-content" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {model?.kind === 'widgets' ? (
          <div
            data-testid="stage-widgets"
            data-message-id={model.turn.messageId}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overflow-x-hidden p-2.5"
          >
            <WidgetList
              widgets={model.turn.widgets.map((w) => w.widget)}
              onWidgetChoice={onWidgetChoice}
            />
          </div>
        ) : model?.kind === 'artifact' && manifest && file ? (
          <div
            data-testid="stage-artifact"
            data-artifact-id={manifest.id}
            aria-label={manifest.title || 'Artifact'}
            title={manifest.title || undefined}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <ViewerBody
              manifest={manifest}
              file={file}
              text={text}
              textLoading={textLoading}
              textError={textError}
            />
          </div>
        ) : model?.kind === 'artifact' && manifest ? (
          <div
            data-testid="stage-artifact"
            data-artifact-id={manifest.id}
            aria-label={manifest.title || 'Artifact'}
            title={manifest.title || undefined}
            className="flex min-h-0 min-w-0 flex-1 flex-col items-start overflow-auto p-3"
          >
            <p className="text-xs text-muted-foreground">This artifact has no viewable file.</p>
          </div>
        ) : (
          <div
            data-testid="stage-empty"
            className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-4"
          >
            <div className="space-y-1">
              <p className="text-xs font-medium text-foreground">Nothing on stage yet</p>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                Published artifacts and widget replies from the focused session appear here.
              </p>
            </div>
            {jumps.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  With something to show
                </p>
                <div className="flex flex-col gap-1">
                  {jumps.map((jump) => (
                    <button
                      key={`${jump.slot}:${jump.target}`}
                      type="button"
                      data-testid="stage-jump"
                      data-slot={jump.slot}
                      data-kind={jump.kind}
                      onClick={() => onJump(jump)}
                      className={cn(
                        'flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent',
                      )}
                    >
                      {jump.kind === 'artifact' ? (
                        <FileText size={13} className="shrink-0 text-muted-foreground" aria-hidden />
                      ) : (
                        <LayoutGrid size={13} className="shrink-0 text-muted-foreground" aria-hidden />
                      )}
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{jump.label}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {jump.kind === 'artifact' ? 'Artifact' : 'Widgets'}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
