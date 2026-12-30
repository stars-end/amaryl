import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  AlertOctagon,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  GitPullRequest,
  Link2,
  MessageSquare,
  RefreshCw,
  Send,
  Sparkles,
  Tag,
  X,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  ResponsiveSheet,
  ResponsiveSheetBody,
  ResponsiveSheetTitle,
} from '@/components/ui/responsive-sheet'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { getDetail, getReviewTargets, submitBeadAction, submitReviewRequest } from '../api'
import {
  BEAD_PRIORITIES,
  formatBeadActionToast,
  sliceIssueComments,
} from '../hooks/beadActionModel'
import { detectStaleRevision, type LiveIssueRevision } from '../hooks/staleRevisionGuard'
import type { BeadActionParams, DependencyLink, DetailResponse, LeadRow, ReviewTarget } from '../types'
import { actorLabel, readableName, statusLabel } from './issues/labels'
import {
  buildContinuationDraft,
  computeStepNeighbors,
  CONTINUATION_MODES,
  extractEvidenceLinks,
  isBlockingDependency,
  resolveDominantSignal,
  resolveIssueRepoHint,
  type ContinuationMode,
} from './issueDetailModel'
import { formatPT, formatPTTooltip } from '../utils/time'
import { reviewForPrUrl, type ReviewLinkIndex } from '../lib/reviewLinks'
import { OpenReviewAction } from './OpenReviewAction'
import { StrategyDiscussion } from './issues/StrategyDiscussion'
import {
  isStrategyDiscussionRecord,
  isStrategyRecord,
  sanitizeStrategyCommentText,
  sanitizeStrategyMetadataValue,
} from './issues/strategyHomesModel'

export interface DraftComposerRequest {
  role: 'agy' | 'lead'
  repo: string
  leadName?: string
  text: string
  label?: string
}

interface IssueDetailModalProps {
  issueId: string | null
  issueListIds?: string[]
  isOpenAsk?: boolean
  leads?: LeadRow[]
  liveRevision?: LiveIssueRevision | null
  onClose: () => void
  onOpenAsk?: (issueId: string) => void
  onOpenIssue?: (issueId: string) => void
  onDraftInComposer?: (req: DraftComposerRequest) => void
  onActionComplete?: () => void
  onCopyId: (issueId: string) => void
  onCopyReviewPrompt?: (issueId: string, title?: string) => void
  /** The published reviews, by PR: a PR link offers Open review when its PR has one. */
  reviewLinks?: ReviewLinkIndex
  /** Leaves for the guided review viewer (`#/review?artifact=<id>`). */
  onOpenReview?: (artifactId: string) => void
}

function when(value?: string | null): string {
  return formatPT(value)
}

