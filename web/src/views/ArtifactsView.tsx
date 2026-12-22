/**
 * The artifact gallery: every ingested artifact, per repository, and a viewer for
 * the one that is open.
 *
 * The listing comes from `/api/artifacts` and is agent-produced, so it is untrusted
 * here too: `buildArtifactsGallery` is the only thing that turns it into rows. What
 * a file may do depends only on the kind the server sniffed from its bytes:
 *
 * - HTML renders ONLY inside `SandboxedArtifactFrame` (opaque origin, no network,
 *   srcDoc). This file never builds a srcDoc, an iframe, or a markup sink of its own.
 * - An image is a plain same-origin `<img>` and a video a plain `<video controls>`,
 *   their source built from the opaque id and a validated file name, never from any
 *   URL the listing carried.
 * - Text is text: React escapes it, whatever it contains.
 *
 * Annotate mode (PNG/WebP/JPEG, video, text, and sandboxed HTML) shows pins, boxes,
 * text highlights, element anchors or paused video frames in `ArtifactAnnotator`.
 * Its Send to draft validates the payload and hands it to `onSendAnnotations`, which
 * only queues a composer draft: nothing here or there sends.
 *
 * On a phone (or whenever `narrow` is set) the list and the viewer are one screen at
 * a time; otherwise the viewer sits beside the list.
 *
 * From the viewer, "Full screen" opens the carousel: the same artifact across the
 * whole window, stepped with the arrow keys (see ArtifactCarousel). The carousel reads
 * the listing exactly as the rows do, through `buildArtifactsGallery`, and shows files
 * the same way this file does; it adds no third way to render an artifact.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { ArrowLeft, ChevronLeft, ChevronRight, Maximize2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { getArtifactFile } from '../api'
import { SandboxedArtifactFrame } from '@/components/artifacts/SandboxedArtifactFrame'
import { ArtifactCarousel } from '@/components/artifacts/ArtifactCarousel'
import { ArtifactAnnotator, type AnnotationDraft } from '@/components/artifacts/ArtifactAnnotator'
import { ArtifactErrorsList, ArtifactErrorsPill } from '@/components/artifacts/ArtifactErrorPanel'
import { DiagramJsonViewer } from '@/components/artifacts/DiagramJsonViewer'
import { appendArtifactError, type ArtifactDraft, type ArtifactError } from '@/lib/artifactMessages'
import {
  DIAGRAM_JSON_KIND,
  REVIEW_JSON_KIND,
  artifactKindLabel,
  buildArtifactsGallery,
  formatRelativeAge,
  galleryRepoOptions,
  gallerySummary,
  hasReviewFile,
  isViewableFile,
  viewerFile,
  type ArtifactFile,
  type ArtifactManifest,
} from '@/lib/artifactsGallery'
import { repoDisplayName } from './homeScopesModel'
import type { LeadRow } from '../types'
import { isAnnotatableFileKind } from '@/lib/annotationGeometry'
import { validateAnnotationsPayload, type Annotation, type AnnotationPayload } from '@/lib/annotations'
import type { DiagramJson } from '@/lib/diagramJson'
import { parseGuide } from '@/lib/guidedReview'
import { parseReviewPr, shortSha, type ReviewPrRef } from '@/lib/reviewVerdict'

/** The image kinds the store sniffs; shown as an `<img>` and never read as text. */
const IMAGE_FILE_KINDS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp', 'gif'])
/** The video kinds the store sniffs; shown as a plain `<video controls>` and never read as text. */
const VIDEO_FILE_KINDS: ReadonlySet<string> = new Set(['mp4', 'webm', 'mov'])

export interface ArtifactsViewProps {
  /** The whole `/api/artifacts` listing. Filtered here, so the repo choices cover every repository. */
  artifacts: ArtifactManifest[]
  /** Board lead rows, for a repo chip's display label only (the filter itself stays on the repo). */
  leads?: LeadRow[]
  /** The repository filter, or null for every repository. */
  repo: string | null
  /** The open artifact's id, or null when the list alone is shown. */
  selectedId: string | null
  /** True while the listing is being fetched. */
  loading?: boolean
  /** Why the listing could not be read, when it could not. */
  error?: string | null
  /**
   * Shows this text for the open text file instead of reading it from the store. For
   * rendering the view without a store (a static render); the app never passes it.
   */
  text?: string
  /** One screen at a time: the list, or the viewer. */
  narrow?: boolean
  onRepoChange: (repo: string | null) => void
  onSelect: (id: string | null) => void
  onClose: () => void
  /**
   * Pick, from the carousel: draft a reference to `manifest` into the composer of the
   * session that owns it. Returns true when a draft was queued; false when no live
   * session owns the artifact, which the carousel then says. Never sends.
   */
  onPick?: (manifest: ArtifactManifest, fileName: string | null) => boolean
  /**
   * Send-to-draft for artifact annotations: serialize `payload` into a Markdown
   * feedback block and queue it into the owning session's composer through the
   * same Pick path. Never sends. The Annotate mode in the viewer calls it.
   */
  onSendAnnotations?: (manifest: ArtifactManifest, payload: AnnotationPayload) => boolean
  /**
   * Export changes, for the editable `.diagram.json` viewer: serialize the edited
   * diagram as a Markdown draft and queue it into the owning session's composer
   * through the same Pick path. Never sends.
   */
  onSendDiagramDraft?: (manifest: ArtifactManifest, diagram: DiagramJson) => boolean
  /**
   * Send errors to draft for an HTML artifact: serialize the errors its frame
   * reported into a Markdown block and queue it into the owning session's
   * composer through the same Pick path. Never sends. The viewer and the carousel
   * offer it; it is absent when no session is wired, and then the button says so.
   */
  onSendArtifactErrors?: (manifest: ArtifactManifest, fileName: string, errors: readonly ArtifactError[]) => boolean
  /**
   * Send a draft from an HTML artifact's frame to the owning session's composer:
   * `window.amaryl.sendDraft` produces text only, the app serializes it as
   * untrusted frame output and queues it through the same Pick path. Never
   * sends. Returns false when no live session owns the artifact; the bridge then
   * turns off for that file with a visible reason.
   */
  onSendArtifactDraft?: (manifest: ArtifactManifest, fileName: string, draft: ArtifactDraft) => boolean
  /**
   * Open a review artifact in the guided review viewer: the app routes to
   * `#/review?artifact=<id>`. The viewer header offers "Open review" only when
   * the artifact holds a `*.review.json` file.
   */
  onOpenReview?: (manifest: ArtifactManifest) => void
}

