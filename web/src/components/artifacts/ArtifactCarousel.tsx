/**
 * The artifact carousel: one artifact at a time across the whole window, stepped with
 * ArrowLeft / ArrowRight, closed with Escape (which hands focus back to whatever opened
 * it). It is the gallery's viewer without the list, so an artifact is shown here
 * exactly as it is shown there:
 *
 * - HTML renders ONLY inside `SandboxedArtifactFrame`. This file never builds a
 *   srcDoc, an iframe, or a markup sink of its own.
 * - An image is a plain same-origin `<img>`; a video is a plain `<video controls>`;
 *   text is text.
 *
 * The carousel owns the keyboard, and the host can never hear a keystroke that goes
 * into an opaque frame. So a prototype is behind a shield until the founder asks to
 * interact with it (see CarouselBody); the frame never simply takes the focus. The
 * shield is never silent: it carries a visible pill, and the header offers Interact.
 *
 * Pick drafts a short reference into the owning session's composer. It never sends:
 * the founder presses Send. The text, the file it names and the owning session are
 * decided by `artifactCarousel.ts`; this component only hands the manifest to `onPick`.
 *
 * The dialog is a plain `open` one, not `showModal()`: the app's own key handler steps
 * aside whenever a `dialog[open]` is on the page, so the arrow keys and Escape are the
 * carousel's alone, and the page behind it keeps its scroll and its place.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { getArtifactFile } from '../../api'
import { SandboxedArtifactFrame } from '@/components/artifacts/SandboxedArtifactFrame'
import { ArtifactErrorsList, ArtifactErrorsPill } from '@/components/artifacts/ArtifactErrorPanel'
import type { ArtifactDraft, ArtifactError } from '@/lib/artifactMessages'
import { DiagramJsonViewer } from '@/components/artifacts/DiagramJsonViewer'
import { DIAGRAM_JSON_KIND, formatRelativeAge, isViewableFile, primaryArtifactFile, viewerFile, type ArtifactFile, type ArtifactManifest } from '@/lib/artifactsGallery'
import type { DiagramJson } from '@/lib/diagramJson'
import { buildArtifactCarousel, pickDraftFileName, stepFrom } from '@/lib/artifactCarousel'

/** The image kinds the store sniffs; shown as an `<img>` and never read as text. */
const IMAGE_FILE_KINDS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp', 'gif'])
/** The video kinds the store sniffs; shown as a plain `<video controls>` and never read as text. */
const VIDEO_FILE_KINDS: ReadonlySet<string> = new Set(['mp4', 'webm', 'mov'])

/** The same-origin source of one stored file: opaque id, validated name, nothing else. */
function artifactFileSrc(artifactId: string, file: ArtifactFile): string {
  return `/api/artifacts/${encodeURIComponent(artifactId)}/files/${encodeURIComponent(file.name)}`
}

/**
 * The open text file's bytes as text. Only text kinds are ever read here: HTML is read
 * by `SandboxedArtifactFrame` alone and an image is never read as text. A failed read
 * is reported, never swallowed.
 */
function useArtifactText(artifactId: string | null, file: ArtifactFile | null, override?: string) {
  const fileName = file?.name ?? null
  const isText = file !== null && file.kind !== 'html' && !IMAGE_FILE_KINDS.has(file.kind) && !VIDEO_FILE_KINDS.has(file.kind)
  type FileState = { key: string; text: string | null; loading: boolean; error: string | null }
  const [state, setState] = useState<FileState>({ key: '', text: null, loading: false, error: null })
  const key = artifactId && fileName ? `${artifactId}/${fileName}` : ''
  useEffect(() => {
    if (!key || !isText || !artifactId || !fileName) return
    let active = true
    setState({ key, text: null, loading: true, error: null })
    getArtifactFile(artifactId, fileName)
      .then((text) => {
        if (active) setState({ key, text, loading: false, error: null })
      })
      .catch((err: unknown) => {
        if (active) setState({ key, text: null, loading: false, error: err instanceof Error ? err.message : String(err) })
      })
    return () => {
      active = false
    }
  }, [key, isText, artifactId, fileName])
  if (override !== undefined) return { text: override, loading: false, error: null }
  if (!key || !isText) return { text: null, loading: false, error: null }
  if (state.key !== key) return { text: null, loading: true, error: null }
  return { text: state.text, loading: state.loading, error: state.error }
}

