import { useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { getDetail } from '../../api'
import {
  STRATEGY_AUTHORITY_PHRASE,
  cleanStrategyIndexText,
  safeStrategyBeadReference,
  strategyDispositionLabel,
  strategyLinkedBeadState,
  type StrategyDomainRowView,
  type StrategyIndexEntryView,
  type StrategyLinkedBeadState,
} from './strategyIndexModel'

export function StrategyEntrySource({ entry }: { entry: StrategyIndexEntryView }) {
  const { source } = entry
  return (
    <section data-testid="strategy-entry-source" data-source-kind={source.href ? 'link' : 'text'} className="min-w-0">
      <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Source</h4>
      <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-foreground">
        {source.href ? (
          <a
            data-testid="strategy-entry-source-link"
            href={source.href}
            target="_blank"
            rel="noopener noreferrer"
            className="min-w-0 break-all text-foreground underline underline-offset-2"
          >
            {source.label}
          </a>
        ) : (
          <span data-testid="strategy-entry-source-text" className="min-w-0 break-words">
            {source.label}
          </span>
        )}
        <span data-testid="strategy-entry-source-version" className="font-mono text-[10.5px] text-muted-foreground">
          Pinned version: {source.version || 'not recorded'}
        </span>
        {source.reference ? (
          <span data-testid="strategy-entry-source-reference" className="min-w-0 break-words font-mono text-[10.5px] text-muted-foreground">
            Reference: {source.reference}
          </span>
        ) : null}
      </p>
      <p className="mt-0.5 text-[10.5px] text-muted-foreground">
        Links are limited to http(s) targets; relative references stay plain text and nothing is fetched or proxied.
      </p>
    </section>
  )
}

export function StrategyAuthorityNote() {
  return (
    <p data-testid="strategy-entry-authority" className="text-[11px] text-muted-foreground">
      Authority: {STRATEGY_AUTHORITY_PHRASE}. A decision record does not bind beyond its source text.
    </p>
  )
}

export function StrategyEvidenceList({
  items,
  testId = 'strategy-entry-evidence',
  emptyCopy = 'No evidence recorded.',
}: {
  items: readonly string[]
  testId?: string
  emptyCopy?: string
}) {
  return (
    <section data-testid={testId} className="min-w-0">
      <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Evidence</h4>
      {items.length ? (
        <ul className="mt-0.5 flex min-w-0 flex-col gap-1">
          {items.map((item, index) => (
            <li key={`ev-${index}`} data-testid="strategy-entry-evidence-item" className="break-words text-[11.5px] text-foreground">
              {item}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-0.5 text-[11px] text-muted-foreground">{emptyCopy}</p>
      )}
    </section>
  )
}

export function StrategyUnknownsList({ items }: { items: readonly string[] }) {
  return (
    <section data-testid="strategy-entry-unknowns" className="min-w-0">
      <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Unknowns</h4>
      {items.length ? (
        <ul className="mt-0.5 flex min-w-0 flex-col gap-1">
          {items.map((item, index) => (
            <li key={`unk-${index}`} data-testid="strategy-entry-unknown-item" className="break-words text-[11.5px] text-foreground">
              {item}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-0.5 text-[11px] text-muted-foreground">No unknowns recorded.</p>
      )}
    </section>
  )
}

export function StrategyDomainRows({ rows }: { rows: readonly StrategyDomainRowView[] }) {
  if (!rows.length) {
    return (
      <section data-testid="strategy-domains-empty" className="min-w-0">
        <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Per-domain adoption</h4>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          No per-domain adoption rows recorded. No disposition is inferred for a missing row.
        </p>
      </section>
    )
  }
  return (
    <section data-testid="strategy-domain-rows" className="min-w-0">
      <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Per-domain adoption</h4>
      <div className="mt-1 flex min-w-0 flex-col gap-1.5">
        {rows.map((row, index) => (
          <div
            key={`${row.domain}-${index}`}
            data-testid="strategy-domain-row"
            data-domain={row.domain}
            data-disposition={row.disposition}
            className="min-w-0 rounded-md border border-border bg-background/40 px-2.5 py-2"
          >
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
              <span data-testid="strategy-domain-name" className="min-w-0 break-words text-xs font-medium text-foreground">
                {row.domain}
              </span>
              <Badge
                data-testid="strategy-domain-disposition"
                data-disposition={row.disposition}
                variant={row.disposition === 'unknown' ? 'attn' : row.disposition === 'rejected' ? 'risk' : 'outline'}
              >
                {strategyDispositionLabel(row.disposition)}
              </Badge>
            </div>
            <dl className="mt-1 grid min-w-0 gap-1 text-[11px] sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-muted-foreground">Pinned evidence</dt>
                <dd data-testid="strategy-domain-pinned-evidence" className="break-words text-foreground">
                  {row.pinnedEvidence || 'No pinned evidence recorded.'}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">Owner reference (recorded durable pointer, not a live assignee)</dt>
                <dd data-testid="strategy-domain-owner-reference" className="break-words text-foreground">
                  {row.ownerReference || 'No owner reference recorded.'}
                </dd>
              </div>
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-muted-foreground">Smallest independent test</dt>
                <dd data-testid="strategy-domain-test" className="break-words text-foreground">
                  {row.smallestIndependentTest || 'No smallest independent test recorded.'}
                </dd>
              </div>
            </dl>
          </div>
        ))}
      </div>
    </section>
  )
}

export function StrategyLinkedBeadView({ reference, linked }: { reference: string; linked: StrategyLinkedBeadState }) {
  return (
    <section
      data-testid="strategy-linked-bead"
      data-reference={reference}
      data-state={linked.state}
      className="min-w-0 rounded-md border border-border bg-background/40 px-2.5 py-2"
    >
      <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Linked decision record</h4>
      <p className="mt-0.5 text-[11px] text-muted-foreground">
        Record reference: <span data-testid="strategy-entry-reference-bead" className="font-mono text-foreground">{reference}</span>
      </p>
      {linked.state === 'loading' ? (
        <p data-testid="strategy-linked-bead-loading" role="status" className="mt-0.5 text-[11px] text-muted-foreground">
          Loading linked decision record…
        </p>
      ) : null}
      {linked.state === 'ready' ? (
        <p data-testid="strategy-linked-bead-ready" className="mt-0.5 break-words text-[11.5px] text-foreground">
          <span data-testid="strategy-linked-bead-title">{linked.title}</span>
          {linked.status ? ` · status ${linked.status}` : ' · status unknown'}
        </p>
      ) : null}
      {linked.state === 'unavailable' ? (
        <p data-testid="strategy-linked-bead-unavailable" className="mt-0.5 text-[11px] text-muted-foreground">
          Linked decision record unavailable. It is shown as a reference only; nothing was inferred.
        </p>
      ) : null}
    </section>
  )
}

export function StrategyLinkedBeadDetail({ reference }: { reference: string }) {
  const safe = safeStrategyBeadReference(reference)
  const [linked, setLinked] = useState<StrategyLinkedBeadState>(() =>
    safe ? { state: 'loading', title: '', status: '' } : { state: 'unavailable', title: '', status: '' },
  )
  useEffect(() => {
    if (!safe) {
      setLinked({ state: 'unavailable', title: '', status: '' })
      return
    }
    let cancelled = false
    setLinked({ state: 'loading', title: '', status: '' })
    getDetail(safe)
      .then((detail) => {
        if (cancelled) return
        setLinked(strategyLinkedBeadState(safe, detail))
      })
      .catch(() => {
        if (cancelled) return
        setLinked({ state: 'unavailable', title: '', status: '' })
      })
    return () => {
      cancelled = true
    }
  }, [safe])
  if (!safe) {
    return (
      <p data-testid="strategy-entry-reference-invalid" className="text-[11px] text-muted-foreground">
        A recorded reference is not a valid record id and is not linked.
      </p>
    )
  }
  return <StrategyLinkedBeadView reference={safe} linked={linked} />
}

export function StrategyIndexWarnings({ warnings }: { warnings: readonly string[] }) {
  if (!warnings.length) return null
  return (
    <section data-testid="strategy-index-warnings" className="min-w-0 rounded-md border border-border bg-secondary px-2.5 py-2">
      <h3 className="text-[11px] font-semibold text-foreground">Index warnings</h3>
      <ul className="mt-0.5 flex min-w-0 flex-col gap-0.5">
        {warnings.map((warning, index) => (
          <li key={`warn-${index}`} className="break-words text-[11px] text-muted-foreground">
            {cleanStrategyIndexText(warning)}
          </li>
        ))}
      </ul>
    </section>
  )
}
