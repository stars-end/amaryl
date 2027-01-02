// The unified inbox reading pane: whatever the list's selection names. A gate
// shows the owner's card (only a gate resolves under passkey); a brief, an
// artifact or an update reads here. On a phone the pane replaces the list and
// gets a Back header.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, ArrowLeft, Check, CheckCircle2, ExternalLink, MessageSquare, RefreshCw, ScrollText } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { formatBriefTime, repoDisplayName, resolveProductDisplayName } from '../views/homeScopesModel'
import { formatPTTooltip } from '../utils/time'
import type { LeadRow, SoftAlert } from '../types'
import type { ReviewLinkIndex } from '../lib/reviewLinks'
import { reviewForInboxItem } from '../lib/reviewLinks'
import type { InboxArtifactItem, InboxBriefItem, InboxOutcomeItem, InboxUpdateItem } from './inboxUnifiedModel'
import {
  artifactHeadline,
  artifactMeta,
  briefStale,
  briefTracks,
  founderOutcomeState,
  inboxRelativeTime,
  mergeOutcomeReadOverrides,
  outcomeEvidenceLink,
  outcomeMutationReadStates,
  outcomeReaderStates,
  outcomeSpecLink,
  outcomeStrategyHref,
  type HomeInboxSelection,
  type OutcomeReadState,
} from './inboxUnifiedModel'
import { assessStrategyOutcome, setStrategyOutcomeState } from '../api'
import { WidgetList, type WidgetChoiceSelection } from './WidgetView'
import { OpenReviewAction } from '../components/OpenReviewAction'
import { ListenButton } from '../components/ListenButton'
import { briefReadbackText } from '../lib/voiceModel'
import type { ArtifactManifest } from '../lib/artifactsGallery'

/** Stands in for an absent Open review handler; the action renders nothing then, so it never runs. */
const noop = () => {}

export type InboxWidgetChoiceHandler = (
  item: InboxArtifactItem,
  selection: WidgetChoiceSelection,
) => void | Promise<void>

export interface UnifiedInboxPaneProps {
  selected: HomeInboxSelection
  isNarrow: boolean
  /** The selected gate's card. Its owner renders it: only a gate resolves under passkey. */
  ask: ReactNode
  /** Repos whose brief is being rewritten right now. */
  refreshingBriefs?: ReadonlySet<string>
  /** Per-repo brief refresh failure copy. */
  briefRefreshErrors?: Record<string, string>
  /** Lead rows, for a configured display_name on a brief's product label. Display only. */
  leads?: LeadRow[]
  onBack: () => void
  onOpenSession: (targetName: string) => void
  onDetail: (issueId: string) => void
  /** Re-runs the daily brief for one repo (`POST /api/scopes/<repo>/refresh`). */
  onRefreshBrief?: (repo: string) => void
  /**
   * Resolves a soft alert for good (`POST /api/alerts/<key>/resolve`). Only the alert
   * receipt offers it, and only when the host wires it: an alert is the one update the
   * founder acts on here. Resolves true when the write landed.
   */
  onResolveAlert?: (key: string) => Promise<boolean>
  /** Opens the alert's repo session with the alert as context ("Discuss with <repo> · agy"). */
  onDiscussAlertAgy?: (alert: SoftAlert) => void
  /**
   * Sends a choices-widget pick to the owning session as an ordinary user message.
   * The pane binds the selected artifact; the host owns the actual session send.
   */
  onWidgetChoice?: InboxWidgetChoiceHandler
  /** The published reviews, by owning session: an artifact pane offers Open review when its session has one. */
  reviewLinks?: ReviewLinkIndex
  /** Leaves for the guided review viewer (`#/review?artifact=<id>`). */
  onOpenReview?: (artifactId: string) => void
}

/**
 * The accepted-outcome reading pane: Requested, Delivered, Independent
 * acceptance, Evidence, Strategic implications, per-reader unread badges, and
 * the three actions. "Ask for independent assessment" is always explicit.
 */
