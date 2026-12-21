/**
 * Guided code review viewer: Walkthrough and All files.
 *
 * Walkthrough follows the guide's chapter order, shows each chapter's overview
 * and files, lets the founder tick each chapter Reviewed, and appends a final
 * chapter for `unplacedFiles`. All files lists every patch file in patch order.
 *
 * Diffs are side-by-side on desktop (`>= md`) and a unified single column on a
 * phone. Line content is untrusted: `tokenizeCodeLine` only splits it into
 * tokens and every token is rendered as a React text node, never as markup.
 * An invalid guide (shape, patch parse, or `validateGuideAgainstPatch` not ok)
 * renders an alert naming missing, unknown, and duplicate files and no diff.
 * A 404 from `/api/review` renders a calm "No review loaded" empty state.
 * There are no comment or approve controls.
 */
import { useState, type KeyboardEvent } from 'react'
import { Checkbox } from '@/components/ui/checkbox'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { cn } from '@/lib/utils'
import type { UnifiedDiffFile } from '@/lib/guidedReview'
import {
  buildSideBySideRows,
  buildUnifiedRows,
  formatHunkHeader,
  type DiffHunkRow,
  type DiffLineKind,
} from '@/lib/reviewDiff'
import { tokenizeCodeLine, type SyntaxToken, type SyntaxTokenKind } from '@/lib/reviewSyntax'
import {
  buildReviewModel,
  type ReviewAllFile,
  type ReviewChapter,
  type ReviewModelInvalidGuide,
  type ReviewModelMalformed,
} from '@/lib/reviewViewerModel'

export interface GuidedReviewViewerProps {
  /** Raw guide JSON (validated inside the viewer). */
  guide: unknown
  /** Raw unified diff text (parsed inside the viewer). */
  patch: string
  /** Force the phone single-column fallback; otherwise the viewport decides. */
  narrow?: boolean
  /** Show the loading state while the fixture is being fetched. */
  loading?: boolean
  /** The API answered 404: no review has been sent yet. */
  notFound?: boolean
  /** Show a fetch error instead of a review. */
  error?: string | null
  /** Retry the fetch from the error state. */
  onRetry?: () => void
}

type ReviewTab = 'walkthrough' | 'all-files'

const TOKEN_CLASS: Record<SyntaxTokenKind, string> = {
  plain: '',
  keyword: 'font-medium text-[var(--accent-code)]',
  string: 'text-[var(--color-diff-add)]',
  comment: 'italic text-[var(--transcript-muted)]',
  number: 'text-[var(--md-code-ink)]',
  punctuation: 'text-[var(--t3)]',
  function: 'text-[var(--md-h2)]',
}

function sideBackground(kind: DiffLineKind | null): string {
  if (kind === 'remove') return 'bg-[var(--risk-bg)]'
  if (kind === 'add') return 'bg-[var(--live-bg)]'
  if (kind === 'context') return ''
  return 'bg-muted/20'
}

function lineNumberClass(kind: DiffLineKind | null): string {
  if (kind === 'remove') return 'text-[var(--color-diff-del)]'
  if (kind === 'add') return 'text-[var(--color-diff-add)]'
  return 'text-muted-foreground'
}

function HighlightedCode({ text, path }: { text: string; path: string }) {
  const tokens: SyntaxToken[] = tokenizeCodeLine(text, path)
  return (
    <>
      {tokens.map((token, index) => (
        <span key={index} data-token={token.kind} className={TOKEN_CLASS[token.kind] || undefined}>
          {token.text}
        </span>
      ))}
    </>
  )
}

function HunkSeparator({ row, colSpan }: { row: DiffHunkRow; colSpan: number }) {
  return (
    <tr className="bg-muted/60 text-muted-foreground">
      <td
        data-testid="review-hunk"
        colSpan={colSpan}
        className="border-y border-border px-3 py-1 font-mono text-[11px] break-words whitespace-pre-wrap"
      >
        {formatHunkHeader(row)}
      </td>
    </tr>
  )
}

