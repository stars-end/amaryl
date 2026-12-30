import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import { Badge, type BadgeProps } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { getBoard } from '../../api'
import type { DetailResponse } from '../../types'
import type { LiveIssueRevision } from '../../hooks/staleRevisionGuard'
import {
  buildStrategyBoard,
  buildStrategyDiscussion,
  capturePositionLabel,
  formatStrategyRevision,
  resumeGuidance,
  synthesisCoverage,
  type CapturePosition,
  type HomeState,
  type StrategyCapture,
  type StrategyDiscussionEntry,
  type StrategySynthesis,
  type SynthesisCoverage,
} from './strategyHomesModel'

interface StrategyDiscussionProps {
  detail: DetailResponse | null
  topicId: string
  labels?: string[]
  liveRevision?: LiveIssueRevision | null
  onRefreshDetail: () => Promise<void>
}

function positionBadgeVariant(position: CapturePosition): BadgeProps['variant'] {
  if (position === 'agree') return 'live'
  if (position === 'object') return 'risk'
  if (position === 'amend' || position === 'uncertain') return 'attn'
  return 'outline'
}

function sourceLabel(kind: 'capture' | 'synthesis', commentIndex: number, actor: string): string {
  const kindLabel = kind === 'synthesis' ? 'Synthesis' : 'Contribution'
  return `${kindLabel} ${formatStrategyRevision(commentIndex)}${actor ? ` · ${actor}` : ''}`
}

function EvidenceList({ items, testid }: { items: string[]; testid: string }) {
  if (items.length === 0) return null
  return (
    <ul data-testid={testid} className="mt-1 space-y-0.5">
      {items.map((item, index) => (
        <li key={`${item}-${index}`} className="flex min-w-0 items-start gap-1.5 text-[11px] leading-4 text-muted-foreground">
          <span className="mt-1.5 size-1 shrink-0 rounded-full bg-muted-foreground/60" />
          <span className="min-w-0 break-words">{item}</span>
        </li>
      ))}
    </ul>
  )
}

function CaptureBlock({ capture, testid, tag }: { capture: StrategyCapture; testid: string; tag?: string }) {
  return (
    <li
      data-testid={testid}
      data-capture-key={capture.captureKey || 'missing'}
      data-position={capture.position}
      data-comment-index={capture.commentIndex}
      className="min-w-0 rounded-md border border-border bg-background/40 px-2.5 py-2"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={positionBadgeVariant(capture.position)} data-testid={`${testid}-position`}>
          {capturePositionLabel(capture.position)}
        </Badge>
        <span className="min-w-0 break-words text-[11px] font-medium text-foreground">
          {capture.actor || 'Unknown actor'}
        </span>
        <span className="font-mono text-[10.5px] text-muted-foreground">
          {capture.model || 'Unknown model'}
        </span>
        <span className="font-mono text-[10.5px] text-muted-foreground">{formatStrategyRevision(capture.commentIndex)}</span>
        {tag && <span className="text-[10.5px] text-muted-foreground">{tag}</span>}
      </div>
      <p data-testid={`${testid}-summary`} className="mt-1 break-words text-[12px] leading-snug text-foreground">
        {capture.summary || 'Summary missing.'}
      </p>
      {capture.malformed && (
        <p data-testid="strategy-capture-malformed" className="mt-1 break-words text-[11px] leading-4 text-destructive">
          Malformed capture — missing or invalid: {capture.missingFields.join(', ')}. Partial data shown.
        </p>
      )}
      <EvidenceList items={capture.evidence} testid={`${testid}-evidence`} />
      {capture.openQuestion && (
        <p data-testid={`${testid}-open-question`} className="mt-1 break-words text-[11px] leading-4 text-foreground">
          <span className="font-medium">Open question:</span> {capture.openQuestion}
        </p>
      )}
      {capture.uncertainty && (
        <p data-testid={`${testid}-uncertainty`} className="mt-1 break-words text-[11px] leading-4 text-muted-foreground">
          <span className="font-medium text-foreground">Uncertainty:</span> {capture.uncertainty}
        </p>
      )}
      {capture.founderDirection && (
        <p data-testid={`${testid}-founder-direction`} className="mt-1 break-words text-[11px] leading-4 text-foreground">
          <span className="font-medium">Founder direction:</span> {capture.founderDirection}
        </p>
      )}
    </li>
  )
}