function OutcomePane({
  item: initialItem,
  isNarrow,
  onBack,
}: {
  item: InboxOutcomeItem
  isNarrow: boolean
  onBack: () => void
}) {
  const [overrideState, setOverrideState] = useState<{
    outcomeKey: string
    states: Record<string, OutcomeReadState>
  }>(() => ({ outcomeKey: initialItem.outcomeKey, states: {} }))
  useEffect(() => {
    setOverrideState((current) => {
      if (current.outcomeKey !== initialItem.outcomeKey) {
        return { outcomeKey: initialItem.outcomeKey, states: {} }
      }
      const remaining: Record<string, OutcomeReadState> = {}
      for (const [reader, state] of Object.entries(current.states)) {
        if (initialItem.readStates[reader] !== state) remaining[reader] = state
      }
      if (Object.keys(remaining).length === Object.keys(current.states).length) return current
      return { outcomeKey: current.outcomeKey, states: remaining }
    })
  }, [initialItem])
  const localOverrides = overrideState.outcomeKey === initialItem.outcomeKey ? overrideState.states : {}
  const item = mergeOutcomeReadOverrides(initialItem, localOverrides)
  const [stateBusy, setStateBusy] = useState(false)
  const [assessBusy, setAssessBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const evidenceRef = useRef<HTMLElement | null>(null)
  const urgent = item.priority === 'urgent'
  const age = inboxRelativeTime(item.at)
  const strategyHref = outcomeStrategyHref(item)
  const specLink = outcomeSpecLink(item.outcomeSpecRef)
  const founderState = founderOutcomeState(item)
  const evidenceRows = item.evidence.map((entry) => ({ entry, link: outcomeEvidenceLink(entry) }))
  const firstEvidenceLink = evidenceRows.find((row) => row.link)?.link ?? null
  const readerStates = outcomeReaderStates(item)

  const markReadState = async (state: 'reviewed' | 'review_later') => {
    setStateBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await setStrategyOutcomeState(item.bead || item.outcomeKey, item.outcomeKey, state)
      const responseStates = outcomeMutationReadStates(response, item, { reader: 'founder', state })
      setOverrideState((current) => ({
        outcomeKey: item.outcomeKey,
        states: {
          ...(current.outcomeKey === item.outcomeKey ? current.states : {}),
          ...responseStates,
        },
      }))
      setNotice(state === 'review_later' ? 'Saved for later.' : 'Marked reviewed.')
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not update the accepted outcome state.')
    } finally {
      setStateBusy(false)
    }
  }

  const askAssessment = async () => {
    setAssessBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await assessStrategyOutcome(item.bead || item.outcomeKey, item.outcomeKey)
      const delivered = typeof response.delivered === 'number' ? response.delivered : 0
      const invited = typeof response.invited === 'number' ? response.invited : 0
      if (delivered > 0) {
        setNotice(`Independent assessment requested (${delivered} delivered).`)
      } else if (invited > 0) {
        setNotice('Independent assessment requested; delivery is pending.')
      } else {
        setNotice('No connected strategist could be reached for an independent assessment.')
      }
    } catch (err) {
      setError(
        err instanceof Error && err.message ? err.message : 'Could not request an independent assessment.',
      )
    } finally {
      setAssessBusy(false)
    }
  }

  const scrollToEvidence = () => {
    const target = evidenceRef.current
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' })
  }

  return (
    <div
      data-testid="outcome-pane"
      data-key={item.key}
      data-outcome-key={item.outcomeKey}
      data-priority={item.priority}
      className="flex h-full min-h-0 flex-col overflow-y-auto bg-background"
    >
      {isNarrow && (
        <header className="sticky top-0 z-10 flex h-11 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
          <Button type="button" variant="ghost" size="sm" onClick={onBack} data-testid="inbox-back" className="px-1.5">
            <ArrowLeft className="size-3.5" aria-hidden />
            <span>Back</span>
          </Button>
          <span className="truncate text-xs text-muted-foreground">Accepted outcome</span>
        </header>
      )}
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-5 py-5 max-sm:px-4">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <Badge
              variant="outline"
              data-testid="outcome-tier-badge"
              className={cn(
                'text-[10.5px]',
                urgent && 'border-[var(--risk-border)] text-[var(--color-risk)]',
              )}
            >
              {urgent ? 'Urgent' : 'High priority'}
            </Badge>
            <span data-testid="outcome-mode">{item.modeLabel}</span>
            {item.bead && (
              <>
                <span aria-hidden>·</span>
                <span data-testid="outcome-bead" className="font-mono text-[10.5px]">
                  {item.bead}
                </span>
              </>
            )}
            {age && (
              <>
                <span aria-hidden>·</span>
                <span className="font-mono tabular-nums">{age}</span>
              </>
            )}
          </div>
          <h2 className="m-0 flex items-start gap-2 text-[17px] leading-snug font-semibold tracking-tight text-foreground">
            {urgent ? (
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--color-risk)]" aria-hidden />
            ) : (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-[var(--color-live)]" aria-hidden />
            )}
            <span>{item.title}</span>
          </h2>
          {founderState && (
            <Badge
              variant="outline"
              data-testid="outcome-founder-state"
              data-state={founderState}
              className="w-fit text-[10px]"
            >
              Founder · {founderState === 'review_later' ? 'review later' : 'reviewed'}
            </Badge>
          )}
          {readerStates.length > 0 && (
            <div data-testid="outcome-reader-badges" className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground">Independent reader states</span>
              {readerStates.map(({ reader, state }) => (
                <Badge
                  key={reader}
                  variant="outline"
                  data-testid="outcome-reader-badge"
                  data-reader={reader}
                  data-state={state}
                  className={cn(
                    'text-[10px]',
                    state === 'unread' && 'border-[var(--color-attn)] text-[var(--color-attn)]',
                  )}
                >
                  {reader} · {state === 'review_later' ? 'review later' : state}
                </Badge>
              ))}
            </div>
          )}
        </header>

        <section data-testid="outcome-requested" className="flex flex-col gap-1 rounded-lg border border-border bg-card px-3.5 py-3">
          <h3 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">Requested</h3>
          <p className="m-0 text-[13px] leading-relaxed whitespace-pre-wrap text-foreground">{item.requested || '—'}</p>
        </section>

        <section data-testid="outcome-delivered" className="flex flex-col gap-1 rounded-lg border border-border bg-card px-3.5 py-3">
          <h3 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">Delivered</h3>
          <p className="m-0 text-[13px] leading-relaxed whitespace-pre-wrap text-foreground">{item.delivered || '—'}</p>
        </section>

        <section data-testid="outcome-acceptance" className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3.5 py-3">
          <h3 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
            Independent acceptance
          </h3>
          <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[12px]">
            <dt className="text-muted-foreground">Acceptor</dt>
            <dd data-testid="outcome-acceptor" className="m-0 min-w-0 truncate font-mono text-[11.5px] text-foreground">
              {item.acceptor || '—'}
            </dd>
            <dt className="text-muted-foreground">Build</dt>
            <dd data-testid="outcome-build" className="m-0 min-w-0 truncate font-mono text-[11.5px] text-foreground">
              {item.build || '—'}
            </dd>
            <dt className="text-muted-foreground">Lifecycle</dt>
            <dd data-testid="outcome-lifecycle" className="m-0 min-w-0 truncate text-foreground">
              {item.lifecycleState || 'accepted'}
            </dd>
          </dl>
        </section>

        <section data-testid="outcome-spec" className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3.5 py-3">
          <h3 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">Outcome spec</h3>
          {!specLink ? (
            <p className="m-0 text-[12.5px] text-muted-foreground">No outcome spec recorded.</p>
          ) : specLink.kind === 'text' ? (
            <p data-testid="outcome-spec-text" className="m-0 break-words font-mono text-[11.5px] text-foreground">
              {specLink.text}
            </p>
          ) : (
            <a
              data-testid="outcome-spec-link"
              data-kind={specLink.kind}
              href={specLink.href}
              {...(specLink.kind === 'external' ? { target: '_blank', rel: 'noreferrer' } : {})}
              className="min-w-0 break-words font-mono text-[11.5px] text-[var(--color-accent-ink)] underline underline-offset-2 hover:opacity-80"
            >
              {specLink.label}
            </a>
          )}
        </section>

        <section
          ref={evidenceRef}
          data-testid="outcome-evidence"
          className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3.5 py-3"
        >
          <h3 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">Evidence</h3>
          {evidenceRows.length === 0 ? (
            <p className="m-0 text-[12.5px] text-muted-foreground">No evidence attached yet.</p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[12.5px] leading-5 text-foreground">
              {evidenceRows.map(({ entry, link }, index) => (
                <li key={`${entry}:${index}`} className="flex min-w-0 items-start gap-1.5">
                  <span aria-hidden className="mt-1.5 size-1 shrink-0 rounded-full bg-muted-foreground/60" />
                  {link ? (
                    <a
                      data-testid="outcome-evidence-link"
                      href={link.href}
                      target="_blank"
                      rel="noreferrer"
                      className="min-w-0 break-words text-[var(--color-accent-ink)] underline underline-offset-2 hover:opacity-80"
                    >
                      {link.label}
                    </a>
                  ) : (
                    <span className="min-w-0 break-words">{entry}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section data-testid="outcome-implications" className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3.5 py-3">
          <h3 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
            Strategic implications
          </h3>
          {item.implications.length === 0 ? (
            <p className="m-0 text-[12.5px] text-muted-foreground">No strategic implications recorded.</p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[12.5px] leading-5 text-foreground">
              {item.implications.map((entry, index) => (
                <li key={`${entry}:${index}`} className="flex min-w-0 items-start gap-1.5">
                  <span aria-hidden className="mt-1.5 size-1 shrink-0 rounded-full bg-muted-foreground/60" />
                  <span className="min-w-0 break-words">{entry}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant="default" size="sm">
            <a data-testid="outcome-open-strategy" href={strategyHref}>
              Open Strategy discussion
            </a>
          </Button>
          {firstEvidenceLink ? (
            <Button asChild variant="outline" size="sm">
              <a
                data-testid="outcome-view-evidence"
                href={firstEvidenceLink.href}
                target="_blank"
                rel="noreferrer"
              >
                View evidence
              </a>
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="outcome-view-evidence"
              onClick={scrollToEvidence}
            >
              View evidence
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="outcome-review-later"
            aria-pressed={founderState === 'review_later'}
            disabled={stateBusy}
            onClick={() => void markReadState('review_later')}
          >
            Review later
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="outcome-mark-reviewed"
            aria-pressed={founderState === 'reviewed'}
            disabled={stateBusy}
            onClick={() => void markReadState('reviewed')}
          >
            Mark reviewed
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="outcome-ask-assessment"
            disabled={assessBusy}
            onClick={() => void askAssessment()}
          >
            Ask for independent assessment
          </Button>
        </div>
        {notice && (
          <p role="status" data-testid="outcome-notice" className="m-0 text-[12px] text-muted-foreground">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" data-testid="outcome-error" className="m-0 text-[12px] text-[var(--color-risk)]">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}

function updateKindLabel(item: InboxUpdateItem): string {
  if (item.alert) return 'Soft alert'
  switch (item.feed?.kind) {
    case 'shipped':
      return 'Merged / shipped'
    case 'review':
      return 'Review'
    case 'attention':
      return 'Needs attention'
    case 'agy':
    case 'opencode':
      return 'Worker finished'
    default:
      return 'Update'
  }
}

type UpdateJump = { kind: 'session'; target: string; label: string } | { kind: 'detail'; target: string; label: string }

function updateJump(item: InboxUpdateItem): UpdateJump | null {
  if (item.feed?.targetName) {
    return { kind: 'session', target: item.feed.targetName, label: 'Open session' }
  }
  if (item.feed?.issueId) {
    return { kind: 'detail', target: item.feed.issueId, label: 'Open PR / bead' }
  }
  if (item.alert?.bead) {
    return { kind: 'detail', target: item.alert.bead, label: 'Open bead' }
  }
  return null
}

function UpdateReceipt({
  item,
  isNarrow,
  leads,
  onBack,
  onOpenSession,
  onDetail,
  onResolveAlert,
  onDiscussAlertAgy,
}: {
  item: InboxUpdateItem
  isNarrow: boolean
  leads: LeadRow[]
  onBack: () => void
  onOpenSession: (targetName: string) => void
  onDetail: (issueId: string) => void
  onResolveAlert?: (key: string) => Promise<boolean>
  onDiscussAlertAgy?: (alert: SoftAlert) => void
}) {
  const jump = updateJump(item)
  const kindLabel = updateKindLabel(item)
  const [resolving, setResolving] = useState(false)
  const alert = item.alert
  const alertKey = alert?.key ?? null
  return (
    <div data-testid="update-receipt" className="flex h-full min-h-0 flex-col overflow-y-auto bg-background">
      {isNarrow && (
        <header className="sticky top-0 z-10 flex h-11 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
          <Button type="button" variant="ghost" size="sm" onClick={onBack} data-testid="inbox-back" className="px-1.5">
            <ArrowLeft className="size-3.5" aria-hidden />
            <span>Back</span>
          </Button>
          <span className="truncate text-xs text-muted-foreground">Updates</span>
        </header>
      )}
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-5 py-5 max-sm:px-4">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <Badge variant="outline" className="text-[10.5px]">
              {kindLabel}
            </Badge>
            <span className="font-mono tabular-nums" data-testid="update-receipt-age">
              {item.age}
            </span>
            <span>{item.meta}</span>
          </div>
          <h2 className="m-0 text-[17px] leading-snug font-semibold tracking-tight text-foreground">{item.title}</h2>
        </header>

        {item.preview && (
          <p className="m-0 text-[13px] leading-relaxed text-muted-foreground">{item.preview}</p>
        )}

        <dl
          data-testid="update-receipt-fields"
          className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-lg border border-border bg-card px-3.5 py-3 text-[12px]"
        >
          <dt className="text-muted-foreground">Kind</dt>
          <dd className="m-0 min-w-0 truncate text-foreground">{kindLabel}</dd>
          <dt className="text-muted-foreground">Source</dt>
          <dd className="m-0 min-w-0 truncate text-foreground">{item.meta || '—'}</dd>
          {item.feed?.issueId && (
            <>
              <dt className="text-muted-foreground">PR / bead</dt>
              <dd className="m-0 min-w-0 truncate font-mono text-[11px] text-foreground">{item.feed.issueId}</dd>
            </>
          )}
          {item.alert && (
            <>
              <dt className="text-muted-foreground">Severity</dt>
              <dd className="m-0 min-w-0 truncate text-foreground">{item.alert.severity}</dd>
            </>
          )}
        </dl>

        {(jump || (alert && (onResolveAlert || onDiscussAlertAgy))) && (
          <div className="flex flex-wrap items-center gap-2">
            {jump && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="update-jump"
                data-jump-kind={jump.kind}
                data-jump-target={jump.target}
                onClick={() => (jump.kind === 'session' ? onOpenSession(jump.target) : onDetail(jump.target))}
              >
                <ExternalLink className="size-3.5" aria-hidden />
                <span>{jump.label}</span>
              </Button>
            )}
            {alert && onDiscussAlertAgy && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] text-[var(--color-accent-ink)] hover:border-[var(--accent-color-border)] hover:bg-[var(--accent-bg)] hover:text-foreground"
                data-testid="update-discuss-agy-alert"
                title={`Discuss with ${repoDisplayName(alert.repo || 'workspace', leads)} · agy`}
                onClick={() => onDiscussAlertAgy(alert)}
              >
                <MessageSquare className="size-3.5" aria-hidden />
                <span>Discuss with {repoDisplayName(alert.repo || 'workspace', leads)} · agy</span>
              </Button>
            )}
            {alertKey && onResolveAlert && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="border-[var(--attn-border)] bg-[var(--attn-bg)] text-[var(--color-attn)] hover:bg-[var(--attn-bg)] hover:text-foreground"
                data-testid="update-resolve-alert"
                data-alert-key={alertKey}
                disabled={resolving}
                onClick={() => {
                  setResolving(true)
                  void onResolveAlert(alertKey).finally(() => setResolving(false))
                }}
              >
                <Check className="size-3.5" aria-hidden />
                <span>Resolve</span>
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** Phone Back header shared by the non-gate reading panes. */
function PaneHeader({
  label,
  isNarrow,
  onBack,
  children,
}: {
  label: string
  isNarrow: boolean
  onBack: () => void
  children?: ReactNode
}) {
  if (!isNarrow) return null
  return (
    <header className="sticky top-0 z-10 flex h-11 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
      <Button type="button" variant="ghost" size="sm" onClick={onBack} data-testid="inbox-back" className="px-1.5">
        <ArrowLeft className="size-3.5" aria-hidden />
        <span>Back</span>
      </Button>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{children ?? label}</span>
    </header>
  )
}

/** One track of the brief's repo, linking to its own issues on the Issues view. */
function BriefTrackLink({ row }: { row: ReturnType<typeof briefTracks>[number] }) {
  return (
    <a
      href={row.href}
      data-testid="brief-track"
      data-track-id={row.id}
      className="flex min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-[12.5px] leading-5 text-foreground no-underline transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <span
        className={cn(
          'size-2 shrink-0 rounded-full',
          row.tone === 'live' && 'bg-[var(--color-live)]',
          row.tone === 'attn' && 'bg-[var(--color-attn)]',
          row.tone === 'risk' && 'bg-destructive',
          row.tone === 'muted' && 'bg-muted-foreground/45',
        )}
        data-tone={row.tone}
        aria-hidden
      />
      <span className="min-w-0 flex-1 truncate">{row.name}</span>
      {row.status && <span className="shrink-0 text-[11px] whitespace-nowrap tabular-nums text-muted-foreground">{row.status}</span>}
    </a>
  )
}

function BriefPane({
  item,
  isNarrow,
  refreshing,
  refreshError,
  leads,
  onBack,
  onRefresh,
}: {
  item: InboxBriefItem
  isNarrow: boolean
  refreshing: boolean
  refreshError?: string
  leads: LeadRow[]
  onBack: () => void
  onRefresh?: () => void
}) {
  const product = item.product
  const stale = briefStale(product)
  const briefClock = formatBriefTime(product.updated_at)
  const tracks = briefTracks(product)
  const name = resolveProductDisplayName(item.repo, [product], leads)
  // Exactly what the Listen control reads aloud. Its SHA is the cache key, so a briefing that
  // did not change is synthesised once.
  const readback = briefReadbackText({
    name,
    headline: product.headline,
    tracks: tracks.map((t) => ({ name: t.name, status: t.status })),
    merged: product.merged_24h,
    closed: product.closed_24h,
  })
  const clock = refreshing
    ? `Brief · ${briefClock} · writing new brief…`
    : stale
      ? `Brief · ${briefClock} · daily run missed`
      : product.updated_at
        ? `Brief · ${briefClock}`
        : 'Brief · not yet generated'

  return (
    <div data-testid="brief-pane" data-repo={item.repo} className="flex h-full min-h-0 flex-col overflow-y-auto bg-background">
      <PaneHeader label={name} isNarrow={isNarrow} onBack={onBack}>
        {name}
      </PaneHeader>
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-5 py-5 max-sm:px-4">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <Badge variant="outline" className="text-[10.5px]">
              Briefing
            </Badge>
            <span
              data-testid="brief-clock"
              data-stale={stale ? 'true' : undefined}
              className={cn('tabular-nums', stale && !refreshing ? 'text-[var(--color-attn)]' : 'text-muted-foreground')}
              title={formatPTTooltip(product.updated_at) || 'Daily auto-brief at 6:15 AM PT'}
            >
              {clock}
            </span>
            {!refreshing && !refreshError && product.deltas_since_summary > 0 && (
              <span data-testid="brief-deltas">· {product.deltas_since_summary} updates since</span>
            )}
          </div>
          <h2 className="m-0 text-[19px] leading-snug font-semibold tracking-tight text-foreground">
            <span data-testid="brief-name">{name}</span>
            {product.is_platform && (
              <span className="ml-2 align-middle text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">Platform</span>
            )}
          </h2>
          <ListenButton surface="brief" text={readback} className="-ml-1" />
          {onRefresh && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="brief-refresh"
                aria-label={`Refresh ${name} brief`}
                disabled={refreshing}
                onClick={onRefresh}
              >
                {refreshing ? <RefreshCw size={12} className="motion-safe:animate-spin" aria-hidden /> : <ScrollText size={12} aria-hidden />}
                <span>{refreshing ? 'Refreshing…' : 'Refresh brief'}</span>
              </Button>
              {refreshError && !refreshing && (
                <span className="inline-flex items-center gap-1 text-[12px] text-[var(--color-risk)]" data-testid="brief-refresh-error">
                  Couldn&apos;t refresh
                  <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-[var(--color-risk)] underline hover:opacity-80"
                    onClick={onRefresh}
                  >
                    Retry
                  </button>
                </span>
              )}
            </div>
          )}
        </header>

        <p
          data-testid="brief-headline"
          className={cn('m-0 text-[14px] leading-6 text-foreground transition-opacity', refreshing && 'opacity-60')}
        >
          {product.headline || 'No brief published yet.'}
        </p>

        <section aria-label="Track scopes" className="flex flex-col gap-0.5">
          <h3 className="m-0 px-2 pb-1 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">Tracks</h3>
          {tracks.length === 0 ? (
            <p data-testid="brief-tracks-empty" className="m-0 px-2 py-1 text-[12px] text-muted-foreground">
              No active tracks right now.
            </p>
          ) : (
            <div data-testid="brief-tracks" className="flex flex-col rounded-lg border border-border bg-card p-1">
              {tracks.map((row) => (
                <BriefTrackLink key={row.id} row={row} />
              ))}
            </div>
          )}
        </section>

        <p className="m-0 text-[11.5px] leading-5 text-muted-foreground">
          {product.merged_24h} {product.merged_24h === 1 ? 'PR' : 'PRs'} today · {product.closed_24h} closed
        </p>
      </div>
    </div>
  )
}

function ArtifactPane({
  item,
  isNarrow,
  onBack,
  onOpenSession,
  onWidgetChoice,
  review,
  onOpenReview,
}: {
  item: InboxArtifactItem
  isNarrow: boolean
  onBack: () => void
  onOpenSession: (targetName: string) => void
  onWidgetChoice?: InboxWidgetChoiceHandler
  /** The review this artifact's session owns, or null. */
  review: ArtifactManifest | null
  onOpenReview?: (artifactId: string) => void
}) {
  const meta = artifactMeta(item)
  return (
    <div data-testid="artifact-pane" data-key={item.key} className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <PaneHeader label={artifactHeadline(item)} isNarrow={isNarrow} onBack={onBack}>
        {artifactHeadline(item)}
      </PaneHeader>
      <div data-testid="artifact-scroll" className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-5 max-sm:px-4">
        <header className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <Badge variant="outline" className="text-[10.5px]">
              Discussion artifact
            </Badge>
            <span className="font-mono tabular-nums">{meta.age}</span>
            <span>·</span>
            <span className="min-w-0 truncate" data-testid="artifact-session">
              {meta.repo} · {meta.harness}
            </span>
          </div>
          <h2 data-testid="artifact-title" className="m-0 text-[17px] leading-snug font-semibold tracking-tight text-foreground">
            {artifactHeadline(item)}
          </h2>
          <p className="m-0 text-[12px] leading-5 text-muted-foreground">
            A session widget, never a gate. Replying sends a normal message to the session.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <OpenReviewAction
              review={onOpenReview ? review : null}
              onOpenReview={onOpenReview ?? noop}
              testId="artifact-pane-open-review"
            />
            {item.sessionUrl ? (
              <Button type="button" variant="outline" size="sm" data-testid="artifact-open-session" onClick={() => onOpenSession(item.targetName)}>
                <ExternalLink className="size-3.5" aria-hidden />
                <span>Open session</span>
              </Button>
            ) : null}
          </div>
        </header>
        <WidgetList
          widgets={item.widgets.map((w) => w.widget)}
          onWidgetChoice={onWidgetChoice ? (selection) => onWidgetChoice(item, selection) : undefined}
        />
      </div>
    </div>
  )
}

export function UnifiedInboxPane({
  selected,
  isNarrow,
  ask,
  refreshingBriefs,
  briefRefreshErrors,
  leads = [],
  onBack,
  onOpenSession,
  onDetail,
  onRefreshBrief,
  onResolveAlert,
  onDiscussAlertAgy,
  onWidgetChoice,
  reviewLinks,
  onOpenReview,
}: UnifiedInboxPaneProps) {
  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"
      data-testid="inbox-reading-pane"
      aria-label="Reading pane"
    >
      {selected.kind === 'outcome' ? (
        <OutcomePane key={selected.item.key} item={selected.item} isNarrow={isNarrow} onBack={onBack} />
      ) : selected.kind === 'update' ? (
        <UpdateReceipt
          item={selected.item}
          isNarrow={isNarrow}
          leads={leads}
          onBack={onBack}
          onOpenSession={onOpenSession}
          onDetail={onDetail}
          onResolveAlert={onResolveAlert}
          onDiscussAlertAgy={onDiscussAlertAgy}
        />
      ) : selected.kind === 'brief' ? (
        <BriefPane
          item={selected.item}
          isNarrow={isNarrow}
          refreshing={refreshingBriefs?.has(selected.item.repo) ?? false}
          refreshError={briefRefreshErrors?.[selected.item.repo]}
          leads={leads}
          onBack={onBack}
          onRefresh={onRefreshBrief ? () => onRefreshBrief(selected.item.repo) : undefined}
        />
      ) : selected.kind === 'artifact' ? (
        <ArtifactPane
          key={selected.item.key}
          item={selected.item}
          isNarrow={isNarrow}
          onBack={onBack}
          onOpenSession={onOpenSession}
          onWidgetChoice={onWidgetChoice}
          review={reviewLinks ? reviewForInboxItem(reviewLinks, selected.item) : null}
          onOpenReview={onOpenReview}
        />
      ) : selected.kind === 'gate' ? (
        <div className="h-full min-h-0 min-w-0 overflow-hidden">{ask}</div>
      ) : (
        <div className="flex h-full items-center justify-center px-6 text-[12.5px] text-muted-foreground">
          Select an item from the list.
        </div>
      )}
    </section>
  )
}
