import type { StrategyOverviewResponse } from '../../types'
import {
  buildStrategyOverview,
  type StrategyCollaboratorView,
  type StrategyConversationView,
  type StrategyObligationView,
  type StrategyObservedFieldName,
  type StrategyParticipantView,
  type StrategyPositionView,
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

function conversationLine(conversation: StrategyConversationView): string {
  const parts = [
    conversation.label,
    conversation.state || conversation.status,
    conversation.actor ? `actor ${conversation.actor}` : '',
    conversation.at || '',
    conversation.isCurrent ? 'current' : '',
    conversation.isFork ? 'fork' : '',
    conversation.replacedBy ? `replaced by ${conversation.replacedBy}` : '',
    conversation.closedByLeft ? `closed by left ${conversation.closedByLeft}` : '',
    conversation.successor ? `successor ${conversation.successor}` : '',
  ].filter(Boolean)
  return parts.join(' · ') || 'Conversation recorded'
}

function positionLine(position: StrategyPositionView): string {
  const parts = [
    position.positionLabel,
    position.takeLabel,
    position.role ? `role ${position.role}` : '',
    position.targetTitle || position.target || '',
    position.summary,
    position.openQuestion ? `open question: ${position.openQuestion}` : '',
    position.callForEvidence ? `call for evidence: ${position.callForEvidence}` : '',
    position.uncertainty ? `uncertainty: ${position.uncertainty}` : '',
    position.founderDirection ? `founder direction: ${position.founderDirection}` : '',
    position.provenance.label,
    position.roundKey ? `round ${position.roundKey}` : '',
    position.at || '',
  ].filter(Boolean)
  return parts.join(' · ') || 'Position recorded'
}

function obligationLine(obligation: StrategyObligationView): string {
  const owner = [obligation.owner, obligation.role, obligation.participant, obligation.slot, obligation.agent]
    .filter((value, index, list) => !!value && list.indexOf(value) === index)
    .join(' / ')
  const parts = [
    owner || 'Unassigned role',
    obligation.topic || obligation.topicAlias,
    obligation.kind || obligation.state || obligation.status,
    obligation.text || obligation.summary || obligation.question,
    obligation.responseStatus ? `response ${obligation.responseStatus}` : '',
    obligation.deadline ? `due ${obligation.deadline}` : '',
    obligation.lateResponse ? `late response: ${obligation.lateResponse}` : '',
    obligation.outstanding || obligation.missing ? 'reply outstanding' : '',
    obligation.answered ? 'answered' : '',
    obligation.late ? 'late' : '',
    obligation.cancelled ? 'cancelled' : '',
    obligation.expired ? 'expired' : '',
    obligation.declined ? 'declined' : '',
    obligation.partial ? 'partial' : '',
  ].filter(Boolean)
  return parts.join(' · ')
}

function CollaboratorCard({ collaborator }: { collaborator: StrategyCollaboratorView }) {
  const history = collaborator.replacedConversations.length
    ? collaborator.replacedConversations
    : collaborator.conversationHistory
  return (
    <article
      data-testid="strategy-collaborator"
      data-role={collaborator.role}
      data-capability={collaborator.capability}
      data-available={collaborator.available ? 'true' : 'false'}
      data-state={collaborator.state}
      data-live-chat="false"
      className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-card p-3"
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 data-testid="strategy-collaborator-display" className="truncate text-[13px] font-semibold text-foreground">
            {collaborator.display}
          </h3>
          <p data-testid="strategy-collaborator-role" className="truncate font-mono text-[11px] text-muted-foreground">
            {collaborator.role || 'Unknown role'}
            {collaborator.slot ? ` · slot ${collaborator.slot}` : ''}
            {collaborator.agent ? ` · agent ${collaborator.agent}` : ''}
            {collaborator.harness ? ` · harness ${collaborator.harness}` : ''}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <StateChip state={collaborator.state} label={collaborator.stateLabel} testId="strategy-collaborator-state" />
          <span
            data-testid="strategy-collaborator-capability"
            data-capability={collaborator.capability}
            className="inline-flex shrink-0 items-center rounded-sm border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-foreground"
          >
            {collaborator.capabilityLabel}
          </span>
        </div>
      </header>

      <p data-testid="strategy-collaborator-live-chat" className="text-[11px] text-muted-foreground">
        Live chat: not hosted in Amaryl · read-only collaborator history.
      </p>
      {collaborator.capabilityReason ? (
        <p data-testid="strategy-collaborator-capability-reason" className="break-words text-[11px] text-muted-foreground">
          {collaborator.capabilityReason}
        </p>
      ) : null}

      <section
        data-testid="strategy-collaborator-handoff"
        data-capability={collaborator.capability}
        className="min-w-0 rounded-md border border-border bg-background p-2.5 text-[11px]"
      >
        <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Native handoff
        </h4>
        <p data-testid="strategy-collaborator-handoff-label" className="text-foreground">
          {collaborator.handoff.label}
        </p>
        <p data-testid="strategy-collaborator-handoff-instructions" className="mt-0.5 break-words text-muted-foreground">
          {collaborator.handoff.instructions}
        </p>
      </section>

      <section className="min-w-0 rounded-md border border-border bg-background p-2.5 text-[11px]">
        <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Current conversation
        </h4>
        {collaborator.currentConversation ? (
          <p data-testid="strategy-collaborator-current-conversation" className="break-words text-foreground">
            {conversationLine(collaborator.currentConversation)}
          </p>
        ) : (
          <p data-testid="strategy-collaborator-current-conversation" className="text-muted-foreground">
            No current conversation recorded.
          </p>
        )}
        <h4 className="mb-1 mt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Conversation history
        </h4>
        {history.length ? (
          <ul data-testid="strategy-collaborator-history" className="flex flex-col gap-1">
            {history.map((conversation, index) => (
              <li
                key={`${conversation.key || conversation.label}-${index}`}
                data-testid="strategy-collaborator-history-item"
                className="break-words text-foreground"
              >
                {conversationLine(conversation)}
              </li>
            ))}
          </ul>
        ) : (
          <p data-testid="strategy-collaborator-history" className="text-muted-foreground">
            No replaced conversations recorded.
          </p>
        )}
        {collaborator.historyCount || collaborator.replacedCount ? (
          <p data-testid="strategy-collaborator-history-count" className="mt-1 text-muted-foreground">
            {collaborator.historyCount} conversation(s) recorded · {collaborator.replacedCount} replaced
          </p>
        ) : null}
      </section>

      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        <section className="min-w-0 rounded-md border border-border bg-background p-2.5 text-[11px]">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Positions</h4>
          {collaborator.positions.length ? (
            <ul data-testid="strategy-collaborator-positions" className="flex flex-col gap-1">
              {collaborator.positions.map((position, index) => (
                <li
                  key={`${position.roundKey}-${position.at}-${index}`}
                  data-testid="strategy-collaborator-position"
                  data-position={position.position}
                  className="break-words text-foreground"
                >
                  {positionLine(position)}
                  {position.evidence.length ? (
                    <span className="text-muted-foreground"> · evidence: {position.evidence.join('; ')}</span>
                  ) : null}
                  {position.authorityReferences.length ? (
                    <span className="text-muted-foreground">
                      {' '}
                      · authority: {position.authorityReferences.join('; ')}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p data-testid="strategy-collaborator-positions" className="text-muted-foreground">
              No positions recorded.
            </p>
          )}
        </section>
        <section className="min-w-0 rounded-md border border-border bg-background p-2.5 text-[11px]">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Open obligations and questions
          </h4>
          {collaborator.openObligations.length ? (
            <ul data-testid="strategy-collaborator-obligations" className="flex flex-col gap-1">
              {collaborator.openObligations.map((obligation, index) => (
                <li
                  key={`${obligation.owner}-${obligation.topic}-${index}`}
                  data-testid="strategy-collaborator-obligation"
                  className="break-words text-foreground"
                >
                  {obligationLine(obligation)}
                </li>
              ))}
            </ul>
          ) : (
            <p data-testid="strategy-collaborator-obligations" className="text-muted-foreground">
              No open obligations recorded.
            </p>
          )}
          {collaborator.openQuestions.length ? (
            <ul data-testid="strategy-collaborator-questions" className="mt-1.5 list-disc space-y-0.5 pl-4 text-foreground">
              {collaborator.openQuestions.map((question, index) => (
                <li key={`${question}-${index}`} className="break-words">
                  {question}
                </li>
              ))}
            </ul>
          ) : null}
          {collaborator.evidence.length ? (
            <p data-testid="strategy-collaborator-evidence" className="mt-1.5 break-words text-muted-foreground">
              Evidence: {collaborator.evidence.join('; ')}
            </p>
          ) : null}
        </section>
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

      {view.collaborators.length ? (
        <section data-testid="strategy-collaborators" aria-label="Collaborators" className="flex min-w-0 flex-col gap-2.5">
          <header className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-[13px] font-semibold tracking-tight text-foreground">Collaborators</h2>
            <p className="text-[11px] text-muted-foreground">
              Read-only collaborator history and explicit capability. No managed live chat; continue in the native app.
            </p>
          </header>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 min-wide:grid-cols-3">
            {view.collaborators.map((collaborator) => (
              <CollaboratorCard key={collaborator.role || collaborator.display} collaborator={collaborator} />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  )
}