/**
 * How one file is shown. Decided by the sniffed kind alone.
 *
 * `interacting` (HTML only): the founder asked to use the prototype, so the shield is
 * down and the frame takes the click, and with it the keyboard: an opaque frame never
 * gives a keystroke to the host, so the carousel's arrow keys and Escape pause until
 * they click Done. The carousel says so in a bar; it never leaves the keys silently dead.
 */
function CarouselBody({
  manifest,
  file,
  text,
  textLoading,
  textError,
  interacting,
  onInteract,
  onSendDiagramDraft,
  onArtifactError,
  onArtifactDraft,
}: {
  manifest: ArtifactManifest
  file: ArtifactFile
  text?: string | null
  textLoading?: boolean
  textError?: string | null
  interacting: boolean
  onInteract: () => void
  onSendDiagramDraft?: (manifest: ArtifactManifest, diagram: DiagramJson) => boolean
  onArtifactError?: (error: ArtifactError) => void
  onArtifactDraft?: (draft: ArtifactDraft) => void
}) {
  if (file.kind === 'html') {
    // The only way artifact HTML reaches the page: a sandboxed, offline srcDoc.
    return (
      <SandboxedArtifactFrame
        artifactId={manifest.id}
        fileName={file.name}
        title={manifest.title}
        className="min-h-0 flex-1"
        shieldClicks={!interacting}
        onInteract={onInteract}
        onArtifactError={onArtifactError}
        onArtifactDraft={onArtifactDraft}
      />
    )
  }
  if (IMAGE_FILE_KINDS.has(file.kind)) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted p-3">
        <img
          src={artifactFileSrc(manifest.id, file)}
          alt={manifest.title}
          title={file.name}
          data-testid="artifact-carousel-image"
          data-file={file.name}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="max-h-full max-w-full object-contain"
        />
      </div>
    )
  }
  if (file.kind === DIAGRAM_JSON_KIND) {
    return (
      <DiagramJsonViewer
        manifest={manifest}
        file={file}
        text={text ?? null}
        textLoading={textLoading === true}
        textError={textError ?? null}
        onExport={onSendDiagramDraft}
        errorTestId="artifact-carousel-error"
      />
    )
  }
  if (VIDEO_FILE_KINDS.has(file.kind)) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted p-3">
        <video
          src={artifactFileSrc(manifest.id, file)}
          controls
          preload="metadata"
          playsInline
          title={file.name}
          data-testid="artifact-carousel-video"
          data-file={file.name}
          className="max-h-full max-w-full bg-black object-contain"
        />
      </div>
    )
  }
  if (textError) {
    return (
      <div className="m-3 self-start rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2 text-[12px] text-foreground" role="alert" data-testid="artifact-carousel-error">
        {textError}
      </div>
    )
  }
  return (
    <pre className="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-[12px] leading-5 text-foreground" data-testid="artifact-carousel-text">
      {textLoading ? 'Loading…' : text ?? ''}
    </pre>
  )
}

