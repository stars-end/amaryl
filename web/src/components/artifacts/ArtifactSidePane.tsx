// The side-by-side Artifact pane: a published artifact beside the session that
// owns it, so a draft queued from it lands in a composer the founder can see.
//
// It is one column of the workspace, never an overlay over the session on a
// laptop or an ultrawide: the session stays live and scrollable to its left.
// On a phone there is no room for both, so it is the whole screen, a sheet
// with a Back bar; a draft queued there cannot show the composer, so it gets a
// calm banner with a one-tap Open session instead.
//
// The body is the gallery viewer's own ViewerBody: there is still one place
// where artifact HTML reaches the page (the sandboxed frame inside it), never
// a third renderer. Widths and tiers live in lib/feedDock.ts.
//
// This pane is only for an artifact the founder opened by hand (an Inbox
// published row, an arrival toast, the gallery). Automatic following of the
// focused session lives in the Right Rail's Stage tab.
import { useMemo, type CSSProperties } from 'react'
import { ArrowLeft, Check, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { artifactPaneTier, artifactPaneWidth, ARTIFACT_PANE_CHOICES, type ArtifactPaneChoice } from '@/lib/feedDock'
import { primaryArtifactFile } from '@/lib/artifactsGallery'
import type { ArtifactManifest } from '@/lib/artifactsGallery'
import type { ArtifactDraft, ArtifactError } from '@/lib/artifactMessages'
import type { DiagramJson } from '@/lib/diagramJson'
import { useArtifactText, ViewerBody } from '@/views/ArtifactsView'

/** What the column shows: one published artifact, opened by hand. */
export type SidePaneContent = { kind: 'artifact'; manifest: ArtifactManifest }

export interface ArtifactSidePaneProps {
  content: SidePaneContent
  /**
   * The workspace's width in px. The pane's tier and width are a pure function
   * of it. `0` means not measured yet (the first frame after mount): the pane
   * renders nothing rather than guess a tier, so a desktop never flashes the
   * phone sheet for a frame.
   */
  viewportWidth: number
  /** The chosen width. Defaults to `half`. */
  choice?: ArtifactPaneChoice
  onChoice?: (choice: ArtifactPaneChoice) => void
  /** Close (X) on a laptop or ultrawide; Back on a phone. */
  onClose: () => void
  /**
   * A draft was queued from this artifact into its owning session. On a phone
   * that is the only sign of it: the banner with Open session. Elsewhere the
   * composer is already on screen and nothing is shown.
   */
  draftQueued?: boolean
  onOpenSession?: () => void
  /** Marks the artifact reviewed: it leaves the Inbox and stays in Artifacts. */
  onDone?: () => void
  onArtifactDraft?: (draft: ArtifactDraft) => boolean
  /** A runtime error, console.error, rejection or CSP violation raised inside the frame. */
  onArtifactError?: (error: ArtifactError) => void
  onSendDiagramDraft?: (manifest: ArtifactManifest, diagram: DiagramJson) => boolean
}

/** The compact width choices, as they read on the toggle. Full is a word; the rest are fractions. */
const CHOICE_LABEL: Record<ArtifactPaneChoice, string> = { third: '1/3', half: '1/2', full: 'Full' }

/** The choices a tier offers. A laptop has no 1/3: at 55% of it, a third would be too narrow to read a prototype. */
const CHOICES_FOR_TIER: Record<ReturnType<typeof artifactPaneTier>, readonly ArtifactPaneChoice[]> = {
  phone: [],
  laptop: ['half', 'full'],
  ultra: ARTIFACT_PANE_CHOICES,
}

export function ArtifactSidePane({
  content,
  viewportWidth,
  choice = 'half',
  onChoice,
  onClose,
  draftQueued = false,
  onOpenSession,
  onDone,
  onArtifactDraft,
  onArtifactError,
  onSendDiagramDraft,
}: ArtifactSidePaneProps) {
  const manifest = content.manifest
  const file = useMemo(() => primaryArtifactFile(manifest), [manifest])
  const { text, loading: textLoading, error: textError } = useArtifactText(manifest, file)
  // Not measured yet: no tier can be chosen, so nothing is shown for that one frame. This
  // sits after the hooks on purpose: they run on every render, whatever the width.
  if (viewportWidth <= 0) return null
  const tier = artifactPaneTier(viewportWidth)
  const phone = tier === 'phone'
  const width = artifactPaneWidth(viewportWidth, choice)
  const choices = CHOICES_FOR_TIER[tier]
  // A draft the frame hands over is the owning session's to queue; it also marks the
  // artifact reviewed (App does both), so nothing is decided here.
  const draft = onArtifactDraft ? (payload: ArtifactDraft) => onArtifactDraft(payload) : undefined
  // The session that owns the artifact, as the Inbox names it: `<repo>:<harness>`.
  const sessionLabel = manifest.ownerTarget.includes(':') ? manifest.ownerTarget : manifest.repo
  const heading = manifest.title

  return (
    <aside
      // On a phone the pane is the whole screen and nothing behind it is reachable, so it
      // says so; beside a session it is a plain complementary landmark, not a modal.
      role={phone ? 'dialog' : undefined}
      aria-modal={phone ? 'true' : undefined}
      aria-label={heading}
      data-testid="artifact-side-pane"
      data-content={content.kind}
      data-artifact-id={manifest.id}
      data-tier={tier}
      data-choice={choice}
      style={{ width } as CSSProperties}
      className={cn(
        'am-artifact-pane flex h-full min-h-0 shrink-0 flex-col overflow-hidden border-border bg-background',
        phone ? 'w-full' : 'border-l',
      )}
    >
      {phone ? (
        // A visible Back button, not a key: a click inside the sandboxed frame makes
        // Escape dead to the host, so the way out must be on screen. These controls only
        // render on the phone tier, and are pinned to 36px for a thumb: at this app's
        // 13px root rem, h-9 would only be 29px.
        <div className="am-artifact-pane__bar flex h-11 shrink-0 items-center gap-1 border-b border-border bg-card px-1.5" data-testid="artifact-pane-back">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-[36px] shrink-0 gap-1.5 px-2 text-[13px] text-foreground"
            aria-label="Back"
            onClick={onClose}
          >
            <ArrowLeft className="size-4" aria-hidden />
            <span>Back</span>
          </Button>
          <span className="min-w-0 flex-1 truncate text-center text-[13px] font-medium text-foreground" data-testid="artifact-pane-title">
            {heading}
          </span>
          {onDone ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-[36px] shrink-0 gap-1 px-2 text-[12px] text-muted-foreground hover:text-foreground"
              data-testid="artifact-pane-done"
              aria-label={`Mark ${manifest.title} reviewed`}
              title="Done: it leaves the Inbox and stays in Artifacts"
              onClick={onDone}
            >
              <Check size={14} aria-hidden />
              <span>Done</span>
            </Button>
          ) : (
            <span className="w-[72px] shrink-0" aria-hidden />
          )}
        </div>
      ) : (
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-card pl-3 pr-1.5">
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground" data-testid="artifact-pane-title" title={heading}>
            {heading}
          </span>
          <span className="min-w-0 max-w-[40%] truncate font-mono text-[11px] text-muted-foreground" data-testid="artifact-pane-session" title={sessionLabel}>
            {sessionLabel}
          </span>
          {choices.length > 1 && onChoice && (
            <div className="flex h-6 shrink-0 items-center rounded-full border border-border bg-muted p-0.5" role="group" aria-label="Artifact pane width" data-testid="artifact-pane-choices">
              {choices.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={cn(
                    'h-5 cursor-pointer rounded-full border-0 px-2 text-[11px] leading-none transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                    c === choice ? 'bg-background font-medium text-foreground shadow-sm' : 'bg-transparent text-muted-foreground hover:text-foreground',
                  )}
                  aria-pressed={c === choice ? 'true' : 'false'}
                  data-testid={`artifact-pane-choice-${c}`}
                  onClick={() => onChoice(c)}
                >
                  {CHOICE_LABEL[c]}
                </button>
              ))}
            </div>
          )}
          {onDone && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 shrink-0 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
              data-testid="artifact-pane-done"
              aria-label={`Mark ${manifest.title} reviewed`}
              title="Done: it leaves the Inbox and stays in Artifacts"
              onClick={onDone}
            >
              <Check size={11} aria-hidden />
              <span>Done</span>
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Close artifact"
            data-testid="artifact-pane-close"
            onClick={onClose}
          >
            <X size={14} />
          </Button>
        </div>
      )}

      {phone && draftQueued && onOpenSession && (
        // Calm on purpose: a status, neutral colours, one action. The draft is waiting in the
        // composer and nothing is sent; the founder chooses when to go to it.
        <div
          className="flex shrink-0 items-center gap-2 border-b border-border bg-muted px-3 py-2 text-[12px] text-foreground"
          role="status"
          data-testid="artifact-pane-draft-banner"
        >
          <span className="min-w-0 flex-1 leading-4">Draft added to the session. Nothing has been sent.</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-[36px] shrink-0 gap-1 px-2 text-[11.5px]"
            data-testid="artifact-pane-open-session"
            onClick={onOpenSession}
          >
            Open session
          </Button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {file ? (
          <ViewerBody
            key={`${manifest.id}/${file.name}`}
            manifest={manifest}
            file={file}
            text={text}
            textLoading={textLoading}
            textError={textError}
            onSendDiagramDraft={onSendDiagramDraft}
            onArtifactError={onArtifactError}
            onArtifactDraft={draft}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center px-6 text-[12.5px] text-muted-foreground" data-testid="artifact-side-pane-nothing">
            This artifact has no file the viewer can show.
          </div>
        )}
      </div>
    </aside>
  )
}
