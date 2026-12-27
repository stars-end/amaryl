import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  DollarSign,
  ExternalLink,
  FileText,
  Fingerprint,
  GitPullRequest,
  HelpCircle,
  Image as ImageIcon,
  Link2,
  MessageSquareText,
  PauseCircle,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Workflow,
  XCircle,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { LightboxHost } from '@/components/lightboxContext'
import { ListenButton } from '@/components/ListenButton'
import { decisionReadbackText } from '@/lib/voiceModel'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Separator } from '@/components/ui/separator'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import type { AskFields, DetailResponse, QueueItem } from '../types'
import { detectStaleRevision } from '../hooks/staleRevisionGuard'
import { inboxRowAge } from '../lib/inboxModel'
import { RefreshButton } from '../shell/RefreshButton'
import { DeliveryLine } from './Delivery'
import { computeStepNeighbors } from './issueDetailModel'
import { canMarkNotNeeded } from '../lib/notNeededModel'
import {
  clearAskDraft,
  loadAskDraft,
  restoreBindingDraft,
  saveAskDraft,
  type DraftStorage,
} from '../lib/askDraft'
import {
  buildContextPills,
  cardRevision,
  evaluateLastView,
  evidenceItemsFor,
  hasUnsentNote,
  optionDetailFor,
  ownerThread,
  rememberLastViewedRevision,
  revisionAfterOwnWrite,
  shouldGuardUnsentNote,
  staleBaselineForOwnWrite,
  stripProvenance,
  type LastViewChange,
} from '../lib/decisionCardModel'
import type { EvidenceItem } from '../types'
import {
  diffImpactFor,
  mermaidEvidenceFor,
  optionCardsFor,
  receiptFor,
  screenshotCompareFor,
} from '../lib/decisionBlocks'
import {
  DiffImpactBlock,
  MermaidEvidenceBlock,
  OptionCardsBlock,
  Provenance,
  ReceiptStripBlock,
  ScreenshotCompareBlock,
} from './decision-blocks/DecisionBlocks'
import { DecisionArtifactView } from './decision-blocks/DecisionArtifactView'
import {
  answerBodyForCard,
  bindingArtifacts,
  bindingArtifactsForOption,
  bindingDraftByKind,
  bindingDraftIsDirty,
  bindingPayloadForOption,
  defaultBindingDraft,
  type ApprovalMatrixValue,
  type BindingDraft,
  type BindingPayload,
  type ParamPickerValue,
} from '../lib/decisionBindings'
import { formatBindingsPayload } from '../lib/decisionLayout'
import { reviewForPrUrl, type ReviewLinkIndex } from '../lib/reviewLinks'
import { OpenReviewAction } from './OpenReviewAction'
import { holdCue, isHoldIntent, optionIntentFor, submitLabel, type OptionIntent } from '../lib/optionIntent'
import { outcomeStripFor, type AnswerOutcome } from '../lib/answerOutcome'
import { AnswerOutcomeStrip } from './AnswerOutcomeStrip'

export interface AskFeedback {
  kind: 'ok' | 'conflict' | 'error'
  conflictKind?: 'stale_revision' | 'already_answered'
  currentUpdatedAt?: string
  text: string
  delivery?: string
  /** The gate this result belongs to. The inbox advances to the next card while the write is
   * in flight, so a result is only shown on the card whose id matches. */
  issueId?: string
  /** What became of the work a resolved gate was holding (unblocked, still blocked, or a hold). */
  outcome?: AnswerOutcome | null
}

interface AskViewProps {
  item: QueueItem | null
  detail: DetailResponse | null
  askListIds?: string[]
  /** Compact "Next up: <title>" preview for the next actionable ask in the live queue. */
  nextUp?: { id: string; preview: string } | null
  /** Skip to the next actionable ask (the Next up preview row). */
  onSelectNext?: (issueId: string) => void
  authMode: 'demo' | 'webauthn'
  optionalLinkTemplate?: string
  discussRepoLabel?: string
  onDiscussAgy?: (item: QueueItem) => void
  submitting: boolean
  feedback: AskFeedback | null
  /** The outcome of the last answered gate, keyed to its id. It outlives the move to the
   * next card, so the answered card still shows its strip when it is in view again. */
  answerOutcome?: { issueId: string; outcome: AnswerOutcome } | null
  onSubmitAnswer: (
    issueId: string,
    body: string,
    opts?: { expectedUpdatedAt?: string; force?: boolean },
  ) => Promise<void | boolean>
  /**
   * "Need more information": a non-consuming reply (POST /api/question). It never
   * resolves the gate and never goes through onSubmitAnswer.
   */
  onAskQuestion?: (
    issueId: string,
    body: string,
    opts?: { expectedUpdatedAt?: string; force?: boolean },
  ) => Promise<void | boolean>
  onOpenPark: (item: QueueItem) => void
  onOpenDefer: (item: QueueItem) => void
  onDismissAsk?: (item: QueueItem) => void
  onOpenDetail: (issueId: string) => void
  onSelectAsk?: (issueId: string) => void
  onReloadAsk?: (issueId: string) => Promise<{ updatedAt?: string; needsYou?: boolean } | void>
  onBackToBoard: () => void
  onCopyId: (issueId: string) => void
  /** The published reviews, by PR: a PR evidence chip offers Open review when its PR has one. */
  reviewLinks?: ReviewLinkIndex
  /** Leaves for the guided review viewer (`#/review?artifact=<id>`). */
  onOpenReview?: (artifactId: string) => void
  /** Run the delivery to the owning agent again. */
  onSendAgain?: (id: string) => Promise<void>
  /** One-tap "Not needed"; never an answer, nudge or gate action. Resolves false when undone or failed. */
  onMarkNotNeeded?: (id: string) => Promise<boolean | void>
  selectedOptionIndex: number | null
  onSelectOption: (idx: number | null) => void
  refreshing?: boolean
  onRefresh?: (shiftKey: boolean) => void
  /** App-level navigation guard so switching asks from the list/rail cannot drop an unsent note. */
  navGuardRef?: { current: ((proceed: () => void) => void) | null }
}

type ChoiceKind = 'option' | 'approve' | 'decline' | 'info' | 'other'

interface Choice {
  key: string
  kind: ChoiceKind
  label: string
  hint?: string
  recommended?: boolean
  /** The option's stated intent; only set for a listed option whose Bead states one. */
  intent?: OptionIntent
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
const SUBMIT_HINT = isMac ? '⌘↵' : 'Ctrl+↵'

/** localStorage can throw in private mode or be absent in tests; the card works either way. */
function draftStorage(): DraftStorage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
  } catch {
    return null
  }
}

function draftSignature(note: string, choiceKey: string | null, bindings: BindingDraft): string {
  return JSON.stringify({ note, choiceKey, bindings })
}