function SideBySideDiff({ file }: { file: UnifiedDiffFile }) {
  const rows = buildSideBySideRows(file.hunks)
  return (
    <div
      data-testid="review-diff"
      data-layout="side-by-side"
      className="overflow-x-auto border-t border-border bg-[var(--color-code)]"
    >
      <table className="w-full min-w-[560px] table-fixed border-collapse font-mono text-[12px] leading-[1.5]">
        <colgroup>
          <col style={{ width: '3rem' }} />
          <col style={{ width: 'calc(50% - 3rem)' }} />
          <col style={{ width: '3rem' }} />
          <col style={{ width: 'calc(50% - 3rem)' }} />
        </colgroup>
        <tbody>
          {rows.map((row, index) => {
            if (row.kind === 'hunk') return <HunkSeparator key={`h-${index}`} row={row} colSpan={4} />
            const oldKind = row.old?.kind ?? null
            const newKind = row.new?.kind ?? null
            return (
              <tr key={`l-${index}`} data-testid="review-line" data-old-kind={oldKind ?? ''} data-new-kind={newKind ?? ''}>
                <td
                  data-testid="review-line-number"
                  data-side="old"
                  className={cn(
                    'select-none border-r border-border px-2 text-right align-top text-[11px] tabular-nums',
                    lineNumberClass(oldKind),
                  )}
                >
                  {row.old?.lineNumber ?? ''}
                </td>
                <td
                  data-testid="review-line-code"
                  data-side="old"
                  data-kind={oldKind ?? 'blank'}
                  className={cn('min-w-0 px-3 py-0.5 align-top break-words whitespace-pre-wrap', sideBackground(oldKind))}
                >
                  {row.old ? <HighlightedCode text={row.old.text} path={file.path} /> : null}
                </td>
                <td
                  data-testid="review-line-number"
                  data-side="new"
                  className={cn(
                    'select-none border-r border-l border-border px-2 text-right align-top text-[11px] tabular-nums',
                    lineNumberClass(newKind),
                  )}
                >
                  {row.new?.lineNumber ?? ''}
                </td>
                <td
                  data-testid="review-line-code"
                  data-side="new"
                  data-kind={newKind ?? 'blank'}
                  className={cn('min-w-0 px-3 py-0.5 align-top break-words whitespace-pre-wrap', sideBackground(newKind))}
                >
                  {row.new ? <HighlightedCode text={row.new.text} path={file.path} /> : null}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function UnifiedDiffTable({ file }: { file: UnifiedDiffFile }) {
  const rows = buildUnifiedRows(file.hunks)
  return (
    <div
      data-testid="review-diff"
      data-layout="unified"
      className="overflow-x-auto border-t border-border bg-[var(--color-code)]"
    >
      <table className="w-full table-fixed border-collapse font-mono text-[12px] leading-[1.5]">
        <colgroup>
          <col style={{ width: '2.75rem' }} />
          <col style={{ width: '2.75rem' }} />
          <col />
        </colgroup>
        <tbody>
          {rows.map((row, index) => {
            if (row.kind === 'hunk') return <HunkSeparator key={`h-${index}`} row={row} colSpan={3} />
            const prefix = row.lineKind === 'add' ? '+' : row.lineKind === 'remove' ? '-' : ' '
            const oldKind = row.lineKind === 'add' ? null : row.lineKind
            const newKind = row.lineKind === 'remove' ? null : row.lineKind
            return (
              <tr key={`l-${index}`} data-testid="review-line" data-kind={row.lineKind}>
                <td
                  data-testid="review-line-number"
                  data-side="old"
                  className={cn(
                    'select-none border-r border-border px-2 text-right align-top text-[11px] tabular-nums',
                    lineNumberClass(oldKind),
                  )}
                >
                  {row.oldLine ?? ''}
                </td>
                <td
                  data-testid="review-line-number"
                  data-side="new"
                  className={cn(
                    'select-none border-r border-border px-2 text-right align-top text-[11px] tabular-nums',
                    lineNumberClass(newKind),
                  )}
                >
                  {row.newLine ?? ''}
                </td>
                <td
                  data-testid="review-line-code"
                  data-kind={row.lineKind}
                  className={cn('min-w-0 px-3 py-0.5 align-top break-words whitespace-pre-wrap', sideBackground(row.lineKind))}
                >
                  <span
                    className={cn('inline-block w-3 select-none', lineNumberClass(row.lineKind))}
                    aria-hidden="true"
                  >
                    {prefix}
                  </span>
                  <HighlightedCode text={row.text} path={file.path} />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function filePathLabel(file: UnifiedDiffFile): string {
  if (file.renamed && file.oldPath && file.oldPath !== file.path) return `${file.oldPath} → ${file.path}`
  if (file.deleted && file.oldPath) return file.oldPath
  return file.path
}

interface FileFlag {
  flag: 'added' | 'deleted' | 'renamed' | 'binary'
  label: string
  className: string
}

function fileFlags(file: UnifiedDiffFile): FileFlag[] {
  const flags: FileFlag[] = []
  if (file.added) flags.push({ flag: 'added', label: 'Added', className: 'text-[var(--color-diff-add)]' })
  if (file.deleted) flags.push({ flag: 'deleted', label: 'Deleted', className: 'text-[var(--color-diff-del)]' })
  if (file.renamed) flags.push({ flag: 'renamed', label: 'Renamed', className: 'text-[var(--md-h2)]' })
  if (file.binary) flags.push({ flag: 'binary', label: 'Binary', className: 'text-muted-foreground' })
  return flags
}

function ReviewFile({
  file,
  summary,
  scope,
  unified,
}: {
  file: UnifiedDiffFile
  summary: string | null
  scope: 'walkthrough' | 'all-files'
  unified: boolean
}) {
  return (
    <section
      data-testid="review-file"
      data-scope={scope}
      data-file={file.path}
      data-old-path={file.oldPath ?? ''}
      data-new-path={file.newPath ?? ''}
      data-added={file.added ? 'true' : 'false'}
      data-deleted={file.deleted ? 'true' : 'false'}
      data-renamed={file.renamed ? 'true' : 'false'}
      data-binary={file.binary ? 'true' : 'false'}
      className="min-w-0"
    >
      <header
        data-testid="review-file-header"
        className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 max-sm:px-2.5"
      >
        <code
          data-testid="review-file-path"
          className="min-w-0 font-mono text-xs font-medium break-all text-foreground"
        >
          {filePathLabel(file)}
        </code>
        {fileFlags(file).map((flag) => (
          <span
            key={flag.flag}
            data-testid="review-file-flag"
            data-flag={flag.flag}
            className={cn(
              'inline-flex h-5 shrink-0 items-center rounded-sm border border-border bg-muted px-1.5 text-[10px] font-medium',
              flag.className,
            )}
          >
            {flag.label}
          </span>
        ))}
        {summary ? (
          <span data-testid="review-file-summary" className="min-w-0 flex-1 text-xs text-muted-foreground">
            {summary}
          </span>
        ) : null}
      </header>
      {file.binary ? (
        <div
          data-testid="review-binary-note"
          className="border-t border-border px-4 py-3 text-xs text-muted-foreground max-sm:px-2.5"
        >
          Binary file — no text diff to display.
        </div>
      ) : file.hunks.length === 0 ? (
        <div
          data-testid="review-no-text-diff"
          className="border-t border-border px-4 py-3 text-xs text-muted-foreground max-sm:px-2.5"
        >
          {file.renamed ? 'Renamed only — no textual changes.' : 'No textual changes.'}
        </div>
      ) : unified ? (
        <UnifiedDiffTable file={file} />
      ) : (
        <SideBySideDiff file={file} />
      )}
    </section>
  )
}

function ChapterCard({
  chapter,
  reviewed,
  onReviewedChange,
  unified,
}: {
  chapter: ReviewChapter
  reviewed: boolean
  onReviewedChange: (next: boolean) => void
  unified: boolean
}) {
  const checkboxId = `review-reviewed-${chapter.key}`
  return (
    <section
      data-testid="review-chapter"
      data-chapter-key={chapter.key}
      data-chapter-title={chapter.title}
      data-unplaced={chapter.unplaced ? 'true' : 'false'}
      data-reviewed={reviewed ? 'true' : 'false'}
      className="min-w-0 overflow-hidden rounded-lg border border-border bg-card"
    >
      <header className="flex min-w-0 flex-wrap items-start gap-3 border-b border-border px-4 py-3 max-sm:px-2.5">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">{chapter.title}</h2>
          {chapter.overview ? (
            <p data-testid="review-chapter-overview" className="mt-1 text-xs text-muted-foreground">
              {chapter.overview}
            </p>
          ) : null}
        </div>
        <label
          htmlFor={checkboxId}
          className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
        >
          <Checkbox
            id={checkboxId}
            checked={reviewed}
            onCheckedChange={(value) => onReviewedChange(value === true)}
            aria-label={`Reviewed: ${chapter.title}`}
            data-testid="review-chapter-reviewed"
            data-chapter-key={chapter.key}
          />
          <span>Reviewed</span>
        </label>
      </header>
      <div className="min-w-0 divide-y divide-border">
        {chapter.files.map((entry) => (
          <ReviewFile
            key={`${chapter.key}:${entry.path}`}
            file={entry.file}
            summary={entry.summary || null}
            scope="walkthrough"
            unified={unified}
          />
        ))}
      </div>
    </section>
  )
}

function FileList({ label, testid, files }: { label: string; testid: string; files: string[] }) {
  if (files.length === 0) return null
  return (
    <div data-testid={testid} className="min-w-0">
      <dt className="text-xs font-semibold text-foreground">{label}</dt>
      <dd className="mt-1">
        <ul className="list-disc space-y-0.5 pl-5 font-mono text-xs text-muted-foreground">
          {files.map((file) => (
            <li key={file} data-file={file} className="break-all">
              {file}
            </li>
          ))}
        </ul>
      </dd>
    </div>
  )
}

function InvalidGuideAlert({ model }: { model: ReviewModelInvalidGuide | ReviewModelMalformed }) {
  const title = model.kind === 'invalid_guide' ? model.title : null
  return (
    <div
      data-testid="guided-review"
      className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-y-auto bg-background p-4 text-foreground max-sm:p-3"
    >
      <div
        data-testid="review-invalid-guide"
        role="alert"
        data-missing={model.kind === 'invalid_guide' ? model.missing.join(',') : undefined}
        data-unknown={model.kind === 'invalid_guide' ? model.unknown.join(',') : undefined}
        data-duplicate={model.kind === 'invalid_guide' ? model.duplicate.join(',') : undefined}
        className="mx-auto mt-4 w-full max-w-2xl min-w-0 rounded-lg border border-[var(--risk-border)] bg-[var(--risk-bg)] p-4"
      >
        <h1 className="text-base font-semibold break-words text-foreground">
          {title ? `Invalid review guide: ${title}` : 'Invalid review guide'}
        </h1>
        <p data-testid="review-invalid-message" className="mt-2 text-xs break-words text-muted-foreground">
          {model.message}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          No diff is shown until the guide covers every changed file exactly once.
        </p>
        {model.kind === 'invalid_guide' ? (
          <dl className="mt-4 space-y-3">
            <FileList
              label="Missing files (in the patch, not in the guide)"
              testid="review-invalid-missing"
              files={model.missing}
            />
            <FileList
              label="Unknown files (in the guide, not in the patch)"
              testid="review-invalid-unknown"
              files={model.unknown}
            />
            <FileList
              label="Duplicate files (listed more than once)"
              testid="review-invalid-duplicate"
              files={model.duplicate}
            />
          </dl>
        ) : null}
      </div>
    </div>
  )
}

export function GuidedReviewViewer({
  guide,
  patch,
  narrow,
  loading = false,
  notFound = false,
  error = null,
  onRetry,
}: GuidedReviewViewerProps) {
  const phoneQuery = useMediaQuery('(max-width: 767px)')
  const unified = narrow === undefined ? phoneQuery : narrow
  const [tab, setTab] = useState<ReviewTab>('walkthrough')
  const [reviewed, setReviewed] = useState<Record<string, boolean>>({})

  if (loading) {
    return (
      <div
        data-testid="guided-review"
        className="flex h-full min-h-0 w-full min-w-0 flex-col bg-background text-foreground"
      >
        <div data-testid="review-loading" className="px-4 py-6 text-xs text-muted-foreground">
          Loading review…
        </div>
      </div>
    )
  }

  if (notFound) {
    return (
      <div
        data-testid="guided-review"
        className="flex h-full min-h-0 w-full min-w-0 flex-col bg-background p-4 text-foreground max-sm:p-3"
      >
        <div
          data-testid="review-empty-state"
          role="status"
          className="mx-auto mt-4 w-full max-w-2xl min-w-0 rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground"
        >
          No review loaded. Reviews open here when a session sends one.
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div
        data-testid="guided-review"
        className="flex h-full min-h-0 w-full min-w-0 flex-col bg-background text-foreground"
      >
        <div
          data-testid="review-error"
          role="alert"
          className="mx-4 mt-4 flex flex-wrap items-center gap-3 rounded-lg border border-[var(--risk-border)] bg-[var(--risk-bg)] p-4 text-xs text-foreground"
        >
          <span className="min-w-0 break-words">{error}</span>
          {onRetry ? (
            <button
              type="button"
              onClick={onRetry}
              className="shrink-0 cursor-pointer rounded-sm border border-border bg-background px-2 py-0.5 text-[11px] text-foreground hover:bg-accent"
            >
              Retry
            </button>
          ) : null}
        </div>
      </div>
    )
  }

  const model = buildReviewModel(guide, patch)
  if (!model.ok) return <InvalidGuideAlert model={model} />

  const selectTab = (next: ReviewTab) => setTab(next)
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    selectTab(tab === 'walkthrough' ? 'all-files' : 'walkthrough')
  }

  const tabClass = (active: boolean) =>
    cn(
      'inline-flex h-full cursor-pointer items-center justify-center gap-1.5 rounded-sm border-0 px-2.5 text-xs font-medium whitespace-nowrap tabular-nums focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none',
      active ? 'bg-accent text-accent-foreground' : 'bg-transparent text-muted-foreground hover:text-foreground',
    )

  return (
    <div
      data-testid="guided-review"
      data-layout={unified ? 'unified' : 'side-by-side'}
      className="flex h-full min-h-0 w-full min-w-0 flex-col bg-background text-foreground"
    >
      <header
        data-testid="review-header"
        className="flex min-w-0 shrink-0 flex-col gap-1 border-b border-border bg-card px-4 py-3 max-sm:px-3"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h1 data-testid="review-title" className="min-w-0 flex-1 text-base font-semibold break-words text-foreground">
            {model.title}
          </h1>
          <div
            role="tablist"
            aria-label="Review view"
            data-testid="review-tabs"
            className="inline-flex h-7 max-sm:h-10 shrink-0 items-center justify-center rounded-md border border-border bg-muted p-0.5 text-muted-foreground"
          >
            <button
              type="button"
              role="tab"
              id="review-tab-walkthrough"
              aria-selected={tab === 'walkthrough'}
              aria-controls="review-panel-walkthrough"
              data-testid="review-tab-walkthrough"
              data-state={tab === 'walkthrough' ? 'active' : 'inactive'}
              className={tabClass(tab === 'walkthrough')}
              onClick={() => selectTab('walkthrough')}
              onKeyDown={onTabKeyDown}
            >
              Walkthrough
            </button>
            <button
              type="button"
              role="tab"
              id="review-tab-all-files"
              aria-selected={tab === 'all-files'}
              aria-controls="review-panel-all-files"
              data-testid="review-tab-all-files"
              data-state={tab === 'all-files' ? 'active' : 'inactive'}
              className={tabClass(tab === 'all-files')}
              onClick={() => selectTab('all-files')}
              onKeyDown={onTabKeyDown}
            >
              All files
            </button>
          </div>
        </div>
        <p data-testid="review-intent" className="text-xs break-words text-muted-foreground">
          {model.intent}
        </p>
      </header>

      <div data-testid="review-body" className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto">
        <div className="mx-auto w-full min-w-0 max-w-[2200px] space-y-4 p-4 max-sm:p-2">
          {tab === 'walkthrough' ? (
            <div
              role="tabpanel"
              id="review-panel-walkthrough"
              aria-labelledby="review-tab-walkthrough"
              data-testid="review-walkthrough"
              className="space-y-4"
            >
              {model.chapters.map((chapter) => (
                <ChapterCard
                  key={chapter.key}
                  chapter={chapter}
                  reviewed={reviewed[chapter.key] === true}
                  onReviewedChange={(next) => setReviewed((prev) => ({ ...prev, [chapter.key]: next }))}
                  unified={unified}
                />
              ))}
              {model.chapters.length === 0 ? (
                <div data-testid="review-empty" className="rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground">
                  No changed files in this review.
                </div>
              ) : null}
            </div>
          ) : (
            <div
              role="tabpanel"
              id="review-panel-all-files"
              aria-labelledby="review-tab-all-files"
              data-testid="review-all-files"
              className="min-w-0 overflow-hidden rounded-lg border border-border bg-card"
            >
              {model.allFiles.length === 0 ? (
                <div data-testid="review-empty" className="p-4 text-xs text-muted-foreground">
                  No changed files in this review.
                </div>
              ) : (
                <div className="min-w-0 divide-y divide-border">
                  {model.allFiles.map((entry: ReviewAllFile) => (
                    <ReviewFile
                      key={entry.file.path}
                      file={entry.file}
                      summary={entry.summary}
                      scope="all-files"
                      unified={unified}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
