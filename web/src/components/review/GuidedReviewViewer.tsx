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
 *
 * Every diff line is a click target for a line comment (`code_line`), and the
 * batch panel holds one global review comment (`review_global`). Comments are
 * `amaryl-annotations` annotations: the panel groups them by file, lets the
 * founder Edit or Skip each one (or Skip all), and Send to draft serializes
 * only the included comments into the owning session's composer via the
 * callback. Nothing here sends, and with no owning session in the payload Send
 * to draft is disabled with a reason.
 *
 * The verdict bar closes the review. Approve is gated on live facts about the
 * pull request and fails closed: a head that moved since the review, failing
 * or pending CI, and a status that could not be read each keep Approve
 * disabled with the reason on screen. Send feedback drafts the founder's note.
 * Both hand a verdict draft to `onSendVerdict`, which queues it into the
 * owning session's composer and never sends. When the review resolves a linked
 * Red Zone gate, Approve goes through `onResolveGate` instead: the existing
 * passkey decision flow that signs and posts the answer to that gate, and
 * nothing else can resolve it.
 */
import { Fragment, useEffect, useState, type KeyboardEvent } from 'react'
import { Fingerprint, ShieldAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { cn } from '@/lib/utils'
import type { UnifiedDiffFile } from '@/lib/guidedReview'
import type { AnnotationPayload, CodeLineSide, CodeLineTarget } from '@/lib/annotations'
import {
  buildReviewCommentsPayload,
  groupReviewComments,
  includedReviewComments,
  nextReviewCommentId,
  reviewArtifactId,
  reviewRevision,
  type ReviewComment,
  type ReviewCommentGroup,
} from '@/lib/reviewComments'
import {
  APPROVE_LABEL,
  FEEDBACK_LABEL,
  approvalBlock,
  buildReviewVerdictDraft,
  parseReviewGate,
  parseReviewPr,
  shortSha,
  type PrLiveStatus,
  type GateResolution,
  type ReviewPrRef,
  type VerdictDraft,
} from '@/lib/reviewVerdict'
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
  /** The live session that owns this review; comments draft only when present. */
  session?: string | null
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
  /** Queue the validated comment payload into the owning session's composer; never sends. */
  onSendDraft?: (session: string, payload: AnnotationPayload, title: string) => boolean
  /** Raw `pr` of the payload (`{repo, number, head_sha}`): the pull request this review is about. */
  pr?: unknown
  /** Raw `gate` of the payload: the id of a Red Zone gate this verdict resolves. */
  gate?: unknown
  /** The live PR status, read by the caller. Only a `loaded` green match can approve. */
  prLive?: PrLiveStatus
  /** Re-read the live PR status (the retry beside a failed check). */
  onRetryPrStatus?: () => void
  /**
   * Queue a verdict draft into the owning session's composer; never sends.
   * Used by Send feedback, and by Approve when the review resolves no gate.
   */
  onSendVerdict?: (session: string, draft: VerdictDraft) => boolean
  /**
   * Resolve the linked Red Zone gate with an approval. This is the existing
   * passkey decision flow: it signs the answer with the founder's passkey and
   * posts it to the gate. Resolves once the attempt is over, with whether the
   * answer was posted and, if it was not, why.
   */
  onResolveGate?: (gate: string, draft: VerdictDraft) => Promise<GateResolution>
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

function lineCommentCount(
  comments: readonly ReviewComment[],
  file: string,
  side: CodeLineSide,
  line: number,
): number {
  let count = 0
  for (const comment of comments) {
    if (
      comment.kind === 'code_line' &&
      comment.target.file === file &&
      comment.target.side === side &&
      comment.target.line === line
    ) {
      count += 1
    }
  }
  return count
}

function LineCommentTarget({
  file,
  side,
  line,
  quote,
  text,
  markerCount,
  prefix,
  prefixClass,
  onStart,
}: {
  file: string
  side: CodeLineSide
  line: number
  quote: string
  text: string
  markerCount: number
  prefix?: string
  prefixClass?: string
  onStart: (target: CodeLineTarget) => void
}) {
  return (
    <button
      type="button"
      data-testid="review-line-comment-target"
      data-file={file}
      data-side={side}
      data-line={line}
      data-quote={quote}
      title={`Comment on ${file}:${line} (${side})`}
      onClick={() => onStart({ file, line, side, quote })}
      className="block w-full min-w-0 cursor-pointer rounded-none border-0 bg-transparent p-0 text-left font-mono text-inherit hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {prefix !== undefined ? (
        <span className={cn('inline-block w-3 select-none', prefixClass)} aria-hidden="true">
          {prefix}
        </span>
      ) : null}
      <HighlightedCode text={text} path={file} />
      {markerCount > 0 ? (
        <span
          data-testid="review-line-comment-marker"
          data-count={markerCount}
          className="ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 align-middle text-[9px] font-semibold tabular-nums text-primary-foreground"
        >
          {markerCount}
        </span>
      ) : null}
    </button>
  )
}