export function IssueDetailModal({
  issueId,
  issueListIds = [],
  isOpenAsk,
  leads = [],
  liveRevision = null,
  onClose,
  onOpenAsk,
  onOpenIssue,
  onDraftInComposer,
  onActionComplete,
  onCopyId,
  onCopyReviewPrompt,
  reviewLinks,
  onOpenReview,
}: IssueDetailModalProps) {
  const [localIssueId, setLocalIssueId] = useState<string | null>(null)
  const [backStack, setBackStack] = useState<string[]>([])
  const activeIssueId = onOpenIssue ? issueId : localIssueId ?? issueId

  const [detail, setDetail] = useState<DetailResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [copiedPrompt, setCopiedPrompt] = useState(false)
  const [copiedDraftMode, setCopiedDraftMode] = useState<ContinuationMode | null>(null)
  const [draftRole, setDraftRole] = useState<'agy' | 'lead'>('agy')
  const [showAllComments, setShowAllComments] = useState(false)

  const [reviewTargets, setReviewTargets] = useState<ReviewTarget[]>([])
  const [reviewTarget, setReviewTarget] = useState('')
  const [reviewPrompt, setReviewPrompt] = useState('')
  const [reviewForce, setReviewForce] = useState(false)
  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviewFeedback, setReviewFeedback] = useState<{ ok: boolean; text: string } | null>(null)

  const [actionBusy, setActionBusy] = useState(false)
  const [actionNote, setActionNote] = useState('')
  const [commentDraft, setCommentDraft] = useState('')
  const [dispatchLead, setDispatchLead] = useState('')
  const [actionFeedback, setActionFeedback] = useState<{ ok: boolean; text: string } | null>(null)
  const [capturedRev, setCapturedRev] = useState<{
    issueId: string
    updatedAt: string
    status: string
    assignee: string
  } | null>(null)
  const [staleConflict, setStaleConflict] = useState<{
    pendingParams: BeadActionParams | null
    reason: string
    expectedUpdatedAt: string
    currentUpdatedAt: string
  } | null>(null)
  const [reloadingLatest, setReloadingLatest] = useState(false)
  const leadsRef = useRef(leads)
  leadsRef.current = leads
  const activeIssueIdRef = useRef(activeIssueId)
  activeIssueIdRef.current = activeIssueId

  const titleId = useId()

  useEffect(() => {
    setLocalIssueId(issueId)
    if (!issueId) setBackStack([])
  }, [issueId])

  useEffect(() => {
    if (!activeIssueId) {
      setDetail(null)
      setError(null)
      setReviewFeedback(null)
      setReviewForce(false)
      setActionFeedback(null)
      setActionNote('')
      setCommentDraft('')
      setShowAllComments(false)
      setCapturedRev(null)
      setStaleConflict(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    setReviewFeedback(null)
    setReviewPrompt('')
    setReviewForce(false)
    setActionFeedback(null)
    setActionNote('')
    setCommentDraft('')
    setShowAllComments(false)
    setCapturedRev(null)
    setStaleConflict(null)
    getDetail(activeIssueId)
      .then((data) => {
        if (cancelled) return
        setDetail(data)
        setCapturedRev({
          issueId: activeIssueId,
          updatedAt: typeof data.issue?.updated_at === 'string' ? data.issue.updated_at.trim() : '',
          status: typeof data.issue?.status === 'string' ? data.issue.status.trim().toLowerCase() : '',
          assignee: typeof data.issue?.assignee === 'string' ? data.issue.assignee.trim() : '',
        })
        const meta =
          data.issue?.metadata && typeof data.issue.metadata === 'object'
            ? (data.issue.metadata as Record<string, unknown>)
            : {}
        const curLead = typeof meta.lead === 'string' ? meta.lead.trim() : ''
        const currentLeads = leadsRef.current
        const defaultLead =
          curLead ||
          currentLeads.find((l) => l.default)?.lead ||
          currentLeads[0]?.lead ||
          currentLeads[0]?.slug ||
          ''
        setDispatchLead((prev) => curLead || prev || defaultLead)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    getReviewTargets()
      .then((res) => {
        if (cancelled) return
        const list = res.targets || []
        setReviewTargets(list)
        if (list.length > 0) {
          const preferred = list.find((target) => target.state === 'idle') || list[0]
          setReviewTarget((prev) =>
            prev && list.some((target) => target.target_name === prev) ? prev : preferred.target_name,
          )
        }
      })
      .catch(() => {
        if (!cancelled) setReviewTargets([])
      })
    return () => {
      cancelled = true
    }
  }, [activeIssueId])

  const step = useMemo(
    () => computeStepNeighbors(issueListIds, activeIssueId),
    [issueListIds, activeIssueId],
  )

  const stepToIssue = useCallback(
    (nextId: string | null) => {
      if (!nextId || nextId === activeIssueId) return
      setBackStack([])
      if (onOpenIssue) onOpenIssue(nextId)
      else setLocalIssueId(nextId)
    },
    [activeIssueId, onOpenIssue],
  )

  useEffect(() => {
    if (!activeIssueId || (!step.prevId && !step.nextId)) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      if (event.key === 'ArrowUp' && step.prevId) {
        event.preventDefault()
        stepToIssue(step.prevId)
      } else if (event.key === 'ArrowDown' && step.nextId) {
        event.preventDefault()
        stepToIssue(step.nextId)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeIssueId, step.prevId, step.nextId, stepToIssue])

  function handleClose() {
    setBackStack([])
    onClose()
  }

  function navigateToIssue(nextId: string) {
    const clean = nextId.trim()
    if (!clean || clean === activeIssueId) return
    if (activeIssueId) {
      setBackStack((prev) => [...prev, activeIssueId])
    }
    if (onOpenIssue) onOpenIssue(clean)
    else setLocalIssueId(clean)
  }

  function navigateBack() {
    if (backStack.length === 0) return
    const prevId = backStack[backStack.length - 1]
    setBackStack((prev) => prev.slice(0, -1))
    if (onOpenIssue) onOpenIssue(prevId)
    else setLocalIssueId(prevId)
  }

  async function handleRequestReview() {
    if (strategyReadOnly || !activeIssueId || !reviewTarget || reviewBusy) return
    setReviewBusy(true)
    setReviewFeedback(null)
    try {
      const promptText =
        reviewPrompt.trim() ||
        `Review ${activeIssueId}${issueTitle ? ` (${issueTitle})` : ''} and post a compact peer review verdict.`
      const { status, data } = await submitReviewRequest(activeIssueId, reviewTarget, promptText, reviewForce)
      const ok = status < 400 && Boolean(data.ok)
      const text = String(
        data.message || data.detail || (ok ? 'Review requested.' : `Failed (${status})`),
      )
      setReviewFeedback({ ok, text })
      if (ok) {
        setReviewPrompt('')
        setReviewForce(false)
        const requestedId = activeIssueId
        getDetail(requestedId)
          .then((next) => {
            if (activeIssueIdRef.current !== requestedId) return
            setDetail(next)
          })
          .catch(() => {})
      }
    } catch (err) {
      setReviewFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) })
    } finally {
      setReviewBusy(false)
    }
  }

  const staleCheck = useMemo(() => {
    if (!activeIssueId || !capturedRev || capturedRev.issueId !== activeIssueId || !liveRevision) {
      return { stale: false, reason: '', capturedUpdatedAt: '', liveUpdatedAt: '' }
    }
    return detectStaleRevision({
      capturedUpdatedAt: capturedRev.updatedAt,
      liveUpdatedAt: liveRevision.updatedAt,
      capturedStatus: capturedRev.status,
      liveStatus: liveRevision.status,
      capturedAssignee: capturedRev.assignee,
      liveAssignee: liveRevision.assignee,
    })
  }, [activeIssueId, capturedRev, liveRevision])

  async function refreshDiscussionDetail() {
    if (!activeIssueId) return
    const requestedId = activeIssueId
    const next = await getDetail(requestedId)
    if (activeIssueIdRef.current !== requestedId) return
    setDetail(next)
    setCapturedRev({
      issueId: requestedId,
      updatedAt: typeof next.issue?.updated_at === 'string' ? next.issue.updated_at.trim() : '',
      status: typeof next.issue?.status === 'string' ? next.issue.status.trim().toLowerCase() : '',
      assignee: typeof next.issue?.assignee === 'string' ? next.issue.assignee.trim() : '',
    })
  }

  async function reloadLatestDetail() {
    if (!activeIssueId || reloadingLatest) return
    const requestedId = activeIssueId
    setReloadingLatest(true)
    try {
      const next = await getDetail(requestedId)
      if (activeIssueIdRef.current !== requestedId) return
      setDetail(next)
      setCapturedRev({
        issueId: requestedId,
        updatedAt: typeof next.issue?.updated_at === 'string' ? next.issue.updated_at.trim() : '',
        status: typeof next.issue?.status === 'string' ? next.issue.status.trim().toLowerCase() : '',
        assignee: typeof next.issue?.assignee === 'string' ? next.issue.assignee.trim() : '',
      })
      setStaleConflict(null)
      setActionFeedback(null)
      onActionComplete?.()
    } catch (err) {
      if (activeIssueIdRef.current !== requestedId) return
      setActionFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) })
    } finally {
      setReloadingLatest(false)
    }
  }

  async function handleBeadAction(params: BeadActionParams, opts?: { force?: boolean }) {
    if (!activeIssueId || actionBusy) return
    const force = Boolean(opts?.force || params.force)
    const expectedRev =
      capturedRev && capturedRev.issueId === activeIssueId ? capturedRev.updatedAt : ''

    if (staleCheck.stale && !force) {
      setStaleConflict({
        pendingParams: params,
        reason: staleCheck.reason,
        expectedUpdatedAt: staleCheck.capturedUpdatedAt,
        currentUpdatedAt: staleCheck.liveUpdatedAt,
      })
      return
    }

    setActionBusy(true)
    setActionFeedback(null)
    try {
      const { status, data } = await submitBeadAction(activeIssueId, {
        ...params,
        ...(expectedRev ? { expected_updated_at: expectedRev } : {}),
        ...(force ? { force: true } : {}),
      })
      if (status === 409 && (data.stale_revision || data.conflict)) {
        setStaleConflict({
          pendingParams: params,
          reason: String(data.message || 'Bead changed on the server since you opened it.'),
          expectedUpdatedAt: String(data.expected_updated_at || expectedRev),
          currentUpdatedAt: String(data.current_updated_at || liveRevision?.updatedAt || ''),
        })
        return
      }
      const ok = status < 400 && data.ok !== false
      const msg = String(
        data.message ||
          data.detail ||
          (ok
            ? formatBeadActionToast(params.action, activeIssueId, {
                priority: params.priority,
                lead: params.lead,
              })
            : `Action failed (${status})`),
      )
      setActionFeedback({ ok, text: msg })
      if (ok) {
        setStaleConflict(null)
        if (params.action === 'comment') setCommentDraft('')
        else if (params.action !== 'set_priority') setActionNote('')
        const requestedId = activeIssueId
        getDetail(requestedId)
          .then((next) => {
            if (activeIssueIdRef.current !== requestedId) return
            setDetail(next)
            setCapturedRev({
              issueId: requestedId,
              updatedAt: typeof next.issue?.updated_at === 'string' ? next.issue.updated_at.trim() : '',
              status: typeof next.issue?.status === 'string' ? next.issue.status.trim().toLowerCase() : '',
              assignee: typeof next.issue?.assignee === 'string' ? next.issue.assignee.trim() : '',
            })
          })
          .catch(() => {})
        onActionComplete?.()
      }
    } catch (err) {
      setActionFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) })
    } finally {
      setActionBusy(false)
    }
  }

  const issue = (detail?.issue || {}) as Record<string, unknown>
  const comments = [...(detail?.comments || [])].reverse()
  const { visible: visibleComments, hiddenCount } = sliceIssueComments(comments, showAllComments, 25)
  const labels = Array.isArray(issue.labels) ? (issue.labels as string[]) : []
  const strategyReadOnly = isStrategyRecord(labels, detail?.comments)
  const strategyDiscussion = isStrategyDiscussionRecord(labels, detail?.comments)
  // Strategy records never render raw peer reviews, related-link blockers, signals, evidence or drafts.
  const peerReviews = strategyReadOnly ? [] : detail?.peer_reviews || []
  const blockedBy = ((detail?.blocked_by || []) as DependencyLink[]).filter(isBlockingDependency)
  const blocks = ((detail?.blocks || []) as DependencyLink[]).filter(isBlockingDependency)
  const metadata =
    issue.metadata && typeof issue.metadata === 'object'
      ? (issue.metadata as Record<string, unknown>)
      : {}
  const metaEntries = Object.entries(metadata).sort(([a], [b]) => a.localeCompare(b))
  const rawIssueTitle = typeof issue.title === 'string' ? issue.title : ''
  const issueTitle = strategyReadOnly ? sanitizeStrategyCommentText(rawIssueTitle) : rawIssueTitle
  const rawStatus = typeof issue.status === 'string' ? issue.status.toLowerCase() : 'open'
  const issueStatus = typeof issue.status === 'string' ? statusLabel(issue.status) : ''
  const rawPriority = typeof issue.priority === 'number' ? issue.priority : null
  const issuePriority = rawPriority === null ? '' : `P${rawPriority}`
  const rawAssignee = typeof issue.assignee === 'string' ? issue.assignee.trim() : ''
  const rawOwner = rawAssignee ? actorLabel(rawAssignee) : ''
  const issueOwner = strategyReadOnly ? sanitizeStrategyCommentText(rawOwner) : rawOwner
  const issueUpdated = typeof issue.updated_at === 'string' ? when(issue.updated_at) : ''
  const canUnclaim = Boolean(rawAssignee) || rawStatus === 'in_progress'
  const isClosed = rawStatus === 'closed'
  const leadOptions = leads
    .map((l) => ({ value: (l.lead || l.slug || '').trim(), label: l.lead || l.slug }))
    .filter((opt) => Boolean(opt.value))
  const dominantSignal = useMemo(
    () => (detail && !strategyReadOnly ? resolveDominantSignal(detail) : null),
    [detail, strategyReadOnly],
  )
  const evidenceLinks = useMemo(
    () => (detail && !strategyReadOnly ? extractEvidenceLinks(detail) : []),
    [detail, strategyReadOnly],
  )
  const knownRepos = useMemo(
    () =>
      leads
        .flatMap((l) => [l.repo || '', l.slug || ''])
        .map((s) => s.trim())
        .filter(Boolean),
    [leads],
  )
  const repoHint = useMemo(() => (detail ? resolveIssueRepoHint(detail, knownRepos) : ''), [detail, knownRepos])

  function handleDraftMode(mode: ContinuationMode) {
    if (!detail || strategyReadOnly) return
    const text = buildContinuationDraft(detail, mode, 2800, knownRepos)
    const modeLabel = CONTINUATION_MODES.find((m) => m.id === mode)?.label || mode
    if (onDraftInComposer) {
      handleClose()
      onDraftInComposer({
        role: draftRole,
        repo: repoHint,
        leadName: dispatchLead || undefined,
        text,
        label: `${modeLabel} draft for ${activeIssueId}`,
      })
      return
    }
    navigator.clipboard?.writeText(text).catch(() => {})
    setCopiedDraftMode(mode)
    setTimeout(() => setCopiedDraftMode((cur) => (cur === mode ? null : cur)), 1600)
  }

  return (
    <ResponsiveSheet
      open={Boolean(activeIssueId)}
      onOpenChange={(open) => {
        if (!open) handleClose()
      }}
      side="right"
      className="w-full p-0 sm:max-w-[540px] [&>button[data-slot=sheet-close]]:hidden"
    >
      {activeIssueId && (
        <dialog
          open
          aria-labelledby={titleId}
          className="static m-0 flex h-full min-h-0 w-full flex-1 flex-col border-0 bg-transparent p-0 text-inherit"
        >
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                {backStack.length > 0 && (
                  <Button type="button" variant="outline" size="sm" onClick={navigateBack} className="h-5 px-1.5 text-[11px]">
                    <ArrowLeft className="size-3" />
                    <span>Back</span>
                  </Button>
                )}
                <span className="font-mono text-foreground">{activeIssueId}</span>
                {issueStatus && <span>· {issueStatus}</span>}
                {issuePriority && <span className="font-mono">· {issuePriority}</span>}
                {issueOwner && <span>· {issueOwner}</span>}
              </div>
              <ResponsiveSheetTitle
                id={titleId}
                data-sheet-title
                tabIndex={-1}
                className="mt-1 line-clamp-2 text-[15px] font-semibold leading-snug text-foreground focus:outline-none"
              >
                {issueTitle || 'Issue detail'}
              </ResponsiveSheetTitle>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {step.total > 1 && step.index >= 0 && (
                <div
                  className="mr-0.5 inline-flex items-center gap-0.5 rounded-md border border-border bg-muted/40 px-1 py-0.5"
                  aria-label="Step through issue list"
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6"
                    disabled={!step.prevId}
                    onClick={() => stepToIssue(step.prevId)}
                    aria-label="Previous issue (Alt+Up)"
                    title="Previous issue (Alt+↑)"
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
                    className="size-6"
                    disabled={!step.nextId}
                    onClick={() => stepToIssue(step.nextId)}
                    aria-label="Next issue (Alt+Down)"
                    title="Next issue (Alt+↓)"
                  >
                    <ChevronDown className="size-3.5" />
                  </Button>
                </div>
              )}
              {isOpenAsk && onOpenAsk && (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    handleClose()
                    onOpenAsk(activeIssueId)
                  }}
                >
                  <span>Decide</span>
                  <ArrowRight className="size-3.5" />
                </Button>
              )}
              {!strategyReadOnly && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  aria-label="Copy review prompt"
                  title="Copy review prompt"
                  onClick={() => {
                    if (onCopyReviewPrompt) {
                      onCopyReviewPrompt(activeIssueId, issueTitle)
                    } else {
                      const text = `Review ${activeIssueId}${issueTitle ? ` (${issueTitle})` : ''}: run bd show ${activeIssueId} && bd comments ${activeIssueId}, inspect the worktree/diff, and post a compact peer review verdict.`
                      navigator.clipboard?.writeText(text).catch(() => {})
                    }
                    setCopiedPrompt(true)
                    setTimeout(() => setCopiedPrompt(false), 1800)
                  }}
                >
                  {copiedPrompt ? (
                    <Check className="size-3.5 text-[var(--color-live)]" />
                  ) : (
                    <Sparkles className="size-3.5 text-muted-foreground" />
                  )}
                  <span className="hidden sm:inline">{copiedPrompt ? 'Copied' : 'Review prompt'}</span>
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-label="Copy issue id"
                title="Copy issue id"
                onClick={() => {
                  onCopyId(activeIssueId)
                  setCopied(true)
                  setTimeout(() => setCopied(false), 1600)
                }}
              >
                {copied ? (
                  <Check className="size-3.5 text-[var(--color-live)]" />
                ) : (
                  <Copy className="size-3.5 text-muted-foreground" />
                )}
                <span className="hidden sm:inline">{copied ? 'Copied' : 'ID'}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={handleClose}
                aria-label="Close issue detail"
              >
                <X className="size-4" />
              </Button>
            </div>
          </div>

          <ResponsiveSheetBody className="px-4 py-4">
            {loading ? (
              <div className="py-10 text-center text-xs text-muted-foreground">Loading issue…</div>
            ) : error ? (
              <div className="rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3.5 py-3 text-xs text-destructive">
                {error}
              </div>
            ) : detail ? (
              <div className="space-y-4">
                {(staleCheck.stale || staleConflict) && (
                  <div
                    role="alert"
                    data-testid={staleConflict ? 'issue-stale-guard' : 'issue-stale-banner'}
                    className="space-y-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2.5 text-xs text-foreground"
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--color-attn)]" />
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold">
                          {staleConflict
                            ? 'Write paused — Bead changed since you opened it'
                            : 'Updated in the background since you opened this Bead'}
                        </div>
                        <div className="mt-0.5 text-[11px] text-muted-foreground">
                          {staleConflict?.reason || staleCheck.reason}
                        </div>
                        {(staleConflict?.expectedUpdatedAt || staleCheck.capturedUpdatedAt) && (
                          <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                            Opened: {staleConflict?.expectedUpdatedAt || staleCheck.capturedUpdatedAt} · Latest:{' '}
                            {staleConflict?.currentUpdatedAt || staleCheck.liveUpdatedAt || 'unknown'}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 pl-6">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={reloadingLatest || actionBusy}
                        onClick={() => void reloadLatestDetail()}
                      >
                        <RefreshCw className={cn('size-3', reloadingLatest && 'animate-spin')} />
                        <span>{reloadingLatest ? 'Reloading…' : 'Reload latest'}</span>
                      </Button>
                      {staleConflict?.pendingParams && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            disabled={actionBusy || reloadingLatest}
                            onClick={() => void handleBeadAction(staleConflict.pendingParams!, { force: true })}
                            className="border-[var(--attn-border)] bg-[var(--color-attn)] text-background hover:bg-[var(--color-attn)]/90"
                          >
                            Overwrite anyway
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={actionBusy}
                            onClick={() => setStaleConflict(null)}
                          >
                            Cancel
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {issueStatus && (
                    <span>
                      Status <span className="font-medium text-foreground">{issueStatus}</span>
                    </span>
                  )}
                  {issuePriority && <span>·</span>}
                  {issuePriority && (
                    <span>
                      Priority <span className="font-mono font-medium text-foreground">{issuePriority}</span>
                    </span>
                  )}
                  {issueUpdated && <span>·</span>}
                  {issueUpdated && (
                    <span
                      title={
                        typeof issue.updated_at === 'string'
                          ? formatPTTooltip(issue.updated_at) || undefined
                          : undefined
                      }
                    >
                      Updated {issueUpdated}
                    </span>
                  )}
                  {labels.map((label) => (
                    <Badge key={label} variant="outline" className="gap-1">
                      <Tag className="size-2.5" />
                      {strategyReadOnly ? sanitizeStrategyCommentText(label) : label}
                    </Badge>
                  ))}
                </div>

                {/* Dominant signal */}
                {dominantSignal && (
                  <div
                    className={cn(
                      'rounded-md border px-3 py-2 text-xs',
                      dominantSignal.tone === 'risk'
                        ? 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-foreground'
                        : dominantSignal.tone === 'warn'
                          ? 'border-[var(--warn-border,var(--border))] bg-muted/60 text-foreground'
                          : dominantSignal.tone === 'live'
                            ? 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-foreground'
                            : 'border-border bg-muted/40 text-muted-foreground',
                    )}
                    data-testid="issue-dominant-signal"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={
                          dominantSignal.tone === 'risk'
                            ? 'risk'
                            : dominantSignal.tone === 'live'
                              ? 'live'
                              : 'secondary'
                        }
                        className="px-1.5 py-0 text-[10px]"
                      >
                        {dominantSignal.badge}
                      </Badge>
                      <span className="min-w-0 flex-1 font-medium leading-snug text-foreground">
                        {dominantSignal.headline}
                      </span>
                    </div>
                    {dominantSignal.detail && (
                      <div className="mt-1 text-[11px] text-muted-foreground">{dominantSignal.detail}</div>
                    )}
                  </div>
                )}

                {/* Extracted PR / CI / evidence links */}
                {evidenceLinks.length > 0 && (
                  <div className="space-y-1" data-testid="issue-evidence-links">
                    <div className="text-[11px] font-medium text-muted-foreground">
                      Evidence &amp; PRs ({evidenceLinks.length})
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {evidenceLinks.map((link) => (
                        <span key={link.url} className="inline-flex max-w-full items-center gap-1">
                          <a
                            href={link.url}
                            target="_blank"
                            rel="noreferrer"
                            title={link.url}
                            className="inline-flex max-w-full items-center gap-1.5 rounded-sm border border-border bg-card px-2 py-1 text-[11px] font-medium text-foreground no-underline transition-colors hover:border-[var(--color-accent-border)] hover:bg-[var(--accent-bg)]"
                          >
                            {link.kind === 'pr' ? (
                              <GitPullRequest className="size-3 shrink-0 text-[var(--color-accent-ink)]" />
                            ) : (
                              <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
                            )}
                            <span className="max-w-52 truncate font-mono">{link.label}</span>
                          </a>
                          {link.kind === 'pr' && onOpenReview && (
                            <OpenReviewAction
                              subtle
                              review={reviewLinks ? reviewForPrUrl(reviewLinks, link.url) : null}
                              onOpenReview={onOpenReview}
                              testId="issue-pr-open-review"
                              // A subtle action at desktop, a taller target on a phone.
                              className="h-7 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground max-sm:h-9"
                            />
                          )}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {/* 4-mode Draft in composer (never auto-sends) */}
                {!strategyReadOnly && (
                <Card
                  data-testid="issue-draft-card"
                  className="space-y-2 bg-muted/30 p-2.5"
                  aria-label="Draft continuation in composer"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-foreground">
                      Draft in composer <span className="font-normal text-muted-foreground">· edit before sending</span>
                    </span>
                    <div className="inline-flex items-center rounded-md border border-border bg-background p-0.5 text-[10px]">
                      <button
                        type="button"
                        onClick={() => setDraftRole('agy')}
                        className={cn(
                          'cursor-pointer rounded-sm px-2 py-0.5 font-medium transition-colors',
                          draftRole === 'agy'
                            ? 'bg-muted text-foreground'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        Agy
                      </button>
                      <button
                        type="button"
                        onClick={() => setDraftRole('lead')}
                        className={cn(
                          'cursor-pointer rounded-sm px-2 py-0.5 font-medium transition-colors',
                          draftRole === 'lead'
                            ? 'bg-muted text-foreground'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        Lead
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {CONTINUATION_MODES.map((m) => (
                      <Button
                        key={m.id}
                        type="button"
                        variant="secondary"
                        size="sm"
                        title={m.hint}
                        onClick={() => handleDraftMode(m.id)}
                        className="h-7 px-2.5 text-[11px]"
                      >
                        <span>{copiedDraftMode === m.id ? 'Copied' : m.label}</span>
                      </Button>
                    ))}
                  </div>
                </Card>
                )}

                {/* Dependencies */}
                {(blockedBy.length > 0 || blocks.length > 0) && (
                  <div className="space-y-2.5">
                    {blockedBy.length > 0 && (
                      <div className="space-y-1">
                        <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                          <Link2 className="size-3" />
                          <span>Blocked by ({blockedBy.length})</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {blockedBy.map((dep) => (
                            <button
                              key={`by-${dep.id}`}
                              type="button"
                              onClick={() => navigateToIssue(dep.id)}
                              title={strategyReadOnly ? sanitizeStrategyCommentText(dep.title || dep.id) : dep.title || dep.id}
                              className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-sm border border-border bg-card px-2 py-1 text-[11px] text-foreground transition-colors hover:border-[var(--color-accent-border)] hover:bg-[var(--accent-bg)]"
                            >
                              <span className="font-mono text-muted-foreground">{dep.id}</span>
                              {dep.title && (
                                <span className="max-w-52 truncate">
                                  {strategyReadOnly ? sanitizeStrategyCommentText(dep.title) : dep.title}
                                </span>
                              )}
                              {dep.status && (
                                <span className="text-muted-foreground">· {statusLabel(dep.status)}</span>
                              )}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {blocks.length > 0 && (
                      <div className="space-y-1">
                        <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                          <Link2 className="size-3" />
                          <span>Blocks ({blocks.length})</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {blocks.map((dep) => (
                            <button
                              key={`blk-${dep.id}`}
                              type="button"
                              onClick={() => navigateToIssue(dep.id)}
                              title={strategyReadOnly ? sanitizeStrategyCommentText(dep.title || dep.id) : dep.title || dep.id}
                              className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-sm border border-border bg-card px-2 py-1 text-[11px] text-foreground transition-colors hover:border-[var(--color-accent-border)] hover:bg-[var(--accent-bg)]"
                            >
                              <span className="font-mono text-muted-foreground">{dep.id}</span>
                              {dep.title && (
                                <span className="max-w-52 truncate">
                                  {strategyReadOnly ? sanitizeStrategyCommentText(dep.title) : dep.title}
                                </span>
                              )}
                              {dep.status && (
                                <span className="text-muted-foreground">· {statusLabel(dep.status)}</span>
                              )}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Description */}
                {typeof issue.description === 'string' && issue.description.trim() && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-muted-foreground">Description</div>
                    <Card
                      data-testid="issue-description"
                      className="whitespace-pre-wrap bg-muted/40 p-3 text-[13px] leading-relaxed text-foreground"
                    >
                      {strategyReadOnly ? sanitizeStrategyCommentText(issue.description.trim()) : issue.description.trim()}
                    </Card>
                  </div>
                )}

                {/* Bead controls */}
                {!strategyReadOnly && (
                <Card className="space-y-3 bg-muted/40 p-3" aria-label="Bead controls">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">Actions</span>
                    <div className="flex items-center gap-1" role="group" aria-label="Set priority">
                      {BEAD_PRIORITIES.map((p) => {
                        const isActive = rawPriority === p
                        return (
                          <Button
                            key={p}
                            type="button"
                            size="sm"
                            variant={isActive ? 'default' : 'secondary'}
                            disabled={actionBusy}
                            data-active={isActive ? 'true' : undefined}
                            onClick={() => void handleBeadAction({ action: 'set_priority', priority: p })}
                            className="h-6 px-2 font-mono text-[11px]"
                          >
                            P{p}
                          </Button>
                        )
                      })}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {isClosed ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={actionBusy}
                        onClick={() => void handleBeadAction({ action: 'reopen', reason: actionNote })}
                      >
                        Reopen
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={actionBusy}
                        onClick={() => void handleBeadAction({ action: 'close', reason: actionNote })}
                      >
                        Close
                      </Button>
                    )}
                    {canUnclaim && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={actionBusy}
                        onClick={() => void handleBeadAction({ action: 'unclaim', reason: actionNote })}
                      >
                        Unclaim
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={actionBusy}
                      onClick={() => void handleBeadAction({ action: 'park', reason: actionNote })}
                    >
                      Park
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={actionBusy}
                      onClick={() => void handleBeadAction({ action: 'defer', reason: actionNote })}
                    >
                      Defer
                    </Button>
                    <Input
                      type="text"
                      aria-label="Action reason or handoff note"
                      value={actionNote}
                      disabled={actionBusy}
                      onChange={(event) => setActionNote(event.target.value)}
                      placeholder="Optional reason or note…"
                      className="h-7 min-w-36 flex-1 text-xs max-sm:h-11"
                    />
                  </div>

                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    {leadOptions.length > 0 ? (
                      <Select
                        value={dispatchLead || undefined}
                        disabled={actionBusy}
                        onValueChange={setDispatchLead}
                      >
                        <SelectTrigger aria-label="Dispatch to lead" className="min-w-0 flex-1 text-xs">
                          <SelectValue placeholder="Select lead" />
                        </SelectTrigger>
                        <SelectContent>
                          {leadOptions.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Input
                        type="text"
                        aria-label="Dispatch to lead"
                        value={dispatchLead}
                        disabled={actionBusy}
                        onChange={(event) => setDispatchLead(event.target.value)}
                        placeholder="Target lead / assignee…"
                        className="h-7 min-w-0 flex-1 text-xs max-sm:h-11"
                      />
                    )}
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={actionBusy || !dispatchLead.trim()}
                      onClick={() =>
                        void handleBeadAction({
                          action: 'dispatch_to_lead',
                          lead: dispatchLead,
                          body: actionNote,
                        })
                      }
                    >
                      <Send className="size-3.5" />
                      <span>Dispatch to lead</span>
                    </Button>
                  </div>

                  <Separator />

                  <div className="space-y-1.5">
                    <Textarea
                      rows={2}
                      aria-label="Add comment"
                      value={commentDraft}
                      disabled={actionBusy}
                      onChange={(event) => setCommentDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && commentDraft.trim()) {
                          event.preventDefault()
                          void handleBeadAction({ action: 'comment', body: commentDraft })
                        }
                      }}
                      placeholder="Add a comment to this Bead…"
                      className="min-h-[56px] w-full resize-y text-xs"
                    />
                    <div className="flex items-center justify-end gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={actionBusy || !commentDraft.trim()}
                        onClick={() => void handleBeadAction({ action: 'comment', body: commentDraft })}
                      >
                        <MessageSquare className="size-3.5" />
                        <span>{actionBusy ? 'Saving…' : 'Comment'}</span>
                      </Button>
                    </div>
                  </div>

                  {actionFeedback && (
                    <div
                      role="status"
                      className={cn(
                        'rounded-md border px-3 py-1.5 text-xs',
                        actionFeedback.ok
                          ? 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-[var(--color-live)]'
                          : 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-destructive',
                      )}
                    >
                      {actionFeedback.text}
                    </div>
                  )}
                </Card>
                )}

                {/* Peer review request */}
                {!strategyReadOnly && reviewTargets.length > 0 && (
                  <Card className="space-y-2.5 bg-muted/40 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">Request a peer review</span>
                      <span className="text-[11px] text-muted-foreground">Bead review request</span>
                    </div>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <Select value={reviewTarget || undefined} onValueChange={setReviewTarget}>
                        <SelectTrigger aria-label="Review target session" className="w-full text-xs sm:w-44">
                          <SelectValue placeholder="Target" />
                        </SelectTrigger>
                        <SelectContent>
                          {reviewTargets.map((target) => (
                            <SelectItem key={target.target_name} value={target.target_name}>
                              {target.target_name} · {target.app} ({target.state})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Input
                        type="text"
                        aria-label="Review prompt"
                        value={reviewPrompt}
                        onChange={(event) => setReviewPrompt(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault()
                            void handleRequestReview()
                          }
                        }}
                        placeholder="Optional focus (default: review and post a verdict)…"
                        className="h-7 min-w-0 flex-1 text-xs max-sm:h-11"
                      />
                      <Button
                        type="button"
                        size="sm"
                        disabled={reviewBusy || !reviewTarget}
                        onClick={() => void handleRequestReview()}
                      >
                        <Send className="size-3.5" />
                        <span>{reviewBusy ? 'Sending…' : 'Request review'}</span>
                      </Button>
                    </div>
                    {reviewTargets.find((target) => target.target_name === reviewTarget)?.state ===
                      'working' && (
                      <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-muted-foreground">
                        <Checkbox
                          checked={reviewForce}
                          onCheckedChange={(checked) => setReviewForce(checked === true)}
                        />
                        <span>
                          Target is working. Force the send anyway; OpenCode queues it safely without force.
                        </span>
                      </label>
                    )}
                    {reviewFeedback && (
                      <div
                        className={cn(
                          'rounded-md border px-3 py-1.5 text-xs',
                          reviewFeedback.ok
                            ? 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-[var(--color-live)]'
                            : 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-destructive',
                        )}
                      >
                        {reviewFeedback.text}
                      </div>
                    )}
                  </Card>
                )}

                {/* Peer reviews */}
                {peerReviews.length > 0 && (
                  <div className="space-y-2" data-testid="issue-peer-reviews">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>Peer reviews ({peerReviews.length})</span>
                      <span>Parsed from Beads</span>
                    </div>
                    <div className="space-y-2">
                      {peerReviews.map((review, index) => {
                        const isHold = review.verdict.toUpperCase() === 'HOLD'
                        return (
                          <Card
                            key={`${review.created_at || index}-${index}`}
                            data-testid="issue-peer-review"
                            className={cn(
                              'p-3',
                              isHold
                                ? 'border-[var(--risk-border)] bg-[var(--risk-bg)]'
                                : 'border-[var(--color-live)]/30 bg-[var(--live-bg)]',
                            )}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <Badge variant={isHold ? 'risk' : 'live'} className="gap-1">
                                  {isHold ? (
                                    <AlertOctagon className="size-3" />
                                  ) : (
                                    <CheckCircle2 className="size-3" />
                                  )}
                                  <span>{isHold ? 'Hold' : 'Ship'}</span>
                                </Badge>
                                <span className="text-xs font-medium text-foreground">
                                  {readableName(review.reviewer)}
                                </span>
                                {review.sha && (
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    {review.sha}
                                  </span>
                                )}
                              </div>
                              {review.created_at && (
                                <span
                                  className="font-mono text-[11px] text-muted-foreground tabular-nums"
                                  title={formatPTTooltip(review.created_at) || undefined}
                                >
                                  {when(review.created_at)}
                                </span>
                              )}
                            </div>
                            {review.summary && (
                              <p className="mt-1.5 text-[13px] leading-snug text-foreground">
                                {review.summary}
                              </p>
                            )}
                            {review.blockers.length > 0 && (
                              <ul className="mt-2 space-y-1 text-xs text-destructive">
                                {review.blockers.map((blocker, blockerIndex) => (
                                  <li key={blockerIndex} className="flex items-start gap-1.5">
                                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-destructive" />
                                    <span>{blocker}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                            {review.notes.length > 0 && (
                              <ul className="mt-1.5 space-y-1 text-xs text-muted-foreground">
                                {review.notes.map((note, noteIndex) => (
                                  <li key={noteIndex} className="flex items-start gap-1.5">
                                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/60" />
                                    <span>{note}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </Card>
                        )
                      })}
                    </div>
                  </div>
                )}

                {strategyDiscussion && activeIssueId && (
                  <StrategyDiscussion
                    key={activeIssueId}
                    detail={detail}
                    topicId={activeIssueId}
                    labels={labels}
                    liveRevision={liveRevision}
                    onRefreshDetail={refreshDiscussionDetail}
                  />
                )}

                {/* Metadata */}
                {metaEntries.length > 0 && (
                  <div className="space-y-1.5" data-testid="issue-metadata">
                    <div className="text-[11px] font-medium text-muted-foreground">Metadata</div>
                    <Card className="divide-y divide-border bg-muted/40">
                      {metaEntries.map(([key, value]) => (
                        <div
                          key={key}
                          data-metadata-key={key}
                          className="grid grid-cols-[140px_1fr] gap-3 px-3 py-1.5 text-xs"
                        >
                          <span className="truncate font-mono text-muted-foreground">{key}</span>
                          <span data-testid="issue-metadata-value" className="break-words text-foreground">
                            {strategyReadOnly
                              ? sanitizeStrategyMetadataValue(key, value)
                              : typeof value === 'string'
                                ? value
                                : JSON.stringify(value)}
                          </span>
                        </div>
                      ))}
                    </Card>
                  </div>
                )}

                {/* Comments */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <div className="flex items-center gap-1.5">
                      <MessageSquare className="size-3.5" />
                      <span>Comments ({comments.length}) · newest first</span>
                    </div>
                    {comments.length > 25 && (
                      <button
                        type="button"
                        onClick={() => setShowAllComments((v) => !v)}
                        className="cursor-pointer text-[11px] text-[var(--color-accent-ink)] hover:underline"
                      >
                        {showAllComments ? 'Show recent 25' : `Show all comments (${comments.length})`}
                      </button>
                    )}
                  </div>
                  {comments.length === 0 ? (
                    <div className="text-xs text-muted-foreground">No comments yet.</div>
                  ) : (
                    <div className="space-y-2">
                      {visibleComments.map((comment, index) => (
                        <Card
                          key={`${comment.id || comment.created_at || index}-${index}`}
                          className="bg-muted/40 p-3"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-medium text-foreground">
                              {strategyReadOnly
                                ? sanitizeStrategyCommentText(
                                    readableName(comment.author_label || comment.author) || 'Unknown',
                                  )
                                : readableName(comment.author_label || comment.author) || 'Unknown'}
                            </span>
                            {comment.created_at && (
                              <span
                                className="font-mono text-muted-foreground tabular-nums"
                                title={formatPTTooltip(comment.created_at) || undefined}
                              >
                                {when(comment.created_at)}
                              </span>
                            )}
                          </div>
                          <p className="mt-1.5 whitespace-pre-wrap text-[13px] leading-relaxed text-foreground">
                            {strategyReadOnly ? sanitizeStrategyCommentText(comment.text) : comment.text || ''}
                          </p>
                        </Card>
                      ))}
                      {hiddenCount > 0 && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => setShowAllComments(true)}
                          className="w-full"
                        >
                          Show all comments ({comments.length})
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </ResponsiveSheetBody>
        </dialog>
      )}
    </ResponsiveSheet>
  )
}
