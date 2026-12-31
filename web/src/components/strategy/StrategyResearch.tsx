import { useEffect, useMemo, useState } from 'react'
import { getStrategyIndex } from '../../api'
import type { StrategyIndexResponse } from '../../types'
import {
  STRATEGY_RESEARCH_AUTHORIZES_NOTHING,
  STRATEGY_RESEARCH_NOT_ADR,
  normalizeStrategyIndex,
  strategyDecisionDestinationHref,
  strategyIndexUnavailableCopy,
  type StrategyIndexEntryView,
  type StrategyIndexView,
} from './strategyIndexModel'
import {
  StrategyDomainRows,
  StrategyEntrySource,
  StrategyEvidenceList,
  StrategyIndexWarnings,
  StrategyLinkedBeadDetail,
  StrategyUnknownsList,
} from './StrategyIndexShared'
import { isDisposableStrategyRecord, strategyPlainExcerpt, strategyPlainText, strategySourcesDetails } from './strategyModel'

function ResearchEntry({ entry }: { entry: StrategyIndexEntryView }) {
  const visibleEvidence = entry.evidence.map((item) => strategyPlainText(item)).filter(Boolean)
  const visibleUnknowns = entry.unknowns.map((item) => strategyPlainText(item)).filter(Boolean)
  const rawDetails = strategySourcesDetails(
    entry.id,
    entry.title,
    entry.whatItProposes,
    entry.statusChangeRule,
    entry.evidence,
    entry.unknowns,
    entry.source.href,
    entry.source.reference,
    entry.referenceBeadReference,
  )
  return (
    <article
      data-testid="strategy-research-entry"
      data-entry-id={entry.id || undefined}
      data-entry-status="proposal"
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3"
    >
      <header className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <span data-testid="strategy-entry-status" data-status="proposal" className="font-mono text-[10.5px] uppercase tracking-wide text-muted-foreground">
            Proposal entry
          </span>
          <h3 data-testid="strategy-entry-title" className="break-words text-[13px] font-semibold text-foreground">
            {strategyPlainExcerpt(entry.title, 120) || 'Untitled proposal'}
          </h3>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            data-testid="strategy-entry-status-label"
            className="rounded-sm border border-border bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-foreground"
          >
            Proposal
          </span>
        </div>
      </header>
      <p
        data-testid="strategy-research-disclaimer"
        className="rounded-md border border-border bg-secondary px-2.5 py-1.5 text-[11px] text-foreground"
      >
        Proposal — {STRATEGY_RESEARCH_NOT_ADR}, {STRATEGY_RESEARCH_AUTHORIZES_NOTHING}. It is not an accepted decision record.
      </p>
      {entry.malformed ? (
        <p data-testid="strategy-entry-malformed" className="text-[11px] text-destructive">
          Partial entry: this proposal is missing a stable id and is kept as recorded rather than repaired.
        </p>
      ) : null}
      <section data-testid="strategy-entry-proposes" className="min-w-0">
        <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">What it proposes</h4>
        <p className="mt-0.5 break-words text-[11.5px] text-foreground">
          {strategyPlainText(entry.whatItProposes) || 'Not recorded.'}
        </p>
      </section>
      <StrategyEvidenceList items={visibleEvidence} />
      <StrategyUnknownsList items={visibleUnknowns} />
      <section data-testid="strategy-entry-change-rule" className="min-w-0">
        <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Status-change rule</h4>
        <p className="mt-0.5 break-words text-[11.5px] text-foreground">
          {strategyPlainText(entry.statusChangeRule) || 'No status-change rule recorded.'}
        </p>
      </section>
      <StrategyDomainRows rows={entry.domains} />
      <details data-testid="strategy-entry-sources" className="min-w-0 text-[11px] text-muted-foreground">
        <summary className="cursor-pointer select-none font-medium">Sources &amp; details</summary>
        <div className="mt-1 flex min-w-0 flex-col gap-1.5">
          {entry.id ? (
            <p data-testid="strategy-entry-id" className="break-all font-mono text-[10.5px] text-muted-foreground">
              {entry.id}
            </p>
          ) : null}
          <StrategyEntrySource entry={entry} />
          {entry.referenceBead ? <StrategyLinkedBeadDetail reference={entry.referenceBead} /> : null}
          {!entry.referenceBead && entry.referenceBeadReference ? (
            <p data-testid="strategy-entry-reference-invalid" className="text-[11px] text-muted-foreground">
              A recorded reference is not a valid record id and is not linked.
            </p>
          ) : null}
          {!entry.referenceBead && !entry.referenceBeadReference ? (
            <p data-testid="strategy-entry-reference-none" className="text-[11px] text-muted-foreground">
              No reference record recorded.
            </p>
          ) : null}
          {rawDetails.length ? (
            <ul className="flex min-w-0 flex-col gap-0.5 break-all">
              {rawDetails.map((item, index) => (
                <li key={`research-src-${index}`}>{item}</li>
              ))}
            </ul>
          ) : null}
        </div>
      </details>
    </article>
  )
}

export interface StrategyResearchViewProps {
  view: StrategyIndexView
  refreshing?: boolean
  onRefresh?: () => void
}

