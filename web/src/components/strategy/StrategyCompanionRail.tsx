import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  assessStrategyOutcome,
  getStrategyIndex,
  getStrategyOverview,
  getStrategyTopic,
  listArtifacts,
  setStrategyOutcomeState,
} from '../../api'
import type { ArtifactManifest } from '../../lib/artifactsGallery'
import type {
  AcceptedOutcomeRow,
  StrategyIndexResponse,
  StrategyOverviewResponse,
  StrategyTopicResponse,
} from '../../types'
import {
  buildOutcomeItems,
  founderOutcomeState,
  mergeOutcomeItemsWithOverrides,
  outcomeEvidenceLink,
  outcomeMutationReadStates,
  outcomeReadOverridesEqual,
  outcomeReaderStates,
  outcomeSpecLink,
  pruneOutcomeReadOverrides,
  type InboxOutcomeItem,
  type OutcomeReadOverrideMap,
} from '../../inbox/inboxUnifiedModel'
import type { StrategySection } from '../../app/route'
import { ArtifactSidePane } from '../artifacts/ArtifactSidePane'
import {
  buildStrategyDiscussions,
  buildStrategyTopic,
  isDisposableStrategyRecord,
  normalizeStrategyHome,
  strategyPlainExcerpt,
  strategyPlainText,
  strategySourcesDetails,
  type StrategyDiscussionEntryView,
  type StrategyTopicView,
} from './strategyModel'
import { normalizeStrategyIndex, type StrategyIndexEntryView } from './strategyIndexModel'

export type StrategyCompanionTab = 'discussions' | 'artifacts' | 'decisions'

export const STRATEGY_COMPANION_TABS: ReadonlyArray<{ id: StrategyCompanionTab; label: string }> = [
  { id: 'discussions', label: 'Discussions' },
  { id: 'artifacts', label: 'Artifacts' },
  { id: 'decisions', label: 'Decisions' },
]

