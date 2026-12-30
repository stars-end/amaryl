import type { StrategyOverviewResponse } from '../../types'
import {
  buildStrategyOverview,
  type StrategyObservedFieldName,
  type StrategyParticipantView,
} from './strategyModel'

const OBSERVED_FIELDS: StrategyObservedFieldName[] = ['harness', 'model', 'version', 'binding']

function StateChip({ state, label, testId }: { state: string; label: string; testId?: string }) {
  return (
    <span
      data-testid={testId}
      data-state={state}
      className="inline-flex shrink-0 items-center rounded-sm border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground"
    >
      {label}
    </span>
  )
}

function ParticipantCard({ participant }: { participant: StrategyParticipantView }) {
  return (
    <article
      data-testid="strategy-participant"
      data-role={participant.role}
      data-pairing-state={participant.state}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-3"
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 data-testid="strategy-participant-display" className="truncate text-[13px] font-semibold text-foreground">
            {participant.display}
          </h3>
          <p data-testid="strategy-participant-role" className="truncate font-mono text-[11px] text-muted-foreground">
            {participant.role || 'Unknown role'}
          </p>
        </div>
        <StateChip state={participant.state} label={participant.stateLabel} testId="strategy-participant-state" />
      </header>

      <div className="grid gap-3 sm:grid-cols-2">
        <section data-testid="strategy-intended" className="min-w-0 rounded-md border border-border bg-background p-2.5">
          <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Intended pairing</h4>
          <dl className="grid gap-1 text-[11px]">
            <div data-intended="agent" className="flex min-w-0 justify-between gap-2">
              <dt className="text-muted-foreground">Agent</dt>
              <dd className="min-w-0 truncate text-right text-foreground">{participant.intended.agent}</dd>
            </div>
            <div data-intended="harness" className="flex min-w-0 justify-between gap-2">
              <dt className="text-muted-foreground">Harness</dt>
              <dd className="min-w-0 truncate text-right text-foreground">{participant.intended.harness}</dd>
            </div>
            <div data-intended="host" className="flex min-w-0 justify-between gap-2">
              <dt className="text-muted-foreground">Host</dt>
              <dd className="min-w-0 truncate text-right text-foreground">{participant.intended.host}</dd>
            </div>
            <div data-intended="apps" className="flex min-w-0 justify-between gap-2">
              <dt className="text-muted-foreground">Apps</dt>
              <dd className="min-w-0 truncate text-right text-foreground">
                {participant.intended.apps.length ? participant.intended.apps.join(', ') : 'None recorded'}
              </dd>
            </div>
          </dl>
        </section>

        <section data-testid="strategy-observed" className="min-w-0 rounded-md border border-border bg-background p-2.5">
          <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Observed state</h4>
          <dl className="grid gap-1 text-[11px]">
            {OBSERVED_FIELDS.map((field) => {
              const row = participant.observed[field]
              return (
                <div
                  key={field}
                  data-observed={field}
                  data-field-state={row.state}
                  className="flex min-w-0 items-baseline justify-between gap-2"
                >
                  <dt className="shrink-0 text-muted-foreground">{row.label}</dt>
                  <dd className="flex min-w-0 items-baseline justify-end gap-1.5 text-right text-foreground">
                    <span className="min-w-0 truncate">{row.value}</span>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{row.stateLabel}</span>
                  </dd>
                </div>
              )
            })}
          </dl>
        </section>
      </div>

      <div className="grid gap-2 text-[11px] sm:grid-cols-2">
        <div data-testid="strategy-viewpoint" className="min-w-0 rounded-md border border-border bg-background p-2.5">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Retained viewpoint</h4>
          <p className="text-foreground">{participant.viewpoint.text}</p>
        </div>
        <div data-testid="strategy-contribution" className="min-w-0 rounded-md border border-border bg-background p-2.5">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Last contribution</h4>
          <p className="break-words text-foreground">{participant.contribution.text}</p>
        </div>
        <div data-testid="strategy-open-request" className="min-w-0 rounded-md border border-border bg-background p-2.5">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Open request</h4>
          <p className="break-words text-foreground">{participant.openRequest.text}</p>
        </div>
        <div
          data-testid="strategy-preference"
          data-preference-status={participant.preference.status}
          className="min-w-0 rounded-md border border-border bg-background p-2.5"
        >
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Preference</h4>
          <p className="text-foreground">{participant.preference.text}</p>
        </div>
      </div>
    </article>
  )
}

