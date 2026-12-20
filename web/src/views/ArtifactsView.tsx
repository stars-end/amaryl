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
 * - An image is a plain same-origin `<img>`, its source built from the opaque id and
 *   a validated file name, never from any URL the listing carried.
 * - Text is text: React escapes it, whatever it contains.
 *
 * On a phone (or whenever `narrow` is set) the list and the viewer are one screen at
 * a time; otherwise the viewer sits beside the list.
 */
import { ArrowLeft, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { SandboxedArtifactFrame } from '@/components/artifacts/SandboxedArtifactFrame'
import {
  artifactKindLabel,
  buildArtifactsGallery,
  formatRelativeAge,
  galleryRepoOptions,
  gallerySummary,
  isViewableFile,
  viewerFile,
  type ArtifactFile,
  type ArtifactManifest,
} from '@/lib/artifactsGallery'

export interface ArtifactsViewProps {
  /** The whole `/api/artifacts` listing. Filtered here, so the repo choices cover every repository. */
  artifacts: ArtifactManifest[]
  /** The repository filter, or null for every repository. */
  repo: string | null
  /** The open artifact's id, or null when the list alone is shown. */
  selectedId: string | null
  /** True while the listing is being fetched. */
  loading?: boolean
  /** Why the listing could not be read, when it could not. */
  error?: string | null
  /** The open text file's bytes as text; the host fetches it, this view only renders it. */
  text?: string | null
  /** True while that text is being fetched. */
  textLoading?: boolean
  /** One screen at a time: the list, or the viewer. */
  narrow?: boolean
  onRepoChange: (repo: string | null) => void
  onSelect: (id: string | null) => void
  /** Opens one of the artifact's files; the name is this artifact's own. */
  onOpenFile?: (fileName: string) => void
  onClose: () => void
}

/** The same-origin source of one stored file: opaque id, validated name, nothing else. */
export function artifactFileSrc(artifactId: string, file: ArtifactFile): string {
  return `/api/artifacts/${encodeURIComponent(artifactId)}/files/${encodeURIComponent(file.name)}`
}

function RepoFilter({ repo, all, onRepoChange }: { repo: string | null; all: ArtifactManifest[]; onRepoChange: (r: string | null) => void }) {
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
            {option.repo || 'All repos'}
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
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelect(manifest.id)}
        className={cn(
          'flex w-full cursor-pointer flex-col gap-1 border-0 border-l-2 bg-transparent px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
          selected ? 'border-l-[var(--color-accent-ink)] bg-accent' : 'border-l-transparent hover:bg-accent/40',
        )}
      >
        <span className="flex w-full min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium leading-5 text-foreground">{manifest.title}</span>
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

/** How one file is shown. Decided by the sniffed kind alone. */
function ViewerBody({ manifest, file, text, textLoading }: { manifest: ArtifactManifest; file: ArtifactFile; text?: string | null; textLoading?: boolean }) {
  if (file.kind === 'html') {
    // The only way artifact HTML reaches the page: a sandboxed, offline srcDoc.
    return <SandboxedArtifactFrame artifactId={manifest.id} fileName={file.name} title={manifest.title} className="min-h-0 flex-1" />
  }
  if (file.kind === 'png' || file.kind === 'jpeg' || file.kind === 'webp' || file.kind === 'gif') {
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
  return (
    <pre className="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-[12px] leading-5 text-foreground" data-testid="artifact-viewer-text">
      {textLoading ? 'Loading…' : text ?? ''}
    </pre>
  )
}

export function ArtifactsView({
  artifacts,
  repo,
  selectedId,
  loading = false,
  error = null,
  text = null,
  textLoading = false,
  narrow = false,
  onRepoChange,
  onSelect,
  onOpenFile,
  onClose,
}: ArtifactsViewProps) {
  const gallery = buildArtifactsGallery(artifacts, { repo, selectedId })
  const selected = gallery.selected
  const file = selected ? viewerFile(selected.manifest, null) : null
  const showList = !narrow || !selected
  const showViewer = Boolean(selected)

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
        <section className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-card" aria-label="Artifacts" data-testid="gallery-list">
          <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
            <h1 className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">Artifacts</h1>
            {/* No count on a failed read: the rows it would count may be stale. */}
            {!error && (
              <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums" data-testid="gallery-count">
                {gallery.rows.length === gallery.total ? gallery.total : `${gallery.rows.length} of ${gallery.total}`}
              </span>
            )}
          </header>
          {!error && <RepoFilter repo={repo} all={gallery.all} onRepoChange={onRepoChange} />}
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

      {showViewer && selected && (
        <section className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background" aria-label="Artifact" data-testid="artifact-viewer" data-id={selected.manifest.id}>
          <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-2">
            {narrow && (
              <Button type="button" variant="ghost" size="icon" className="size-6" aria-label="Back to artifacts" data-testid="artifact-viewer-back" onClick={() => onSelect(null)}>
                <ArrowLeft size={13} />
              </Button>
            )}
            <h2 className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground" title={selected.manifest.title}>
              {selected.manifest.title}
            </h2>
            {file && (
              <span className="shrink-0 truncate text-[11px] text-muted-foreground tabular-nums" data-testid="artifact-viewer-meta">
                {selected.manifest.repo} · {formatRelativeAge(selected.manifest.createdAt)}
              </span>
            )}
            <Button type="button" variant="ghost" size="icon" className="size-6" aria-label="Close artifact" data-testid="artifact-viewer-close" onClick={onClose}>
              <X size={13} />
            </Button>
          </header>
          {file ? (
            <>
              <ViewerFileList manifest={selected.manifest} file={file} onOpenFile={onOpenFile} />
              <ViewerBody manifest={selected.manifest} file={file} text={text} textLoading={textLoading} />
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center px-6 text-[12.5px] text-muted-foreground" data-testid="artifact-viewer-nothing">
              This artifact has no file the viewer can show.
            </div>
          )}
        </section>
      )}
    </div>
  )
}