function LineCommentEditor({
  target,
  draft,
  colSpan,
  onDraftChange,
  onAdd,
  onCancel,
}: {
  target: CodeLineTarget
  draft: string
  colSpan: number
  onDraftChange: (next: string) => void
  onAdd: () => void
  onCancel: () => void
}) {
  return (
    <tr data-testid="review-line-editor-row">
      <td colSpan={colSpan} className="border-t border-border bg-card px-3 py-2 max-sm:px-2">
        <div data-testid="review-line-editor" className="min-w-0 space-y-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span className="font-medium text-foreground">
              Comment on {target.file}:{target.line} ({target.side})
            </span>
            <code className="min-w-0 max-w-full overflow-x-auto rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[11px] whitespace-pre text-foreground">
              {target.quote || ' '}
            </code>
          </div>
          <textarea
            autoFocus
            value={draft}
            onChange={(event) => onDraftChange(event.target.value)}
            rows={2}
            placeholder="Write a comment on this line…"
            aria-label={`Comment on ${target.file} line ${target.line} (${target.side})`}
            data-testid="review-line-comment-input"
            className="block min-h-[44px] w-full resize-y rounded-sm border border-input bg-background px-2 py-1.5 font-sans text-[12px] leading-4 text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              className="h-6 px-2 text-[11px] max-sm:h-8"
              data-testid="review-line-comment-add"
              disabled={draft.trim().length === 0}
              onClick={onAdd}
            >
              Add comment
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px] max-sm:h-8"
              data-testid="review-line-comment-cancel"
              onClick={onCancel}
            >
              Cancel
            </Button>
          </div>
        </div>
      </td>
    </tr>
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

interface DiffCommentProps {
  comments: readonly ReviewComment[]
  editor: CodeLineTarget | null
  lineDraft: string
  onLineDraftChange: (next: string) => void
  onStartLineComment: (target: CodeLineTarget) => void
  onAddLineComment: () => void
  onCancelLineComment: () => void
}

function SideBySideDiff({ file, ...commentProps }: { file: UnifiedDiffFile } & DiffCommentProps) {
  const { comments, editor, lineDraft, onLineDraftChange, onStartLineComment, onAddLineComment, onCancelLineComment } =
    commentProps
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
            const editorHere =
              editor !== null &&
              editor.file === file.path &&
              ((row.old !== null && editor.side === 'old' && row.old.lineNumber === editor.line) ||
                (row.new !== null && editor.side === 'new' && row.new.lineNumber === editor.line))
                ? editor
                : null
            return (
              <Fragment key={`l-${index}`}>
                <tr data-testid="review-line" data-old-kind={oldKind ?? ''} data-new-kind={newKind ?? ''}>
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
                    {row.old ? (
                      <LineCommentTarget
                        file={file.path}
                        side="old"
                        line={row.old.lineNumber}
                        quote={row.old.text}
                        text={row.old.text}
                        markerCount={lineCommentCount(comments, file.path, 'old', row.old.lineNumber)}
                        onStart={onStartLineComment}
                      />
                    ) : null}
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
                    {row.new ? (
                      <LineCommentTarget
                        file={file.path}
                        side="new"
                        line={row.new.lineNumber}
                        quote={row.new.text}
                        text={row.new.text}
                        markerCount={lineCommentCount(comments, file.path, 'new', row.new.lineNumber)}
                        onStart={onStartLineComment}
                      />
                    ) : null}
                  </td>
                </tr>
                {editorHere ? (
                  <LineCommentEditor
                    target={editorHere}
                    draft={lineDraft}
                    colSpan={4}
                    onDraftChange={onLineDraftChange}
                    onAdd={onAddLineComment}
                    onCancel={onCancelLineComment}
                  />
                ) : null}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function UnifiedDiffTable({ file, ...commentProps }: { file: UnifiedDiffFile } & DiffCommentProps) {
  const { comments, editor, lineDraft, onLineDraftChange, onStartLineComment, onAddLineComment, onCancelLineComment } =
    commentProps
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
            const side: CodeLineSide = row.lineKind === 'remove' ? 'old' : 'new'
            const lineNumber = side === 'old' ? row.oldLine : row.newLine
            const editorHere =
              editor !== null &&
              editor.file === file.path &&
              lineNumber !== null &&
              editor.side === side &&
              editor.line === lineNumber
                ? editor
                : null
            return (
              <Fragment key={`l-${index}`}>
                <tr data-testid="review-line" data-kind={row.lineKind}>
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
                    {lineNumber !== null ? (
                      <LineCommentTarget
                        file={file.path}
                        side={side}
                        line={lineNumber}
                        quote={row.text}
                        text={row.text}
                        markerCount={lineCommentCount(comments, file.path, side, lineNumber)}
                        prefix={prefix}
                        prefixClass={lineNumberClass(row.lineKind)}
                        onStart={onStartLineComment}
                      />
                    ) : (
                      <>
                        <span
                          className={cn('inline-block w-3 select-none', lineNumberClass(row.lineKind))}
                          aria-hidden="true"
                        >
                          {prefix}
                        </span>
                        <HighlightedCode text={row.text} path={file.path} />
                      </>
                    )}
                  </td>
                </tr>
                {editorHere ? (
                  <LineCommentEditor
                    target={editorHere}
                    draft={lineDraft}
                    colSpan={3}
                    onDraftChange={onLineDraftChange}
                    onAdd={onAddLineComment}
                    onCancel={onCancelLineComment}
                  />
                ) : null}
              </Fragment>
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
  commentProps,
}: {
  file: UnifiedDiffFile
  summary: string | null
  scope: 'walkthrough' | 'all-files'
  unified: boolean
  commentProps: DiffCommentProps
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
        <UnifiedDiffTable file={file} {...commentProps} />
      ) : (
        <SideBySideDiff file={file} {...commentProps} />
      )}
    </section>
  )
}

function ChapterCard({
  chapter,
  reviewed,
  onReviewedChange,
  unified,
  commentProps,
}: {
  chapter: ReviewChapter
  reviewed: boolean
  onReviewedChange: (next: boolean) => void
  unified: boolean
  commentProps: DiffCommentProps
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
            commentProps={commentProps}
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

interface ReviewCommentsPanelProps {
  title: string
  patch: string
  session: string | null
  comments: readonly ReviewComment[]
  skipped: Readonly<Record<string, boolean>>
  fileOrder: readonly string[]
  globalDraft: string
  sendReason: string | null
  sendNote: string | null
  onGlobalDraftChange: (next: string) => void
  onAddGlobal: () => void
  onEditComment: (id: string, comment: string) => void
  onToggleSkip: (id: string) => void
  onSkipAll: () => void
  onSend: () => void
}

function ReviewCommentsPanel({
  title,
  patch,
  session,
  comments,
  skipped,
  fileOrder,
  globalDraft,
  sendReason,
  sendNote,
  onGlobalDraftChange,
  onAddGlobal,
  onEditComment,
  onToggleSkip,
  onSkipAll,
  onSend,
}: ReviewCommentsPanelProps) {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const groups = groupReviewComments(comments, fileOrder)
  const artifactId = reviewArtifactId(title, patch)
  const revision = reviewRevision(title, patch)

  const startEdit = (comment: ReviewComment) => {
    setEditingId(comment.id)
    setEditDraft(comment.comment)
  }
  const cancelEdit = () => {
    setEditingId(null)
    setEditDraft('')
  }
  const saveEdit = (comment: ReviewComment) => {
    const next = editDraft.trim()
    if (next.length === 0) return
    onEditComment(comment.id, next)
    cancelEdit()
  }

  return (
    <section
      data-testid="review-comments-panel"
      data-artifact-id={artifactId}
      data-revision={revision}
      data-session={session ?? ''}
      className="min-w-0 overflow-hidden rounded-lg border border-border bg-card"
    >
      <header className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2.5 max-sm:px-2.5">
        <h2 className="text-sm font-semibold text-foreground">Review comments</h2>
        <span
          data-testid="review-comments-count"
          data-included={comments.length === 0 ? 0 : includedReviewComments(comments, skipped).length}
          data-total={comments.length}
          className="min-w-0 text-[11px] break-words text-muted-foreground"
        >
          {comments.length === 0
            ? 'No comments yet — click any diff line or add a global comment.'
            : `${includedReviewComments(comments, skipped).length} of ${comments.length} comment${comments.length === 1 ? '' : 's'} included`}
        </span>
      </header>
      <div className="min-w-0 space-y-3 p-4 max-sm:p-2.5">
        <div className="min-w-0 space-y-1.5">
          <label htmlFor="review-global-comment" className="block text-xs font-medium text-foreground">
            Global review comment
          </label>
          <textarea
            id="review-global-comment"
            value={globalDraft}
            onChange={(event) => onGlobalDraftChange(event.target.value)}
            rows={2}
            placeholder="Comment on the review as a whole…"
            data-testid="review-global-comment-input"
            className="block min-h-[44px] w-full min-w-0 resize-y rounded-sm border border-input bg-background px-2 py-1.5 text-[12px] leading-4 text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <Button
            type="button"
            size="sm"
            className="h-7 px-2 text-[11px] max-sm:h-9"
            data-testid="review-global-comment-add"
            disabled={globalDraft.trim().length === 0}
            onClick={onAddGlobal}
          >
            Add global comment
          </Button>
        </div>

        {groups.length > 0 ? (
          <div className="min-w-0 space-y-2">
            {groups.map((group: ReviewCommentGroup) => (
              <div
                key={group.key}
                data-testid="review-comment-group"
                data-group-key={group.key}
                className="min-w-0 rounded-md border border-border"
              >
                <div className="flex min-w-0 items-center gap-2 border-b border-border bg-muted/40 px-2.5 py-1.5">
                  <code className="min-w-0 font-mono text-[11px] font-medium break-all text-foreground">
                    {group.label}
                  </code>
                  <span className="ml-auto shrink-0 text-[10px] tabular-nums text-muted-foreground">
                    {group.comments.length}
                  </span>
                </div>
                <ul className="min-w-0 divide-y divide-border">
                  {group.comments.map((comment) => {
                    const isSkipped = skipped[comment.id] === true
                    const editing = editingId === comment.id
                    const file = comment.kind === 'code_line' ? comment.target.file : ''
                    const line = comment.kind === 'code_line' ? String(comment.target.line) : ''
                    const side = comment.kind === 'code_line' ? comment.target.side : ''
                    return (
                      <li
                        key={comment.id}
                        data-testid="review-comment-item"
                        data-comment-id={comment.id}
                        data-kind={comment.kind}
                        data-created-at={comment.createdAt}
                        data-file={file}
                        data-line={line}
                        data-side={side}
                        data-skipped={isSkipped ? 'true' : 'false'}
                        className={cn('min-w-0 space-y-1.5 px-2.5 py-2', isSkipped && 'opacity-60')}
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                          <span className="font-medium break-all text-foreground">
                            {comment.kind === 'code_line' ? `${file}:${line} (${side})` : 'Global review'}
                          </span>
                          {comment.kind === 'code_line' && comment.target.quote ? (
                            <code className="min-w-0 max-w-full overflow-x-auto rounded-sm bg-muted px-1 py-0.5 font-mono text-[10px] whitespace-pre text-muted-foreground">
                              {comment.target.quote}
                            </code>
                          ) : null}
                        </div>
                        {editing ? (
                          <div className="min-w-0 space-y-1.5">
                            <textarea
                              autoFocus
                              value={editDraft}
                              onChange={(event) => setEditDraft(event.target.value)}
                              rows={2}
                              aria-label={`Edit comment ${comment.id}`}
                              data-testid="review-comment-edit-input"
                              className="block min-h-[44px] w-full min-w-0 resize-y rounded-sm border border-input bg-background px-2 py-1.5 text-[12px] leading-4 text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            />
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                className="h-6 px-2 text-[11px] max-sm:h-8"
                                data-testid="review-comment-edit-save"
                                disabled={editDraft.trim().length === 0}
                                onClick={() => saveEdit(comment)}
                              >
                                Save
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-6 px-2 text-[11px] max-sm:h-8"
                                data-testid="review-comment-edit-cancel"
                                onClick={cancelEdit}
                              >
                                Cancel
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <p
                            data-testid="review-comment-text"
                            className="min-w-0 text-xs break-words whitespace-pre-wrap text-foreground"
                          >
                            {comment.comment}
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 px-2 text-[11px] max-sm:h-8"
                            data-testid="review-comment-edit"
                            onClick={() => startEdit(comment)}
                          >
                            Edit
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 px-2 text-[11px] max-sm:h-8"
                            data-testid="review-comment-skip"
                            onClick={() => onToggleSkip(comment.id)}
                          >
                            {isSkipped ? 'Include' : 'Skip'}
                          </Button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
          </div>
        ) : null}

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="h-7 px-2.5 text-[11px] max-sm:h-9"
            data-testid="review-comments-send-draft"
            disabled={sendReason !== null}
            onClick={onSend}
          >
            Send to draft
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-[11px] max-sm:h-9"
            data-testid="review-comments-skip-all"
            disabled={comments.length === 0}
            onClick={onSkipAll}
          >
            Skip all
          </Button>
          {sendReason !== null ? (
            <span
              data-testid="review-comments-send-reason"
              className="min-w-0 text-[11px] break-words text-muted-foreground"
            >
              {sendReason}
            </span>
          ) : (
            <span className="min-w-0 text-[11px] break-words text-muted-foreground">
              Drafts only the kept comments into {session}’s composer. Nothing is sent.
            </span>
          )}
        </div>
        {sendNote ? (
          <p
            data-testid="review-comments-send-note"
            role="status"
            className="text-[11px] break-words text-muted-foreground"
          >
            {sendNote}
          </p>
        ) : null}
      </div>
    </section>
  )
}

interface ReviewVerdictBarProps {
  session: string | null
  pr: ReviewPrRef | null
  gate: string | null
  live: PrLiveStatus
  approveReason: string | null
  note: string
  noteReason: string | null
  statusNote: string | null
  /** The approval about to be resolved: a gated Approve opens the passkey confirm on it. */
  pendingApproval: VerdictDraft | null
  resolving: boolean
  onNoteChange: (next: string) => void
  onApprove: () => void
  onSendFeedback: () => void
  onRetryPrStatus?: () => void
  /** Confirm the open approval: the only thing that starts the passkey decision flow. */
  onConfirmApproval: () => void
  /** Close the passkey confirm without resolving anything. */
  onCancelApproval: () => void
}

function PrStatusLine({ pr, live }: { pr: ReviewPrRef | null; live: PrLiveStatus }) {
  if (!pr) return <span className="text-[11px] text-muted-foreground">Not linked to a pull request.</span>
  const loaded = live.state === 'loaded'
  // Only a `loaded` read has counts; every other state says so instead of implying zero.
  const checks = (count: number) => `${count} check${count === 1 ? '' : 's'}`
  const label = loaded
    ? live.ci === 'passing'
      ? 'CI passing'
      : live.ci === 'failing'
        ? `CI failing: ${checks(live.failing_count)}`
        : live.ci === 'pending'
          ? `CI pending: ${checks(live.pending_count)}`
          : 'Could not check the PR'
    : live.state === 'loading'
      ? 'Checking the PR…'
      : 'Could not check the PR'
  const ci = loaded ? live.ci : 'unknown'
  const liveHead = loaded ? shortSha(live.head_sha) : ''
  return (
    <span data-testid="review-pr-status" data-ci={ci} className="min-w-0 text-[11px] break-words text-muted-foreground">
      <code className="font-mono text-foreground">{pr.repo}#{pr.number}</code>
      {' · reviewed '}
      <code className="font-mono">{shortSha(pr.head_sha)}</code>
      {liveHead ? (
        <>
          {' · live '}
          <code className="font-mono">{liveHead}</code>
        </>
      ) : null}
      {' · '}
      {label}
    </span>
  )
}

function ReviewVerdictBar({
  session,
  pr,
  gate,
  live,
  approveReason,
  note,
  noteReason,
  statusNote,
  pendingApproval,
  resolving,
  onNoteChange,
  onApprove,
  onSendFeedback,
  onRetryPrStatus,
  onConfirmApproval,
  onCancelApproval,
}: ReviewVerdictBarProps) {
  const unreadable =
    live.state === 'loading' || live.state === 'idle' || live.state === 'error' || (live.state === 'loaded' && live.ci === 'unknown')
  return (
    <section
      data-testid="review-verdict-bar"
      data-gate={gate ?? ''}
      data-ci={pr ? (live.state === 'loaded' ? live.ci : 'unknown') : 'none'}
      className="min-w-0 rounded-lg border border-border bg-card"
    >
      <header className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2.5 max-sm:px-2.5">
        <h2 className="text-sm font-semibold text-foreground">Verdict</h2>
        <PrStatusLine pr={pr} live={live} />
      </header>
      <div className="min-w-0 space-y-2.5 p-4 max-sm:p-2.5">
        {gate ? (
          <p
            data-testid="review-gate"
            data-gate-id={gate}
            className="flex min-w-0 flex-wrap items-start gap-2 rounded-sm border border-[var(--attn-border)] bg-[var(--risk-bg)] px-2.5 py-2 text-[11px] break-words text-foreground"
          >
            <span className="shrink-0 font-semibold text-[var(--color-attn)]">Red Zone gate</span>
            <code className="shrink-0 font-mono whitespace-nowrap">{gate}</code>
            <span className="min-w-0 text-muted-foreground">
              Approve resolves this gate with your passkey. Nothing else here can.
            </span>
          </p>
        ) : null}

        <label htmlFor="review-verdict-note" className="block text-xs font-medium text-foreground">
          Note for the session
        </label>
        <textarea
          id="review-verdict-note"
          value={note}
          onChange={(event) => onNoteChange(event.target.value)}
          rows={2}
          placeholder="What should the session change, keep, or hear back?"
          data-testid="review-verdict-note"
          className="block min-h-[44px] w-full min-w-0 resize-y rounded-sm border border-input bg-background px-2 py-1.5 text-[12px] leading-4 text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="h-7 px-2.5 text-[11px] max-sm:h-9"
            data-testid="review-approve"
            disabled={approveReason !== null || resolving}
            onClick={onApprove}
          >
            {resolving ? 'Resolving…' : APPROVE_LABEL}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-[11px] max-sm:h-9"
            data-testid="review-send-feedback"
            disabled={noteReason !== null}
            onClick={onSendFeedback}
          >
            {FEEDBACK_LABEL}
          </Button>
          {approveReason !== null ? (
            <span
              data-testid="review-approve-reason"
              role="status"
              className="min-w-0 text-[11px] break-words text-muted-foreground"
            >
              {approveReason}
              {unreadable && pr && onRetryPrStatus ? (
                <>
                  {' '}
                  <button
                    type="button"
                    data-testid="review-pr-status-retry"
                    onClick={onRetryPrStatus}
                    className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-foreground underline underline-offset-2 hover:bg-accent"
                  >
                    Try again
                  </button>
                </>
              ) : null}
            </span>
          ) : null}
          {noteReason !== null ? (
            <span
              data-testid="review-feedback-reason"
              className="min-w-0 text-[11px] break-words text-muted-foreground"
            >
              {noteReason}
            </span>
          ) : null}
        </div>
        <p className="min-w-0 text-[11px] break-words text-muted-foreground">
          {gate
            ? `Approve answers gate ${gate} with your passkey. Send feedback drafts into ${session ?? 'the owning session'}’s composer.`
            : `Both draft into ${session ?? 'the owning session'}’s composer. Nothing is sent until you send it.`}
        </p>
        {statusNote ? (
          <p data-testid="review-verdict-note-status" role="status" className="text-[11px] break-words text-muted-foreground">
            {statusNote}
          </p>
        ) : null}
      </div>
      <Dialog open={pendingApproval !== null} onOpenChange={(open) => !open && onCancelApproval()}>
        <DialogContent data-testid="ask-confirm-dialog">
          <DialogHeader>
            <DialogTitle>Confirm Red Zone decision</DialogTitle>
            <DialogDescription>
              Review verdict
              {gate ? ` · gate ${gate}` : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3.5 text-[13px]">
            <div>
              <div className="text-xs font-medium text-muted-foreground">You are answering</div>
              <p className="mt-1 line-clamp-4 whitespace-pre-wrap text-foreground">
                Approve the review of <code className="font-mono">{pr ? `${pr.repo}#${pr.number}` : 'this change'}</code> at head{' '}
                <code className="font-mono">{pr ? shortSha(pr.head_sha) : ''}</code>
                {gate ? (
                  <>
                    {' '}
                    and resolve gate <code className="font-mono">{gate}</code>
                  </>
                ) : null}
                .
              </p>
            </div>
            <div>
              <div className="text-xs font-medium text-muted-foreground">Your answer, exactly as it will be recorded</div>
              {/* The same value the passkey will sign: the draft body, byte for byte. */}
              <pre
                data-testid="ask-confirm-body"
                className="mt-1 whitespace-pre-wrap rounded-md border border-border bg-muted px-3 py-2 font-sans text-sm text-foreground [overflow-wrap:anywhere]"
              >
                {pendingApproval?.body ?? ''}
              </pre>
            </div>
            <p className="flex items-start gap-2 text-xs text-muted-foreground">
              <ShieldAlert className="mt-0.5 size-4 shrink-0 text-[var(--color-attn)]" />
              <span>This is a Red Zone gate. Your passkey signs this exact answer, and the first answer wins.</span>
            </p>
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onCancelApproval} disabled={resolving}>
              Go back
            </Button>
            <Button
              type="button"
              data-testid="ask-confirm-send"
              onClick={onConfirmApproval}
              disabled={resolving}
              className="border-[var(--attn-border)] bg-[var(--color-attn)] text-background hover:bg-[var(--color-attn)]/90"
            >
              <Fingerprint className="size-3.5" />
              <span>{resolving ? 'Confirming…' : 'Confirm with passkey'}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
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
  session,
  narrow,
  loading = false,
  notFound = false,
  error = null,
  onRetry,
  onSendDraft,
  pr,
  gate,
  prLive,
  onRetryPrStatus,
  onSendVerdict,
  onResolveGate,
}: GuidedReviewViewerProps) {
  const phoneQuery = useMediaQuery('(max-width: 767px)')
  const unified = narrow === undefined ? phoneQuery : narrow
  const [tab, setTab] = useState<ReviewTab>('walkthrough')
  const [reviewed, setReviewed] = useState<Record<string, boolean>>({})
  const [comments, setComments] = useState<ReviewComment[]>([])
  const [skipped, setSkipped] = useState<Record<string, boolean>>({})
  const [editor, setEditor] = useState<CodeLineTarget | null>(null)
  const [lineDraft, setLineDraft] = useState('')
  const [globalDraft, setGlobalDraft] = useState('')
  const [sendNote, setSendNote] = useState<string | null>(null)
  const [verdictNote, setVerdictNote] = useState('')
  const [verdictStatus, setVerdictStatus] = useState<string | null>(null)
  const [pendingApproval, setPendingApproval] = useState<VerdictDraft | null>(null)
  const [resolving, setResolving] = useState(false)
  const owningSession = typeof session === 'string' && session.trim().length > 0 ? session.trim() : null
  const prRef = parseReviewPr(pr)
  const gateId = parseReviewGate(gate)
  // No live read at all means "could not check": a missing prop can never approve.
  const live: PrLiveStatus = prLive ?? { state: 'idle' }
  const prFactsBlock = approvalBlock({ pr: prRef, live })
  // Fail closed under an open confirm: if the PR facts change while the dialog is up,
  // the approval on screen is for a head or CI state that no longer holds. A confirm
  // that is already resolving has signed its exact answer and is left to settle.
  // (This hook stays above the loading/notFound/error returns: hooks cannot be conditional.)
  useEffect(() => {
    if (pendingApproval && !resolving && prFactsBlock !== null) setPendingApproval(null)
  }, [pendingApproval, resolving, prFactsBlock])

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

  const fileOrder = model.allFiles.map((entry) => entry.file.path)
  const included = includedReviewComments(comments, skipped)
  let sendReason: string | null = null
  if (!owningSession) sendReason = 'No owning session is attached to this review.'
  else if (comments.length === 0) sendReason = 'Add a comment to enable Send to draft.'
  else if (included.length === 0) sendReason = 'Every comment is skipped. Include one to draft.'
  else if (!onSendDraft) sendReason = 'Drafting is not available on this screen.'

  const appendComment = (build: (id: string) => ReviewComment) => {
    setComments((prev) => [...prev, build(nextReviewCommentId(prev))])
    setSendNote(null)
  }
  const addLineComment = () => {
    const target = editor
    const text = lineDraft.trim()
    if (!target || text.length === 0) return
    appendComment((id) => ({
      id,
      kind: 'code_line',
      target,
      comment: text,
      createdAt: new Date().toISOString(),
    }))
    setEditor(null)
    setLineDraft('')
  }
  const addGlobalComment = () => {
    const text = globalDraft.trim()
    if (text.length === 0) return
    appendComment((id) => ({
      id,
      kind: 'review_global',
      target: {},
      comment: text,
      createdAt: new Date().toISOString(),
    }))
    setGlobalDraft('')
  }
  const editComment = (id: string, comment: string) => {
    setComments((prev) =>
      prev.map((existing) => (existing.id === id ? { ...existing, comment } : existing)),
    )
    setSendNote(null)
  }
  const toggleSkip = (id: string) => {
    setSkipped((prev) => ({ ...prev, [id]: !prev[id] }))
  }
  const skipAll = () => {
    setSkipped(Object.fromEntries(comments.map((comment) => [comment.id, true])))
  }
  const sendToDraft = () => {
    if (!owningSession || !onSendDraft || sendReason !== null) return
    const payload = buildReviewCommentsPayload(model.title, patch, comments, skipped)
    if (!payload) return
    const queued = onSendDraft(owningSession, payload, model.title)
    setSendNote(
      queued
        ? 'Draft queued in the owning session’s composer. Nothing was sent.'
        : 'Could not queue the draft — the owning session is not live.',
    )
  }

  // The Approve gate is the pure model's verdict on the PR facts, with two more closed
  // doors: no live session to route through, and a gate with no way to resolve it.
  let approveReason = prFactsBlock
  if (approveReason === null && !owningSession) approveReason = 'No owning session is attached to this review.'
  if (approveReason === null && gateId && !onResolveGate) approveReason = 'The passkey flow is not available on this screen.'
  if (approveReason === null && !gateId && !onSendVerdict) approveReason = 'Drafting is not available on this screen.'

  let feedbackReason: string | null = null
  if (!owningSession) feedbackReason = 'No owning session is attached to this review.'
  else if (verdictNote.trim().length === 0) feedbackReason = 'Write a note to enable Send feedback.'
  else if (!onSendVerdict) feedbackReason = 'Drafting is not available on this screen.'

  const approve = () => {
    if (approveReason !== null || !owningSession) return
    const draft = buildReviewVerdictDraft({ kind: 'approve', title: model.title, pr: prRef, gate: gateId })
    if (!draft) return
    if (gateId) {
      // A linked Red Zone gate resolves only through the existing passkey
      // decision flow, which starts with a confirm that shows the exact answer.
      // Nothing is drafted, signed or posted until that confirm.
      if (!onResolveGate) return
      setVerdictStatus(null)
      setPendingApproval(draft)
      return
    }
    if (!onSendVerdict) return
    const queued = onSendVerdict(owningSession, draft)
    setVerdictStatus(
      queued
        ? 'Approval drafted in the owning session’s composer. Nothing was sent.'
        : 'Could not queue the approval — the owning session is not live.',
    )
  }
  const cancelApproval = () => {
    if (resolving) return
    setPendingApproval(null)
    setVerdictStatus('Not approved — the passkey was not confirmed. Nothing was sent.')
  }
  const confirmApproval = async () => {
    if (!pendingApproval || !gateId || !onResolveGate || resolving) return
    setResolving(true)
    setVerdictStatus(null)
    try {
      const { posted, reason } = await onResolveGate(gateId, pendingApproval)
      setPendingApproval(null)
      setVerdictStatus(
        posted
          ? `Approved. Gate ${gateId} was resolved with your passkey.`
          : reason
            ? `Could not resolve gate ${gateId}: ${reason} Nothing was sent.`
            : 'Not approved — the passkey was not confirmed. Nothing was sent.',
      )
    } catch (err) {
      // The confirm stays open so the reason is on screen and a retry is one click.
      setVerdictStatus(
        `Could not resolve gate ${gateId}: ${err instanceof Error ? err.message : String(err)}. Nothing was sent.`,
      )
    } finally {
      setResolving(false)
    }
  }
  const sendFeedback = () => {
    if (feedbackReason !== null || !owningSession || !onSendVerdict) return
    const draft = buildReviewVerdictDraft({
      kind: 'feedback',
      title: model.title,
      pr: prRef,
      gate: gateId,
      note: verdictNote,
    })
    if (!draft) return
    const queued = onSendVerdict(owningSession, draft)
    setVerdictStatus(
      queued
        ? 'Feedback drafted in the owning session’s composer. Nothing was sent.'
        : 'Could not queue the feedback — the owning session is not live.',
    )
    if (queued) setVerdictNote('')
  }
  const commentProps: DiffCommentProps = {
    comments,
    editor,
    lineDraft,
    onLineDraftChange: setLineDraft,
    onStartLineComment: (target) => {
      setEditor(target)
      setLineDraft('')
    },
    onAddLineComment: addLineComment,
    onCancelLineComment: () => {
      setEditor(null)
      setLineDraft('')
    },
  }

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
      data-session={owningSession ?? ''}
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
          <ReviewVerdictBar
            session={owningSession}
            pr={prRef}
            gate={gateId}
            live={live}
            approveReason={approveReason}
            note={verdictNote}
            noteReason={feedbackReason}
            statusNote={verdictStatus}
            pendingApproval={pendingApproval}
            resolving={resolving}
            onNoteChange={(next) => {
              setVerdictNote(next)
              setVerdictStatus(null)
            }}
            onApprove={approve}
            onSendFeedback={sendFeedback}
            onRetryPrStatus={onRetryPrStatus}
            onConfirmApproval={() => void confirmApproval()}
            onCancelApproval={cancelApproval}
          />
          <ReviewCommentsPanel
            title={model.title}
            patch={patch}
            session={owningSession}
            comments={comments}
            skipped={skipped}
            fileOrder={fileOrder}
            globalDraft={globalDraft}
            sendReason={sendReason}
            sendNote={sendNote}
            onGlobalDraftChange={setGlobalDraft}
            onAddGlobal={addGlobalComment}
            onEditComment={editComment}
            onToggleSkip={toggleSkip}
            onSkipAll={skipAll}
            onSend={sendToDraft}
          />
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
                  commentProps={commentProps}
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
                      commentProps={commentProps}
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