/** The same-origin source of one stored file: opaque id, validated name, nothing else. */
export function artifactFileSrc(artifactId: string, file: ArtifactFile): string {
  return `/api/artifacts/${encodeURIComponent(artifactId)}/files/${encodeURIComponent(file.name)}`
}

/**
 * The revision an annotation payload names: the content hash of the file being
 * annotated (the store addresses files by it), falling back to the manifest's
 * creation time and finally its opaque id. Never empty, so the payload validates.
 */
function annotationRevision(manifest: ArtifactManifest, file: ArtifactFile): string {
  return file.sha256 || manifest.createdAt || manifest.id
}

interface AnnotationStoreState {
  /** The artifact/file this state belongs to; anything else resets to Interact. */
  key: string
  active: boolean
  annotations: Annotation[]
  nextId: number
  sendNote: string | null
}

const EMPTY_ANNOTATION_STATE: AnnotationStoreState = {
  key: '',
  active: false,
  annotations: [],
  nextId: 1,
  sendNote: null,
}

function RepoFilter({ repo, all, onRepoChange, leads = [] }: { repo: string | null; all: ArtifactManifest[]; onRepoChange: (r: string | null) => void; leads?: LeadRow[] }) {
  const options = galleryRepoOptions(all)
  if (options.length <= 2) return null
  return (
    <div className="flex min-w-0 items-center gap-1 overflow-x-auto border-b border-border px-3 py-1.5" role="group" aria-label="Filter by repository">
      {options.map((option) => {
        const active = (option.repo || null) === repo
        return (
          <button
            key={option.repo || '__all'}
            type="button"
            aria-pressed={active}
            data-testid="gallery-repo-option"
            data-repo={option.repo}
            data-count={option.count}
            onClick={() => onRepoChange(option.repo || null)}
            className={cn(
              'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              active ? 'border-input bg-accent text-foreground' : 'border-border bg-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground',
            )}
          >
            {/* Display label only: key, data-repo and onRepoChange stay on the canonical repo (it is the route). */}
            {(option.repo && repoDisplayName(option.repo, leads)) || 'All repos'}
            <span className="tabular-nums text-muted-foreground">{option.count}</span>
          </button>
        )
      })}
    </div>
  )
}

function ArtifactRow({ row, onSelect }: { row: ReturnType<typeof buildArtifactsGallery>['rows'][number]; onSelect: (id: string) => void }) {
  const { manifest, primary, selected } = row
  return (
    <li>
      <button
        type="button"
        data-testid="gallery-row"
        data-id={manifest.id}
        data-repo={manifest.repo}
        data-title={manifest.title}
        data-kind={primary?.kind ?? ''}
        data-version-count={row.versionCount > 1 ? row.versionCount : undefined}
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelect(manifest.id)}
        className={cn(
          'flex w-full cursor-pointer flex-col gap-1 border-0 border-l-2 bg-transparent px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
          selected ? 'border-l-[var(--color-accent-ink)] bg-accent' : 'border-l-transparent hover:bg-accent/40',
        )}
      >
        <span className="flex w-full min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium leading-5 text-foreground">{manifest.title}</span>
          {row.versionCount > 1 && (
            <span
              className="shrink-0 rounded-full border border-border bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground tabular-nums"
              data-testid="gallery-row-versions"
            >
              {`${row.versionCount} versions`}
            </span>
          )}
          {primary && (
            <span className="shrink-0 rounded-full border border-border px-1.5 py-px text-[10px] font-medium text-muted-foreground" data-testid="gallery-row-kind">
              {artifactKindLabel(primary.kind)}
            </span>
          )}
        </span>
        <span className="flex w-full min-w-0 items-center gap-1.5 truncate text-[11px] text-muted-foreground tabular-nums">
          <span className="truncate">{manifest.repo}</span>
          <span aria-hidden>·</span>
          <span className="truncate">{gallerySummary(manifest)}</span>
        </span>
      </button>
    </li>
  )
}