export function StrategyResearchView({ view, refreshing = false, onRefresh }: StrategyResearchViewProps) {
  const research = view.research.filter((entry) => !isDisposableStrategyRecord(entry.id, entry.title))
  const decisions = view.decisions.filter((entry) => !isDisposableStrategyRecord(entry.id, entry.title))
  const unknownStatus = view.unknownStatus.filter((entry) => !isDisposableStrategyRecord(entry.id, entry.title))
  return (
    <div data-testid="strategy-research" data-available={view.available ? 'true' : 'false'} className="flex min-w-0 flex-col gap-3">
      <header className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold tracking-tight text-foreground">Research</h2>
          <p className="text-[11px] text-muted-foreground">
            Proposal entries from the cross-domain decisions index, read fresh on every visit. A proposal is not an ADR
            and authorizes nothing; it is never shown as accepted or decided.
          </p>
        </div>
        {onRefresh ? (
          <button
            type="button"
            data-testid="strategy-research-refresh"
            onClick={onRefresh}
            disabled={refreshing}
            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-wait disabled:opacity-60"
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        ) : null}
      </header>
      {view.observedAt ? (
        <p data-testid="strategy-index-observed" className="font-mono text-[10.5px] text-muted-foreground">
          Fresh read · observed {view.observedAt}
        </p>
      ) : null}
      {view.warnings.length ? (
        <details data-testid="strategy-research-sources" className="min-w-0 text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none font-medium">Sources &amp; details</summary>
          <div className="mt-1 flex min-w-0 flex-col gap-1.5">
            <StrategyIndexWarnings warnings={view.warnings} />
          </div>
        </details>
      ) : null}
      {view.malformedCount > 0 ? (
        <p data-testid="strategy-research-partial" className="text-[11px] text-muted-foreground">
          Partial index: {view.malformedCount} malformed {view.malformedCount === 1 ? 'entry is' : 'entries are'} kept as
          recorded and never repaired or guessed.
        </p>
      ) : null}
      {research.length === 0 ? (
        <section
          data-testid="strategy-research-empty"
          role="status"
          className="mx-auto flex w-full max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
        >
          <h3 className="text-[12px] font-semibold text-foreground">No proposals recorded</h3>
          <p className="text-[11px] text-muted-foreground">
            The cross-domain decisions index has no proposal entries right now. Nothing is synthesized to fill the space.
          </p>
          {decisions.length > 0 ? (
            <p className="text-[11px] text-muted-foreground">
              {decisions.length} accepted or superseded {decisions.length === 1 ? 'entry is' : 'entries are'} listed in{' '}
              <a href={strategyDecisionDestinationHref()} className="text-foreground underline underline-offset-2">
                Decisions
              </a>
              .
            </p>
          ) : null}
        </section>
      ) : (
        <ul data-testid="strategy-research-list" className="flex min-w-0 flex-col gap-2.5">
          {research.map((entry, index) => (
            <li key={`${entry.id || 'proposal'}-${index}`} className="min-w-0">
              <ResearchEntry entry={entry} />
            </li>
          ))}
        </ul>
      )}
      {decisions.length > 0 ? (
        <p data-testid="strategy-research-decisions-note" className="text-[11px] text-muted-foreground">
          Accepted and superseded entries are listed in{' '}
          <a href={strategyDecisionDestinationHref()} className="text-foreground underline underline-offset-2">
            Decisions
          </a>
          .
        </p>
      ) : null}
      {unknownStatus.length > 0 ? (
        <section data-testid="strategy-research-unknown-status" className="min-w-0 rounded-lg border border-border bg-card p-3">
          <h3 className="text-[12px] font-semibold text-foreground">Entries with unknown status</h3>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            These entries are not shown as proposals because their status is missing or unrecognized.
          </p>
          <ul className="mt-1 flex min-w-0 flex-col gap-1">
            {unknownStatus.map((entry, index) => (
              <li
                key={`unknown-${entry.id || index}`}
                data-testid="strategy-unknown-status-entry"
                data-entry-id={entry.id || undefined}
                className="break-words text-[11.5px] text-foreground"
              >
                <span className="font-mono text-[10.5px] text-muted-foreground">{strategyPlainText(entry.id) || 'no id'}</span> ·{' '}
                {strategyPlainExcerpt(entry.title, 120) || 'Untitled decision'}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <p className="text-[11px] text-muted-foreground">
        Read-only projection · no writes, enrollment or sends · live owners, statuses and gates are never cached.
      </p>
    </div>
  )
}

export function StrategyResearch() {
  const [response, setResponse] = useState<StrategyIndexResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let cancelled = false
    setResponse(null)
    setLoading(true)
    setError(null)
    getStrategyIndex()
      .then((next) => {
        if (cancelled) return
        setResponse(next)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error && err.message ? err.message : 'Could not load the research index.')
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [tick])

  const view = useMemo(() => normalizeStrategyIndex(response), [response])

  if (loading && !response) {
    return (
      <div
        data-testid="strategy-research-loading"
        role="status"
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Research</h2>
        <p className="text-[12px] text-muted-foreground">Loading proposal entries from the cross-domain decisions index…</p>
      </div>
    )
  }
  if (error) {
    return (
      <div
        data-testid="strategy-research-error"
        role="alert"
        className="mx-auto flex max-w-xl flex-col gap-2 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Research</h2>
        <p className="text-[12px] text-foreground">Could not load proposal entries.</p>
        <p className="break-words text-[11px] text-muted-foreground">{error}</p>
        <div>
          <button
            type="button"
            data-testid="strategy-research-retry"
            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => setTick((value) => value + 1)}
          >
            Retry
          </button>
        </div>
      </div>
    )
  }
  if (!view.available) {
    return (
      <div
        data-testid="strategy-research-unavailable"
        role="status"
        data-reason={view.reason || undefined}
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Research</h2>
        <p className="text-[12px] text-foreground">Proposal entries are unavailable.</p>
        <p className="text-[11px] text-muted-foreground">{strategyIndexUnavailableCopy(view.reason)}</p>
        <div className="mt-1">
          <button
            type="button"
            data-testid="strategy-research-refresh"
            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => setTick((value) => value + 1)}
          >
            Refresh
          </button>
        </div>
      </div>
    )
  }
  return <StrategyResearchView view={view} refreshing={loading} onRefresh={() => setTick((value) => value + 1)} />
}