function SynthesisBlock({
  synthesis,
  coverage,
  testid,
  tag,
  latest,
}: {
  synthesis: StrategySynthesis
  coverage: SynthesisCoverage
  testid: string
  tag: string
  latest: boolean
}) {
  return (
    <div
      data-testid={testid}
      data-synthesis-key={synthesis.synthesisKey || 'missing'}
      data-comment-index={synthesis.commentIndex}
      data-latest={latest ? 'true' : 'false'}
      className={cn(
        'min-w-0 rounded-md border px-2.5 py-2',
        latest ? 'border-[var(--color-live)]/30 bg-[var(--live-bg)]' : 'border-border bg-background/40',
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={latest ? 'live' : 'outline'}>{tag}</Badge>
        <span className="min-w-0 break-words text-[11px] font-medium text-foreground">
          {synthesis.actor || 'Unknown actor'}
        </span>
        <span className="font-mono text-[10.5px] text-muted-foreground">
          {synthesis.model || 'Unknown model'}
        </span>
        <span className="font-mono text-[10.5px] text-muted-foreground">{formatStrategyRevision(synthesis.commentIndex)}</span>
      </div>
      <p data-testid={`${testid}-summary`} className="mt-1 break-words text-[12px] leading-snug text-foreground">
        {synthesis.summary || 'Summary missing.'}
      </p>
      {synthesis.malformed && (
        <p data-testid="strategy-synthesis-malformed" className="mt-1 break-words text-[11px] leading-4 text-destructive">
          Malformed synthesis — missing or invalid: {synthesis.missingFields.join(', ')}. Partial data shown.
        </p>
      )}
      <p data-testid={`${testid}-coverage`} className="mt-1 break-words text-[11px] leading-4 text-muted-foreground">
        {coverage.note} · {coverage.coveredCaptureIndices.length} covered · {coverage.uncoveredCaptureIndices.length} incremental
      </p>
      {coverage.warning && (
        <p data-testid={`${testid}-warning`} className="mt-1 break-words text-[11px] leading-4 text-[var(--color-attn)]">
          {coverage.warning}
        </p>
      )}
      <EvidenceList items={synthesis.evidence} testid={`${testid}-evidence`} />
      {synthesis.openQuestion && (
        <p data-testid={`${testid}-open-question`} className="mt-1 break-words text-[11px] leading-4 text-foreground">
          <span className="font-medium">Open question:</span> {synthesis.openQuestion}
        </p>
      )}
    </div>
  )
}

function entrySource(kind: 'capture' | 'synthesis', commentIndex: number, actor: string): string {
  return sourceLabel(kind, commentIndex, actor)
}

/**
 * Read-only shared strategy discussion rendered inside the existing issue detail.
 *
 * It reads the existing detail payload plus the existing board endpoint for
 * domain names. The only control is a read-only refresh that re-fetches detail
 * and board in place; there is no comment, bind, send, answer, dispatch, edit
 * or launch path here.
 */
export function StrategyDiscussion({
  detail,
  topicId,
  labels = [],
  liveRevision = null,
  onRefreshDetail,
}: StrategyDiscussionProps) {
  const [board, setBoard] = useState<ReturnType<typeof buildStrategyBoard> | null>(null)
  const [boardLoading, setBoardLoading] = useState(true)
  const [boardError, setBoardError] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)

  const topicRef = useRef(topicId)
  topicRef.current = topicId
  const mountedRef = useRef(true)
  const refreshSeqRef = useRef(0)
  const refreshingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      refreshSeqRef.current += 1
      refreshingRef.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    refreshSeqRef.current += 1
    refreshingRef.current = false
    setRefreshing(false)
    setRefreshError(null)
    setBoard(null)
    setBoardLoading(true)
    setBoardError(false)
    getBoard()
      .then((res) => {
        if (cancelled) return
        setBoard(
          buildStrategyBoard({
            issues: res.all_issues,
            closed: res.closed,
            deferred: res.deferred,
            strategy: res.strategy,
          }),
        )
        setBoardError(false)
      })
      .catch(() => {
        if (cancelled) return
        setBoardError(true)
      })
      .finally(() => {
        if (!cancelled) setBoardLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [topicId])

  const discussion = useMemo(
    () => buildStrategyDiscussion({ topicId, detail, labels, board }),
    [topicId, detail, labels, board],
  )

  async function handleRefresh() {
    if (refreshingRef.current) return
    const requestTopic = topicId
    const requestSeq = ++refreshSeqRef.current
    refreshingRef.current = true
    setRefreshing(true)
    setRefreshError(null)
    const current = () =>
      mountedRef.current &&
      topicRef.current === requestTopic &&
      refreshSeqRef.current === requestSeq
    try {
      let detailError: unknown = null
      try {
        await onRefreshDetail()
      } catch (err) {
        detailError = err
      }
      if (!current()) return
      if (detailError) {
        setRefreshError(detailError instanceof Error ? detailError.message : String(detailError))
      }
      try {
        const res = await getBoard()
        if (!current()) return
        setBoard(
          buildStrategyBoard({
            issues: res.all_issues,
            closed: res.closed,
            deferred: res.deferred,
            strategy: res.strategy,
          }),
        )
        setBoardError(false)
      } catch {
        if (!current()) return
        setBoardError(true)
      }
    } finally {
      if (current()) {
        refreshingRef.current = false
        setRefreshing(false)
      }
    }
  }

  const liveKey = liveRevision?.updatedAt || ''
  const detailUpdatedAt =
    typeof detail?.issue?.updated_at === 'string' ? detail.issue.updated_at.trim() : ''
  const lastLiveKey = useRef(liveKey)
  const liveTopicRef = useRef(topicId)
  const liveMounted = useRef(false)
  useEffect(() => {
    if (!liveMounted.current || liveTopicRef.current !== topicId) {
      liveMounted.current = true
      liveTopicRef.current = topicId
      lastLiveKey.current = liveKey
      return
    }
    if (!liveKey || liveKey === lastLiveKey.current) return
    lastLiveKey.current = liveKey
    // A step or our own refresh may already have loaded this revision; never re-fetch redundantly.
    if (detailUpdatedAt && detailUpdatedAt === liveKey) return
    void handleRefresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topicId, liveKey, detailUpdatedAt])

  const latest = discussion.latestSynthesis
  const latestCoverage = discussion.latestCoverage
  const boardState = boardLoading ? 'loading' : boardError ? 'unavailable' : 'ready'

  function homeStateForDomain(domain: string): HomeState | 'none' {
    if (!board) return 'ready'
    const matches = board.homes.filter((home) => home.domain === domain)
    if (matches.length === 0) return 'none'
    if (matches.length > 1) return 'duplicate'
    return matches[0].state
  }

  return (
    <section
      data-testid="strategy-discussion"
      data-topic-id={topicId}
      data-shared={discussion.isShared ? 'true' : 'false'}
      data-board-state={boardState}
      aria-label="Shared strategy discussion"
      className="min-w-0 space-y-3 rounded-lg border border-border bg-card px-3 py-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold tracking-tight text-foreground">
            {discussion.isShared ? 'Shared strategy discussion' : 'Strategy discussion'}
          </h3>
          <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
            Read-only view of structured strategy comments. Only marker comments count as contributions; plain comments and invitations are not votes.
          </p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-testid="strategy-discussion-refresh"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
          className="h-7 shrink-0 px-2 text-[11px]"
        >
          <RefreshCw className={cn('size-3', refreshing && 'animate-spin')} />
          <span>{refreshing ? 'Refreshing…' : 'Refresh discussion'}</span>
        </Button>
      </div>

      {refreshError && (
        <p data-testid="strategy-discussion-refresh-error" className="break-words text-[11px] leading-4 text-destructive">
          {refreshError}
        </p>
      )}

      <div data-testid="strategy-discussion-homes" className="min-w-0 space-y-1">
        <div className="text-[11px] font-medium text-muted-foreground">
          {discussion.isShared ? 'Participating strategy homes' : 'Linked strategy homes'}
        </div>
        {boardLoading ? (
          <p data-testid="strategy-discussion-homes-loading" className="break-words text-[11px] leading-4 text-muted-foreground">
            Loading linked strategy homes…
          </p>
        ) : discussion.participatingHomes.length === 0 ? (
          boardError ? (
            <p data-testid="strategy-discussion-board-unavailable" className="break-words text-[11px] leading-4 text-muted-foreground">
              Board data unavailable; linked strategy homes cannot be resolved right now.
            </p>
          ) : (
            <p data-testid="strategy-discussion-no-homes" className="break-words text-[11px] leading-4 text-muted-foreground">
              No linked homes. This legacy single topic or unlinked record is still readable.
            </p>
          )
        ) : (
          <ul data-testid="strategy-discussion-home-list" className="flex flex-wrap gap-1.5">
            {discussion.participatingHomes.map((home) => (
              <li
                key={home.id}
                data-testid="strategy-discussion-home"
                data-home-id={home.id}
                data-home-domain={home.domain}
                className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-sm border border-border bg-secondary px-2 py-0.5 text-[11px] text-foreground"
              >
                <span className="min-w-0 break-words">{home.name}</span>
                {home.status && (
                  <span className="font-mono text-[10px] text-muted-foreground">{home.status}</span>
                )}
              </li>
            ))}
          </ul>
        )}
        {boardError && discussion.participatingHomes.length > 0 && (
          <p data-testid="strategy-discussion-board-unavailable" className="break-words text-[11px] leading-4 text-muted-foreground">
            Board data unavailable; some linked homes may be missing.
          </p>
        )}
      </div>

      <div
        data-testid="strategy-discussion-resume"
        className="min-w-0 space-y-1 rounded-md border border-border bg-secondary px-2.5 py-1.5 text-[11px] leading-4 text-foreground"
      >
        {discussion.resumeDomains.length === 0 ? (
          <p data-testid="strategy-discussion-resume-missing" className="break-words">
            No domain name is available for this topic, so resume guidance is not shown.
          </p>
        ) : (
          discussion.resumeDomains.map((domain) => (
            <p key={domain} data-testid="strategy-discussion-resume-domain" data-domain={domain} className="break-words">
              {resumeGuidance(domain, homeStateForDomain(domain))}
            </p>
          ))
        )}
      </div>

      <div data-testid="strategy-discussion-synthesis" data-has-synthesis={latest ? 'true' : 'false'} className="min-w-0 space-y-1.5">
        <div className="text-[11px] font-medium text-muted-foreground">Latest synthesis</div>
        {!latest || !latestCoverage ? (
          <p data-testid="strategy-discussion-no-synthesis" className="break-words rounded-md border border-border bg-muted/40 px-2.5 py-2 text-[12px] leading-snug text-foreground">
            No synthesis yet. Contributions below are shown without a summary.
          </p>
        ) : (
          <SynthesisBlock
            synthesis={latest}
            coverage={latestCoverage}
            testid="strategy-latest-synthesis"
            tag="Latest synthesis"
            latest
          />
        )}
      </div>

      <div data-testid="strategy-discussion-dissent" className="min-w-0 space-y-1.5">
        <div className="text-[11px] font-medium text-muted-foreground">
          Dissent and challenges ({discussion.dissentCaptures.length})
        </div>
        {discussion.dissentCaptures.length === 0 ? (
          <p data-testid="strategy-discussion-no-dissent" className="break-words text-[11px] leading-4 text-muted-foreground">
            No object, amend or uncertain contributions recorded.
          </p>
        ) : (
          <>
            <p className="break-words text-[11px] leading-4 text-muted-foreground">
              Object, amend and uncertain contributions are shown distinctly and are never treated as consensus.
            </p>
            <ul data-testid="strategy-dissent-list" className="space-y-1.5">
              {discussion.dissentCaptures.map((capture) => (
                <CaptureBlock
                  key={`dissent-${capture.commentIndex}`}
                  capture={capture}
                  testid="strategy-dissent-capture"
                />
              ))}
            </ul>
          </>
        )}
      </div>

      <div data-testid="strategy-discussion-contributions" className="min-w-0 space-y-1.5">
        <div className="text-[11px] font-medium text-muted-foreground">
          {latest
            ? `Contributions since latest synthesis (${discussion.incrementalCaptures.length})`
            : `Contributions (${discussion.captures.length})`}
        </div>
        {discussion.noCapturesYet ? (
          <p data-testid="strategy-discussion-no-captures" className="break-words rounded-md border border-border bg-muted/40 px-2.5 py-2 text-[12px] leading-snug text-foreground">
            No contributions yet. Only structured marker comments count; plain comments and invitations are not votes.
          </p>
        ) : discussion.incrementalCaptures.length === 0 ? (
          <p data-testid="strategy-discussion-no-incremental" className="break-words text-[11px] leading-4 text-muted-foreground">
            No contributions since the latest synthesis.
          </p>
        ) : (
          <ul data-testid="strategy-contribution-list" className="space-y-1.5">
            {discussion.incrementalCaptures.map((capture) => (
              <CaptureBlock
                key={`contribution-${capture.commentIndex}`}
                capture={capture}
                testid="strategy-contribution"
              />
            ))}
          </ul>
        )}
      </div>

      <div data-testid="strategy-discussion-questions-evidence" className="min-w-0 space-y-1.5">
        <div className="text-[11px] font-medium text-muted-foreground">Open questions and evidence</div>
        <div data-testid="strategy-discussion-questions" className="min-w-0 space-y-1">
          <div className="text-[10.5px] font-medium text-muted-foreground">Open questions ({discussion.openQuestions.length})</div>
          {discussion.openQuestions.length === 0 ? (
            <p data-testid="strategy-discussion-no-questions" className="break-words text-[11px] leading-4 text-muted-foreground">
              No open questions recorded.
            </p>
          ) : (
            <ul data-testid="strategy-open-question-list" className="space-y-0.5">
              {discussion.openQuestions.map((question, index) => (
                <li
                  key={`${question.sourceKind}-${question.commentIndex}-${index}`}
                  data-testid="strategy-open-question"
                  data-source={question.sourceKind}
                  className="min-w-0 break-words text-[11px] leading-4 text-foreground"
                >
                  <span>{question.text}</span>{' '}
                  <span className="text-muted-foreground">
                    ({entrySource(question.sourceKind, question.commentIndex, question.actor)})
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div data-testid="strategy-discussion-evidence" className="min-w-0 space-y-1">
          <div className="text-[10.5px] font-medium text-muted-foreground">Evidence ({discussion.evidence.length})</div>
          {discussion.evidence.length === 0 ? (
            <p data-testid="strategy-discussion-no-evidence" className="break-words text-[11px] leading-4 text-muted-foreground">
              No evidence recorded.
            </p>
          ) : (
            <ul data-testid="strategy-evidence-list" className="space-y-0.5">
              {discussion.evidence.map((item, index) => (
                <li
                  key={`${item.sourceKind}-${item.commentIndex}-${index}`}
                  data-testid="strategy-evidence-item"
                  data-source={item.sourceKind}
                  className="min-w-0 break-words text-[11px] leading-4 text-foreground"
                >
                  <span>{item.text}</span>{' '}
                  <span className="text-muted-foreground">
                    ({entrySource(item.sourceKind, item.commentIndex, item.actor)})
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div data-testid="strategy-discussion-history" className="min-w-0 space-y-1.5">
        <div className="text-[11px] font-medium text-muted-foreground">
          Full history ({discussion.entries.length} entries, oldest first)
        </div>
        {discussion.entries.length === 0 ? (
          <p data-testid="strategy-discussion-no-history" className="break-words text-[11px] leading-4 text-muted-foreground">
            No structured history yet.
          </p>
        ) : (
          <ol data-testid="strategy-history-list" className="space-y-1.5">
            {discussion.entries.map((entry: StrategyDiscussionEntry) => {
              if (entry.kind === 'capture') {
                return (
                  <CaptureBlock
                    key={`history-capture-${entry.commentIndex}`}
                    capture={entry}
                    testid="strategy-history-capture"
                  />
                )
              }
              const isLatest = discussion.latestSynthesis?.commentIndex === entry.commentIndex
              const coverage = synthesisCoverage(entry, discussion.captures)
              return (
                <li key={`history-synthesis-${entry.commentIndex}`} className="min-w-0">
                  <SynthesisBlock
                    synthesis={entry}
                    coverage={coverage}
                    testid="strategy-history-synthesis"
                    tag={isLatest ? 'Latest synthesis' : 'Earlier synthesis'}
                    latest={isLatest}
                  />
                </li>
              )
            })}
          </ol>
        )}
        {discussion.ignoredCommentCount > 0 && (
          <p data-testid="strategy-discussion-ignored" className="break-words text-[11px] leading-4 text-muted-foreground">
            Plain comments ({discussion.ignoredCommentCount}) are not counted as contributions or votes.
          </p>
        )}
        {discussion.unknownMarkerCount > 0 && (
          <p data-testid="strategy-discussion-skipped-markers" className="break-words text-[11px] leading-4 text-muted-foreground">
            Binding or unrecognized marker comments ({discussion.unknownMarkerCount}) are omitted from the reader.
          </p>
        )}
        {discussion.malformedCount > 0 && (
          <p data-testid="strategy-discussion-malformed-count" className="flex items-start gap-1.5 break-words text-[11px] leading-4 text-[var(--color-attn)]">
            <AlertTriangle className="mt-0.5 size-3 shrink-0" />
            <span>{discussion.malformedCount} structured entr{discussion.malformedCount === 1 ? 'y is' : 'ies are'} malformed; partial data is shown above and no captures are hidden.</span>
          </p>
        )}
      </div>
    </section>
  )
}
