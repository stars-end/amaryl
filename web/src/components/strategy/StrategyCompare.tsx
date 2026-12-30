import { useMemo, useState } from 'react'
import { buildStrategyCompare, type StrategyTopicView } from './strategyModel'

interface Props {
  topics: readonly StrategyTopicView[]
  onOpenTopic?: (topicId: string) => void
}

export function StrategyCompare({ topics, onOpenTopic }: Props) {
  const [scope, setScope] = useState<'within' | 'across'>('across')
  const [domain, setDomain] = useState('')
  const [roles, setRoles] = useState<string[]>([])

  const allDomains = useMemo(() => buildStrategyCompare(topics, { scope: 'across' }).domains, [topics])
  const effectiveDomain = scope === 'within' ? domain || allDomains[0]?.key || '' : ''
  const view = useMemo(
    () => buildStrategyCompare(topics, { scope, domain: effectiveDomain, roles }),
    [topics, scope, effectiveDomain, roles],
  )

  const toggleRole = (role: string) => {
    setRoles((current) => (current.includes(role) ? current.filter((item) => item !== role) : [...current, role]))
  }

  return (
    <div data-testid="strategy-compare" data-scope={view.scope} data-domain={effectiveDomain} className="flex min-w-0 flex-col gap-3">
      <section aria-label="Compare scope" className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-[13px] font-semibold tracking-tight text-foreground">Compare participants</h2>
          <p className="text-[11px] text-muted-foreground">
            Independent takes, unique additions, disagreement, convergence and missing responses — never a single latest opinion per domain.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            data-testid="strategy-compare-scope-across"
            aria-pressed={scope === 'across'}
            onClick={() => setScope('across')}
            className={
              scope === 'across'
                ? 'min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
                : 'min-h-8 cursor-pointer rounded-md border border-transparent bg-muted px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
            }
          >
            Across domains
          </button>
          <button
            type="button"
            data-testid="strategy-compare-scope-within"
            aria-pressed={scope === 'within'}
            onClick={() => {
              setScope('within')
              if (!domain && allDomains[0]) setDomain(allDomains[0].key)
            }}
            className={
              scope === 'within'
                ? 'min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
                : 'min-h-8 cursor-pointer rounded-md border border-transparent bg-muted px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
            }
          >
            Within a domain
          </button>
        </div>
        {scope === 'within' ? (
          <div data-testid="strategy-compare-domains" className="flex flex-wrap gap-1.5">
            {allDomains.length ? (
              allDomains.map((item) => {
                const active = effectiveDomain === item.key
                return (
                  <button
                    key={item.key}
                    type="button"
                    data-testid="strategy-compare-domain"
                    data-domain={item.key}
                    aria-pressed={active}
                    onClick={() => setDomain(item.key)}
                    className={
                      active
                        ? 'min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
                        : 'min-h-8 cursor-pointer rounded-md border border-transparent bg-muted px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
                    }
                  >
                    {item.label}
                  </button>
                )
              })
            ) : (
              <span className="text-[11px] text-muted-foreground">No domains recorded.</span>
            )}
          </div>
        ) : null}
        {view.roles.length ? (
          <div data-testid="strategy-compare-roles" className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">Participants:</span>
            {view.roles.map((item) => {
              const active = roles.length === 0 || roles.includes(item.role)
              return (
                <button
                  key={item.role}
                  type="button"
                  data-testid="strategy-compare-role"
                  data-role={item.role}
                  aria-pressed={active}
                  onClick={() => toggleRole(item.role)}
                  className={
                    active
                      ? 'min-h-8 cursor-pointer rounded-md border border-border bg-background px-2 text-[11px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
                      : 'min-h-8 cursor-pointer rounded-md border border-transparent bg-muted px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
                  }
                >
                  {item.display}
                </button>
              )
            })}
          </div>
        ) : null}
      </section>

      <section aria-label="Question and evidence" className="min-w-0">
        <div data-testid="strategy-compare-question-evidence" className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <div data-testid="strategy-compare-questions" className="min-w-0 rounded-lg border border-border bg-card p-3">
            <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Question</h3>
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
              {view.questions.length ? (
                view.questions.map((item, index) => (
                  <li key={`cq-${index}`} className="break-words">
                    {item}
                  </li>
                ))
              ) : (
                <li className="list-none text-muted-foreground">No question recorded.</li>
              )}
            </ul>
          </div>
          <div data-testid="strategy-compare-evidence" className="min-w-0 rounded-lg border border-border bg-card p-3">
            <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Evidence</h3>
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
              {view.evidence.length ? (
                view.evidence.map((item, index) => (
                  <li key={`ce-${index}`} className="break-words">
                    {item}
                  </li>
                ))
              ) : (
                <li className="list-none text-muted-foreground">No evidence recorded.</li>
              )}
            </ul>
          </div>
        </div>
      </section>

      <section aria-label="Participant takes" className="min-w-0">
        <div data-testid="strategy-compare-grid" className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {view.columns.length ? (
            view.columns.map((column) => (
              <article
                key={column.key}
                data-testid="strategy-compare-participant"
                data-role={column.role}
                data-topic-id={column.topicId}
                data-domain={column.domains.join(',')}
                data-missing={column.missing ? 'true' : 'false'}
                className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3"
              >
                <header className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="text-[13px] font-semibold text-foreground">{column.display}</h3>
                    <p className="text-[11px] text-muted-foreground">
                      {column.role}
                      {column.domains.length ? ` · ${column.domains.join(', ')}` : ''}
                      {column.stateLabel ? ` · ${column.stateLabel}` : ''}
                    </p>
                  </div>
                  <a
                    data-testid="strategy-compare-topic-link"
                    href={column.topicHref}
                    onClick={(event) => {
                      if (!onOpenTopic) return
                      event.preventDefault()
                      onOpenTopic(column.topicId)
                    }}
                    className="text-[11px] text-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {column.topicTitle}
                  </a>
                </header>
                {column.missing ? (
                  <p
                    data-testid="strategy-compare-missing"
                    className="rounded-md border border-border bg-muted px-2.5 py-1.5 text-[11px] text-foreground"
                  >
                    {column.missingLabel}
                  </p>
                ) : null}
                <div className="flex min-w-0 flex-col gap-1.5">
                  {column.takes.length ? (
                    column.takes.map((take, index) => (
                      <article
                        key={`${column.key}-${take.key}-${index}`}
                        data-testid="strategy-compare-take"
                        data-take={take.take}
                        data-provenance={take.provenanceLabel}
                        data-position={take.position}
                        className="min-w-0 rounded-md border border-border bg-background p-2 text-[11px]"
                      >
                        <p className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">{take.positionLabel}</span>
                          <span className="rounded-sm border border-border bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {take.takeLabel}
                          </span>
                          <span className="rounded-sm border border-border bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {take.provenanceLabel}
                          </span>
                          {take.commentRevision != null ? (
                            <span className="text-[10px] text-muted-foreground">revision {take.commentRevision}</span>
                          ) : null}
                        </p>
                        <p className="mt-1 break-words text-foreground">{take.summary}</p>
                        {take.evidence.length ? (
                          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-foreground">
                            {take.evidence.map((item, evidenceIndex) => (
                              <li key={`cte-${evidenceIndex}`} className="break-words">
                                {item}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {take.openQuestion ? <p className="mt-1 text-muted-foreground">Open question: {take.openQuestion}</p> : null}
                        {take.uncertainty ? <p className="mt-1 text-muted-foreground">Uncertainty: {take.uncertainty}</p> : null}
                        {take.malformed ? <p className="mt-1 text-muted-foreground">Malformed entry · not treated as agreement.</p> : null}
                      </article>
                    ))
                  ) : (
                    <p className="text-[11px] text-muted-foreground">No contributions recorded for this participant.</p>
                  )}
                </div>
                <div>
                  <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Unique additions</h4>
                  <ul data-testid="strategy-compare-unique" className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
                    {column.uniqueAdditions.length ? (
                      column.uniqueAdditions.map((item, index) => (
                        <li key={`cu-${index}`} className="break-words">
                          {item}
                        </li>
                      ))
                    ) : (
                      <li className="list-none text-muted-foreground">No unique additions recorded.</li>
                    )}
                  </ul>
                </div>
              </article>
            ))
          ) : (
            <p className="text-[11px] text-muted-foreground">No participants to compare yet.</p>
          )}
        </div>
      </section>

      <div className="grid min-w-0 gap-3 lg:grid-cols-2">
        <section aria-label="Disagreement" className="min-w-0 rounded-lg border border-border bg-card p-3">
          <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Disagreement</h3>
          <div data-testid="strategy-compare-disagreement" className="flex min-w-0 flex-col gap-1.5">
            {view.disagreement.length ? (
              view.disagreement.map((item, index) => (
                <p key={`cd-${index}`} className="break-words text-[11px] text-foreground">
                  <span className="font-medium">{item.positionLabel}</span> · {item.display}: {item.summary}
                </p>
              ))
            ) : (
              <p className="text-[11px] text-muted-foreground">No disagreement recorded.</p>
            )}
          </div>
        </section>
        <section aria-label="Convergence" className="min-w-0 rounded-lg border border-border bg-card p-3">
          <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Convergence</h3>
          <div data-testid="strategy-compare-convergence" className="flex min-w-0 flex-col gap-1.5">
            {view.convergence.length ? (
              view.convergence.map((item, index) => (
                <p key={`cc-${index}`} className="break-words text-[11px] text-foreground">
                  {item}
                </p>
              ))
            ) : (
              <p className="text-[11px] text-muted-foreground">No convergence recorded.</p>
            )}
          </div>
        </section>
      </div>

      <div className="grid min-w-0 gap-3 lg:grid-cols-2">
        <section aria-label="Missing responses" className="min-w-0 rounded-lg border border-border bg-card p-3">
          <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Missing responses</h3>
          <div data-testid="strategy-compare-missing-list" className="flex min-w-0 flex-col gap-1.5">
            {view.missing.length ? (
              view.missing.map((item, index) => (
                <p key={`cm-${index}`} className="break-words text-[11px] text-foreground">
                  <span className="font-medium">{item.display}</span>
                  {item.role && item.role !== item.display ? ` (${item.role})` : ''}: {item.label}
                </p>
              ))
            ) : (
              <p className="text-[11px] text-muted-foreground">No missing responses recorded.</p>
            )}
          </div>
        </section>
        <section aria-label="Synthesis changes" className="min-w-0 rounded-lg border border-border bg-card p-3">
          <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Synthesis changes</h3>
          <div data-testid="strategy-compare-synthesis" className="flex min-w-0 flex-col gap-2">
            {view.synthesis.length ? (
              view.synthesis.map((item) => (
                <article
                  key={item.topicId}
                  data-testid="strategy-compare-synthesis-topic"
                  data-topic-id={item.topicId}
                  data-changed={item.changed ? 'true' : 'false'}
                  className="min-w-0 rounded-md border border-border bg-background p-2.5 text-[11px]"
                >
                  <p className="font-medium text-foreground">{item.topicTitle}</p>
                  <p className="mt-0.5 break-words text-foreground">{item.currentSummary}</p>
                  <p className="mt-0.5 text-muted-foreground">{item.changeLabel}</p>
                  <ul className="mt-1 flex flex-col gap-1">
                    {item.versions.map((version, index) => (
                      <li key={`${item.topicId}-v-${version.key}-${index}`} className="break-words text-foreground">
                        {version.revision != null ? `Revision ${version.revision}` : 'Version'}: {version.summary}
                        {version.at ? ` · ${version.at}` : ''} · {version.provenanceLabel}{' '}
                        <a
                          data-testid="strategy-compare-synthesis-link"
                          href={item.href}
                          onClick={(event) => {
                            if (!onOpenTopic) return
                            event.preventDefault()
                            onOpenTopic(item.topicId)
                          }}
                          className="underline underline-offset-2"
                        >
                          source topic
                        </a>
                      </li>
                    ))}
                  </ul>
                </article>
              ))
            ) : (
              <p className="text-[11px] text-muted-foreground">No synthesis recorded.</p>
            )}
          </div>
        </section>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Every take is kept separately (first pass and follow-up, direct, guest or relayed); no single latest opinion is substituted for the record and no unanimity or conflict is invented.
      </p>
    </div>
  )
}