export function StrategyOverview({ data }: { data: StrategyOverviewResponse }) {
  const view = buildStrategyOverview(data)
  return (
    <div data-testid="strategy-overview" className="flex min-w-0 flex-col gap-4">
      <section data-testid="strategy-homes" aria-label="Strategy homes" className="flex min-w-0 flex-col gap-2.5">
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-[13px] font-semibold tracking-tight text-foreground">Strategy homes</h2>
          <p className="text-[11px] text-muted-foreground">
            Current focus, evidence-backed direction and linked topics. Read-only projection.
          </p>
        </header>
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 min-wide:grid-cols-3">
          {view.homes.map((home) => (
            <article
              key={home.id}
              data-testid="strategy-home-card"
              data-home-id={home.id}
              data-home-state={home.state}
              className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-card p-3"
            >
              <header className="flex flex-wrap items-start justify-between gap-2">
                <h3 data-testid="strategy-home-title" className="min-w-0 text-[13px] font-semibold text-foreground">
                  {home.title}
                </h3>
                <StateChip state={home.state} label={home.stateLabel} testId="strategy-home-state" />
              </header>
              <div className="min-w-0">
                <h4 className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Current focus
                </h4>
                <p data-testid="strategy-home-focus" className="break-words text-[12px] text-foreground">
                  {home.focus}
                </p>
              </div>
              <div className="min-w-0">
                <h4 className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Evidence-backed direction
                </h4>
                <p data-testid="strategy-home-direction" className="break-words text-[12px] text-foreground">
                  {home.direction}
                </p>
              </div>
              <div className="grid min-w-0 gap-2 sm:grid-cols-2">
                <div className="min-w-0">
                  <h4 className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Open questions
                  </h4>
                  <ul data-testid="strategy-home-questions" className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
                    {home.questions.length ? (
                      home.questions.map((question, index) => <li key={`${home.id}-q-${index}`}>{question}</li>)
                    ) : (
                      <li className="list-none text-muted-foreground">No open questions recorded</li>
                    )}
                  </ul>
                </div>
                <div className="min-w-0">
                  <h4 className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Evidence</h4>
                  <ul data-testid="strategy-home-evidence" className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
                    {home.evidence.length ? (
                      home.evidence.map((item, index) => <li key={`${home.id}-e-${index}`}>{item}</li>)
                    ) : (
                      <li className="list-none text-muted-foreground">No evidence recorded</li>
                    )}
                  </ul>
                </div>
              </div>
              <div className="min-w-0">
                <h4 className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Linked topics
                </h4>
                <ul data-testid="strategy-home-topics" className="flex flex-wrap gap-1.5 text-[11px]">
                  {home.topics.length ? (
                    home.topics.map((topic) => (
                      <li key={topic.id} className="min-w-0">
                        <a
                          data-testid="strategy-home-topic"
                          data-topic-id={topic.id}
                          href={topic.href}
                          className="inline-flex max-w-full items-center gap-1 rounded-sm border border-border bg-background px-1.5 py-0.5 text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          <span className="truncate">{topic.title}</span>
                          {topic.status ? <span className="shrink-0 text-muted-foreground">· {topic.status}</span> : null}
                        </a>
                      </li>
                    ))
                  ) : (
                    <li className="list-none text-muted-foreground">No linked topics recorded</li>
                  )}
                </ul>
              </div>
            </article>
          ))}
        </div>
      </section>

      <section data-testid="strategy-participants" aria-label="Permanent participants" className="flex min-w-0 flex-col gap-2.5">
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-[13px] font-semibold tracking-tight text-foreground">Permanent participants</h2>
          <p className="text-[11px] text-muted-foreground">
            Intended pairing compared with observed harness, model, version and binding state.
          </p>
        </header>
        <p
          data-testid="strategy-preference-caveat"
          className="rounded-md border border-border bg-muted px-2.5 py-1.5 text-[11px] text-muted-foreground"
        >
          Preference is not consent, availability, or proof of an active chat.
        </p>
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 min-wide:grid-cols-3">
          {view.participants.map((participant) => (
            <ParticipantCard key={participant.role || participant.display} participant={participant} />
          ))}
        </div>
      </section>
    </div>
  )
}