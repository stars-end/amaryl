import { useEffect, useMemo, useState } from 'react'
import { getStrategyIndex } from '../../api'
import type { StrategyIndexResponse } from '../../types'
import {
  normalizeStrategyIndex,
  parseStrategyEntryFocus,
  strategyDecisionDestinationHref,
  strategyIndexUnavailableCopy,
  strategyResearchDestinationHref,
  type StrategyIndexEntryView,
  type StrategyIndexView,
} from './strategyIndexModel'
import {
  StrategyAuthorityNote,
  StrategyDomainRows,
  StrategyEntrySource,
  StrategyEvidenceList,
  StrategyIndexWarnings,
  StrategyLinkedBeadDetail,
  StrategyUnknownsList,
} from './StrategyIndexShared'
import { isDisposableStrategyRecord, strategyPlainExcerpt, strategyPlainText, strategySourcesDetails } from './strategyModel'

function DecisionEntry({ entry, focused }: { entry: StrategyIndexEntryView; focused: boolean }) {
  const superseded = entry.status === 'superseded'
  const visibleEvidence = entry.evidence.map((item) => strategyPlainText(item)).filter(Boolean)
  const visibleUnknowns = entry.unknowns.map((item) => strategyPlainText(item)).filter(Boolean)
  const rawDetails = strategySourcesDetails(
    entry.id,
    entry.title,
    entry.whatItDecides,
    entry.statusChangeRule,
    entry.evidence,
    entry.unknowns,
    entry.source.href,
    entry.source.reference,
    entry.referenceBeadReference,
  )
  return (
    <article
      data-testid="strategy-decision-entry"
      data-entry-id={entry.id || undefined}
      data-entry-status={entry.status}
      data-focused={focused ? 'true' : undefined}
      className={
        focused
          ? 'flex min-w-0 flex-col gap-2 rounded-lg border border-[var(--color-accent-border)] bg-card p-3'
          : 'flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3'
      }
    >
      <header className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <span
            data-testid="strategy-entry-status"
            data-status={entry.status}
            className="font-mono text-[10.5px] uppercase tracking-wide text-muted-foreground"
          >
            {superseded ? 'Superseded decision record' : 'Accepted decision'}
          </span>
          <h3 data-testid="strategy-entry-title" className="break-words text-[13px] font-semibold text-foreground">
            {strategyPlainExcerpt(entry.title, 120) || 'Untitled decision'}
          </h3>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            data-testid="strategy-entry-status-label"
            className="rounded-sm border border-border bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-foreground"
          >
            {entry.statusLabel}
          </span>
        </div>
      </header>
      {superseded ? (
        <p data-testid="strategy-entry-superseded-note" className="text-[11px] text-muted-foreground">
          Superseded record kept for history. Check the current accepted decision before relying on it.
        </p>
      ) : null}
      {entry.malformed ? (
        <p data-testid="strategy-entry-malformed" className="text-[11px] text-destructive">
          Partial entry: this record is missing a stable id and is kept as recorded rather than repaired.
        </p>
      ) : null}
      <section data-testid="strategy-entry-decides" className="min-w-0">
        <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">What it decides</h4>
        <p className="mt-0.5 break-words text-[11.5px] text-foreground">
          {strategyPlainText(entry.whatItDecides) || 'Not recorded.'}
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
          <StrategyAuthorityNote />
          <StrategyEntrySource entry={entry} />
          {entry.referenceBead ? <StrategyLinkedBeadDetail reference={entry.referenceBead} /> : null}
          {!entry.referenceBead && entry.referenceBeadReference ? (
            <p data-testid="strategy-entry-reference-invalid" className="text-[11px] text-muted-foreground">
              A recorded reference is not a valid record id and is not linked.
            </p>
          ) : null}
          {rawDetails.length ? (
            <ul className="flex min-w-0 flex-col gap-0.5 break-all">
              {rawDetails.map((item, index) => (
                <li key={`decision-src-${index}`}>{item}</li>
              ))}
            </ul>
          ) : null}
        </div>
      </details>
    </article>
  )
}

export interface StrategyDecisionsViewProps {
  view: StrategyIndexView
  focusEntryId?: string
  refreshing?: boolean
  onRefresh?: () => void
}