function formatEvidenceUrl(raw: string): string {
  const ghBlob = raw.match(/^https?:\/\/github\.com\/[^/]+\/([^/]+)\/blob\/[0-9a-f]{7,40}\/(.+)$/i)
  if (ghBlob) return `${ghBlob[1]}/${ghBlob[2]}`
  const ghPath = raw.match(/^https?:\/\/github\.com\/[^/]+\/([^/]+\/(?:pull|issues|commit)\/[^?#]+)$/i)
  if (ghPath) return ghPath[1]
  return raw.replace(/^https?:\/\//i, '')
}

function renderEvidenceItem(raw: string, linkTemplate?: string) {
  if (/^https?:\/\//i.test(raw)) {
    return (
      <a
        key={raw}
        href={raw}
        target="_blank"
        rel="noreferrer"
        title={raw}
        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 py-1.5 text-xs text-foreground transition-colors hover:border-input hover:bg-accent"
      >
        <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="max-w-[380px] truncate font-mono text-[11px]">{formatEvidenceUrl(raw)}</span>
      </a>
    )
  }
  if (linkTemplate && /^[a-z0-9]+-[a-z0-9.]+$/i.test(raw)) {
    return (
      <a
        key={raw}
        href={linkTemplate.replace('{id}', encodeURIComponent(raw))}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 py-1.5 font-mono text-[11px] text-foreground transition-colors hover:border-input hover:bg-accent"
      >
        <Link2 className="size-3.5 shrink-0 text-muted-foreground" />
        <span>{raw}</span>
      </a>
    )
  }
  return (
    <span
      key={raw}
      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted px-2.5 py-1.5 font-mono text-[11px] text-foreground"
    >
      <Link2 className="size-3.5 shrink-0 text-muted-foreground" />
      <span>{raw}</span>
    </span>
  )
}

function renderTypedEvidence(ev: EvidenceItem, index: number, linkTemplate?: string, openReview?: ReactNode) {
  const key = `${ev.kind}:${index}:${ev.text}`
  const text = String(ev.text || '').trim()
  const href = String(ev.href || '').trim()
  const caption = String(ev.caption || '').trim()
  if (ev.kind === 'image') {
    const label = caption || text || formatEvidenceUrl(href)
    const inner = (
      <>
        <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate">{label}</span>
      </>
    )
    return href ? (
      <a
        key={key}
        href={href}
        target="_blank"
        rel="noreferrer"
        title={href}
        data-testid="evidence-image"
        data-evidence-kind="image"
        className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 py-1.5 text-xs text-foreground transition-colors hover:border-input hover:bg-accent"
      >
        {inner}
      </a>
    ) : (
      <span
        key={key}
        data-testid="evidence-image"
        data-evidence-kind="image"
        className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 py-1.5 text-xs text-foreground"
      >
        {inner}
      </span>
    )
  }
  if (ev.kind === 'mermaid') {
    return (
      <div
        key={key}
        data-testid="evidence-mermaid"
        data-evidence-kind="mermaid"
        className="flex w-full max-w-full min-w-0 items-start gap-2 rounded-md border border-border bg-muted px-2.5 py-2 text-xs text-foreground"
      >
        <Workflow className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">
          {text}
        </pre>
      </div>
    )
  }
  if (ev.kind === 'pr') {
    const label = text || 'PR'
    const inner = (
      <>
        <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate font-mono text-[11px]">{label}</span>
      </>
    )
    const chip = href ? (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        title={href}
        data-testid="evidence-pr"
        data-evidence-kind="pr"
        className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 py-1.5 text-xs text-foreground transition-colors hover:border-input hover:bg-accent"
      >
        {inner}
      </a>
    ) : (
      <span
        data-testid="evidence-pr"
        data-evidence-kind="pr"
        className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 py-1.5 text-xs text-foreground"
      >
        {inner}
      </span>
    )
    // The chip and its Open review action (only when this PR has a published review) are
    // one item of the row, so they wrap together.
    return (
      <span key={key} className="inline-flex max-w-full items-center gap-1">
        {chip}
        {openReview}
      </span>
    )
  }
  if (ev.kind === 'spend') {
    return (
      <span
        key={key}
        data-testid="evidence-spend"
        data-evidence-kind="spend"
        className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted px-2.5 py-1.5 text-xs text-foreground"
      >
        <DollarSign className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 break-words">{text}</span>
      </span>
    )
  }
  if (ev.kind === 'link' && href) {
    return renderEvidenceItem(href, linkTemplate)
  }
  return renderEvidenceItem(text, linkTemplate)
}

function shortAuthor(c: { author?: string; author_label?: string }): string {
  return c.author_label || c.author || 'Owner'
}

function ago(iso?: string | null): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 90) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

function buildChoices(ask: AskFields): Choice[] {
  const options = ask.options || []
  if (options.length > 0) {
    return [
      ...options.map((label, i) => {
        // Only the Bead's stated intent makes an option a Hold; the label's words never do.
        const intent = optionIntentFor(ask.option_details, label)
        return {
          key: `opt:${i}`,
          kind: 'option' as const,
          label,
          recommended: ask.rec_index === i,
          ...(intent ? { intent } : {}),
        }
      }),
      { key: 'info', kind: 'info', label: 'Need more information', hint: 'Ask the owner a question' },
      { key: 'other', kind: 'other', label: 'Something else', hint: 'Write your own answer' },
    ]
  }
  if (ask.ask_source === 'none') {
    return [
      { key: 'info', kind: 'info', label: 'Ask the owner what they need', hint: 'No question was written' },
      { key: 'other', kind: 'other', label: 'Write an answer', hint: 'Only if you know what this is about' },
    ]
  }
  return [
    { key: 'approve', kind: 'approve', label: 'Approve', hint: 'As written above' },
    { key: 'decline', kind: 'decline', label: 'Decline' },
    { key: 'info', kind: 'info', label: 'Need more information', hint: 'Ask the owner a question' },
    { key: 'other', kind: 'other', label: 'Something else', hint: 'Write your own answer' },
  ]
}

/** The decision itself: the option label, or Approve / Decline. Empty for a free answer. */
function answerHead(choice: Choice): string {
  switch (choice.kind) {
    case 'option':
      return choice.label
    case 'approve':
      return 'Approve'
    case 'decline':
      return 'Decline'
    default:
      return ''
  }
}

/** The note as the answer words it: `<decision>: <note>`, or the bare note when there is no decision. */
function answerNote(choice: Choice, note: string): string {
  const text = note.trim()
  const head = answerHead(choice)
  return head && text ? `${head}: ${text}` : head || text
}

/** For a prose ask, the line naming the founder comment the answer replies to; else empty. */
function answerTrailer(ask: AskFields): string {
  if (ask.ask_source === 'comment' && ask.ask_comment?.id) {
    return `(Answers founder ask comment ${ask.ask_comment.id.slice(0, 8)}.)`
  }
  return ''
}

/** The exact text written to Beads. It names the decision and, for a prose ask, the comment it answers.
 * "Need more information" never reaches it: that reply is a question comment (see onAskQuestion). */
function composeAnswer(choice: Choice, note: string, ask: AskFields): string {
  return [answerNote(choice, note), answerTrailer(ask)].filter(Boolean).join('\n')
}

/**
 * What a bound option signs after its [bindings] block, in place of the plain body's
 * `decision: note` line: the note, and for a prose ask the comment trailer on its own
 * line. `buildAnswerBody` already writes the decision as the body's first line and puts
 * this after a blank line, so a bound body keeps the note and the trailer a plain body
 * would have carried.
 */
function boundAnswerTail(note: string, ask: AskFields): string {
  return [note.trim(), answerTrailer(ask)].filter(Boolean).join('\n')
}

function needsNote(choice: Choice | null): boolean {
  return choice?.kind === 'other' || choice?.kind === 'info'
}

/**
 * The exact bindings a bound option will sign, as the answer body will carry them. The
 * canonical payload is `formatBindingsPayload` output, the very string `buildAnswerBody`
 * embeds between its `[bindings]` lines, so the preview cannot drift from the signature.
 * Rendered in the commitment bar and in the passkey confirm dialog; the dialog is modal,
 * so the draft it reads is the draft that will be signed.
 */
function BindingPreview({
  bindings,
  className,
  listClassName,
}: {
  bindings: BindingPayload
  className?: string
  listClassName?: string
}) {
  const payload = formatBindingsPayload(bindings)
  // The rows follow the canonical payload's own key order, read back from that string
  // rather than sorted a second time: for an integer-like key ("9") JavaScript writes
  // object keys in numeric order whatever the sort said, so a second sort could disagree
  // with the line that is actually signed.
  const entries = Object.entries(JSON.parse(payload) as Record<string, unknown>)
  return (
    <div
      data-testid="ask-bindings-preview"
      data-bindings={payload}
      className={cn('min-w-0 rounded-md border border-border bg-muted px-2.5 py-1.5 text-xs', className)}
    >
      <div className="text-[11px] font-medium text-muted-foreground">Will be signed with this answer</div>
      <dl
        className={cn(
          'm-0 mt-1 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5',
          listClassName,
        )}
      >
        {entries.map(([key, value]) => (
          <Fragment key={key}>
            <dt className="font-mono text-[11px] break-words text-muted-foreground">{key}</dt>
            <dd className="m-0 min-w-0 font-mono text-[11px] break-words text-foreground">
              {typeof value === 'string' ? value : String(value)}
            </dd>
          </Fragment>
        ))}
      </dl>
    </div>
  )
}

export function AskView({
  item,
  detail,
  askListIds = [],
  nextUp,
  onSelectNext,
  authMode,
  optionalLinkTemplate,
  discussRepoLabel,
  onDiscussAgy,
  submitting,
  feedback,
  answerOutcome,
  onSubmitAnswer,
  onAskQuestion,
  onOpenPark,
  onOpenDefer,
  onDismissAsk,
  onOpenDetail,
  onSelectAsk,
  onReloadAsk,
  onBackToBoard,
  onCopyId,
  onSendAgain,
  onMarkNotNeeded,
  reviewLinks,
  onOpenReview,
  selectedOptionIndex,
  onSelectOption,
  refreshing = false,
  onRefresh,
  navGuardRef,
}: AskViewProps) {
  const [choiceKey, setChoiceKey] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [staleGuardOpen, setStaleGuardOpen] = useState(false)
  const [reloadingLatest, setReloadingLatest] = useState(false)
  const [copied, setCopied] = useState(false)
  const [notNeeded, setNotNeeded] = useState<'idle' | 'busy' | 'done'>('idle')
  // Which ask the card has finished hydrating from its stored draft. The persist
  // effect skips every render until this matches the current item, so a switch can
  // never write the previous ask's in-memory draft under the new ask's key.
  const [hydratedFor, setHydratedFor] = useState<string | null>(null)
  const skipPersistSigRef = useRef<string | null>(null)
  const [noteGuardOpen, setNoteGuardOpen] = useState(false)
  const [changedSinceLastView, setChangedSinceLastView] = useState<LastViewChange | null>(null)
  // Group C binding draft, one map per artifact id. It is the card's own (the Home
  // card and the rail card never share it) and is seeded from the artifact defaults
  // whenever the selected item changes, so a draft never leaks across asks.
  const [bindingDraft, setBindingDraft] = useState<BindingDraft>({})
  const bindingDefaultsRef = useRef<BindingDraft>({})
  // A block reports its own artifact id with its full next value map; the rest of the
  // draft is left exactly as it is. One setter per kind, typed as the blocks emit them.
  const setParamDraft = useCallback(
    (artifactId: string, next: ParamPickerValue) => setBindingDraft((prev) => ({ ...prev, [artifactId]: next })),
    [],
  )
  const setApprovalDraft = useCallback(
    (artifactId: string, next: ApprovalMatrixValue) => setBindingDraft((prev) => ({ ...prev, [artifactId]: next })),
    [],
  )
  const baselineNoteRef = useRef('')
  const currentItemIdRef = useRef<string | null>(null)
  currentItemIdRef.current = item?.id ?? null
  const detailMatchesRef = useRef(false)
  const pendingNoteActionRef = useRef<(() => void) | null>(null)
  const guardStateRef = useRef({ note: '', baseline: '', submitting: false, unsaved: false })
  const runGuardedRef = useRef<(proceed: () => void, intent?: 'switch_ask' | 'other_action') => void>(() => {})
  const lastViewRef = useRef<{ issueId: string; updatedAt: string } | null>(null)
  // Set right after our own "Need more information" write, until the row's new revision has
  // been adopted as the card's baseline (see the effect that pins it). It is state, not a ref:
  // the queue push can land before the POST resolves, and then only a re-render can adopt it.
  const [ownWrite, setOwnWrite] = useState<{ issueId: string; from: string } | null>(null)
  const [capturedRev, setCapturedRev] = useState<{
    issueId: string
    updatedAt: string
    needsYou: boolean
  } | null>(null)
  const noteRef = useRef<HTMLTextAreaElement>(null)
  const noteId = useId()
  const groupLabelId = useId()

  const detailMatches = Boolean(detail && item && String(detail.issue?.id || '') === item.id)
  detailMatchesRef.current = detailMatches
  const detailUpdatedAt = detailMatches && typeof detail?.issue?.updated_at === 'string'
    ? detail.issue.updated_at.trim()
    : ''
  // Card revision: `updated_at#<comment_count>` (a new comment does not bump updated_at).
  // The queue row is the only source: captured and live must have the same shape, or a
  // bare `updated_at` compared with a `#count` revision reads as stale on every render.
  // A row without `revision` (older server, synthetic fixtures) stays on the bare stamp.
  const itemRevision = cardRevision(item)
  // Only when the row carried no stamp at all does the detail's stand in.
  const detailRevision = detailMatches && detailUpdatedAt && !itemRevision ? detailUpdatedAt : ''
  // One live value feeds the captured baseline, the stale check and the last-view mark.
  const liveRevision = itemRevision || detailRevision

  const ask: AskFields = useMemo(() => {
    if (!item) return {}
    if (item.needs_you) return item
    return (detailMatches && detail?.ask) || item
  }, [item, detail, detailMatches])
  const choices = useMemo(() => buildChoices(ask), [ask])
  // The card's Decision Artifact view: only the detail matching the selected item's.
  // Its identity changes only when `detail` does, so it is a sound memo dependency.
  const decisionView = detailMatches ? (detail?.decision_view ?? null) : null
  // Which Group C artifacts the card shows. The queue row carries no artifacts, so the
  // view lands on a later detail fetch.
  const bindingArtifactList = useMemo(() => bindingArtifacts(decisionView), [decisionView])
  // The draft split per kind for the blocks: each map holds only that kind's artifacts,
  // so an approval matrix can never be handed a param picker's values (or the reverse).
  const { params: paramDraft, approvals: approvalDraft } = useMemo(
    () => bindingDraftByKind(bindingDraft, bindingArtifactList),
    [bindingDraft, bindingArtifactList],
  )
  // The draft and the defaults it is measured against are re-seeded together for each
  // card (see the seeding effect), so this only needs to recompute when the draft moves.
  const bindingDirty = useMemo(
    () => bindingDraftIsDirty(bindingDraft, bindingDefaultsRef.current),
    [bindingDraft, bindingArtifactList],
  )
  const recChoiceKey =
    ask.options && ask.rec_index != null && ask.rec_index >= 0 && ask.rec_index < ask.options.length
      ? `opt:${ask.rec_index}`
      : null
  const choice = choices.find((c) => c.key === choiceKey) || null

  const step = useMemo(
    () => computeStepNeighbors(askListIds, item?.id ?? null),
    [askListIds, item?.id],
  )

  useEffect(() => {
    setConfirmOpen(false)
    setStaleGuardOpen(false)
    setNoteGuardOpen(false)
    setNotNeeded('idle')
    pendingNoteActionRef.current = null
    lastViewRef.current = null
    setOwnWrite(null)
    setChangedSinceLastView(null)
    skipPersistSigRef.current = null
    if (item?.id) {
      setCapturedRev({
        issueId: item.id,
        updatedAt: liveRevision,
        needsYou: Boolean(item.needs_you),
      })
    } else {
      setCapturedRev(null)
    }
    const stored = loadAskDraft(draftStorage(), item?.id)
    const defaultChoice = item?.draft ? 'other' : recChoiceKey
    let nextNote = item?.draft || ''
    let nextChoiceKey: string | null = defaultChoice
    if (stored) {
      // The stored draft is the founder's latest edit for this ask, including an
      // emptied note (which is why the presence of an entry, not a non-empty note,
      // decides whether to restore it).
      nextNote = stored.note
      if (stored.choiceKey) nextChoiceKey = stored.choiceKey
    }
    // The unsent-note baseline stays the server's draft: a restored local edit is
    // still unsent, so switching away still asks before dropping it.
    baselineNoteRef.current = item?.draft || ''
    setNote(nextNote)
    setChoiceKey(nextChoiceKey)
    setHydratedFor(item?.id ?? null)
    onSelectOption(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id])

  // Backfill the captured revision once detail loads if the queue row didn't carry one yet.
  useEffect(() => {
    if (!item?.id || !detailMatches || !detailRevision) return
    setCapturedRev((prev) => {
      if (!prev || prev.issueId !== item.id || prev.updatedAt) return prev
      return { ...prev, updatedAt: detailRevision }
    })
  }, [item?.id, detailMatches, detailRevision])

  // Seed the binding draft from the artifact defaults whenever the card shows a
  // different set of Group C artifacts: another ask, or the view landing after the
  // queue row. Keyed on the ask plus the artifact ids, never on the view object, so a
  // queue push re-rendering the same view keeps what the founder already edited, while
  // two asks whose artifacts merely share an id never share a draft.
  const bindingSeedKey = item?.id ? `${item.id}\n${bindingArtifactList.map((artifact) => artifact.id).join('\n')}` : ''
  useEffect(() => {
    // No Group C artifacts to draft for (a plain card, or the view has not landed yet):
    // nothing is dirty and nothing from the previous card may linger.
    const defaults = bindingArtifactList.length > 0 ? defaultBindingDraft(decisionView) : {}
    const stored = item?.id ? loadAskDraft(draftStorage(), item.id) : null
    // The draft and the defaults it is compared against move together, so "dirty" is
    // never evaluated between two different cards.
    bindingDefaultsRef.current = defaults
    setBindingDraft(stored ? restoreBindingDraft(decisionView, stored.bindings) : defaults)
  }, [bindingSeedKey])

  // keepDraft: persist the card's draft per ask on every meaningful edit. The
  // hydratedFor guard keeps the render that switches asks from writing the old
  // card's state under the new key. A draft returned to its defaults is removed.
  useEffect(() => {
    if (!item?.id || hydratedFor !== item.id) return
    const storage = draftStorage()
    if (!storage) return
    const sig = draftSignature(note, choiceKey, bindingDraft)
    if (skipPersistSigRef.current === sig) {
      // Just submitted or discarded: the storage entry stays cleared until the
      // founder actually edits something again.
      clearAskDraft(storage, item.id)
      return
    }
    skipPersistSigRef.current = null
    // Until the card's own detail (and its Group C artifacts) has landed, an empty
    // binding draft means "not hydrated yet", not "back to defaults": never clear a
    // stored draft then, and preserve any stored bindings while saving note/choice.
    const detailReady = detailMatchesRef.current
    const preservedBindings = detailReady ? bindingDraft : (loadAskDraft(storage, item.id)?.bindings ?? {})
    const defaultChoice = item.draft ? 'other' : recChoiceKey
    const meaningful =
      note !== baselineNoteRef.current ||
      (choiceKey ?? null) !== (defaultChoice ?? null) ||
      (detailReady && bindingDirty)
    if (meaningful) {
      saveAskDraft(storage, item.id, { note, choiceKey, bindings: preservedBindings })
    } else if (detailReady) {
      clearAskDraft(storage, item.id)
    }
  }, [item?.id, item?.draft, recChoiceKey, note, choiceKey, bindingDraft, bindingDirty, hydratedFor])

  // Our own "Need more information" write moves the row's revision (`updated_at#count`). While
  // a write is armed (`ownWrite`, set before the POST), adopt the first live revision that
  // differs from the one the write was composed against, once, as the baseline and as the
  // viewed revision: neither "Updated in the background" nor "Changed since your last view"
  // fires against our own write, and the next reply is not refused as stale. It is declared
  // before the last-view effect and runs first in the same commit, so that effect sees the new
  // revision as already viewed. A change that lands after the write is disarmed is still reported.
  useEffect(() => {
    if (!ownWrite || ownWrite.issueId !== item?.id) return
    // "" while the live revision still equals the one the write was composed against: the
    // push has not landed yet. Keep waiting; never adopt a revision the server has not confirmed.
    const next = revisionAfterOwnWrite(ownWrite.from, liveRevision)
    if (!next) return
    setCapturedRev({ issueId: item.id, updatedAt: next, needsYou: Boolean(item.needs_you) })
    lastViewRef.current = { issueId: item.id, updatedAt: next }
    let storage: Storage | null = null
    try {
      storage = typeof window !== 'undefined' ? window.localStorage : null
    } catch {
      storage = null
    }
    rememberLastViewedRevision(storage, item.id, next)
    setChangedSinceLastView(null)
    setOwnWrite(null)
  }, [ownWrite, item?.id, item?.needs_you, liveRevision])

  // Highlight an ask whose revision changed since this browser last viewed it
  // (for example after a Discuss turn that updated the Bead).
  useEffect(() => {
    if (!item?.id) return
    const live = liveRevision
    if (!live) return
    if (lastViewRef.current?.issueId === item.id && lastViewRef.current?.updatedAt === live) return
    lastViewRef.current = { issueId: item.id, updatedAt: live }
    let storage: Storage | null = null
    try {
      storage = typeof window !== 'undefined' ? window.localStorage : null
    } catch {
      storage = null
    }
    const change = evaluateLastView({ storage, issueId: item.id, liveUpdatedAt: live })
    setChangedSinceLastView(change.changed ? change : null)
  }, [item?.id, liveRevision])

  guardStateRef.current = {
    note,
    baseline: baselineNoteRef.current,
    submitting: Boolean(submitting),
    unsaved: bindingDirty,
  }
  runGuardedRef.current = (proceed, intent = 'other_action') => {
    const current = guardStateRef.current
    if (
      shouldGuardUnsentNote({
        note: current.note,
        baseline: current.baseline,
        submitting: current.submitting,
        unsaved: current.unsaved,
        intent,
      })
    ) {
      pendingNoteActionRef.current = () => {
        // Clear synchronously so a guarded onSelectAsk/openAsk call does not prompt twice.
        guardStateRef.current = { ...guardStateRef.current, note: '', unsaved: false }
        baselineNoteRef.current = ''
        const defaultChoice = item?.draft ? 'other' : recChoiceKey
        const defaults = bindingDefaultsRef.current
        setNote('')
        setChoiceKey(defaultChoice)
        // The binding draft goes back to the artifact defaults it was seeded from.
        setBindingDraft(defaults)
        clearAskDraft(draftStorage(), item?.id)
        skipPersistSigRef.current = draftSignature('', defaultChoice, defaults)
        proceed()
      }
      setNoteGuardOpen(true)
      return
    }
    proceed()
  }
  useEffect(() => {
    if (!navGuardRef) return
    const guard = (proceed: () => void) => runGuardedRef.current(proceed, 'switch_ask')
    navGuardRef.current = guard
    return () => {
      if (navGuardRef.current === guard) navGuardRef.current = null
    }
  }, [navGuardRef])

  // Surface explicit conflict guard whenever backend rejects a stale write (HTTP 409 stale_revision).
  useEffect(() => {
    if (feedback?.kind === 'conflict' && feedback.conflictKind === 'stale_revision') {
      setStaleGuardOpen(true)
    }
  }, [feedback])

  useEffect(() => {
    if (selectedOptionIndex == null) return
    const picked = choices[selectedOptionIndex]
    if (picked) setChoiceKey(picked.key)
    onSelectOption(null)
  }, [selectedOptionIndex, choices, onSelectOption])

  useEffect(() => {
    if (needsNote(choice)) noteRef.current?.focus()
  }, [choice])

  const requestSendRef = useRef<() => void>(() => {})
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.isComposing) return
      if (document.querySelector('dialog[open]') || confirmOpen) return
      e.preventDefault()
      requestSendRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirmOpen])

  if (!item) {
    return (
      <div className="flex h-full flex-col bg-background text-foreground">
        {onRefresh && (
          <header className="flex h-11 shrink-0 items-center justify-end gap-2 border-b border-border bg-card px-4">
            <RefreshButton variant="ghost" refreshing={refreshing} onRefresh={onRefresh} />
          </header>
        )}
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <div className="flex size-11 items-center justify-center rounded-full border border-[var(--color-live)]/30 bg-[var(--live-bg)] text-[var(--color-live)]">
            <Check className="size-5" />
          </div>
          <h2 className="mt-4 text-base font-semibold tracking-tight text-foreground">All clear</h2>
          <p className="mt-1.5 max-w-sm text-[13px] leading-relaxed text-muted-foreground">
            Nothing is waiting for your decision.{' '}
            <button
              type="button"
              onClick={onBackToBoard}
              className="cursor-pointer font-medium text-foreground underline-offset-2 hover:underline"
            >
              Go home
            </button>
          </p>
        </div>
      </div>
    )
  }

  const issueObj = (detailMatches ? detail?.issue : {}) as Record<string, unknown>
  const beadTitle = String(issueObj.title || '')
  const evidenceItems = evidenceItemsFor({ evidence_items: ask.evidence_items, evidence: ask.evidence }) as EvidenceItem[]
  const contextPills = buildContextPills(ask.decision_context)
  const hasBeforeAfter = Boolean((ask.ask_before || '').trim() || (ask.ask_after || '').trim())
  const isWaiting = !item.needs_you && item.section === 'WAITING'
  // What became of the work this gate was holding. The result is keyed to the answered id
  // and only its own card shows it: the inbox advances to the next card while the write is
  // in flight, so a message keyed to nothing would land on the wrong card. It is read from
  // the kept outcome first (it survives the move on), and from the fresh feedback while the
  // answer is still on screen.
  // The fresh feedback wins while the answer is on screen; after the board moves on and the
  // feedback is cleared, the kept outcome is what the answered card shows.
  const outcomeSource = feedback?.kind === 'ok' ? feedback : answerOutcome
  const shownOutcome = outcomeStripFor(outcomeSource, item.id, { needsYou: item.needs_you }) ? outcomeSource?.outcome ?? null : null
  // What the leave guard would drop: a typed note, an edited binding draft, or both. The
  // dialog words itself from the same facts the guard decides on.
  const unsentNote = hasUnsentNote(note, baselineNoteRef.current)
  const unsentBoth = unsentNote && bindingDirty
  // PR B visual blocks: each is null/empty when the ask carries no data for it.
  const screenshots = screenshotCompareFor(evidenceItems)
  const mermaidCode = mermaidEvidenceFor(evidenceItems)
  const diffImpact = diffImpactFor(ask.decision_context)
  const receipt = receiptFor({ redZone: ask.red_zone, context: ask.decision_context })
  const optionCards = optionCardsFor({
    options: ask.options,
    details: ask.option_details,
    recIndex: ask.rec_index,
  })
  const showOptionCards = !isWaiting && optionCards.length > 0
  const isConsequential = Boolean(ask.red_zone) || ask.ask_kind === 'permission'
  // Provenance for the CI, diff-impact and receipt strips: `per <owner> · <age>`.
  const provenance = stripProvenance({ owner_label: item.owner_label || item.lead, age: inboxRowAge(item) })
  // "Need more information" thread: what was asked back and what the owner answered.
  const thread = detailMatches && detail?.comments ? ownerThread(detail.comments) : { questions: [], reply: null }
  const recordedAnswer = item.answer || (detailMatches ? detail?.answer?.text : '') || ''
  const description = typeof issueObj.description === 'string' ? issueObj.description.trim() : ''
  const showDescription = description && !/^ad-hoc gate blocking\b/i.test(description)
  const recentComments = detailMatches ? [...(detail?.comments || [])].reverse().slice(0, 3) : []

  const headline =
    ask.ask_source === 'comment' || ask.ask_source === 'none'
      ? beadTitle || ask.ask_headline || item.id
      : ask.ask_headline || ask.ask || item.subtitle
  // What the Listen control reads aloud: the card's own headline, question, options and
  // recommendation, from the same values the card draws. Its SHA is the cache key.
  // The recommendation strip (below) reads `ask.rec` with `ask.rec_why`; the readback says the same.
  const readback = decisionReadbackText({
    headline,
    question: ask.ask_source === 'comment' ? ask.ask_comment?.text : ask.ask_context || ask.ask,
    options: (ask.options || []).map((o) => String(o || '')),
    recommended: !isWaiting && ask.rec ? ask.rec : undefined,
    why: !isWaiting && ask.rec ? ask.rec_why : undefined,
  })

  // "Need more information" is a non-consuming reply (onAskQuestion), never an answer body.
  const isQuestion = choice?.kind === 'info'
  // A Hold is a selected defer/stop option: every word the card says about the
  // send (button, helper line, confirm dialog) says "hold", never "approve".
  const selectedHold = choice?.kind === 'option' && isHoldIntent(choice.intent)
  // The Group C artifacts that bind this option, and the payload they will sign: the draft
  // of each, keyed by artifact id. One pair feeds the body, the commitment-bar preview and
  // the passkey dialog, so none of them can disagree with what is signed.
  const boundArtifacts = choice && !isQuestion ? bindingArtifactsForOption(decisionView, choice.label) : []
  const bindingsToSign = choice ? bindingPayloadForOption(decisionView, choice.label, bindingDraft) : null
  const isBoundOption = boundArtifacts.length > 0
  // A bound option's body is built from the exact bindings; any other option keeps the
  // composed body byte-for-byte. answerBodyForCard stays the one authority on "bound": it
  // is handed the card's own bind_options, the same list that chose `boundArtifacts`.
  const fallbackBody = choice && !isQuestion ? composeAnswer(choice, note, ask) : ''
  const body =
    choice && !isQuestion
      ? answerBodyForCard({
          option: choice.label,
          bindOptions: boundArtifacts.flatMap((artifact) => artifact.bind_options ?? []),
          bindings: bindingsToSign,
          note: boundAnswerTail(note, ask),
          fallbackBody,
        })
      : ''
  const approvalWithNote =
    note.trim().length > 0 && Boolean(choice && (choice.kind === 'option' || choice.kind === 'approve' || choice.kind === 'decline'))
  const approveLabel = submitLabel({
    kind: choice?.kind ?? 'approve',
    intent: choice?.kind === 'option' ? choice.intent : '',
    note: approvalWithNote,
    submitting,
  })
  const canSend =
    Boolean(choice) && !submitting && !isWaiting && (!needsNote(choice) || note.trim().length > 0) &&
    !(choice?.kind === 'info' && !onAskQuestion)
  const needsConfirm = isConsequential && choice?.kind !== 'info'

  const liveUpdatedAt = liveRevision
  // While our own question's write is armed, the frame in which its push arrives compares the
  // live revision against the revision the own-write effect is about to adopt, not the opened
  // one: otherwise that single frame paints "Updated in the background" about our own question.
  const armedOwnWrite = ownWrite && ownWrite.issueId === item.id ? ownWrite : null
  const staleCheck =
    capturedRev && capturedRev.issueId === item.id
      ? detectStaleRevision({
          capturedUpdatedAt: staleBaselineForOwnWrite(capturedRev.updatedAt, armedOwnWrite, liveUpdatedAt),
          liveUpdatedAt,
          capturedNeedsYou: capturedRev.needsYou,
          liveNeedsYou: item.needs_you,
        })
      : { stale: false, reason: '', capturedUpdatedAt: '', liveUpdatedAt: '' }

  const isServerStale = feedback?.kind === 'conflict' && feedback.conflictKind === 'stale_revision'
  const isStale = staleCheck.stale || isServerStale
  const staleReason =
    staleCheck.reason ||
    (isServerStale ? feedback?.text || 'This ask changed on the server since you opened it.' : '')
  const currentRevLabel = feedback?.currentUpdatedAt || staleCheck.liveUpdatedAt || liveUpdatedAt

  const handleReloadLatest = async () => {
    if (reloadingLatest) return
    setReloadingLatest(true)
    try {
      const refreshed = onReloadAsk ? await onReloadAsk(item.id) : undefined
      const nextUpdatedAt =
        (refreshed && typeof refreshed.updatedAt === 'string' ? refreshed.updatedAt.trim() : '') ||
        liveUpdatedAt
      const nextNeedsYou =
        refreshed && typeof refreshed.needsYou === 'boolean' ? refreshed.needsYou : Boolean(item.needs_you)
      setCapturedRev({
        issueId: item.id,
        updatedAt: nextUpdatedAt,
        needsYou: nextNeedsYou,
      })
      setStaleGuardOpen(false)
      setChangedSinceLastView(null)
    } finally {
      setReloadingLatest(false)
    }
  }

  const send = async (force = false) => {
    if (!canSend) return
    if (isStale && !force) {
      setConfirmOpen(false)
      setStaleGuardOpen(true)
      return
    }
    setConfirmOpen(false)
    setStaleGuardOpen(false)
    const expectedUpdatedAt = capturedRev?.issueId === item.id ? capturedRev.updatedAt || undefined : undefined
    if (isQuestion) {
      // "Need more information" is not an answer: it posts a comment and the gate stays open.
      if (!onAskQuestion) return
      // Arm BEFORE the write. The server pushes the new queue row before it answers the POST.
      // Armed first, the own-write effect adopts the new revision in the very commit it arrives
      // in, so "Changed since your last view" never fires about our own question (it used to
      // render once and be cleared a commit later). The stale banner is computed during that
      // same render, before any effect can run: `staleBaselineForOwnWrite` keeps it clean.
      // `from` is the revision this write is composed against.
      setOwnWrite({ issueId: item.id, from: expectedUpdatedAt || liveRevision })
      const sent = await onAskQuestion(item.id, note.trim(), { expectedUpdatedAt, force })
      // A refused write (stale 409, error) wrote nothing. Disarm and put the baseline back to the
      // revision this was composed against: while armed, the effect may have adopted a revision
      // that was NOT ours (a change that landed between composing and the server's refusal), and
      // that is a real conflict the server's verdict must be allowed to show.
      if (sent === false) {
        setOwnWrite(null)
        setCapturedRev({ issueId: item.id, updatedAt: expectedUpdatedAt || liveRevision, needsYou: Boolean(item.needs_you) })
        return
      }
      // The note that was just sent is cleared here and now, so it cannot be posted twice.
      // The stored draft is removed too; the skip signature keeps the persist effect from
      // immediately writing the stale in-memory choice/bindings back under this ask.
      clearAskDraft(draftStorage(), item.id)
      if (currentItemIdRef.current !== item.id) return
      baselineNoteRef.current = ''
      setNote('')
      skipPersistSigRef.current = draftSignature('', choiceKey, bindingDraft)
      return
    }
    if (!body) return
    const sent = await onSubmitAnswer(item.id, body, {
      expectedUpdatedAt,
      force,
    })
    if (sent !== false) {
      // The answer may optimistically move the card to the next ask; the submitted
      // ask's stored draft must still be removed so a reload cannot replay it.
      clearAskDraft(draftStorage(), item.id)
      if (currentItemIdRef.current === item.id) {
        baselineNoteRef.current = ''
        setNote('')
        skipPersistSigRef.current = draftSignature('', choiceKey, bindingDraft)
      }
    }
  }

  const requestSend = () => {
    if (!canSend) return
    if (isStale) {
      setStaleGuardOpen(true)
      return
    }
    if (needsConfirm) setConfirmOpen(true)
    else void send(false)
  }
  requestSendRef.current = requestSend

  const otherChoices = choices.filter((c) => c.kind !== 'option')
  const renderChoice = (c: Choice, idx: number) => {
    const selected = c.key === choiceKey
    const detail = c.kind === 'option' ? optionDetailFor(ask.option_details, c.label) : null
    // A Hold option (defer/stop) carries a text cue next to its label, so it never
    // reads as the resume option beside it. The calm amber frame only repeats the cue.
    const cue = c.kind === 'option' ? holdCue(c.intent) : ''
    const hold = cue !== ''
    return (
      <button
        key={c.key}
        type="button"
        role="radio"
        aria-checked={selected}
        data-hold={hold || undefined}
        onClick={() => setChoiceKey(c.key)}
        className={cn(
          'flex min-h-10 cursor-pointer items-center gap-2.5 rounded-md border px-3 py-2 text-left text-[13px] transition-colors max-sm:min-h-11',
          selected
            ? hold
              ? 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-foreground'
              : 'border-[var(--color-accent-border)] bg-accent text-foreground'
            : hold
              ? 'border-[var(--attn-border)] bg-card text-foreground hover:bg-[var(--attn-bg)]'
              : 'border-border bg-card text-foreground hover:border-input hover:bg-accent/50',
        )}
      >
        <span
          aria-hidden
          className={cn(
            'flex size-4 shrink-0 items-center justify-center rounded-full border',
            selected ? 'border-primary bg-primary' : 'border-input bg-transparent',
          )}
        >
          {selected && <span className="size-1.5 rounded-full bg-primary-foreground" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 break-words font-medium leading-snug">{c.label}</span>
            {hold && (
              <Badge variant="attn" data-testid="ask-option-cue">
                Hold · {cue}
              </Badge>
            )}
          </span>
          {c.hint && <span className="block text-xs text-muted-foreground">{c.hint}</span>}
          {detail && (
            <span className="mt-1 block min-w-0 space-y-1">
              {detail.consequence && (
                <span
                  data-testid="ask-option-consequence"
                  className="block break-words text-xs leading-snug text-muted-foreground"
                >
                  {detail.consequence}
                </span>
              )}
              {detail.tags && detail.tags.length > 0 && (
                <span className="flex flex-wrap gap-1">
                  {detail.tags.map((tag) => (
                    <span
                      key={tag}
                      data-testid="ask-option-tag"
                      className="inline-flex max-w-full truncate rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                    >
                      {tag}
                    </span>
                  ))}
                </span>
              )}
            </span>
          )}
        </span>
        {c.recommended && <Badge variant={hold ? 'outline' : 'accent'}>{hold ? 'Recommended hold' : 'Recommended'}</Badge>}
        {idx < 4 && (
          <kbd className="hidden shrink-0 font-mono text-[11px] text-muted-foreground sm:inline">{idx + 1}</kbd>
        )}
      </button>
    )
  }

  // The status chip can shrink inside the phone's top bar: its label truncates rather than the
  // badge painting over the step pill. The Badge keeps its fit-to-content width, so it only ever
  // gives up width when the bar has none to spare.
  const chipClass = 'min-w-0 shrink gap-1'
  const statusChip = isWaiting ? (
    <Badge variant={item.stale ? 'risk' : 'live'} className={chipClass}>
      <span
        className={cn(
          'size-1.5 shrink-0 rounded-full',
          item.stale ? 'bg-destructive' : 'bg-[var(--color-live)]',
        )}
      />
      <span className="truncate">{item.stale ? 'Answered · owner late' : 'Answered · waiting on owner'}</span>
    </Badge>
  ) : isConsequential ? (
    <Badge variant="attn" className={chipClass}>
      <ShieldAlert className="size-3 shrink-0" />
      <span className="truncate">{ask.red_zone ? 'Red Zone approval' : 'Approval'}</span>
    </Badge>
  ) : (
    <Badge variant="secondary" className="gap-1.5">
      <span className="size-1.5 shrink-0 rounded-full bg-[var(--color-attn)]" />
      Question
    </Badge>
  )

  return (
    <LightboxHost testId="ask-lightbox">
    <div className="@container flex h-full flex-col overflow-y-auto bg-background text-foreground sm:overflow-hidden">
      {/* One row: "< id [status] … [1/5] ⧉ ▤ ⏸ ↻". On a phone the height follows the content (the
          stepper's tap targets), the Full Bead button stays in the card body instead, and the
          status badge truncates when it does not fit. A fixed 44px bar assumed a 16px root and a
          wide screen: at 390px the stepper spilled out of the bar and "Red Zone approval" painted
          over the "1/5" pill. */}
      <header className="sticky top-0 z-10 flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-0 sm:h-11 sm:gap-3 sm:px-4 sm:py-0">
        <div className="flex min-w-0 items-center gap-2 overflow-hidden">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            // Named for the widths where the label below is hidden (the rail's card).
            aria-label="Back"
            onClick={() => runGuardedRef.current(onBackToBoard, 'switch_ask')}
            className="shrink-0 px-1.5"
          >
            <ArrowLeft className="size-3.5" />
            <span className="hidden @2xl:inline">Back</span>
          </Button>
          {/* The separator is decoration: on a phone the bar gives its width to the status
              badge instead, so "Red Zone approval" never truncates. */}
          <span className="hidden shrink-0 text-muted-foreground/60 sm:inline">/</span>
          {/* On a phone the id is the first thing to go: it is a secondary identifier, the card
              body repeats it in full ("Full Bead · <id>"), and the status label is the one thing
              here the founder must read ("Red Zone approval", never an ellipsis). */}
          <span className="hidden truncate whitespace-nowrap font-mono text-xs text-muted-foreground sm:inline">
            {item.id}
          </span>
          <span className="flex min-w-0 overflow-hidden">{statusChip}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {step.total > 1 && step.index >= 0 && onSelectAsk && (
            <div
              className="mr-0.5 inline-flex items-center gap-0.5 rounded-md border border-border bg-muted/40 px-1 py-0.5"
              data-testid="ask-stepper"
              aria-label="Step through queued asks"
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 max-sm:size-[36px]"
                disabled={!step.prevId}
                onClick={() =>
                  step.prevId && runGuardedRef.current(() => onSelectAsk(step.prevId!), 'switch_ask')
                }
                aria-label="Previous ask (k)"
                title="Previous ask (k)"
              >
                <ChevronUp className="size-3.5" />
              </Button>
              <span className="px-1 font-mono text-[10px] text-muted-foreground tabular-nums">
                {step.index + 1}/{step.total}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 max-sm:size-[36px]"
                disabled={!step.nextId}
                onClick={() =>
                  step.nextId && runGuardedRef.current(() => onSelectAsk(step.nextId!), 'switch_ask')
                }
                aria-label="Next ask (j)"
                title="Next ask (j)"
              >
                <ChevronDown className="size-3.5" />
              </Button>
            </div>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              onCopyId(item.id)
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            }}
            title="Copy ID (c)"
          >
            {copied ? (
              <Check className="size-3.5 text-[var(--color-live)]" />
            ) : (
              <Copy className="size-3.5" />
            )}
            <span className="hidden @2xl:inline">{copied ? 'Copied' : 'Copy ID'}</span>
          </Button>
          {/* The card body opens the same Full Bead ("Full Bead · <id>"), so on a phone the bar
              spends its width on the status badge and the stepper instead. */}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onOpenDetail(item.id)}
            title="Full Bead with all comments"
            className="hidden sm:inline-flex"
          >
            <FileText className="size-3.5" />
            <span className="hidden @2xl:inline">
              Full Bead{detail?.comments?.length && detailMatches ? ` · ${detail.comments.length}` : ''}
            </span>
          </Button>
          {!isWaiting && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => runGuardedRef.current(() => onOpenPark(item))}
                title="Park (p)"
              >
                <PauseCircle className="size-3.5" />
                <span className="hidden @2xl:inline">Park</span>
              </Button>
              {onDismissAsk && item.urgency === 'stale' && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => runGuardedRef.current(() => onDismissAsk(item))}
                  className="text-destructive hover:bg-[var(--risk-bg)] hover:text-destructive"
                >
                  <XCircle className="size-3.5" />
                  <span className="hidden @2xl:inline">Dismiss</span>
                </Button>
              )}
            </>
          )}
          {onRefresh && <RefreshButton variant="ghost" refreshing={refreshing} onRefresh={onRefresh} />}
        </div>
      </header>

      <div className="px-5 py-6 sm:flex-1 sm:overflow-y-auto sm:px-8 sm:py-8">
        <div className="@container mx-auto max-w-[680px] space-y-5">
          {isStale && (
            <div
              role="alert"
              data-testid="ask-stale-banner"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-[var(--attn-border)] bg-[var(--attn-bg)] px-4 py-3 text-[13px] text-foreground"
            >
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--color-attn)]" />
                <div className="min-w-0">
                  <p className="font-medium">Updated in the background since you opened this ask</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">{staleReason}</p>
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={reloadingLatest}
                onClick={() => void handleReloadLatest()}
              >
                <RefreshCw className={cn('size-3.5', reloadingLatest && 'animate-spin')} />
                <span>{reloadingLatest ? 'Reloading…' : 'Reload latest'}</span>
              </Button>
            </div>
          )}
          {changedSinceLastView?.changed && (
            <div
              role="status"
              data-testid="ask-changed-since-last-view"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-[var(--attn-border)] bg-[var(--attn-bg)] px-4 py-3 text-[13px] text-foreground"
            >
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--color-attn)]" />
                <div className="min-w-0">
                  <p className="font-medium">Changed since your last view</p>
                  <p className="mt-0.5 break-words text-xs text-muted-foreground">
                    {changedSinceLastView.reason || 'This ask was updated while you were away.'}
                  </p>
                </div>
              </div>
              <Button type="button" size="sm" variant="ghost" onClick={() => setChangedSinceLastView(null)}>
                Dismiss
              </Button>
            </div>
          )}
          {feedback && (
            <div
              role="status"
              className={cn(
                'rounded-lg border px-4 py-3 text-[13px]',
                feedback.kind === 'ok'
                  ? 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-[var(--color-live)]'
                  : feedback.kind === 'conflict'
                    ? 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-[var(--color-attn)]'
                    : 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-destructive',
              )}
            >
              <p className="font-medium">{feedback.text}</p>
              {feedback.delivery && <p className="mt-1 text-xs opacity-85">{feedback.delivery}</p>}
            </div>
          )}

          <section aria-label="The ask" className="space-y-3">
            {contextPills.length > 0 && (
              <div
                data-testid="ask-context-strip"
                className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
              >
                {contextPills.map((pill) => (
                  <span
                    key={pill.key}
                    data-testid={`ask-context-${pill.key}`}
                    data-tone={pill.tone}
                    className={cn(
                      'inline-flex max-w-full items-center truncate rounded-md border px-2 py-0.5 text-[11px] font-medium',
                      pill.tone === 'risk' && 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-destructive',
                      pill.tone === 'attn' && 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-[var(--color-attn)]',
                      pill.tone === 'live' && 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-[var(--color-live)]',
                      pill.tone === 'accent' && 'border-border bg-accent text-foreground',
                      pill.tone === 'neutral' && 'border-border bg-muted/60 text-muted-foreground',
                    )}
                  >
                    {pill.key === 'pr' && pill.label ? (
                      <>
                        <GitPullRequest className="mr-1 size-3 shrink-0" />
                        {pill.label}
                      </>
                    ) : (
                      pill.label
                    )}
                  </span>
                ))}
                {contextPills.some((pill) => pill.key === 'ci') && provenance && (
                  <Provenance label={provenance} testId="ask-context-provenance" />
                )}
              </div>
            )}
            {/* Hands-free readback of this card, above its headline. It renders nothing when speech is unavailable. */}
            <ListenButton surface="decision" text={readback} />
            <h1 className="text-lg font-semibold leading-snug tracking-tight text-foreground">
              {headline}
            </h1>

            {thread.questions.length > 0 && (
              <div data-testid="ask-owner-thread" className="space-y-1.5">
                {thread.questions.map((q, i) => (
                  <div
                    key={q.id || i}
                    data-testid="ask-owner-question"
                    className="rounded-md border border-border bg-muted/40 px-3 py-2 text-[13px]"
                  >
                    <div className="mb-0.5 text-[11px] text-muted-foreground">
                      You asked{q.createdAt && ` · ${ago(q.createdAt)}`}
                    </div>
                    <p className="whitespace-pre-wrap break-words text-foreground">{q.text}</p>
                  </div>
                ))}
                {thread.reply ? (
                  <div
                    data-testid="ask-owner-reply"
                    className="rounded-md border border-[var(--color-live)]/25 bg-[var(--live-bg)] px-3 py-2 text-[13px]"
                  >
                    <div className="mb-0.5 text-[11px] text-muted-foreground">
                      {thread.reply.author || 'Owner'} replied{thread.reply.createdAt && ` · ${ago(thread.reply.createdAt)}`}
                    </div>
                    <p className="whitespace-pre-wrap break-words text-foreground">{thread.reply.text}</p>
                  </div>
                ) : (
                  <p data-testid="ask-owner-waiting" className="text-xs text-muted-foreground">
                    Waiting on {item.owner_label || item.owner || 'the owner'} to answer.
                  </p>
                )}
              </div>
            )}

            {ask.ask_source !== 'comment' && ask.ask_source !== 'none' && ask.ask_context && (
              <p className="text-sm leading-relaxed text-foreground">{ask.ask_context}</p>
            )}

            {ask.ask_source === 'comment' && ask.ask_comment && (
              <Card className="overflow-hidden bg-muted/40">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border px-4 py-2.5 text-xs text-muted-foreground">
                  <MessageSquareText className="size-3.5 text-[var(--color-attn)]" />
                  <span className="whitespace-nowrap font-medium text-foreground">What you are asked</span>
                  <span className="whitespace-nowrap">
                    · {shortAuthor(ask.ask_comment)}
                    {ask.ask_comment.created_at && ` · ${ago(ask.ask_comment.created_at)}`}
                  </span>
                  <span className="ml-auto hidden whitespace-nowrap font-mono text-[11px] text-muted-foreground @[620px]:inline">
                    {ask.ask_comment.id.slice(0, 8)}
                  </span>
                </div>
                <blockquote className="whitespace-pre-wrap break-words px-4 py-3.5 text-sm leading-relaxed text-foreground">
                  {ask.ask_comment.text}
                </blockquote>
              </Card>
            )}

            {ask.ask_source === 'none' && (
              <div className="rounded-lg border border-[var(--attn-border)] bg-[var(--attn-bg)] px-4 py-3.5">
                <div className="flex items-start gap-2.5">
                  <HelpCircle className="mt-0.5 size-4 shrink-0 text-[var(--color-attn)]" />
                  <div className="text-[13px] leading-relaxed">
                    <p className="font-medium text-foreground">The owner did not write a question.</p>
                    <p className="mt-1 text-muted-foreground">
                      This Bead is flagged for you, but neither its ask fields nor its comments say what to decide. You
                      cannot approve it from here. Ask the owner what they need, or read the full Bead first.
                    </p>
                  </div>
                </div>
                {recentComments.length > 0 && (
                  <details className="mt-3 text-xs text-muted-foreground">
                    <summary className="cursor-pointer select-none text-foreground">
                      {recentComments.length === 1
                        ? 'Latest comment'
                        : `Latest ${recentComments.length} comments`}
                    </summary>
                    <ol className="mt-2 space-y-2">
                      {recentComments.map((c, i) => (
                        <li
                          key={c.id || i}
                          className="rounded-md border border-border bg-card px-3 py-2"
                        >
                          <div className="mb-1 text-[11px] text-muted-foreground">
                            {shortAuthor(c)} · {ago(c.created_at)}
                          </div>
                          <p className="line-clamp-6 whitespace-pre-wrap break-words text-foreground">
                            {c.text}
                          </p>
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
              </div>
            )}

            {showDescription && (
              <details className="group text-[13px] text-muted-foreground">
                <summary className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground">
                  Bead description
                </summary>
                <p className="mt-2 whitespace-pre-wrap leading-relaxed text-foreground">{description}</p>
              </details>
            )}
          </section>

          {receipt && (
            <div className="space-y-1.5">
              <ReceiptStripBlock receipt={receipt} provenance={provenance} />
              {receipt.redZone && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Why only you can decide: this is a Red Zone ask. The first answer wins and the owner acts on it as
                  soon as it is delivered.
                </p>
              )}
            </div>
          )}

          {item.blocked_work && item.blocked_work.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                Blocks{' '}
                {item.urgency === 'blocking_active'
                  ? '· an active lead is waiting'
                  : item.urgency === 'blocking_open'
                    ? '· unclaimed work'
                    : '· closed work'}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {item.blocked_work.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => onOpenDetail(b.id)}
                    className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-left text-xs text-foreground transition-colors hover:border-input hover:bg-accent"
                  >
                    <span className="shrink-0 font-mono text-[11px] text-foreground">{b.id}</span>
                    {b.title && <span className="truncate">{b.title}</span>}
                    <span className="shrink-0 text-muted-foreground">· {b.assignee || 'unclaimed'}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {!isWaiting && ask.rec && (
            <div className="flex items-start gap-2.5 rounded-md border border-[var(--color-live)]/25 bg-[var(--live-bg)] px-3 py-2.5 text-[13px] leading-relaxed">
              <Sparkles className="mt-0.5 size-4 shrink-0 text-[var(--color-live)]" />
              <div>
                <div className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Recommendation · asking owner {item.owner_label || item.owner || 'owner'}
                </div>
                <span className="font-medium text-foreground">{ask.rec}</span>
                {ask.rec_why && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {item.owner_label || item.owner || 'Owner'}: {ask.rec_why}
                  </p>
                )}
              </div>
            </div>
          )}

          {hasBeforeAfter && (
            <div
              data-testid="ask-before-after"
              className="grid min-w-0 gap-2 @[560px]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"
            >
              <div className="min-w-0 rounded-md border border-border bg-muted/40 px-3 py-2.5">
                <div className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">Before</div>
                <p className="mt-1 break-words text-[13px] leading-relaxed text-foreground">
                  {ask.ask_before || '—'}
                </p>
              </div>
              <div className="hidden items-center text-muted-foreground @[560px]:flex" aria-hidden>
                →
              </div>
              <div className="min-w-0 rounded-md border border-border bg-muted/40 px-3 py-2.5">
                <div className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">After</div>
                <p className="mt-1 break-words text-[13px] leading-relaxed text-foreground">
                  {ask.ask_after || '—'}
                </p>
              </div>
            </div>
          )}

          {screenshots && <ScreenshotCompareBlock compare={screenshots} />}

          {(mermaidCode || diffImpact) && (
            <div className="space-y-2">
              {mermaidCode && <MermaidEvidenceBlock code={mermaidCode} />}
              {diffImpact && <DiffImpactBlock impact={diffImpact} provenance={provenance} />}
            </div>
          )}

          {(evidenceItems.length > 0 || !isWaiting) && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">Evidence</div>
              <div className="flex min-w-0 flex-wrap gap-1.5">
                {evidenceItems
                  .filter(
                    (ev) =>
                      !(ev.kind === 'mermaid' && mermaidCode) &&
                      !(ev.kind === 'image' && screenshots && (ev.role === 'before' || ev.role === 'after')),
                  )
                  .map((ev, idx) =>
                    renderTypedEvidence(
                      ev,
                      idx,
                      optionalLinkTemplate,
                      ev.kind === 'pr' && onOpenReview ? (
                        <OpenReviewAction
                          subtle
                          review={reviewLinks ? reviewForPrUrl(reviewLinks, String(ev.href || '')) : null}
                          onOpenReview={onOpenReview}
                          testId="ask-pr-open-review"
                          className="gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                        />
                      ) : null,
                    ),
                  )}
                <button
                  type="button"
                  onClick={() => onOpenDetail(item.id)}
                  className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 py-1.5 font-mono text-[11px] text-foreground transition-colors hover:border-input hover:bg-accent"
                >
                  <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">Full Bead · {item.id}</span>
                </button>
              </div>
            </div>
          )}

          {detailMatches && detail?.decision_view && (
            <DecisionArtifactView
              view={detail.decision_view}
              provenance={provenance}
              // The card owns the Group C draft (seeded from the artifact defaults) so the
              // blocks are interactive while the founder can still answer; an answered gate
              // has nothing left to bind, so its blocks fall back to display-only. The
              // per-kind maps are keyed by artifact id, so each block reads exactly its own
              // draft entry and nothing is ever mistaken for another artifact's values.
              paramValues={!isWaiting ? paramDraft : undefined}
              onParamChange={!isWaiting ? setParamDraft : undefined}
              approvalValues={!isWaiting ? approvalDraft : undefined}
              onApprovalChange={!isWaiting ? setApprovalDraft : undefined}
            />
          )}

          {isWaiting && (
            <Card className="bg-card px-4 py-3.5">
              <div className="text-xs font-medium text-muted-foreground">You answered</div>
              <p className="mt-1 whitespace-pre-wrap text-sm font-medium text-foreground">
                {recordedAnswer || 'Answer text not found on the Bead.'}
              </p>
              {/* What became of the work this gate was holding (see lib/answerOutcome.ts). */}
              {shownOutcome && <AnswerOutcomeStrip outcome={shownOutcome} className="mt-2.5" />}
              <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                {(() => {
                  const owner = item.owner_label || item.owner || ''
                  return !owner || owner === 'No owner' || owner === 'unassigned' ? (
                    <span>No agent has picked it up yet</span>
                  ) : (
                    <span>
                      Waiting on <span className="text-foreground">{owner}</span>
                    </span>
                  )
                })()}
                {item.blocked_id && item.blocked_id !== item.id && (
                  <button
                    type="button"
                    className="cursor-pointer hover:text-foreground"
                    onClick={() => onOpenDetail(item.blocked_id!)}
                  >
                    Unblocks{' '}
                    <span className="font-mono text-foreground underline underline-offset-2">
                      {item.blocked_id}
                    </span>
                  </button>
                )}
              </div>
              {item.delivery && (
                <DeliveryLine
                  delivery={item.delivery}
                  onSendAgain={onSendAgain && (() => onSendAgain(item.id))}
                />
              )}
            </Card>
          )}

          {!isWaiting && (
            <>
              <Separator />
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault()
                  requestSend()
                }}
              >
                <div role="radiogroup" aria-labelledby={groupLabelId} className="space-y-2">
                  <div id={groupLabelId} className="flex items-center justify-between text-xs text-muted-foreground">
                    <span className="font-medium">Your decision</span>
                    <span className="hidden @2xl:inline">Keys 1–{Math.min(choices.length, 4)}</span>
                  </div>
                  {showOptionCards ? (
                    <div className="space-y-1.5">
                      <OptionCardsBlock
                        cards={optionCards}
                        selectedKey={choiceKey}
                        onSelect={(idx) => setChoiceKey(`opt:${idx}`)}
                        labelId={groupLabelId}
                      />
                      {otherChoices.length > 0 && (
                        <div className="grid gap-1.5 @[620px]:grid-cols-2" data-testid="ask-option-other">
                          {otherChoices.map((c) => renderChoice(c, choices.indexOf(c)))}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="grid gap-1.5 @[620px]:grid-cols-2">
                      {choices.map((c, idx) => renderChoice(c, idx))}
                    </div>
                  )}
                </div>

                <div>
                  <label htmlFor={noteId} className="sr-only">
                    {needsNote(choice) ? 'Your answer' : 'Note (optional)'}
                  </label>
                  <Textarea
                    id={noteId}
                    ref={noteRef}
                    rows={2}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={
                      choice?.kind === 'info'
                        ? 'What do you need to know? (required)'
                        : choice?.kind === 'other'
                          ? 'Your answer (required)'
                          : 'Add a note (optional)'
                    }
                    className="max-h-40 min-h-[56px] w-full resize-y text-[13px] leading-relaxed"
                  />
                </div>

                <div data-testid="ask-actions" className="flex flex-col gap-2 border-t border-border pt-3 max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:-mx-1 max-sm:rounded-lg max-sm:bg-card max-sm:px-1 max-sm:pb-1">
                  {isBoundOption && bindingsToSign && (
                    <BindingPreview
                      bindings={bindingsToSign}
                      listClassName="max-md:max-h-24 max-md:overflow-y-auto"
                    />
                  )}
                  <div className="flex flex-wrap items-center gap-2 max-sm:grid max-sm:grid-cols-2">
                    {ask.ask_source !== 'none' && (
                      <Button
                        type="submit"
                        size="lg"
                        disabled={!canSend}
                        data-testid="ask-approve"
                        className="max-sm:min-h-11"
                      >
                        <span>{approveLabel}</span>
                        <kbd className="hidden font-mono text-[11px] opacity-75 sm:inline">{SUBMIT_HINT}</kbd>
                      </Button>
                    )}
                    {onDiscussAgy && (
                      <Button
                        type="button"
                        variant="outline"
                        size="lg"
                        data-testid="ask-discuss"
                        onClick={() => runGuardedRef.current(() => onDiscussAgy(item))}
                        title={`Discuss with ${discussRepoLabel || 'workspace'} · agy`}
                        className="max-w-full min-w-0 max-sm:h-auto max-sm:min-h-11 max-sm:whitespace-normal max-sm:py-2 max-sm:leading-tight border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] text-[var(--color-accent-ink)] hover:bg-[var(--accent-bg)] hover:text-foreground"
                      >
                        <Sparkles className="size-3.5 shrink-0" />
                        <span className="min-w-0 break-words">Discuss with {discussRepoLabel || 'workspace'} · agy</span>
                      </Button>
                    )}
                    {onMarkNotNeeded && canMarkNotNeeded(item.id, notNeeded === 'busy') && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="lg"
                        disabled={notNeeded !== 'idle'}
                        data-testid="ask-not-needed"
                        onClick={() =>
                          runGuardedRef.current(() => {
                            // The label is queued behind a 5s undo toast: show it applied now
                            // and roll the button back if Undo, a newer triage action, or a
                            // failed commit cancels it.
                            setNotNeeded('done')
                            Promise.resolve(onMarkNotNeeded(item.id))
                              .then((ok) => {
                                if (ok === false) setNotNeeded('idle')
                              })
                              .catch(() => setNotNeeded('idle'))
                          })
                        }
                        title="Label this ask or push as not needed. Does not answer, nudge or change the gate."
                        className={cn('max-sm:min-h-11', notNeeded === 'done' && 'text-[var(--color-live)]')}
                      >
                        {notNeeded === 'done' ? <Check className="size-3.5" /> : <XCircle className="size-3.5" />}
                        <span>Not needed</span>
                      </Button>
                    )}
                    {item.needs_you && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="lg"
                        data-testid="ask-defer"
                        onClick={() => runGuardedRef.current(() => onOpenDefer(item))}
                        title="Defer (z)"
                        className="max-sm:min-h-11"
                      >
                        <Clock className="size-3.5" />
                        <span>Defer</span>
                      </Button>
                    )}
                  </div>
                  {nextUp && nextUp.preview && onSelectNext && (
                    <div
                      className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground"
                      data-testid="needs-next-up"
                    >
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 cursor-pointer items-center border-0 bg-transparent p-0 text-left text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        title="Skip to the next ask (j)"
                        aria-label={nextUp.preview}
                        data-testid="needs-next-up-preview"
                        onClick={() => runGuardedRef.current(() => onSelectNext(nextUp.id), 'switch_ask')}
                      >
                        <span className="min-w-0 truncate">{nextUp.preview}</span>
                      </button>
                      <kbd className="shrink-0 rounded-sm border border-border bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground">
                        j
                      </kbd>
                    </div>
                  )}
                  <p className="min-w-0 text-xs leading-snug text-muted-foreground">
                    {ask.ask_source === 'none'
                      ? 'No question was written, so only Discuss, Not needed or Defer are offered.'
                      : !choice
                        ? 'Choose a decision to continue.'
                        : needsNote(choice) && !note.trim()
                          ? 'Write your answer to continue.'
                          : isQuestion
                            ? `Asks ${item.owner_label || item.owner || 'the owner'} on ${item.id}. The gate stays open until you decide.`
                            : needsConfirm
                              ? selectedHold
                                ? 'This holds the work and approves nothing. You will review it before it is sent.'
                                : 'You will review this before it is sent.'
                              : selectedHold
                                ? `Holds the work and records it on ${item.id}. Nothing is approved.`
                                : `Sends to ${item.owner || 'the owner'} and records it on ${item.id}.`}
                  </p>
                </div>
              </form>
            </>
          )}
        </div>
      </div>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent data-testid="ask-confirm-dialog">
          <DialogHeader>
            <DialogTitle>
              {selectedHold
                ? 'Confirm hold'
                : ask.red_zone
                  ? 'Confirm Red Zone decision'
                  : 'Confirm approval decision'}
            </DialogTitle>
            <DialogDescription>
              {selectedHold ? `${holdCue(choice?.intent)} · ` : ''}
              {item.id}
              {beadTitle ? ` · ${beadTitle}` : ''}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3.5 text-[13px]">
            <div>
              <div className="text-xs font-medium text-muted-foreground">You are answering</div>
              <p className="mt-1 line-clamp-4 whitespace-pre-wrap text-foreground">
                {ask.ask_source === 'comment' && ask.ask_comment
                  ? ask.ask_comment.text
                  : ask.ask || headline}
              </p>
            </div>
            <div>
              <div className="text-xs font-medium text-muted-foreground">
                Your answer, exactly as it will be recorded
              </div>
              <pre className="mt-1 whitespace-pre-wrap rounded-md border border-border bg-muted px-3 py-2 font-sans text-sm text-foreground [overflow-wrap:anywhere]">
                {body}
              </pre>
              {/* The same value the body above was built from: what the passkey will sign. */}
              {isBoundOption && bindingsToSign && <BindingPreview bindings={bindingsToSign} className="mt-2" />}
            </div>
            {ask.red_zone && (
              <p className="flex items-start gap-2 text-xs text-muted-foreground">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-[var(--color-attn)]" />
                <span>{ask.red_zone}</span>
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              {selectedHold
                ? 'This records a hold. No work is approved, and the owner pauses or stops when it is delivered.'
                : 'The first answer wins. The owner acts on it as soon as it is delivered.'}
            </p>
          </div>

          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setConfirmOpen(false)}>
              Go back
            </Button>
            <Button
              type="button"
              data-testid="ask-confirm-send"
              onClick={() => void send(false)}
              disabled={submitting}
              className="border-[var(--attn-border)] bg-[var(--color-attn)] text-background hover:bg-[var(--color-attn)]/90"
            >
              {authMode === 'webauthn' && <Fingerprint className="size-3.5" />}
              <span>{authMode === 'webauthn' ? 'Confirm with passkey' : 'Confirm'}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={noteGuardOpen}
        onOpenChange={(open) => {
          if (!open) {
            pendingNoteActionRef.current = null
            setNoteGuardOpen(false)
          }
        }}
      >
        <DialogContent data-testid="ask-note-guard">
          <DialogHeader>
            <DialogTitle>
              {unsentBoth
                ? 'You have an unsent note and unsaved answer settings'
                : unsentNote
                  ? 'You have an unsent note'
                  : 'You have unsaved answer settings'}
            </DialogTitle>
            <DialogDescription>
              {item.id}
              {beadTitle ? ` · ${beadTitle}` : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2.5 text-[13px]">
            <p className="text-foreground">
              {unsentBoth
                ? 'Switching asks or taking another action will discard the note you typed but have not sent and reset the binding edits in your answer settings back to their defaults.'
                : unsentNote
                  ? 'Switching asks or taking another action will discard the note you typed but have not sent.'
                  : 'Switching asks or taking another action will reset the answer settings you changed back to their defaults.'}
            </p>
            {unsentNote && (
              <p className="rounded-md border border-border bg-muted px-3 py-2 break-words text-xs text-muted-foreground">
                {note.trim()}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                pendingNoteActionRef.current = null
                setNoteGuardOpen(false)
                noteRef.current?.focus()
              }}
            >
              Keep editing
            </Button>
            <Button
              type="button"
              onClick={() => {
                const pending = pendingNoteActionRef.current
                pendingNoteActionRef.current = null
                setNoteGuardOpen(false)
                pending?.()
              }}
            >
              {unsentNote ? 'Discard note and continue' : 'Discard changes and continue'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={staleGuardOpen} onOpenChange={setStaleGuardOpen}>
        <DialogContent data-testid="ask-stale-guard">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-4 text-[var(--color-attn)]" />
              <span>Ask updated in the background</span>
            </DialogTitle>
            <DialogDescription>
              {item.id}
              {beadTitle ? ` · ${beadTitle}` : ''}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2.5 text-[13px]">
            <p className="text-foreground">
              {staleReason || 'This ask changed after you opened it. Reload to review concurrent updates before answering.'}
            </p>
            {(capturedRev?.updatedAt || currentRevLabel) && (
              <div className="rounded-md border border-border bg-muted px-3 py-2 font-mono text-[11px] text-muted-foreground">
                <div>Opened revision: {capturedRev?.updatedAt || 'unknown'}</div>
                <div>Latest revision: {currentRevLabel || 'unknown'}</div>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setStaleGuardOpen(false)}>
              Go back
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={reloadingLatest}
              onClick={() => void handleReloadLatest()}
            >
              <RefreshCw className={cn('size-3.5', reloadingLatest && 'animate-spin')} />
              <span>{reloadingLatest ? 'Reloading…' : 'Reload latest'}</span>
            </Button>
            {item.needs_you && canSend && body && (
              <Button
                type="button"
                onClick={() => void send(true)}
                disabled={submitting}
                className="border-[var(--attn-border)] bg-[var(--color-attn)] text-background hover:bg-[var(--color-attn)]/90"
              >
                {authMode === 'webauthn' && <Fingerprint className="size-3.5" />}
                <span>Send anyway</span>
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </LightboxHost>
  )
}