const TOPIC_TIMEOUT_MS = 12000

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  }) as Promise<T>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function stringList(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

/**
 * Only artifacts explicitly shared with Strategy are eligible for the companion
 * rail. Private message-derived widgets are never selected or rendered here.
 */
export function isExplicitlySharedStrategyArtifact(raw: unknown): raw is ArtifactManifest {
  const manifest = asRecord(raw)
  if (!manifest) return false
  const id = typeof manifest.id === 'string' ? manifest.id.trim() : ''
  const title = typeof manifest.title === 'string' ? manifest.title.trim() : ''
  if (!id || !title || !Array.isArray(manifest.files) || manifest.files.length === 0) return false
  const strategyMeta = asRecord(manifest.strategy)
  const sharing = asRecord(manifest.sharing) || asRecord(manifest.share)
  if (manifest.shared === true || manifest.strategy_shared === true) return true
  if (strategyMeta && strategyMeta.shared === true) return true
  if (sharing && (sharing.strategy === true || sharing.shared === true)) return true
  const visibility = typeof manifest.visibility === 'string' ? manifest.visibility.trim().toLowerCase() : ''
  if (visibility === 'shared' || visibility === 'strategy') return true
  const scope = typeof manifest.scope === 'string' ? manifest.scope.trim().toLowerCase() : ''
  if (scope === 'strategy' || scope === 'shared') return true
  const audience = [...stringList(manifest.shared_with), ...stringList(manifest.sharedWith), ...stringList(manifest.audience)]
    .map((item) => item.trim().toLowerCase())
  if (audience.some((item) => item === 'strategy' || item === 'companion' || item === 'shared')) return true
  const tags = stringList(manifest.tags).map((item) => item.trim().toLowerCase())
  if (tags.some((item) => item === 'strategy' || item === 'strategy-shared' || item === 'shared')) return true
  return false
}

export function selectSharedStrategyArtifacts(raw: unknown): ArtifactManifest[] {
  const listing = Array.isArray(raw)
    ? raw
    : asRecord(raw) && Array.isArray(asRecord(raw)?.artifacts)
      ? (asRecord(raw)?.artifacts as unknown[])
      : []
  const seen = new Set<string>()
  const out: ArtifactManifest[] = []
  for (const item of listing) {
    if (!isExplicitlySharedStrategyArtifact(item)) continue
    if (seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

function artifactVersionLabel(manifest: ArtifactManifest): string {
  const record = manifest as unknown as Record<string, unknown>
  const version = record.version
  if (typeof version === 'string' && version.trim()) return version.trim()
  if (typeof version === 'number' && Number.isFinite(version)) return String(version)
  const createdAt = manifest.createdAt || ''
  return createdAt ? `Shared ${createdAt}` : 'Shared version'
}

export interface StrategyCompanionDiscussionState {
  entries: readonly StrategyDiscussionEntryView[]
  loading?: boolean
  error?: string | null
  onRetry?: () => void
  pendingTopicIds?: readonly string[]
  topicErrors?: Record<string, string | undefined>
  onRetryTopic?: (topicId: string) => void
  checkpoints?: Record<string, number | null>
  onSetCheckpoint?: (topicId: string, revision: number | null) => void
  onOpenTopic?: (topicId: string) => void
}

export interface StrategyCompanionArtifactState {
  items: readonly ArtifactManifest[]
  loading?: boolean
  error?: string | null
  onRetry?: () => void
  selectedId?: string | null
  onSelect?: (artifactId: string) => void
  onClose?: () => void
  viewportWidth?: number
}

export interface StrategyCompanionDecisionState {
  entries: readonly StrategyIndexEntryView[]
  loading?: boolean
  error?: string | null
  onRetry?: () => void
}

export interface StrategyCompanionOutcomeState {
  items: readonly InboxOutcomeItem[]
  /** Bead id or outcome key to focus (deep link `?outcome=`). */
  focusedId?: string
  readerLabels?: Record<string, string>
  loading?: boolean
  error?: string | null
  onRetry?: () => void
}

export interface StrategyCompanionRailViewProps {
  activeTab?: StrategyCompanionTab
  onTabChange?: (tab: StrategyCompanionTab) => void
  collapsed?: boolean
  onToggleCollapsed?: () => void
  discussions: StrategyCompanionDiscussionState
  artifacts: StrategyCompanionArtifactState
  decisions: StrategyCompanionDecisionState
  /** Accepted outcomes shown above the decisions list; routine outcomes never appear. */
  outcomes?: StrategyCompanionOutcomeState
  /** Route-driven section: decisions/research swap the full views into the rail. */
  section?: StrategySection
  /** Active topic renders the topic reader inside the Discussions tab. */
  topicId?: string
  discussionsView?: ReactNode
  decisionsView?: ReactNode
  researchView?: ReactNode
}

function SourcesDetails({ items, testId }: { items: readonly string[]; testId: string }) {
  const unique = Array.from(new Set(items.map((item) => item.trim()).filter(Boolean)))
  if (!unique.length) return null
  return (
    <details data-testid={testId} className="mt-1 min-w-0 text-[11px] text-muted-foreground">
      <summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground">
        Sources &amp; details
      </summary>
      <ul className="mt-1 flex min-w-0 flex-col gap-0.5 break-all">
        {unique.map((item, index) => (
          <li key={`${testId}-${index}`}>{item}</li>
        ))}
      </ul>
    </details>
  )
}

function SectionShell({
  section,
  loading,
  error,
  empty,
  emptyCopy,
  onRetry,
  children,
}: {
  section: StrategyCompanionTab
  loading?: boolean
  error?: string | null
  empty?: boolean
  emptyCopy?: string
  onRetry?: () => void
  children: ReactNode
}) {
  return (
    <section
      data-testid="strategy-companion-section"
      data-section={section}
      data-loading={loading ? 'true' : 'false'}
      data-error={error ? 'true' : 'false'}
      className="flex min-w-0 flex-col gap-2"
    >
      {error ? (
        <div role="alert" data-testid={`strategy-companion-error-${section}`} className="rounded-md border border-border bg-card p-2.5 text-[11px]">
          <p className="text-foreground">{error}</p>
          {onRetry ? (
            <button
              type="button"
              data-testid={`strategy-companion-retry-${section}`}
              onClick={onRetry}
              className="mt-1.5 min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              Retry {section}
            </button>
          ) : null}
        </div>
      ) : null}
      {loading && !error ? (
        <p data-testid={`strategy-companion-loading-${section}`} role="status" className="text-[11px] text-muted-foreground">
          Loading {section}…
        </p>
      ) : null}
      {empty && !loading && !error ? (
        <p data-testid={`strategy-companion-empty-${section}`} role="status" className="text-[11px] text-muted-foreground">
          {emptyCopy || `No ${section} yet.`}
        </p>
      ) : null}
      {children}
    </section>
  )
}

function CompanionDiscussionsPanel({
  state,
}: {
  state: StrategyCompanionDiscussionState
}) {
  const pending = new Set(state.pendingTopicIds || [])
  const entries = state.entries.filter((entry) => !isDisposableStrategyRecord(entry.id, entry.title, entry.alias))
  return (
    <SectionShell
      section="discussions"
      loading={state.loading && entries.length === 0}
      error={state.error}
      onRetry={state.onRetry}
      empty={entries.length === 0}
      emptyCopy="No shared discussions yet. Nothing is invented to fill the space."
    >
      <ul data-testid="strategy-companion-discussion-list" className="flex min-w-0 flex-col gap-2">
        {entries.map((entry) => {
          const isPending = entry.state === 'pending' || pending.has(entry.id)
          const topicError = state.topicErrors?.[entry.id]
          const failed = entry.state === 'error' || !!topicError
          const openTopic = () => state.onOpenTopic?.(entry.id)
          const headline = entry.headline || entry.title
          const takeaway = entry.takeaway || entry.synthesisSummary
          const sourceItems = [
            entry.id,
            entry.alias && entry.alias !== entry.id ? entry.alias : '',
            ...(entry.sourcesDetails || []),
          ]
          return (
            <li key={entry.id} className="min-w-0">
              <article
                data-testid="strategy-companion-discussion"
                data-topic-id={entry.id}
                data-state={isPending ? 'pending' : entry.state}
                className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-card p-2.5"
              >
                <header className="flex min-w-0 items-start justify-between gap-2">
                  <h3 data-testid="strategy-companion-discussion-headline" className="min-w-0 break-words text-[12px] font-semibold text-foreground">
                    {headline}
                  </h3>
                  <span
                    data-testid="strategy-companion-discussion-state"
                    className="shrink-0 rounded-sm border border-border bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground"
                  >
                    {isPending ? 'Loading topic…' : failed ? 'Topic could not be loaded' : entry.stateLabel}
                  </span>
                </header>
                {isPending ? (
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    <span data-testid="strategy-companion-discussion-replies">Pending replies — topic details are still loading.</span>
                    {state.onRetryTopic ? (
                      <button
                        type="button"
                        data-testid="strategy-companion-retry-topic"
                        onClick={() => state.onRetryTopic?.(entry.id)}
                        className="min-h-7 cursor-pointer rounded-md border border-border bg-background px-2 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        Retry topic
                      </button>
                    ) : null}
                  </div>
                ) : failed ? (
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    <span data-testid="strategy-companion-discussion-replies">Replies unavailable</span>
                    {state.onRetryTopic ? (
                      <button
                        type="button"
                        data-testid="strategy-companion-retry-topic"
                        onClick={() => state.onRetryTopic?.(entry.id)}
                        className="min-h-7 cursor-pointer rounded-md border border-border bg-background px-2 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        Retry topic
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <p data-testid="strategy-companion-discussion-takeaway" className="break-words text-[11px] text-foreground">
                    {takeaway}
                  </p>
                )}
                {!isPending && !failed ? (
                  <p data-testid="strategy-companion-discussion-participants" className="text-[11px] text-muted-foreground">
                    {entry.participants.length
                      ? entry.participants.map((participant) => participant.display || participant.role).join(', ')
                      : 'No participants recorded'}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="strategy-companion-open-topic"
                    onClick={openTopic}
                    className="min-h-7 cursor-pointer rounded-md border border-border bg-background px-2 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    Open discussion
                  </button>
                </div>
                <SourcesDetails items={sourceItems} testId="strategy-companion-discussion-sources" />
              </article>
            </li>
          )
        })}
      </ul>
    </SectionShell>
  )
}

function CompanionArtifactsPanel({ state }: { state: StrategyCompanionArtifactState }) {
  const items = state.items.filter((manifest) => isExplicitlySharedStrategyArtifact(manifest))
  const selected = state.selectedId ? items.find((item) => item.id === state.selectedId) || null : null
  return (
    <SectionShell
      section="artifacts"
      loading={state.loading && items.length === 0}
      error={state.error}
      onRetry={state.onRetry}
      empty={items.length === 0}
      emptyCopy="No shared artifacts yet. Only artifacts explicitly shared with Strategy appear here."
    >
      {selected ? (
        <div data-testid="strategy-companion-artifact-pane" className="min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-[11px] font-medium text-foreground">{selected.title}</span>
            <button
              type="button"
              data-testid="strategy-companion-artifact-back"
              onClick={() => state.onClose?.()}
              className="min-h-7 cursor-pointer rounded-md border border-border bg-background px-2 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              Back to artifacts
            </button>
          </div>
          <ArtifactSidePane
            content={{ kind: 'artifact', manifest: selected }}
            viewportWidth={state.viewportWidth && state.viewportWidth > 0 ? state.viewportWidth : 1024}
            onClose={() => state.onClose?.()}
          />
        </div>
      ) : (
        <ul data-testid="strategy-companion-artifact-list" className="flex min-w-0 flex-col gap-2">
          {items.map((manifest) => (
            <li key={manifest.id} className="min-w-0">
              <article
                data-testid="strategy-companion-artifact"
                data-artifact-id={manifest.id}
                className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-card p-2.5"
              >
                <h3 data-testid="strategy-companion-artifact-title" className="break-words text-[12px] font-semibold text-foreground">
                  {manifest.title}
                </h3>
                <p className="text-[11px] text-muted-foreground">
                  {manifest.repo || 'Shared artifact'} · {artifactVersionLabel(manifest)}
                </p>
                <div>
                  <button
                    type="button"
                    data-testid="strategy-companion-artifact-open"
                    onClick={() => state.onSelect?.(manifest.id)}
                    className="min-h-7 cursor-pointer rounded-md border border-border bg-background px-2 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    Open shared version
                  </button>
                </div>
                <SourcesDetails
                  items={[manifest.id, manifest.ownerTarget, manifest.ownerHarness, manifest.createdAt, manifest.status]}
                  testId="strategy-companion-artifact-sources"
                />
              </article>
            </li>
          ))}
        </ul>
      )}
    </SectionShell>
  )
}

function companionDecisionSources(entry: StrategyIndexEntryView): string[] {
  return [
    ...strategySourcesDetails(
      entry.title,
      entry.whatItDecides,
      entry.whatItProposes,
      entry.evidence,
      entry.unknowns,
    ),
    entry.id,
    entry.source.href || '',
    entry.source.reference,
    entry.referenceBead,
    ...entry.evidence,
    ...entry.unknowns,
  ]
}

function companionDecisionTitle(entry: StrategyIndexEntryView): string {
  return strategyPlainExcerpt(entry.title, 120) || 'Untitled decision'
}

function CompanionDecisionsPanel({ state }: { state: StrategyCompanionDecisionState }) {
  const entries = state.entries.filter((entry) => !isDisposableStrategyRecord(entry.id, entry.title))
  const accepted = entries.filter((entry) => entry.status === 'accepted' || entry.status === 'superseded')
  const proposals = entries.filter((entry) => entry.status === 'proposal')
  const unknown = entries.filter((entry) => entry.status === 'unknown')
  return (
    <SectionShell
      section="decisions"
      loading={state.loading && entries.length === 0}
      error={state.error}
      onRetry={state.onRetry}
      empty={entries.length === 0}
      emptyCopy="No decisions or proposals recorded yet."
    >
      {accepted.length ? (
        <div data-testid="strategy-companion-decisions-accepted" className="flex min-w-0 flex-col gap-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Accepted decisions</h3>
          <ul className="flex min-w-0 flex-col gap-2">
            {accepted.map((entry) => (
              <li key={entry.id || entry.anchor} className="min-w-0">
                <article
                  data-testid="strategy-companion-decision"
                  data-entry-status={entry.status}
                  className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-card p-2.5"
                >
                  <header className="flex min-w-0 flex-wrap items-start justify-between gap-1.5">
                    <h4 data-testid="strategy-companion-decision-title" className="break-words text-[12px] font-semibold text-foreground">
                      {companionDecisionTitle(entry)}
                    </h4>
                    <span className="rounded-sm border border-border bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {entry.statusLabel}
                    </span>
                  </header>
                  <p className="break-words text-[11px] text-foreground">
                    {strategyPlainText(entry.whatItDecides) || 'Decision text not recorded.'}
                  </p>
                  <SourcesDetails
                    items={companionDecisionSources(entry)}
                    testId="strategy-companion-decision-sources"
                  />
                </article>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {proposals.length ? (
        <div data-testid="strategy-companion-decisions-proposals" className="flex min-w-0 flex-col gap-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Proposals (not accepted)</h3>
          <ul className="flex min-w-0 flex-col gap-2">
            {proposals.map((entry) => (
              <li key={entry.id || entry.anchor} className="min-w-0">
                <article
                  data-testid="strategy-companion-proposal"
                  data-entry-status="proposal"
                  className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-card p-2.5"
                >
                  <h4 className="break-words text-[12px] font-semibold text-foreground">{companionDecisionTitle(entry)}</h4>
                  <p className="break-words text-[11px] text-foreground">
                    {strategyPlainText(entry.whatItProposes) || 'Proposal text not recorded.'}
                  </p>
                  <SourcesDetails
                    items={companionDecisionSources(entry)}
                    testId="strategy-companion-proposal-sources"
                  />
                </article>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {unknown.length ? (
        <div data-testid="strategy-companion-decisions-unknown" className="flex min-w-0 flex-col gap-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Status unknown</h3>
          <ul className="flex min-w-0 flex-col gap-2">
            {unknown.map((entry) => (
              <li key={entry.id || entry.anchor} className="min-w-0">
                <article data-testid="strategy-companion-unknown" className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-card p-2.5">
                  <h4 className="break-words text-[12px] font-semibold text-foreground">{companionDecisionTitle(entry)}</h4>
                  <p className="break-words text-[11px] text-muted-foreground">
                    {strategyPlainText(entry.whatItDecides) || strategyPlainText(entry.whatItProposes) || 'Not recorded.'}
                  </p>
                  <SourcesDetails
                    items={companionDecisionSources(entry)}
                    testId="strategy-companion-unknown-sources"
                  />
                </article>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </SectionShell>
  )
}

function outcomeReaderLabel(labels: Record<string, string> | undefined, reader: string): string {
  const raw = String(reader || '').trim()
  if (!raw) return ''
  return labels?.[raw.toLowerCase()] || raw
}

function outcomeRailStateLabel(state: string): string {
  if (state === 'review_later') return 'review later'
  return state
}

/**
 * Accepted outcomes inside the shared third pane. Urgent rows (Red Zone /
 * invalidated premise) sit above High rows. Each non-founder reader keeps an
 * independent badge; asking for an independent assessment is always explicit.
 */
function CompanionOutcomesPanel({ state }: { state: StrategyCompanionOutcomeState }) {
  const [overrides, setOverrides] = useState<OutcomeReadOverrideMap>({})
  useEffect(() => {
    setOverrides((current) => {
      const next = pruneOutcomeReadOverrides(current, state.items)
      return outcomeReadOverridesEqual(current, next) ? current : next
    })
  }, [state.items])
  const rows = useMemo(
    () => mergeOutcomeItemsWithOverrides(state.items, overrides),
    [state.items, overrides],
  )
  const focusedKey = useMemo(() => {
    const target = String(state.focusedId || '').trim()
    if (!target) return ''
    const match = state.items.find(
      (item) => item.bead === target || item.outcomeKey === target || item.key === target,
    )
    return match?.key || ''
  }, [state.items, state.focusedId])
  const [selectedKey, setSelectedKey] = useState(() => focusedKey || state.items[0]?.key || '')
  useEffect(() => {
    if (focusedKey) setSelectedKey(focusedKey)
  }, [focusedKey])
  const [stateBusy, setStateBusy] = useState(false)
  const [assessBusy, setAssessBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [assessment, setAssessment] = useState('')
  const [error, setError] = useState('')
  const ordered = useMemo(
    () => [...rows].sort((a, b) => (a.priority === b.priority ? 0 : a.priority === 'urgent' ? -1 : 1)),
    [rows],
  )
  const selected =
    ordered.find((item) => item.key === selectedKey) ||
    ordered.find((item) => item.key === focusedKey) ||
    ordered[0] ||
    null

  const markState = async (item: InboxOutcomeItem, nextState: 'reviewed' | 'review_later') => {
    setStateBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await setStrategyOutcomeState(item.bead || item.outcomeKey, item.outcomeKey, nextState)
      const responseStates = outcomeMutationReadStates(response, item, { reader: 'founder', state: nextState })
      setOverrides((current) => ({
        ...current,
        [item.outcomeKey]: { ...(current[item.outcomeKey] || {}), ...responseStates },
      }))
      setNotice(nextState === 'review_later' ? 'Saved for later.' : 'Marked reviewed.')
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not update the accepted outcome state.')
    } finally {
      setStateBusy(false)
    }
  }

  const askAssessment = async (item: InboxOutcomeItem) => {
    setAssessBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await assessStrategyOutcome(item.bead || item.outcomeKey, item.outcomeKey)
      const delivered = typeof response.delivered === 'number' ? response.delivered : 0
      const invited = typeof response.invited === 'number' ? response.invited : 0
      const text =
        delivered > 0
          ? `Independent assessment requested (${delivered} delivered).`
          : invited > 0
            ? 'Independent assessment requested; delivery is pending.'
            : 'No connected strategist could be reached for an independent assessment.'
      setAssessment(text)
      setNotice(text)
    } catch (err) {
      setError(
        err instanceof Error && err.message ? err.message : 'Could not request an independent assessment.',
      )
    } finally {
      setAssessBusy(false)
    }
  }

  return (
    <section
      data-testid="strategy-companion-outcomes"
      className="mb-2 flex min-w-0 flex-col gap-2 border-b border-border pb-2"
    >
      <header className="flex min-w-0 items-center justify-between gap-2">
        <h3 className="m-0 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
          Accepted outcomes
        </h3>
        <span
          data-testid="strategy-companion-outcomes-count"
          className="font-mono text-[10px] text-muted-foreground"
        >
          {rows.length}
        </span>
      </header>
      {state.loading && rows.length === 0 ? (
        <p
          role="status"
          data-testid="strategy-companion-outcomes-loading"
          className="m-0 text-[11px] text-muted-foreground"
        >
          Loading accepted outcomes…
        </p>
      ) : null}
      {state.error ? (
        <div
          role="alert"
          data-testid="strategy-companion-outcomes-error"
          className="rounded-md border border-border bg-card p-2.5 text-[11px]"
        >
          <p className="m-0 text-foreground">{state.error}</p>
          {state.onRetry ? (
            <button
              type="button"
              data-testid="strategy-companion-outcomes-retry"
              onClick={state.onRetry}
              className="mt-1.5 min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              Retry outcomes
            </button>
          ) : null}
        </div>
      ) : null}
      {rows.length === 0 && !state.loading && !state.error ? (
        <p
          role="status"
          data-testid="strategy-companion-outcomes-empty"
          className="m-0 text-[11px] text-muted-foreground"
        >
          No urgent or high-priority accepted outcomes.
        </p>
      ) : null}
      {ordered.length > 0 ? (
        <ul data-testid="strategy-companion-outcome-list" className="m-0 flex min-w-0 list-none flex-col gap-2 p-0">
          {ordered.map((item) => {
            const active = selected?.key === item.key
            const urgent = item.priority === 'urgent'
            const focused = item.key === focusedKey
            const readerStates = outcomeReaderStates(item)
            const founderState = founderOutcomeState(item)
            const specLink = outcomeSpecLink(item.outcomeSpecRef)
            const evidenceRows = item.evidence.map((entry) => ({ entry, link: outcomeEvidenceLink(entry) }))
            return (
              <li key={item.key} className="min-w-0">
                <article
                  data-testid="strategy-companion-outcome"
                  data-outcome-key={item.outcomeKey}
                  data-bead={item.bead}
                  data-priority={item.priority}
                  data-focused={focused ? 'true' : undefined}
                  data-selected={active ? 'true' : undefined}
                  className={
                    urgent
                      ? active
                        ? 'flex min-w-0 flex-col gap-2 rounded-md border border-[var(--risk-border)] bg-muted p-2.5'
                        : 'flex min-w-0 flex-col gap-2 rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] p-2.5'
                      : active
                        ? 'flex min-w-0 flex-col gap-2 rounded-md border border-border bg-muted p-2.5'
                        : 'flex min-w-0 flex-col gap-2 rounded-md border border-border bg-card p-2.5'
                  }
                >
                  <button
                    type="button"
                    data-testid="strategy-companion-outcome-select"
                    onClick={() => setSelectedKey(item.key)}
                    className="flex min-w-0 cursor-pointer flex-col gap-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <span className="flex min-w-0 items-start gap-1.5">
                      <span
                        data-testid="strategy-companion-outcome-tier"
                        className={
                          urgent
                            ? 'shrink-0 rounded-sm border border-[var(--risk-border)] px-1.5 py-0.5 text-[10px] text-[var(--color-risk)]'
                            : 'shrink-0 rounded-sm border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground'
                        }
                      >
                        {urgent ? 'Urgent' : 'High priority'}
                      </span>
                      <span
                        data-testid="strategy-companion-outcome-title"
                        className="min-w-0 flex-1 break-words text-[12px] leading-4 font-semibold text-foreground"
                      >
                        {item.title}
                      </span>
                    </span>
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
                      <span>{item.modeLabel}</span>
                      {item.bead ? (
                        <>
                          <span aria-hidden>·</span>
                          <span className="font-mono">{item.bead}</span>
                        </>
                      ) : null}
                    </span>
                  </button>
                  {readerStates.length > 0 ? (
                    <div
                      data-testid="strategy-companion-outcome-readers"
                      className="flex min-w-0 flex-wrap items-center gap-1"
                    >
                      {readerStates.map(({ reader, state: readerState }) => {
                        const label = outcomeReaderLabel(state.readerLabels, reader)
                        return (
                          <span
                            key={reader}
                            data-testid="strategy-companion-outcome-reader"
                            data-reader={reader}
                            data-state={readerState}
                            className={
                              readerState === 'unread'
                                ? 'rounded-full border border-[var(--color-attn)] px-1.5 text-[10px] leading-4 text-[var(--color-attn)]'
                                : 'rounded-full border border-border px-1.5 text-[10px] leading-4 text-muted-foreground'
                            }
                          >
                            {readerState === 'unread'
                              ? `${label} unread`
                              : `${label} · ${outcomeRailStateLabel(readerState)}`}
                          </span>
                        )
                      })}
                    </div>
                  ) : null}
                  {founderState ? (
                    <span
                      data-testid="strategy-companion-outcome-founder-state"
                      data-state={founderState}
                      className="w-fit rounded-full border border-border px-1.5 text-[10px] leading-4 text-muted-foreground"
                    >
                      Founder · {founderState === 'review_later' ? 'review later' : 'reviewed'}
                    </span>
                  ) : null}
                  {active ? (
                    <div data-testid="strategy-companion-outcome-detail" className="flex min-w-0 flex-col gap-2 text-[11px]">
                      <div data-testid="strategy-companion-outcome-requested" className="flex min-w-0 flex-col gap-0.5">
                        <h4 className="m-0 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                          Requested
                        </h4>
                        <p className="m-0 break-words leading-relaxed whitespace-pre-wrap text-foreground">
                          {item.requested || '—'}
                        </p>
                      </div>
                      <div data-testid="strategy-companion-outcome-delivered" className="flex min-w-0 flex-col gap-0.5">
                        <h4 className="m-0 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                          Delivered
                        </h4>
                        <p className="m-0 break-words leading-relaxed whitespace-pre-wrap text-foreground">
                          {item.delivered || '—'}
                        </p>
                      </div>
                      <div data-testid="strategy-companion-outcome-acceptance" className="flex min-w-0 flex-col gap-0.5">
                        <h4 className="m-0 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                          Independent acceptance
                        </h4>
                        <p className="m-0 break-words text-foreground">
                          Acceptor: <span className="font-mono">{item.acceptor || '—'}</span>
                        </p>
                        <p className="m-0 break-words text-foreground">
                          Build: <span className="font-mono">{item.build || '—'}</span>
                        </p>
                        <p className="m-0 break-words text-muted-foreground">
                          Lifecycle: {item.lifecycleState || 'accepted'}
                        </p>
                      </div>
                      <div data-testid="strategy-companion-outcome-spec" className="flex min-w-0 flex-col gap-0.5">
                        <h4 className="m-0 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                          Outcome spec
                        </h4>
                        {!specLink ? (
                          <p className="m-0 text-muted-foreground">No outcome spec recorded.</p>
                        ) : specLink.kind === 'text' ? (
                          <p
                            data-testid="strategy-companion-outcome-spec-text"
                            className="m-0 break-words font-mono text-foreground"
                          >
                            {specLink.text}
                          </p>
                        ) : (
                          <a
                            data-testid="strategy-companion-outcome-spec-link"
                            data-kind={specLink.kind}
                            href={specLink.href}
                            {...(specLink.kind === 'external' ? { target: '_blank', rel: 'noreferrer' } : {})}
                            className="break-words font-mono text-[var(--color-accent-ink)] underline underline-offset-2 hover:opacity-80"
                          >
                            {specLink.label}
                          </a>
                        )}
                      </div>
                      <div data-testid="strategy-companion-outcome-evidence" className="flex min-w-0 flex-col gap-0.5">
                        <h4 className="m-0 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                          Evidence
                        </h4>
                        {evidenceRows.length === 0 ? (
                          <p className="m-0 text-muted-foreground">No evidence attached yet.</p>
                        ) : (
                          <ul className="m-0 flex min-w-0 list-none flex-col gap-0.5 p-0">
                            {evidenceRows.map(({ entry, link }, index) => (
                              <li key={`${entry}:${index}`} className="min-w-0 break-words">
                                {link ? (
                                  <a
                                    data-testid="strategy-companion-outcome-evidence-link"
                                    href={link.href}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="text-[var(--color-accent-ink)] underline underline-offset-2 hover:opacity-80"
                                  >
                                    {link.label}
                                  </a>
                                ) : (
                                  <span className="text-foreground">{entry}</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div data-testid="strategy-companion-outcome-implications" className="flex min-w-0 flex-col gap-0.5">
                        <h4 className="m-0 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                          Strategic implications
                        </h4>
                        {item.implications.length === 0 ? (
                          <p className="m-0 text-muted-foreground">No strategic implications recorded.</p>
                        ) : (
                          <ul className="m-0 flex min-w-0 list-none flex-col gap-0.5 p-0">
                            {item.implications.map((entry, index) => (
                              <li key={`${entry}:${index}`} className="min-w-0 break-words text-foreground">
                                {entry}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          data-testid="strategy-companion-outcome-review-later"
                          aria-pressed={founderState === 'review_later'}
                          disabled={stateBusy}
                          onClick={() => void markState(item, 'review_later')}
                          className="min-h-7 cursor-pointer rounded-md border border-border bg-background px-2 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          Review later
                        </button>
                        <button
                          type="button"
                          data-testid="strategy-companion-outcome-mark-reviewed"
                          aria-pressed={founderState === 'reviewed'}
                          disabled={stateBusy}
                          onClick={() => void markState(item, 'reviewed')}
                          className="min-h-7 cursor-pointer rounded-md border border-border bg-background px-2 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          Mark reviewed
                        </button>
                        <button
                          type="button"
                          data-testid="strategy-companion-outcome-ask-assessment"
                          disabled={assessBusy}
                          onClick={() => void askAssessment(item)}
                          className="min-h-7 cursor-pointer rounded-md border border-border bg-background px-2 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          Ask for independent assessment
                        </button>
                      </div>
                      <p
                        role="status"
                        data-testid="strategy-companion-outcome-assessment"
                        className="m-0 text-[10.5px] text-muted-foreground"
                      >
                        {assessment || 'Independent assessment has not been requested.'}
                      </p>
                      {notice ? (
                        <p
                          role="status"
                          data-testid="strategy-companion-outcome-notice"
                          className="m-0 text-[10.5px] text-muted-foreground"
                        >
                          {notice}
                        </p>
                      ) : null}
                      {error ? (
                        <p
                          role="alert"
                          data-testid="strategy-companion-outcome-error"
                          className="m-0 text-[10.5px] text-[var(--color-risk)]"
                        >
                          {error}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              </li>
            )
          })}
        </ul>
      ) : null}
    </section>
  )
}

class CompanionSectionBoundary extends Component<
  { section: StrategyCompanionTab; resetKey: string; children: ReactNode },
  { failed: boolean; message: string }
> {
  constructor(props: { section: StrategyCompanionTab; resetKey: string; children: ReactNode }) {
    super(props)
    this.state = { failed: false, message: '' }
  }
  static getDerivedStateFromError(error: unknown) {
    return { failed: true, message: error instanceof Error && error.message ? error.message : 'Section failed to render.' }
  }
  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.failed) {
      this.setState({ failed: false, message: '' })
    }
  }
  render() {
    if (this.state.failed) {
      return (
        <div role="alert" data-testid={`strategy-companion-boundary-${this.props.section}`} className="rounded-md border border-border bg-card p-2.5 text-[11px]">
          <p className="text-foreground">This section could not be rendered.</p>
          <p className="break-words text-muted-foreground">{this.state.message}</p>
          <button
            type="button"
            onClick={() => this.setState({ failed: false, message: '' })}
            className="mt-1.5 min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            Retry section
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

export function StrategyCompanionRailView({
  activeTab = 'discussions',
  onTabChange,
  collapsed = false,
  onToggleCollapsed,
  discussions,
  artifacts,
  decisions,
  outcomes,
  section,
  topicId,
  discussionsView,
  decisionsView,
  researchView,
}: StrategyCompanionRailViewProps) {
  const tabCounts: Record<StrategyCompanionTab, string> = {
    discussions: discussions.entries.length ? String(discussions.entries.length) : '—',
    artifacts: artifacts.items.length ? String(artifacts.items.length) : '—',
    decisions: decisions.entries.length ? String(decisions.entries.length) : '—',
  }
  return (
    <aside
      data-testid="strategy-companion-rail"
      data-collapsed={collapsed ? 'true' : 'false'}
      data-active-tab={activeTab}
      aria-label="Strategy companion rail"
      className={
        collapsed
          ? 'flex h-full min-h-0 w-11 min-w-0 shrink-0 self-stretch flex-col gap-2 rounded-lg border border-border bg-background p-1.5 transition-[width]'
          : 'flex h-full min-h-0 w-full max-w-[360px] min-w-0 shrink-0 self-stretch flex-col gap-2 rounded-lg border border-border bg-background p-2.5 transition-[width] sm:w-[340px]'
      }
    >
      <header className="flex min-w-0 shrink-0 items-center justify-between gap-2">
        {!collapsed ? (
          <h2 className="min-w-0 truncate text-[12px] font-semibold tracking-tight text-foreground">Companion</h2>
        ) : null}
        <button
          type="button"
          data-testid="strategy-companion-collapse"
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand companion rail' : 'Collapse companion rail'}
          onClick={onToggleCollapsed}
          className="ml-auto inline-flex min-h-8 min-w-8 cursor-pointer items-center justify-center rounded-md border border-border bg-card px-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {collapsed ? '›' : '‹'}
        </button>
      </header>
      <div
        role="tablist"
        aria-label="Companion sections"
        data-testid="strategy-companion-tabs"
        className={
          collapsed
            ? 'flex shrink-0 flex-col gap-1'
            : 'flex min-w-0 shrink-0 flex-wrap gap-1 rounded-md border border-border bg-muted p-0.5'
        }
      >
        {STRATEGY_COMPANION_TABS.map((tab) => {
          const active = tab.id === activeTab
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`strategy-companion-tab-${tab.id}`}
              aria-selected={active}
              aria-controls="strategy-companion-panel"
              data-testid={`strategy-companion-tab-${tab.id}`}
              onClick={() => onTabChange?.(tab.id)}
              className={
                active
                  ? 'min-h-8 cursor-pointer rounded-sm border border-border bg-card px-2 text-[11px] font-medium text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
                  : 'min-h-8 cursor-pointer rounded-sm border border-transparent bg-transparent px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
              }
            >
              {collapsed ? tab.label.slice(0, 1) : tab.label}
              {!collapsed ? (
                <span data-testid={`strategy-companion-count-${tab.id}`} className="ml-1 font-mono text-[10px] text-muted-foreground">
                  {tabCounts[tab.id]}
                </span>
              ) : null}
            </button>
          )
        })}
      </div>
      {collapsed ? (
        <p data-testid="strategy-companion-collapsed-note" className="sr-only">
          Companion rail collapsed. Expand to view {activeTab}.
        </p>
      ) : (
        <div
          id="strategy-companion-panel"
          role="tabpanel"
          aria-labelledby={`strategy-companion-tab-${activeTab}`}
          className="min-h-0 min-w-0 flex-1 overflow-y-auto"
        >
          <CompanionSectionBoundary
            section={activeTab}
            resetKey={`${activeTab}:${topicId || ''}:${section || ''}`}
          >
            {activeTab === 'discussions'
              ? topicId && discussionsView !== undefined
                ? discussionsView
                : <CompanionDiscussionsPanel state={discussions} />
              : null}
            {activeTab === 'artifacts' ? <CompanionArtifactsPanel state={artifacts} /> : null}
            {activeTab === 'decisions' ? (
              <>
                {outcomes ? <CompanionOutcomesPanel state={outcomes} /> : null}
                {section === 'research' && researchView !== undefined
                  ? researchView
                  : section === 'decisions' && decisionsView !== undefined
                    ? decisionsView
                    : <CompanionDecisionsPanel state={decisions} />}
              </>
            ) : null}
          </CompanionSectionBoundary>
        </div>
      )}
    </aside>
  )
}

export interface StrategyCompanionRailProps {
  overview?: StrategyOverviewResponse | null
  index?: StrategyIndexResponse | null
  artifacts?: unknown[] | null
  initialTab?: StrategyCompanionTab
  activeTab?: StrategyCompanionTab
  onTabChange?: (tab: StrategyCompanionTab) => void
  defaultCollapsed?: boolean
  collapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  onOpenTopic?: (topicId: string) => void
  checkpoints?: Record<string, number | null>
  onSetCheckpoint?: (topicId: string, revision: number | null) => void
  topicTimeoutMs?: number
  viewportWidth?: number
  section?: StrategySection
  topicId?: string
  discussionsView?: ReactNode
  decisionsView?: ReactNode
  researchView?: ReactNode
  /** Accepted-outcome rows (`GET /api/strategy/overview` or workspace snapshot). */
  outcomes?: readonly AcceptedOutcomeRow[] | null
  /** Bead id or outcome key to focus from a deep link. */
  focusedOutcomeId?: string
  outcomesLoading?: boolean
}

export function StrategyCompanionRail({
  overview: overviewProp,
  index: indexProp,
  artifacts: artifactsProp,
  initialTab = 'discussions',
  activeTab: activeTabProp,
  onTabChange,
  defaultCollapsed = false,
  collapsed: collapsedProp,
  onCollapsedChange,
  onOpenTopic,
  checkpoints = {},
  onSetCheckpoint,
  topicTimeoutMs = TOPIC_TIMEOUT_MS,
  viewportWidth = 1024,
  section,
  topicId,
  discussionsView,
  decisionsView,
  researchView,
  outcomes: outcomesProp,
  focusedOutcomeId,
  outcomesLoading = false,
}: StrategyCompanionRailProps) {
  const [internalTab, setInternalTab] = useState<StrategyCompanionTab>(initialTab)
  const activeTab = activeTabProp ?? internalTab
  const handleTabChange = (next: StrategyCompanionTab) => {
    if (activeTabProp === undefined) setInternalTab(next)
    onTabChange?.(next)
  }
  const [internalCollapsed, setInternalCollapsed] = useState(defaultCollapsed)
  const collapsed = collapsedProp ?? internalCollapsed
  const [overview, setOverview] = useState<StrategyOverviewResponse | null>(overviewProp ?? null)
  const [overviewLoading, setOverviewLoading] = useState(overviewProp === undefined)
  const [overviewError, setOverviewError] = useState<string | null>(null)
  const [topics, setTopics] = useState<Record<string, StrategyTopicView>>({})
  const [topicErrors, setTopicErrors] = useState<Record<string, string>>({})
  const [pendingTopics, setPendingTopics] = useState<string[]>([])
  const [indexData, setIndexData] = useState<StrategyIndexResponse | null>(indexProp ?? null)
  const [indexLoading, setIndexLoading] = useState(indexProp === undefined)
  const [indexError, setIndexError] = useState<string | null>(null)
  const [artifactList, setArtifactList] = useState<ArtifactManifest[]>(() =>
    artifactsProp !== undefined && artifactsProp !== null ? selectSharedStrategyArtifacts(artifactsProp) : [],
  )
  const [artifactsLoading, setArtifactsLoading] = useState(artifactsProp === undefined)
  const [artifactsError, setArtifactsError] = useState<string | null>(null)
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const [indexTick, setIndexTick] = useState(0)
  const [artifactTick, setArtifactTick] = useState(0)
  const requestedTopics = useRef<Set<string>>(new Set())
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (overviewProp !== undefined) {
      setOverview(overviewProp)
      setOverviewLoading(false)
      return
    }
    let cancelled = false
    setOverviewLoading(true)
    setOverviewError(null)
    getStrategyOverview()
      .then((response) => {
        if (cancelled) return
        setOverview(response)
      })
      .catch((err) => {
        if (cancelled) return
        setOverviewError(errorMessage(err, 'Could not load strategy overview.'))
      })
      .finally(() => {
        if (!cancelled) setOverviewLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [overviewProp, tick])

  useEffect(() => {
    if (indexProp !== undefined) {
      setIndexData(indexProp)
      setIndexLoading(false)
      return
    }
    let cancelled = false
    setIndexLoading(true)
    setIndexError(null)
    getStrategyIndex()
      .then((response) => {
        if (cancelled) return
        setIndexData(response)
      })
      .catch((err) => {
        if (cancelled) return
        setIndexError(errorMessage(err, 'Could not load decisions index.'))
      })
      .finally(() => {
        if (!cancelled) setIndexLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [indexProp, indexTick])

  useEffect(() => {
    if (artifactsProp !== undefined) {
      setArtifactList(artifactsProp && artifactsProp !== null ? selectSharedStrategyArtifacts(artifactsProp) : [])
      setArtifactsLoading(false)
      return
    }
    let cancelled = false
    setArtifactsLoading(true)
    setArtifactsError(null)
    listArtifacts()
      .then((listing) => {
        if (cancelled) return
        setArtifactList(selectSharedStrategyArtifacts(listing))
      })
      .catch((err) => {
        if (cancelled) return
        setArtifactsError(errorMessage(err, 'Could not load shared artifacts.'))
      })
      .finally(() => {
        if (!cancelled) setArtifactsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [artifactsProp, artifactTick])

  const topicIds = useMemo(() => {
    if (!overview || overview.available !== true) return [] as string[]
    const ids = new Set<string>()
    for (const rawHome of Array.isArray(overview.homes) ? overview.homes : []) {
      const home = normalizeStrategyHome(rawHome)
      for (const topic of home.topics) {
        if (topic.id && !isDisposableStrategyRecord(topic.id, topic.title, topic.alias)) ids.add(topic.id)
      }
    }
    return [...ids].sort()
  }, [overview])

  const idsKey = topicIds.join('|')
  const topicFallbacks = useMemo(() => {
    const fallbacks: Record<string, { title?: string; alias?: string; domain?: string; status?: string }> = {}
    if (overview && overview.available === true) {
      for (const rawHome of Array.isArray(overview.homes) ? overview.homes : []) {
        const home = normalizeStrategyHome(rawHome)
        const record = asRecord(rawHome) || {}
        const domain =
          typeof record.domain === 'string' ? record.domain : typeof record.slot === 'string' ? record.slot : ''
        for (const topic of home.topics) {
          if (!topic.id || fallbacks[topic.id]) continue
          fallbacks[topic.id] = { title: topic.title, alias: topic.alias, domain, status: topic.status }
        }
      }
    }
    return fallbacks
  }, [overview])
  const topicFallbacksRef = useRef(topicFallbacks)
  topicFallbacksRef.current = topicFallbacks

  const loadTopic = useCallback(
    (id: string, fallback: { title?: string; alias?: string; domain?: string; status?: string } = {}) => {
      setPendingTopics((current) => (current.includes(id) ? current : [...current, id]))
      setTopicErrors((current) => {
        if (!(id in current)) return current
        const next = { ...current }
        delete next[id]
        return next
      })
      withTimeout(getStrategyTopic(id), topicTimeoutMs, 'Topic timed out while loading.')
        .then((response: StrategyTopicResponse) => {
          if (!mounted.current) return
          setTopics((current) => ({
            ...current,
            [id]: buildStrategyTopic(response, { ...(topicFallbacksRef.current[id] || {}), ...fallback }),
          }))
        })
        .catch((err: unknown) => {
          if (!mounted.current) return
          setTopicErrors((current) => ({ ...current, [id]: errorMessage(err, 'Could not load topic.') }))
        })
        .finally(() => {
          if (!mounted.current) return
          setPendingTopics((current) => current.filter((item) => item !== id))
        })
    },
    [topicTimeoutMs],
  )

  useEffect(() => {
    if (!idsKey) return
    for (const id of idsKey.split('|').filter(Boolean)) {
      if (requestedTopics.current.has(id)) continue
      requestedTopics.current.add(id)
      loadTopic(id, topicFallbacks[id] || {})
    }
  }, [idsKey, topicFallbacks, loadTopic])

  const retryTopic = useCallback(
    (id: string) => {
      loadTopic(id, topicFallbacksRef.current[id] || {})
    },
    [loadTopic],
  )

  const entries = useMemo(() => {
    if (!overview) return []
    return buildStrategyDiscussions(overview, topics, topicErrors).filter(
      (entry) => !isDisposableStrategyRecord(entry.id, entry.title, entry.alias),
    )
  }, [overview, topics, topicErrors])

  const decisionView = useMemo(() => normalizeStrategyIndex(indexData), [indexData])
  const decisionEntries = useMemo(
    () => decisionView.entries.filter((entry) => !isDisposableStrategyRecord(entry.id, entry.title)),
    [decisionView.entries],
  )
  const outcomeItems = useMemo(() => {
    const primary = outcomesProp && outcomesProp.length > 0 ? outcomesProp : null
    const fallback =
      overview?.accepted_outcomes && overview.accepted_outcomes.length > 0
        ? overview.accepted_outcomes
        : null
    return buildOutcomeItems(primary ?? fallback ?? outcomesProp ?? overview?.accepted_outcomes ?? [])
  }, [outcomesProp, overview])
  const outcomeReaderLabels = useMemo(() => {
    const labels: Record<string, string> = {}
    const add = (entry: unknown) => {
      if (!entry || typeof entry !== 'object') return
      const row = entry as Record<string, unknown>
      const role = typeof row.role === 'string' ? row.role.trim().toLowerCase() : ''
      const display = typeof row.display === 'string' ? row.display.trim() : ''
      if (role && display) labels[role] = display
    }
    for (const entry of overview?.participants ?? []) add(entry)
    for (const entry of overview?.collaborators ?? []) add(entry)
    return labels
  }, [overview])
  const outcomeState: StrategyCompanionOutcomeState | undefined =
    outcomeItems.length > 0 || focusedOutcomeId || outcomesLoading || overviewError
      ? {
          items: outcomeItems,
          focusedId: focusedOutcomeId,
          readerLabels: outcomeReaderLabels,
          loading: outcomesLoading || overviewLoading,
          error: outcomeItems.length === 0 ? overviewError : null,
          onRetry: () => setTick((value) => value + 1),
        }
      : undefined

  const toggleCollapsed = () => {
    const next = !collapsed
    if (collapsedProp === undefined) setInternalCollapsed(next)
    onCollapsedChange?.(next)
  }

  return (
    <StrategyCompanionRailView
      activeTab={activeTab}
      onTabChange={handleTabChange}
      collapsed={collapsed}
      onToggleCollapsed={toggleCollapsed}
      discussions={{
        entries,
        loading: overviewLoading || pendingTopics.length > 0,
        error: overviewError,
        onRetry: () => setTick((value) => value + 1),
        pendingTopicIds: pendingTopics,
        topicErrors,
        onRetryTopic: retryTopic,
        checkpoints,
        onSetCheckpoint,
        onOpenTopic,
      }}
      artifacts={{
        items: artifactList,
        loading: artifactsLoading,
        error: artifactsError,
        onRetry: () => setArtifactTick((value) => value + 1),
        selectedId: selectedArtifactId,
        onSelect: (artifactId: string) => setSelectedArtifactId(artifactId),
        onClose: () => setSelectedArtifactId(null),
        viewportWidth,
      }}
      decisions={{
        entries: decisionEntries,
        loading: indexLoading,
        error: indexError,
        onRetry: () => setIndexTick((value) => value + 1),
      }}
      outcomes={outcomeState}
      section={section}
      topicId={topicId}
      discussionsView={discussionsView}
      decisionsView={decisionsView}
      researchView={researchView}
    />
  )
}