export function StrategyDecisionsView({ view, focusEntryId = '', refreshing = false, onRefresh }: StrategyDecisionsViewProps) {
  const focusedId = focusEntryId.trim()
  const decisions = view.decisions.filter((entry) => !isDisposableStrategyRecord(entry.id, entry.title))
  const research = view.research.filter((entry) => !isDisposableStrategyRecord(entry.id, entry.title))
  const unknownStatus = view.unknownStatus.filter((entry) => !isDisposableStrategyRecord(entry.id, entry.title))
  return (
    <div data-testid="strategy-decisions" data-available={view.available ? 'true' : 'false'} className="flex min-w-0 flex-col gap-3">
      <header className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold tracking-tight text-foreground">Decisions</h2>
          <p className="text-[11px] text-muted-foreground">
            Accepted decision records from the cross-domain decisions index, read fresh on every visit. Proposals live in
            Research and are never shown here as accepted or decided.
          </p>
        </div>
        {onRefresh ? (
          <button
            type="button"
            data-testid="strategy-decisions-refresh"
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
        <details data-testid="strategy-decisions-sources" className="min-w-0 text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none font-medium">Sources &amp; details</summary>
          <div className="mt-1 flex min-w-0 flex-col gap-1.5">
            <StrategyIndexWarnings warnings={view.warnings} />
          </div>
        </details>
      ) : null}
      {view.malformedCount > 0 ? (
        <p data-testid="strategy-decisions-partial" className="text-[11px] text-muted-foreground">
          Partial index: {view.malformedCount} malformed {view.malformedCount === 1 ? 'entry is' : 'entries are'} kept as
          recorded and never repaired or guessed.
        </p>
      ) : null}
      {decisions.length === 0 ? (
        <section
          data-testid="strategy-decisions-empty"
          role="status"
          className="mx-auto flex w-full max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
        >
          <h3 className="text-[12px] font-semibold text-foreground">No accepted decisions recorded</h3>
          <p className="text-[11px] text-muted-foreground">
            The cross-domain decisions index has no accepted decision entries right now. Nothing is synthesized to fill the
            space.
          </p>
          {research.length > 0 ? (
            <p className="text-[11px] text-muted-foreground">
              {research.length} proposal {research.length === 1 ? 'entry is' : 'entries are'} listed in{' '}
              <a href={strategyResearchDestinationHref()} className="text-foreground underline underline-offset-2">
                Research
              </a>
              ; proposals are not accepted decisions.
            </p>
          ) : null}
        </section>
      ) : (
        <ul data-testid="strategy-decision-list" className="flex min-w-0 flex-col gap-2.5">
          {decisions.map((entry, index) => (
            <li key={`${entry.id || 'entry'}-${index}`} className="min-w-0">
              <DecisionEntry entry={entry} focused={Boolean(focusedId && entry.id === focusedId)} />
            </li>
          ))}
        </ul>
      )}
      {research.length > 0 ? (
        <p data-testid="strategy-decisions-proposals-note" className="text-[11px] text-muted-foreground">
          Proposal entries are listed in{' '}
          <a href={strategyResearchDestinationHref()} className="text-foreground underline underline-offset-2">
            Research
          </a>
          ; they are not accepted decisions and authorize nothing.
        </p>
      ) : null}
      {unknownStatus.length > 0 ? (
        <section data-testid="strategy-decisions-unknown-status" className="min-w-0 rounded-lg border border-border bg-card p-3">
          <h3 className="text-[12px] font-semibold text-foreground">Entries with unknown status</h3>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            These entries are not shown as accepted decisions because their status is missing or unrecognized.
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
      <a
        href={strategyDecisionDestinationHref()}
        data-testid="strategy-decisions-direct-link"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
      >
        Decisions
      </a>
    </div>
  )
}

export function StrategyDecisions() {
  const [response, setResponse] = useState<StrategyIndexResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const [focusEntryId, setFocusEntryId] = useState(() =>
    typeof window !== 'undefined' ? parseStrategyEntryFocus(window.location.hash) : '',
  )

  useEffect(() => {
    const sync = () => setFocusEntryId(parseStrategyEntryFocus(window.location.hash))
    window.addEventListener('hashchange', sync)
    window.addEventListener('popstate', sync)
    return () => {
      window.removeEventListener('hashchange', sync)
      window.removeEventListener('popstate', sync)
    }
  }, [])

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
        setError(err instanceof Error && err.message ? err.message : 'Could not load the decisions index.')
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
        data-testid="strategy-decisions-loading"
        role="status"
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Decisions</h2>
        <p className="text-[12px] text-muted-foreground">Loading the cross-domain decisions index…</p>
      </div>
    )
  }
  if (error) {
    return (
      <div
        data-testid="strategy-decisions-error"
        role="alert"
        className="mx-auto flex max-w-xl flex-col gap-2 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Decisions</h2>
        <p className="text-[12px] text-foreground">Could not load the cross-domain decisions index.</p>
        <p className="break-words text-[11px] text-muted-foreground">{error}</p>
        <div>
          <button
            type="button"
            data-testid="strategy-decisions-retry"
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
        data-testid="strategy-decisions-unavailable"
        role="status"
        data-reason={view.reason || undefined}
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Decisions</h2>
        <p className="text-[12px] text-foreground">The cross-domain decisions index is unavailable.</p>
        <p className="text-[11px] text-muted-foreground">{strategyIndexUnavailableCopy(view.reason)}</p>
        <div className="mt-1">
          <button
            type="button"
            data-testid="strategy-decisions-refresh"
            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => setTick((value) => value + 1)}
          >
            Refresh
          </button>
        </div>
      </div>
    )
  }
  return (
    <StrategyDecisionsView
      view={view}
      focusEntryId={focusEntryId}
      refreshing={loading}
      onRefresh={() => setTick((value) => value + 1)}
    />
  )
}