export interface ArtifactCarouselProps {
  /** The artifacts to step through, in list order (the gallery's rows, newest first). */
  manifests: ArtifactManifest[]
  /** The artifact showing now. */
  currentId: string
  /** The open text file's bytes, when the caller already has them (a static render). */
  text?: string
  /** True when no session that owns the artifact is live: Pick says so instead of failing quietly. */
  pickUnavailable?: boolean
  onStep: (id: string) => void
  onClose: () => void
  /** Pick: queue a draft for the owning session's composer. Never sends. */
  onPick: (manifest: ArtifactManifest, fileName: string | null) => void
  /** Export changes from the editable `.diagram.json` viewer. Never sends. */
  onSendDiagramDraft?: (manifest: ArtifactManifest, diagram: DiagramJson) => boolean
  /** A runtime error, console.error, rejection or CSP violation raised inside the frame of the file showing. */
  onArtifactError?: (manifest: ArtifactManifest, fileName: string, error: ArtifactError) => void
  /** An unsent draft the frame handed to `window.amaryl.sendDraft`. Never sends. */
  onArtifactDraft?: (manifest: ArtifactManifest, fileName: string, draft: ArtifactDraft) => void
  /** The draft notice for the showing file (queued, or why the bridge is off). */
  draftNote?: string | null
  /** The errors the showing file's frame has reported, and the state of their pill and list (owned above, so they survive a step). */
  errors?: readonly ArtifactError[]
  errorsOpen?: boolean
  onErrorsToggle?: () => void
  /** Queue the errors into the owning session's composer. Never sends. Absent when there is nowhere to draft. */
  onSendErrors?: () => boolean
  errorsNote?: string | null
  /** Why Send is off, when it is: said on the button. */
  errorsUnavailableReason?: string
}