function ViewerFileList({ manifest, file, onOpenFile }: { manifest: ArtifactManifest; file: ArtifactFile | null; onOpenFile?: (name: string) => void }) {
  const files = manifest.files.filter(isViewableFile)
  if (files.length <= 1) return null
  return (
    <div className="flex min-w-0 items-center gap-1 overflow-x-auto border-b border-border px-3 py-1.5" role="group" aria-label="Files in this artifact">
      {files.map((f) => (
        <button
          key={f.name}
          type="button"
          data-testid="artifact-viewer-file"
          data-file={f.name}
          aria-current={file?.name === f.name ? 'true' : undefined}
          onClick={() => onOpenFile?.(f.name)}
          className={cn(
            'inline-flex h-6 max-w-[220px] shrink-0 cursor-pointer items-center gap-1 truncate rounded-sm border px-2 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
            file?.name === f.name ? 'border-input bg-accent text-foreground' : 'border-border bg-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground',
          )}
        >
          <span className="truncate">{f.name}</span>
        </button>
      ))}
    </div>
  )
}

/**
 * The open text file's bytes as text. Only text kinds are ever read here: HTML is read
 * by `SandboxedArtifactFrame` alone and an image is never read as text.
 *
 * A failed read is reported, never swallowed: an empty `<pre>` says "this file is blank",
 * which is a different and wrong thing for the founder to conclude.
 *
 * Shared by the gallery viewer and the side-by-side Artifact pane.
 */
export function useArtifactText(manifest: ArtifactManifest | null, file: ArtifactFile | null, override?: string): { text: string | null; loading: boolean; error: string | null } {
  const artifactId = manifest?.id ?? null
  const fileName = file?.name ?? null
  // Only a text kind is ever read here: HTML is read by SandboxedArtifactFrame alone
  // and an image is never read as text.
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

interface ReviewCardModel {
  title: string
  intent: string
  fileCount: number
  pr: ReviewPrRef | null
}

/**
 * The compact summary of a stored `*.review.json` file, parsed without trusting
 * it: a malformed file is a readable error, never raw JSON in a pre. The guide
 * must pass the same strict validation the review viewer applies.
 */
function parseReviewCard(
  text: string | null | undefined,
): { ok: true; card: ReviewCardModel } | { ok: false; error: string } {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { ok: false, error: 'This review file is empty.' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: 'This review file is not valid JSON.' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'This review file is not a review.' }
  }
  const record = parsed as Record<string, unknown>
  const guide = parseGuide(record.guide)
  if (!guide) return { ok: false, error: 'This review file has no valid guide.' }
  const fileCount =
    guide.sections.reduce((total, section) => total + section.diffs.length, 0) + guide.unplacedFiles.length
  return {
    ok: true,
    card: { title: guide.title, intent: guide.intent, fileCount, pr: parseReviewPr(record.pr) },
  }
}

/**
 * How one file is shown. Decided by the sniffed kind alone.
 *
 * The one renderer the gallery viewer and the side-by-side Artifact pane
 * share, so there is still a single place where artifact HTML reaches the
 * page (the sandboxed frame inside it) and never a third copy of the rules.
 */
export function ViewerBody({
  manifest,
  file,
  text,
  textLoading,
  textError,
  onSendDiagramDraft,
  onOpenReview,
  onArtifactError,
  onArtifactDraft,
}: {
  manifest: ArtifactManifest
  file: ArtifactFile
  text?: string | null
  textLoading?: boolean
  textError?: string | null
  onSendDiagramDraft?: (manifest: ArtifactManifest, diagram: DiagramJson) => boolean
  onOpenReview?: (manifest: ArtifactManifest) => void
  /** A runtime error, console.error, rejection or CSP violation raised inside the frame. */
  onArtifactError?: (error: ArtifactError) => void
  /** An unsent draft the HTML frame handed to `window.amaryl.sendDraft`. */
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
          data-testid="artifact-viewer-image"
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
    // The editable diagram: strict schema parse, SVG rendered with React elements
    // only, client-side edits, and Export that only queues a composer draft.
    return (
      <DiagramJsonViewer
        manifest={manifest}
        file={file}
        text={text ?? null}
        textLoading={textLoading === true}
        textError={textError ?? null}
        onExport={onSendDiagramDraft}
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
          data-testid="artifact-viewer-video"
          data-file={file.name}
          className="max-h-full max-w-full bg-black object-contain"
        />
      </div>
    )
  }
  if (textError) {
    return (
      <div className="m-3 self-start rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2 text-[12px] text-foreground" role="alert" data-testid="artifact-viewer-error">
        {textError}
      </div>
    )
  }
  if (file.kind === REVIEW_JSON_KIND) {
    if (textLoading) {
      return (
        <div className="p-3 text-[12px] text-muted-foreground" data-testid="artifact-review-card-loading">
          Loading review…
        </div>
      )
    }
    const review = parseReviewCard(text)
    if (!review.ok) {
      return (
        <div
          className="m-3 self-start rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2 text-[12px] text-foreground"
          role="alert"
          data-testid="artifact-review-card-error"
        >
          {review.error}
        </div>
      )
    }
    const { card } = review
    return (
      <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto p-4 max-sm:p-3">
        <div className="w-full max-w-md min-w-0 rounded-lg border border-border bg-card p-4" data-testid="artifact-review-card">
          <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Review</p>
          <h3 className="mt-0.5 text-sm font-semibold break-words text-foreground" data-testid="artifact-review-card-title">
            {card.title}
          </h3>
          <p className="mt-2 text-xs break-words text-muted-foreground" data-testid="artifact-review-card-intent">
            {card.intent}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
            <span data-testid="artifact-review-card-files">
              {card.fileCount} {card.fileCount === 1 ? 'file' : 'files'}
            </span>
            {card.pr ? (
              <span data-testid="artifact-review-card-pr">
                PR <code className="font-mono text-foreground">{card.pr.repo}#{card.pr.number}</code>
                {' at '}
                <code className="font-mono">{shortSha(card.pr.head_sha)}</code>
              </span>
            ) : null}
          </div>
          {onOpenReview ? (
            <Button
              type="button"
              size="sm"
              className="mt-4 h-8 w-full px-3 text-[12px] max-sm:h-10"
              data-testid="artifact-review-card-open"
              onClick={() => onOpenReview(manifest)}
            >
              Open review
            </Button>
          ) : null}
        </div>
      </div>
    )
  }
  return (
    <pre className="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-[12px] leading-5 text-foreground" data-testid="artifact-viewer-text">
      {textLoading ? 'Loading…' : text ?? ''}
    </pre>
  )
}