export function ArtifactCarousel({
  manifests,
  currentId,
  text,
  pickUnavailable = false,
  onStep,
  onClose,
  onPick,
  onSendDiagramDraft,
  onArtifactError,
  onArtifactDraft,
  draftNote = null,
  errors = [],
  errorsOpen = false,
  onErrorsToggle,
  onSendErrors,
  errorsNote = null,
  errorsUnavailableReason,
}: ArtifactCarouselProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const errorsListId = useId()
  // The founder's place is an index into the list as it stands, and the list is the one
  // the gallery already filtered, so stepping never leaves what the founder is looking at.
  const rows = useMemo(
    () => manifests.map((manifest) => ({ manifest, primary: primaryArtifactFile(manifest), selected: manifest.id === currentId })),
    [manifests, currentId],
  )
  const { index, current } = buildArtifactCarousel(rows, currentId)
  const at = (delta: number) => rows[stepFrom(index, rows.length, delta)]?.manifest ?? null
  const prev = at(-1)
  const next = at(1)
  // Which of the open artifact's files is showing: the primary file until the founder
  // picks another, and reset by every new artifact (the choice is keyed on the artifact,
  // so a name from one artifact never carries into the next, where it may not exist).
  const [picked, setPicked] = useState<{ artifactId: string; fileName: string } | null>(null)
  const file = current ? (picked?.artifactId === current.manifest.id ? viewerFile(current.manifest, picked.fileName) : viewerFile(current.manifest, null)) : null
  // True when the file showing is one the founder chose from the artifact's file list, not
  // simply the one it opens on: Pick then names that file in the draft (the model decides).
  const pickedForThis = current !== null && picked?.artifactId === current.manifest.id
  // Interacting with the prototype it is showing, and nothing else: stepping to another
  // artifact, or closing, is leaving it, and the next one starts shielded.
  const [interactingId, setInteractingId] = useState<string | null>(null)
  const interacting = current !== null && interactingId === current.manifest.id
  const enterInteraction = () => {
    if (current) setInteractingId(current.manifest.id)
  }
  const leaveInteraction = () => setInteractingId(null)
  // A prototype is behind the shield while it is showing and not being used. Everything
  // that says so (the header's Interact) hangs on this one fact.
  const shielded = file !== null && file.kind === 'html' && !interacting
  // Stepping away is leaving a prototype the founder was using, so the next artifact
  // starts shielded. (Closing ends it too: the carousel unmounts with its state.)
  const step = (id: string) => {
    setInteractingId(null)
    onStep(id)
  }
  const { text: fileText, loading: textLoading, error: textError } = useArtifactText(current?.manifest.id ?? null, file, text)
  const viewable = current ? current.manifest.files.filter(isViewableFile) : []
  const multiple = manifests.length > 1

  // Arrow keys step, Escape closes, and the focus goes back to what opened the carousel.
  //
  // The keys are heard on `window` (capture), not on the dialog alone: the founder's
  // focus moves among the carousel's own controls (the arrows, Pick, the shield, Done),
  // and the keys must work from each of them. The frame itself never holds the focus
  // while the carousel's keys are promised; the shield sees to that (see
  // SandboxedArtifactFrame). With nothing above it but the page, the carousel is the
  // topmost thing in the window. The app's own key handler steps aside for a
  // `dialog[open]`, and this one stops Escape before it reaches that handler.
  // Inside the carousel's own chrome an arrow is left alone on a control that owns it.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const stepRef = useRef({ prev, next, step })
  stepRef.current = { prev, next, step }
  const interactingRef = useRef({ interacting, leave: leaveInteraction })
  interactingRef.current = { interacting, leave: leaveInteraction }

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialog.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        // Escape first leaves an interaction, and closes only from the carousel's own keys.
        if (interactingRef.current.interacting) {
          interactingRef.current.leave()
          return
        }
        onCloseRef.current()
        return
      }
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      const target = e.target instanceof Element ? e.target : null
      const ownsArrows = target?.closest('input, textarea, select, [role="slider"], [role="listbox"]')
      if (ownsArrows && dialog.contains(ownsArrows)) return
      e.preventDefault()
      const { prev, next, step } = stepRef.current
      const to = e.key === 'ArrowRight' ? next : prev
      if (to) step(to.id)
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      opener?.focus()
    }
  }, [])

  return (
    <dialog
      open
      ref={dialogRef}
      aria-labelledby={titleId}
      tabIndex={-1}
      data-testid="artifact-carousel"
      data-id={current?.manifest.id ?? ''}
      data-count={manifests.length}
      data-index={index}
      className="fixed inset-0 z-50 m-0 h-dvh w-screen max-h-none max-w-none overflow-hidden border-0 bg-background p-0 text-foreground"
    >
      {current ? (
        <div className="flex h-full min-h-0 flex-col">
          {/* min-h, not h: on a phone the buttons are 44px touch targets and must not spill out of the bar. */}
          <header className="flex min-h-9 shrink-0 items-center gap-1.5 border-b border-border px-2 py-0.5 sm:gap-2">
            <h2 id={titleId} className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground" title={current.manifest.title}>
              {current.manifest.title}
            </h2>
            {/* Below `sm` (a phone) it is off: the bar has no room for it beside Interact, Pick and the position. */}
            <span className="hidden shrink-0 text-[11px] text-muted-foreground tabular-nums sm:inline" data-testid="artifact-carousel-meta">
              {current.manifest.repo} · {formatRelativeAge(current.manifest.createdAt)}
            </span>
            {multiple && (
              <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums" data-testid="artifact-carousel-position" aria-live="polite">
                {index + 1} / {manifests.length}
              </span>
            )}
            {onErrorsToggle && (
              <ArtifactErrorsPill errors={errors} open={errorsOpen} onToggle={onErrorsToggle} listId={errorsListId} />
            )}
            {shielded && (
              // The shield over a prototype is seen on the prototype itself, and named here
              // too, in the chrome: the other way into the interaction, for a founder who
              // reads the header before touching anything. Gone while interacting, when the
              // bar under the header says the keys are paused and Done is the way out.
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="artifact-carousel-interact"
                title="Use this prototype. Its clicks and keys go to it; arrow keys and Esc pause here until you press Done."
                onClick={enterInteraction}
              >
                Interact
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="artifact-carousel-pick"
              title="Draft a reference to this artifact into the session that made it. Nothing is sent until you press Send."
              onClick={() => onPick(current.manifest, file ? pickDraftFileName(current.manifest, pickedForThis ? file.name : null) : null)}
            >
              Pick
            </Button>
            <Button type="button" variant="ghost" size="icon" className="size-6" aria-label="Close (Esc)" data-testid="artifact-carousel-close" onClick={onClose}>
              <X size={13} />
            </Button>
          </header>
          {onErrorsToggle && errorsOpen && (
            // The list under the bar, never in it: the bar is one row that must not wrap.
            <ArtifactErrorsList errors={errors} listId={errorsListId} onSend={onSendErrors} sendNote={errorsNote} unavailableReason={errorsUnavailableReason} />
          )}
          {draftNote && (
            <div
              className="mx-3 mt-2 self-start rounded-md border border-border bg-muted px-3 py-1.5 text-[11.5px] text-muted-foreground"
              role="status"
              data-testid="artifact-carousel-draft-note"
            >
              {draftNote}
            </div>
          )}
          {viewable.length > 1 && (
            <div className="flex min-w-0 shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-3 py-1.5" role="group" aria-label="Files in this artifact">
              {viewable.map((f) => (
                <button
                  key={f.name}
                  type="button"
                  data-testid="artifact-carousel-file"
                  data-file={f.name}
                  aria-current={file?.name === f.name ? 'true' : undefined}
                  onClick={() => current && setPicked({ artifactId: current.manifest.id, fileName: f.name })}
                  className={
                    file?.name === f.name
                      ? 'inline-flex h-6 max-w-[220px] shrink-0 cursor-pointer items-center gap-1 truncate rounded-sm border border-input bg-accent px-2 text-[11px] text-foreground'
                      : 'inline-flex h-6 max-w-[220px] shrink-0 cursor-pointer items-center gap-1 truncate rounded-sm border border-border bg-transparent px-2 text-[11px] text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                  }
                >
                  <span className="truncate">{f.name}</span>
                </button>
              ))}
            </div>
          )}
          {pickUnavailable && (
            <div className="mx-3 mt-2 self-start rounded-md border border-border bg-muted px-3 py-1.5 text-[11.5px] text-muted-foreground" role="status" data-testid="artifact-carousel-pick-note">
              No live session for {current.manifest.repo}: nothing was drafted.
            </div>
          )}
          {interacting && (
            // Said out loud, because the keys really are paused: the frame has them.
            <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted px-3 py-1 text-[11.5px] text-muted-foreground" role="status" data-testid="artifact-carousel-interacting">
              <span className="min-w-0 flex-1 truncate">You are using this prototype. Arrow keys and Esc are its own until you are done.</span>
              <Button type="button" variant="secondary" size="sm" data-testid="artifact-carousel-done" onClick={leaveInteraction}>
                Done
              </Button>
            </div>
          )}
          {file ? (
            <CarouselBody
              key={`${current.manifest.id}/${file.name}`}
              manifest={current.manifest}
              file={file}
              text={fileText}
              textLoading={textLoading}
              textError={textError}
              interacting={interacting}
              onInteract={enterInteraction}
              onSendDiagramDraft={onSendDiagramDraft}
              onArtifactError={file.kind === 'html' && onArtifactError ? (error) => onArtifactError(current.manifest, file.name, error) : undefined}
              onArtifactDraft={file.kind === 'html' && onArtifactDraft ? (draft) => onArtifactDraft(current.manifest, file.name, draft) : undefined}
            />
          ) : (
            <div className="flex flex-1 items-center justify-center px-6 text-[12.5px] text-muted-foreground" data-testid="artifact-carousel-nothing">
              This artifact has no file the viewer can show.
            </div>
          )}
          {multiple && (
            <>
              {/* Solid, bordered and shadowed: these sit over whatever the artifact paints (a
                  prototype's own colours), so a translucent one can vanish into it. */}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute top-1/2 left-2 size-9 -translate-y-1/2 rounded-full border border-[var(--line-strong)] bg-card text-foreground shadow-[var(--shadow-popover)] hover:bg-accent"
                aria-label="Previous artifact (ArrowLeft)"
                data-testid="artifact-carousel-prev"
                onClick={() => prev && step(prev.id)}
              >
                <ChevronLeft />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute top-1/2 right-2 size-9 -translate-y-1/2 rounded-full border border-[var(--line-strong)] bg-card text-foreground shadow-[var(--shadow-popover)] hover:bg-accent"
                aria-label="Next artifact (ArrowRight)"
                data-testid="artifact-carousel-next"
                onClick={() => next && step(next.id)}
              >
                <ChevronRight />
              </Button>
            </>
          )}
        </div>
      ) : (
        <div className="flex h-full items-center justify-center text-[12.5px] text-muted-foreground" data-testid="artifact-carousel-empty">
          Nothing to show.
        </div>
      )}
    </dialog>
  )
}