export function ArtifactsView({
  artifacts,
  leads = [],
  repo,
  selectedId,
  loading = false,
  error = null,
  text,
  narrow = false,
  onRepoChange,
  onSelect,
  onClose,
  onPick,
  onSendAnnotations,
  onSendDiagramDraft,
  onSendArtifactErrors,
  onSendArtifactDraft,
  onOpenReview,
}: ArtifactsViewProps) {
  const gallery = buildArtifactsGallery(artifacts, { repo, selectedId })
  const selected = gallery.selected
  // Which of the open artifact's files is showing. It is the primary file until the
  // founder picks another, and it resets with every new artifact: a choice made in one
  // must not carry into the next, where that name may not exist. Keying the choice on the
  // artifact makes that so without an effect.
  const [picked, setPicked] = useState<{ artifactId: string; fileName: string } | null>(null)
  const pickedForThis = selected && picked?.artifactId === selected.manifest.id ? viewerFile(selected.manifest, picked.fileName) : null
  const file = selected ? (pickedForThis ?? viewerFile(selected.manifest, null)) : null
  const showList = !narrow || !selected
  const showViewer = Boolean(selected)
  const { text: fileText, loading: textLoading, error: textError } = useArtifactText(selected?.manifest ?? null, file, text)
  const annotatable = file !== null && isAnnotatableFileKind(file.kind)
  // Annotations belong to the one artifact file they were drawn on, the way the picked
  // file does: switching artifact or file starts on Interact with an empty list.
  const annotationKey = selected && file ? `${selected.manifest.id}/${file.name}` : ''
  const [annotationStore, setAnnotationStore] = useState<AnnotationStoreState>(EMPTY_ANNOTATION_STATE)
  const annotationStateForFile = annotationStore.key === annotationKey ? annotationStore : null
  const annotating = annotatable && annotationStateForFile?.active === true
  const annotations = annotationStateForFile?.annotations ?? []
  const sendNote = annotationStateForFile?.sendNote ?? null
  const updateAnnotations = (change: (state: AnnotationStoreState) => AnnotationStoreState) => {
    setAnnotationStore((previous) => {
      const base = previous.key === annotationKey ? previous : { ...EMPTY_ANNOTATION_STATE, key: annotationKey }
      return change(base)
    })
  }
  const setAnnotating = (active: boolean) => {
    updateAnnotations((state) => ({ ...state, active, sendNote: null }))
  }
  const onAddAnnotation = (draft: AnnotationDraft) => {
    updateAnnotations((state) => {
      const id = `ann-${state.nextId}`
      const createdAt = new Date().toISOString()
      const annotation: Annotation =
        draft.kind === 'image_pin'
          ? { id, kind: 'image_pin', target: draft.target, comment: '', createdAt }
          : draft.kind === 'image_box'
            ? { id, kind: 'image_box', target: draft.target, comment: '', createdAt }
            : draft.kind === 'md_highlight'
              ? { id, kind: 'md_highlight', target: draft.target, comment: '', createdAt }
              : draft.kind === 'video_frame'
                ? { id, kind: 'video_frame', target: draft.target, comment: '', createdAt }
                : { id, kind: 'html_element', target: draft.target, comment: '', createdAt }
      return {
        ...state,
        active: true,
        annotations: [...state.annotations, annotation],
        nextId: state.nextId + 1,
        sendNote: null,
      }
    })
  }
  const onCommentChange = (id: string, comment: string) => {
    updateAnnotations((state) => ({
      ...state,
      annotations: state.annotations.map((annotation) =>
        annotation.id === id ? ({ ...annotation, comment } as Annotation) : annotation,
      ),
      sendNote: null,
    }))
  }
  const onDeleteAnnotation = (id: string) => {
    updateAnnotations((state) => ({
      ...state,
      annotations: state.annotations.filter((annotation) => annotation.id !== id),
      sendNote: null,
    }))
  }
  const canSendAnnotations =
    annotating &&
    annotations.length > 0 &&
    annotations.every((annotation) => annotation.comment.trim().length > 0) &&
    typeof onSendAnnotations === 'function'
  const onSendDraft = () => {
    if (!selected || !file || !onSendAnnotations) {
      updateAnnotations((state) => ({ ...state, sendNote: 'No session is wired here, so nothing was drafted.' }))
      return
    }
    const payload: AnnotationPayload = {
      artifact_id: selected.manifest.id,
      revision: annotationRevision(selected.manifest, file),
      annotations,
    }
    let valid: AnnotationPayload
    try {
      valid = validateAnnotationsPayload(payload)
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err)
      updateAnnotations((state) => ({ ...state, sendNote: `Cannot draft these annotations: ${reason}` }))
      return
    }
    let drafted = false
    try {
      // onSendAnnotations queues the Markdown draft into the owning session's composer
      // and opens it (the carousel Pick's queue); it never sends.
      drafted = onSendAnnotations(selected.manifest, valid)
    } catch {
      drafted = false
    }
    updateAnnotations((state) => ({
      ...state,
      sendNote: drafted
        ? 'Draft queued in the owning session’s composer. Nothing was sent.'
        : 'No live session owns this artifact, so nothing was drafted.',
    }))
  }
  const onOpenFile = (fileName: string) => {
    if (selected) setPicked({ artifactId: selected.manifest.id, fileName })
  }
  // Errors the HTML frames raised. The state lives here, above both the viewer and
  // the carousel, because the viewer is not mounted while the carousel is open and
  // the list must not vanish on the way: keyed on the artifact file, like the picked
  // file. Each frame reports again on every mount (and on the parent's hello), and
  // appendArtifactError drops the repeats, so a remount refills rather than doubles.
  const [frameErrors, setFrameErrors] = useState<ReadonlyMap<string, readonly ArtifactError[]>>(new Map())
  const [errorsOpenKey, setErrorsOpenKey] = useState<string | null>(null)
  const [errorsNoteKey, setErrorsNoteKey] = useState<{ key: string; note: string } | null>(null)
  // The artifact file whose last Send found no live owner: Send stays off, and says so,
  // until the founder moves on (the next file may well have a live owner).
  const [errorsUnownedKey, setErrorsUnownedKey] = useState<string | null>(null)
  const artifactViewerErrorsId = useId()
  const errorsFor = (artifactId: string, fileName: string): readonly ArtifactError[] => frameErrors.get(`${artifactId}/${fileName}`) ?? []
  const onFrameError = (artifactId: string, fileName: string, error: ArtifactError) => {
    const key = `${artifactId}/${fileName}`
    setFrameErrors((previous) => {
      const next = new Map(previous)
      next.set(key, appendArtifactError(previous.get(key) ?? [], error))
      return next
    })
  }
  const toggleErrors = (key: string) => setErrorsOpenKey((previous) => (previous === key ? null : key))
  // Send errors to draft: the Markdown block is built from the validated list, and
  // handed to the app, which queues it into the owning session's composer and opens
  // it. Nothing is ever sent. The note stays with the artifact it is about.
  const sendErrors = (manifest: ArtifactManifest, fileName: string) => {
    const key = `${manifest.id}/${fileName}`
    const errors = errorsFor(manifest.id, fileName)
    let drafted = false
    let note: string
    if (typeof onSendArtifactErrors !== 'function') {
      note = 'No session is wired here, so nothing was drafted.'
    } else if (errors.length === 0) {
      note = 'There are no errors to draft.'
    } else {
      try {
        drafted = onSendArtifactErrors(manifest, fileName, errors)
        note = drafted ? 'Draft queued in the owning session’s composer. Nothing was sent.' : 'No live session owns this artifact, so nothing was drafted.'
      } catch {
        drafted = false
        note = 'The errors could not be drafted.'
      }
    }
    setErrorsNoteKey({ key, note })
    // Remember an owner that is not live, so Send says so up front from now on
    // rather than only after the click. Keyed on the artifact file, like the note.
    if (!drafted) setErrorsUnownedKey(key)
    return drafted
  }
  const errorsPanelPill = (manifest: ArtifactManifest, fileName: string, listId: string) => (
    <ArtifactErrorsPill
      errors={errorsFor(manifest.id, fileName)}
      open={errorsOpenKey === `${manifest.id}/${fileName}`}
      onToggle={() => toggleErrors(`${manifest.id}/${fileName}`)}
      listId={listId}
    />
  )
  const errorsPanelList = (manifest: ArtifactManifest, fileName: string, listId: string) => {
    const key = `${manifest.id}/${fileName}`
    // Send is off only when there is provably nowhere to draft: no callback at all,
    // or a draft that just found no live owner. It never goes dark for a maybe.
    const unowned = errorsUnownedKey === key
    return (
      <ArtifactErrorsList
        errors={errorsFor(manifest.id, fileName)}
        listId={listId}
        onSend={typeof onSendArtifactErrors === 'function' && !unowned ? () => sendErrors(manifest, fileName) : undefined}
        sendNote={errorsNoteKey?.key === key ? errorsNoteKey.note : null}
        unavailableReason={unowned ? 'No live session owns this artifact, so there is nowhere to draft the errors.' : undefined}
      />
    )
  }
  // Drafts from the HTML frame: the same handoff as errors, but the text comes
  // from `window.amaryl.sendDraft`. The note and the off switch are keyed on
  // the artifact file, like the errors above, so they never follow the founder
  // to another artifact whose owner may be live. Once a draft finds no live
  // owner, the ref stops further drafts immediately (even before a re-render)
  // and the visible note says why the bridge is off.
  const [draftNoteKey, setDraftNoteKey] = useState<{ key: string; note: string } | null>(null)
  const [draftOffKey, setDraftOffKey] = useState<string | null>(null)
  const draftOffRef = useRef<string | null>(null)
  const onFrameDraft = (manifest: ArtifactManifest, fileName: string, draft: ArtifactDraft): boolean => {
    const key = `${manifest.id}/${fileName}`
    if (draftOffRef.current === key) return false
    let drafted = false
    let note: string
    if (typeof onSendArtifactDraft !== 'function') {
      note = 'No session is wired here, so nothing was drafted.'
    } else {
      try {
        drafted = onSendArtifactDraft(manifest, fileName, draft)
        note = drafted
          ? 'Draft queued in the owning session’s composer. Nothing was sent.'
          : 'No live session owns this artifact, so nothing was drafted.'
      } catch {
        drafted = false
        note = 'The artifact draft could not be queued.'
      }
    }
    setDraftNoteKey({ key, note })
    if (!drafted) {
      draftOffRef.current = key
      setDraftOffKey(key)
    }
    return drafted
  }
  const draftNoteFor = (manifest: ArtifactManifest, fileName: string): string | null =>
    draftNoteKey?.key === `${manifest.id}/${fileName}` ? draftNoteKey.note : null
  // The carousel is local to this view: closing it is the viewer's own Close-like
  // step back to the split view, with the stepped-to artifact left selected. The
  // Full screen button is remembered so closing can hand focus back to it.
  const [carouselOpen, setCarouselOpen] = useState(false)
  const expandRef = useRef<HTMLButtonElement>(null)
  // The carousel steps the gallery's rows, so an older version standing in for its
  // series opens there as itself rather than as the newest version it was collapsed to.
  const carouselManifests = gallery.rows.map((row) => (row.selected && selected ? selected.manifest : row.manifest))
  const selectVersion = (version: ArtifactManifest | undefined) => {
    if (version) onSelect(version.id)
  }
  // Which artifact a Pick could not draft for. Keyed on the artifact, like the picked
  // file: the note is about that artifact's owner, and must not follow the founder to
  // the next one, whose owner may well be live.
  const [pickMissed, setPickMissed] = useState<string | null>(null)
  const pickUnavailable = selected !== null && pickMissed === selected.manifest.id

  return (
    <div
      className={cn(
        'grid h-full min-h-0 w-full min-w-0 overflow-hidden bg-background',
        showList && showViewer ? 'grid-cols-[340px_minmax(0,1fr)]' : 'grid-cols-1',
      )}
      data-testid="artifacts-gallery"
      data-repo={repo ?? ''}
      data-list={showList ? 'true' : 'false'}
      data-detail={showViewer ? 'true' : 'false'}
    >
      {showList && (
        // Beside the viewer the list is its own column, so its right edge is a border.
        <section
          className={cn('flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-card', showViewer && 'border-r border-border')}
          aria-label="Artifacts"
          data-testid="gallery-list"
        >
          <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
            <h1 className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">Artifacts</h1>
            {/* No count on a failed read: the rows it would count may be stale. */}
            {!error && (
              <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums" data-testid="gallery-count">
                {gallery.rows.length === gallery.total ? gallery.total : `${gallery.rows.length} of ${gallery.total}`}
              </span>
            )}
          </header>
          {!error && <RepoFilter repo={repo} all={gallery.all} onRepoChange={onRepoChange} leads={leads} />}
          {error ? (
            // A failed read owns the list body: nothing above it that may be stale.
            <div className="m-3 rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2 text-[12px] text-foreground" role="alert" data-testid="gallery-error">
              {error}
            </div>
          ) : loading && gallery.rows.length === 0 ? (
            <div className="px-3 py-6 text-[12px] text-muted-foreground" data-testid="gallery-loading">
              Loading artifacts…
            </div>
          ) : gallery.rows.length === 0 ? (
            <div className="px-3 py-6 text-[12px] text-muted-foreground" data-testid="gallery-empty">
              {repo ? `No artifacts from ${repo} yet.` : 'No artifacts yet. Agents add prototypes, screenshots and specs here as they work.'}
            </div>
          ) : (
            <ul className="m-0 min-h-0 flex-1 list-none overflow-y-auto p-0" aria-label="Artifacts">
              {gallery.rows.map((row) => (
                <ArtifactRow key={row.manifest.id} row={row} onSelect={onSelect} />
              ))}
            </ul>
          )}
        </section>
      )}

      {showViewer && selected && !carouselOpen && (
        // Not mounted at all while the carousel is up (a hidden frame would still run its
        // script): the carousel is showing this same artifact, and an HTML artifact must
        // never run twice.
        <section
          className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"
          aria-label="Artifact"
          data-testid="artifact-viewer"
          data-id={selected.manifest.id}
          data-version={selected.version}
          data-version-count={selected.versionCount}
          data-newest={selected.isNewest ? 'true' : 'false'}
        >
          <header className="flex shrink-0 flex-col border-b border-border">
            {/* The bar row: title, errors pill and the viewer's actions. The version
                stepper, when there is one, is a row of its own under it. */}
            <div className="flex h-9 min-w-0 items-center gap-2 px-2" data-testid="artifact-viewer-bar">
            {narrow && (
              <Button type="button" variant="ghost" size="icon" className="size-6" aria-label="Back to artifacts" data-testid="artifact-viewer-back" onClick={() => onSelect(null)}>
                <ArrowLeft size={13} />
              </Button>
            )}
            <h2 className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground" title={selected.manifest.title}>
              {selected.manifest.title}
            </h2>
            {file && !(narrow && (annotatable || hasReviewFile(selected.manifest))) && (
              <span className="shrink-0 truncate text-[11px] text-muted-foreground tabular-nums" data-testid="artifact-viewer-meta">
                {selected.manifest.repo} · {formatRelativeAge(selected.manifest.createdAt)}
              </span>
            )}
            {file && errorsPanelPill(selected.manifest, file.name, artifactViewerErrorsId)}
            {annotatable && (
              <div
                className="flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-muted p-0.5"
                role="group"
                aria-label="View mode"
              >
                <button
                  type="button"
                  data-testid="artifact-viewer-mode-interact"
                  aria-pressed={!annotating}
                  onClick={() => setAnnotating(false)}
                  className={cn(
                    'inline-flex h-5 cursor-pointer items-center rounded-sm px-1.5 text-[10.5px] font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:h-8 max-sm:px-2 max-sm:text-[11px]',
                    !annotating ? 'bg-accent text-foreground' : 'bg-transparent text-muted-foreground hover:text-foreground',
                  )}
                >
                  Interact
                </button>
                <button
                  type="button"
                  data-testid="artifact-viewer-mode-annotate"
                  aria-pressed={annotating}
                  onClick={() => setAnnotating(true)}
                  className={cn(
                    'inline-flex h-5 cursor-pointer items-center rounded-sm px-1.5 text-[10.5px] font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:h-8 max-sm:px-2 max-sm:text-[11px]',
                    annotating ? 'bg-accent text-foreground' : 'bg-transparent text-muted-foreground hover:text-foreground',
                  )}
                >
                  Annotate
                </button>
              </div>
            )}
            {selected && hasReviewFile(selected.manifest) && onOpenReview && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-6 shrink-0 px-2 text-[11px] max-sm:h-8"
                data-testid="artifact-viewer-open-review"
                onClick={() => onOpenReview(selected.manifest)}
              >
                Open review
              </Button>
            )}
            {/* One way out of the detail on a phone: Back. A Close beside it would be the
                same action twice in the same bar. */}
            {!narrow && (
              <Button type="button" variant="ghost" size="icon" className="size-6" aria-label="Close artifact" data-testid="artifact-viewer-close" onClick={onClose}>
                <X size={13} />
              </Button>
            )}
            <Button
              ref={expandRef}
              type="button"
              variant="ghost"
              size="icon"
              className="size-6"
              aria-label="Full screen (arrow keys to step, Esc to close)"
              title="Full screen"
              data-testid="artifact-viewer-expand"
              onClick={() => setCarouselOpen(true)}
            >
              <Maximize2 size={13} />
            </Button>
            </div>
            {selected.versionCount > 1 && (
              <div
                className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/60 px-2 py-1"
                role="group"
                aria-label="Artifact versions"
                data-testid="artifact-viewer-series"
                data-version={selected.version}
                data-version-count={selected.versionCount}
                data-newest={selected.isNewest ? 'true' : 'false'}
              >
                <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label="Version stepper">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6 max-sm:size-[36px]"
                    aria-label="Previous version"
                    data-testid="artifact-viewer-version-prev"
                    disabled={selected.version <= 1}
                    onClick={() => selectVersion(selected.versions[selected.version - 2])}
                  >
                    <ChevronLeft size={13} />
                  </Button>
                  <span
                    className="min-w-[3.25rem] text-center text-[11px] font-medium text-foreground tabular-nums"
                    data-testid="artifact-viewer-version-label"
                    aria-live="polite"
                  >
                    {`v${selected.version} / ${selected.versionCount}`}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6 max-sm:size-[36px]"
                    aria-label="Next version"
                    data-testid="artifact-viewer-version-next"
                    disabled={selected.version >= selected.versionCount}
                    onClick={() => selectVersion(selected.versions[selected.version])}
                  >
                    <ChevronRight size={13} />
                  </Button>
                </div>
                {!selected.isNewest && (
                  <span
                    className="shrink-0 rounded-full border border-[var(--risk-border)] bg-[var(--risk-bg)] px-1.5 py-px text-[10px] font-medium text-foreground"
                    data-testid="artifact-viewer-older"
                  >
                    Older version
                  </span>
                )}
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="h-6 shrink-0 px-2 text-[11px] max-sm:h-[36px]"
                  data-testid="artifact-viewer-go-newest"
                  disabled={selected.isNewest}
                  onClick={() => selectVersion(selected.versions[selected.versionCount - 1])}
                >
                  Go to newest
                </Button>
              </div>
            )}
          </header>
          {file && errorsOpenKey === `${selected.manifest.id}/${file.name}` && errorsPanelList(selected.manifest, file.name, artifactViewerErrorsId)}
          {file && draftNoteFor(selected.manifest, file.name) !== null && (
            <div
              className="mx-3 mt-2 self-start rounded-md border border-border bg-muted px-3 py-1.5 text-[11.5px] text-muted-foreground"
              role="status"
              data-testid="artifact-draft-note"
              data-draft-off={draftOffKey === `${selected.manifest.id}/${file.name}` ? 'true' : undefined}
            >
              {draftNoteFor(selected.manifest, file.name)}
            </div>
          )}
          {file ? (
            <>
              <ViewerFileList manifest={selected.manifest} file={file} onOpenFile={onOpenFile} />
              {annotating ? (
                <ArtifactAnnotator
                  key={`${selected.manifest.id}/${file.name}`}
                  manifest={selected.manifest}
                  file={file}
                  text={fileText}
                  textLoading={textLoading}
                  textError={textError}
                  annotations={annotations}
                  onAddAnnotation={onAddAnnotation}
                  onCommentChange={onCommentChange}
                  onDeleteAnnotation={onDeleteAnnotation}
                  onSendDraft={onSendDraft}
                  canSend={canSendAnnotations}
                  sendNote={sendNote}
                  onArtifactError={file.kind === 'html' ? (error) => onFrameError(selected.manifest.id, file.name, error) : undefined}
                  onArtifactDraft={file.kind === 'html' ? (draft) => onFrameDraft(selected.manifest, file.name, draft) : undefined}
                />
              ) : (
                <ViewerBody
                  key={`${selected.manifest.id}/${file.name}`}
                  manifest={selected.manifest}
                  file={file}
                  text={fileText}
                  textLoading={textLoading}
                  textError={textError}
                  onSendDiagramDraft={onSendDiagramDraft}
                  onOpenReview={onOpenReview}
                  onArtifactError={file.kind === 'html' ? (error) => onFrameError(selected.manifest.id, file.name, error) : undefined}
                  onArtifactDraft={file.kind === 'html' ? (draft) => onFrameDraft(selected.manifest, file.name, draft) : undefined}
                />
              )}
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center px-6 text-[12.5px] text-muted-foreground" data-testid="artifact-viewer-nothing">
              This artifact has no file the viewer can show.
            </div>
          )}
        </section>
      )}

      {carouselOpen && selected && (
        <ArtifactCarousel
          manifests={carouselManifests}
          currentId={selected.manifest.id}
          text={text}
          pickUnavailable={pickUnavailable}
          onStep={(id) => onSelect(id)}
          onClose={() => {
            setCarouselOpen(false)
            // Back to the control that opened it, as Esc promises.
            requestAnimationFrame(() => expandRef.current?.focus())
          }}
          onPick={(manifest, fileName) => {
            // onPick queues the draft and opens the owning session; it answers false only
            // when no live session owns the artifact, and then the carousel says so.
            const drafted = onPick ? onPick(manifest, fileName) : false
            setPickMissed(drafted ? null : manifest.id)
          }}
          onSendDiagramDraft={onSendDiagramDraft}
          onArtifactError={(manifest, fileName, error) => onFrameError(manifest.id, fileName, error)}
          onArtifactDraft={(manifest, fileName, draft) => {
            onFrameDraft(manifest, fileName, draft)
          }}
          draftNote={selected && file ? draftNoteFor(selected.manifest, file.name) : null}
          errors={selected ? (file ? errorsFor(selected.manifest.id, file.name) : []) : []}
          errorsOpen={Boolean(selected && file && errorsOpenKey === `${selected.manifest.id}/${file.name}`)}
          onErrorsToggle={() => {
            if (selected && file) toggleErrors(`${selected.manifest.id}/${file.name}`)
          }}
          onSendErrors={
            typeof onSendArtifactErrors === 'function' && selected && file && errorsUnownedKey !== `${selected.manifest.id}/${file.name}`
              ? () => sendErrors(selected.manifest, file.name)
              : undefined
          }
          errorsNote={selected && file && errorsNoteKey?.key === `${selected.manifest.id}/${file.name}` ? errorsNoteKey.note : null}
          errorsUnavailableReason={
            selected && file && errorsUnownedKey === `${selected.manifest.id}/${file.name}`
              ? 'No live session owns this artifact, so there is nowhere to draft the errors.'
              : undefined
          }
        />
      )}
    </div>
  )
}
