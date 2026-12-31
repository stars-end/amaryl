import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { getStrategyIndex } from '../../api'
import type { StrategyIndexResponse } from '../../types'
import { useStrategyTopicResource } from './strategyReadCache'
import {
  buildStrategyDecisions,
  buildStrategyTopic,
  captureIdentityLabel,
  strategyPlainExcerpt,
  strategyPlainText,
  strategySourcesDetails,
  strategyTakeLabel,
  strategyVisibleHref,
  type StrategyCaptureView,
  type StrategyDecisionView,
  type StrategyForumView,
  type StrategySynthesisView,
  type StrategyTopicView,
} from './strategyModel'

const TABS = [
  { id: 'summary', label: 'Summary' },
  { id: 'discussion', label: 'Discussion' },
  { id: 'evidence', label: 'Evidence' },
  { id: 'decisions', label: 'Decisions' },
  { id: 'history', label: 'History' },
] as const

type ReaderTab = (typeof TABS)[number]['id']

interface ReaderProps {
  topicId: string
  checkpoint: number | null
  onSetCheckpoint: (topicId: string, revision: number | null) => void
  onBack: () => void
}

function unavailableCopy(reason: string | null | undefined): string {
  const code = String(reason || '').trim().toLowerCase()
  if (code === 'helper_unconfigured') return 'The strategy helper is not configured.'
  if (code === 'helper_timeout') return 'The strategy helper timed out.'
  if (code === 'invalid_json') return 'The strategy helper returned an unreadable projection.'
  if (code === 'helper_not_found') return 'The strategy helper is not installed.'
  if (code === 'helper_failed') return 'The strategy helper failed to answer.'
  return 'The strategy helper is unavailable right now.'
}

function joinParts(parts: Array<string | null | undefined>): string {
  return parts.filter((part) => !!part && String(part).trim().length > 0).join(' · ')
}

function plainItems(items: readonly string[]): string[] {
  return items.map((item) => strategyPlainText(item)).filter(Boolean)
}

function decisionRawFields(decision: StrategyDecisionView): string[] {
  return Array.from(
    new Set(
      [
        decision.id,
        decision.title,
        decision.summary,
        decision.statusLabel,
        decision.sourceLabel,
        decision.sourceHref,
        decision.sourceVersion,
        ...decision.domains,
      ].filter((value) => value.trim().length > 0),
    ),
  )
}

function DecisionSourcesDetails({ decision, testId }: { decision: StrategyDecisionView; testId: string }) {
  const fields = decisionRawFields(decision)
  if (!fields.length) return null
  return (
    <details data-testid={testId} className="mt-1 min-w-0 text-[11px] text-muted-foreground">
      <summary className="cursor-pointer select-none font-medium">Sources &amp; details</summary>
      <ul className="mt-1 flex min-w-0 flex-col gap-0.5 break-all">
        {fields.map((item, index) => (
          <li key={`${testId}-${index}`}>{item}</li>
        ))}
      </ul>
    </details>
  )
}

function SynthesisCard({
  synthesis,
  title,
  testId,
}: {
  synthesis: StrategySynthesisView
  title: string
  testId: string
}) {
  const visibleEvidence = plainItems(synthesis.evidence)
  const visibleOpenQuestions = plainItems(synthesis.openQuestions)
  const visibleUncertainties = plainItems(synthesis.uncertainties)
  const visibleImplications = plainItems(synthesis.implications)
  const visibleText = strategyPlainText(synthesis.text) || strategyPlainExcerpt(synthesis.text) || 'Synthesis recorded.'
  const visibleWarning = strategyPlainText(synthesis.warning)
  const role = strategyPlainText(synthesis.role)
  const actor = strategyPlainText(synthesis.actor)
  const model = strategyPlainText(synthesis.model)
  const at = strategyPlainText(synthesis.at)
  const coverage = strategyPlainText(synthesis.coverage)
  const details = strategySourcesDetails(
    synthesis.summary,
    synthesis.text,
    synthesis.evidence,
    synthesis.openQuestions,
    synthesis.uncertainties,
    synthesis.implications,
    synthesis.warning,
  )
  return (
    <article
      data-testid={testId}
      data-synthesis-key={strategyPlainText(synthesis.key) || undefined}
      data-provenance={synthesis.provenance.provenance}
      className="min-w-0 rounded-lg border border-border bg-card p-3"
    >
      <header className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[12px] font-semibold text-foreground">{title}</h3>
        <span className="text-[11px] text-muted-foreground">
          {synthesis.provenance.label}
          {synthesis.commentRevision != null ? ` · revision ${synthesis.commentRevision}` : ''}
          {synthesis.revision != null && synthesis.revision !== synthesis.commentRevision ? ` · v${synthesis.revision}` : ''}
        </span>
      </header>
      <p className="break-words text-[12px] text-foreground">{visibleText}</p>
      {details.length ? (
        <details data-testid={`${testId}-sources`} className="mt-1 text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none font-medium">Sources &amp; details</summary>
          <ul className="mt-1 flex flex-col gap-0.5 break-all">
            {details.map((item, index) => (
              <li key={`${testId}-src-${index}`}>{item}</li>
            ))}
          </ul>
        </details>
      ) : null}
      <dl className="mt-2 grid gap-1 text-[11px] text-muted-foreground sm:grid-cols-2">
        {role ? (
          <div>
            <dt className="inline font-medium text-foreground">Role: </dt>
            <dd className="inline break-words">{role}</dd>
          </div>
        ) : null}
        {actor ? (
          <div>
            <dt className="inline font-medium text-foreground">Author: </dt>
            <dd className="inline break-words">{actor}</dd>
          </div>
        ) : null}
        {model ? (
          <div>
            <dt className="inline font-medium text-foreground">Model: </dt>
            <dd className="inline break-words">{model}</dd>
          </div>
        ) : null}
        {at ? (
          <div>
            <dt className="inline font-medium text-foreground">At: </dt>
            <dd className="inline break-words">{at}</dd>
          </div>
        ) : null}
        {coverage ? (
          <div>
            <dt className="inline font-medium text-foreground">Coverage: </dt>
            <dd className="inline break-words">{coverage}</dd>
          </div>
        ) : null}
        {synthesis.through != null ? (
          <div>
            <dt className="inline font-medium text-foreground">Through: </dt>
            <dd className="inline break-words">comment #{synthesis.through}</dd>
          </div>
        ) : null}
      </dl>
      {synthesis.evidence.length ? (
        <div className="mt-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Evidence</h4>
          {visibleEvidence.length ? (
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
              {visibleEvidence.map((item, index) => (
                <li key={`${testId}-e-${index}`} className="break-words">
                  {item}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {synthesis.openQuestions.length ? (
        <div className="mt-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Open questions</h4>
          {visibleOpenQuestions.length ? (
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
              {visibleOpenQuestions.map((item, index) => (
                <li key={`${testId}-q-${index}`} className="break-words">
                  {item}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {synthesis.uncertainties.length ? (
        <div className="mt-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Uncertainties</h4>
          {visibleUncertainties.length ? (
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
              {visibleUncertainties.map((item, index) => (
                <li key={`${testId}-u-${index}`} className="break-words">
                  {item}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {synthesis.implications.length ? (
        <div className="mt-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Implications</h4>
          {visibleImplications.length ? (
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
              {visibleImplications.map((item, index) => (
                <li key={`${testId}-i-${index}`} className="break-words">
                  {item}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {visibleWarning ? <p className="mt-2 text-[11px] text-muted-foreground">{visibleWarning}</p> : null}
      {synthesis.legacy ? <p className="mt-1 text-[11px] text-muted-foreground">Legacy entry · kept separate from current attribution.</p> : null}
      {synthesis.attributionMissing ? (
        <p className="mt-1 text-[11px] text-muted-foreground">Attribution missing · authorship is not inferred.</p>
      ) : null}
      {synthesis.malformed ? <p className="mt-1 text-[11px] text-muted-foreground">Malformed synthesis entry.</p> : null}
    </article>
  )
}

function ContributionCard({ capture, testId }: { capture: StrategyCaptureView; testId: string }) {
  const identity = strategyPlainText(captureIdentityLabel(capture)) || 'Unattributed'
  const visibleText = strategyPlainText(capture.text) || strategyPlainExcerpt(capture.text)
  const visibleRoundKey = strategyPlainText(capture.roundKey)
  const visibleEvidence = plainItems(capture.evidence)
  const visibleOpenQuestion = strategyPlainText(capture.openQuestion)
  const visibleUncertainty = strategyPlainText(capture.uncertainty)
  const visibleWarning = strategyPlainText(capture.warning)
  const at = strategyPlainText(capture.at)
  const attribution = joinParts([
    capture.role ? `role ${strategyPlainText(capture.role)}` : '',
    capture.actor ? `author ${strategyPlainText(capture.actor)}` : '',
    capture.model ? `model ${strategyPlainText(capture.model)}` : '',
    capture.client ? `client ${strategyPlainText(capture.client)}` : '',
  ])
  return (
    <article
      data-testid={testId}
      data-capture-key={strategyPlainText(capture.key) || undefined}
      data-role={capture.role || undefined}
      data-take={capture.take}
      data-provenance={capture.provenance.provenance}
      data-position={capture.position}
      className="min-w-0 rounded-md border border-border bg-background p-2.5"
    >
      <header className="mb-1 flex flex-wrap items-baseline justify-between gap-1.5">
        <div className="flex min-w-0 flex-wrap items-baseline gap-1.5">
          <span className="text-[12px] font-medium text-foreground">{identity}</span>
          <span className="rounded-sm border border-border bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {capture.positionLabel}
          </span>
          <span className="rounded-sm border border-border bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {capture.takeLabel}
          </span>
          <span className="rounded-sm border border-border bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {capture.provenance.label}
          </span>
        </div>
        <span className="text-[10px] text-muted-foreground">
          {capture.commentRevision != null ? `revision ${capture.commentRevision}` : ''}
          {at ? `${capture.commentRevision != null ? ' · ' : ''}${at}` : ''}
        </span>
      </header>
      {visibleText ? <p className="break-words text-[12px] text-foreground">{visibleText}</p> : null}
      {attribution ? <p className="mt-1 break-words text-[11px] text-muted-foreground">{attribution}</p> : null}
      {visibleRoundKey ? (
        <p className="mt-1 text-[11px] text-muted-foreground">Round marker: {visibleRoundKey} (coordination receipt, not a vote)</p>
      ) : null}
      {capture.evidence.length ? (
        visibleEvidence.length ? (
          <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
            {visibleEvidence.map((item, index) => (
              <li key={`${testId}-e-${index}`} className="break-words">
                {item}
              </li>
            ))}
          </ul>
        ) : null
      ) : null}
      {visibleOpenQuestion ? <p className="mt-1 text-[11px] text-muted-foreground">Open question: {visibleOpenQuestion}</p> : null}
      {visibleUncertainty ? <p className="mt-1 text-[11px] text-muted-foreground">Uncertainty: {visibleUncertainty}</p> : null}
      {visibleWarning ? <p className="mt-1 text-[11px] text-muted-foreground">{visibleWarning}</p> : null}
      {capture.legacy ? <p className="mt-1 text-[11px] text-muted-foreground">Legacy entry.</p> : null}
      {capture.attributionMissing ? (
        <p className="mt-1 text-[11px] text-muted-foreground">Attribution missing · not treated as agreement.</p>
      ) : null}
      {capture.malformed || capture.position === 'unknown' ? (
        <p className="mt-1 text-[11px] text-muted-foreground">Malformed or unknown position · never treated as agreement.</p>
      ) : null}
    </article>
  )
}

function uniqueCaptures(topic: StrategyTopicView): StrategyCaptureView[] {
  const seen = new Set<string>()
  const out: StrategyCaptureView[] = []
  for (const capture of [
    ...topic.captures,
    ...topic.laterDeltas,
    ...topic.uncoveredDeltas,
    ...topic.deltas,
    ...topic.newCaptures,
  ]) {
    const key = capture.key || `${captureIdentityLabel(capture)}|${capture.commentRevision ?? ''}|${capture.summary}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(capture)
  }
  return out.sort((a, b) => {
    const ar = a.commentRevision ?? -1
    const br = b.commentRevision ?? -1
    return ar - br
  })
}

function ForumReadback({ forum }: { forum: StrategyForumView }) {
  if (!forum.available) {
    return (
      <section
        data-testid="strategy-topic-forum"
        data-available="false"
        aria-label="Forum readback"
        className="min-w-0 rounded-lg border border-border bg-card p-3"
      >
        <h3 className="mb-1 text-[12px] font-semibold tracking-tight text-foreground">Forum readback</h3>
        <p data-testid="strategy-topic-forum-unavailable" className="text-[11px] text-muted-foreground">
          Forum readback is unavailable right now. Nothing is synthesized to fill the space.
        </p>
        {forum.reason ? (
          <p data-testid="strategy-topic-forum-reason" className="mt-0.5 text-[11px] text-muted-foreground">
            {unavailableCopy(forum.reason)}
          </p>
        ) : null}
      </section>
    )
  }
  const checkpoint = forum.explicitCheckpoint
  const changesHeading = checkpoint != null ? `Changes since checkpoint ${checkpoint}` : 'Recent changes'
  const showChanges = forum.hasChangesSinceCheckpoint || checkpoint != null
  const visibleOriginalQuestion = strategyPlainText(forum.originalQuestion)
  const visibleRevisions = plainItems(forum.revisionsSinceCheckpoint)
  const visibleCallsForEvidence = plainItems(forum.callsForEvidence)
  const visibleMissingRoles = plainItems(forum.missingRoles)
  const visibleMissingSlots = plainItems(forum.missingSlots)
  const visibleCapturesSinceCheckpoint = forum.capturesSinceCheckpoint.map((capture) => ({
    key: capture.key,
    identity: strategyPlainText(captureIdentityLabel(capture)) || 'Unattributed',
    takeLabel: capture.takeLabel,
    provenanceLabel: capture.provenance.label,
    positionLabel: capture.positionLabel,
    summary: strategyPlainText(capture.summary),
  }))
  const visibleSynthesesSinceCheckpoint = forum.synthesesSinceCheckpoint.map((entry) => ({
    key: entry.key,
    summary: strategyPlainText(entry.summary) || strategyPlainText(entry.warning),
  }))
  const visibleLateCorrections = forum.lateCorrections.map((item) => ({
    key: item.key,
    source: strategyPlainText(item.source),
    role: strategyPlainText(item.role),
    text: strategyPlainText(item.text),
    reason: strategyPlainText(item.reason),
  }))
  const visibleDissent = forum.dissent.map((item) => ({
    positionLabel: item.positionLabel,
    identity: strategyPlainText([item.display, item.role, item.actor].filter(Boolean).join(' / ')),
    takeLabel: item.takeLabel,
    text: strategyPlainText(item.text),
  }))
  const visibleObligations = forum.unansweredObligations.map((obligation) => ({
    key: `${obligation.owner || obligation.role || obligation.participant || obligation.slot || 'unassigned'}-${obligation.topic || obligation.topicAlias || ''}`,
    owner: strategyPlainText(obligation.owner || obligation.role || obligation.participant || obligation.slot) || 'Unassigned role',
    topic: strategyPlainText(obligation.topic || obligation.topicAlias),
    kind: strategyPlainText(obligation.kind || obligation.state || obligation.status),
    text: strategyPlainText(obligation.text || obligation.summary || obligation.question) || 'Reply outstanding',
    deadline: strategyPlainText(obligation.deadline),
  }))
  const visibleRoleStates = forum.roleStates.map((role, index) => ({
    key: `${role.role || role.identity || 'role'}-${index}`,
    role: strategyPlainText(role.role || role.identity),
    identity: strategyPlainText(role.identity || role.role) || 'Role',
    state: strategyPlainText(role.state),
    owedReply: role.owedReply || role.outstanding,
    joinedNoAnswer: role.joinedNoAnswer,
    membershipText: strategyPlainText(role.membershipText),
  }))
  const visibleAuthorityRefs = forum.authorityRefs.map((ref, index) => ({
    key: `${ref.id || ref.text || 'ref'}-${index}`,
    text: strategyPlainText(ref.text || ref.title || ref.id || ref.reference) || 'Reference',
    href: strategyVisibleHref(ref.href),
    reference: strategyPlainText(ref.reference),
    status: strategyPlainText(ref.status),
  }))
  const visibleOutcomes = forum.outcomes.map((outcome, index) => ({
    key: `${outcome.id || outcome.text || 'outcome'}-${index}`,
    text: strategyPlainText(outcome.text || outcome.title || outcome.outcome || outcome.id || outcome.reference) || 'Outcome',
    category: strategyPlainText(outcome.category),
    status: strategyPlainText(outcome.status),
    outcome: strategyPlainText(outcome.outcome),
  }))
  const cursorLine =
    joinParts([
      forum.cursorLabel ? `Cursor: ${strategyPlainText(forum.cursorLabel)}` : '',
      !forum.cursorLabel && forum.cursorStatus ? `Cursor: ${strategyPlainText(forum.cursorStatus)}` : '',
      forum.stateHash ? `State hash: ${strategyPlainText(forum.stateHash)}` : '',
      forum.observedAt ? `Observed ${strategyPlainText(forum.observedAt)}` : '',
    ]) || 'Cursor and state hash not reported.'
  const rawForumDetails = strategySourcesDetails(
    forum.originalQuestion,
    forum.revisionsSinceCheckpoint,
    forum.capturesSinceCheckpoint.map((capture) => [
      capture.summary,
      capture.text,
      ...capture.evidence,
      capture.openQuestion,
      capture.uncertainty,
      ...capture.implications,
      capture.warning,
    ]),
    forum.synthesesSinceCheckpoint.map((entry) => [
      entry.summary,
      entry.text,
      ...entry.evidence,
      ...entry.openQuestions,
      ...entry.uncertainties,
      ...entry.implications,
      entry.warning,
    ]),
    forum.dissent.map((item) => [item.text, item.summary, item.display, item.role, item.actor]),
    forum.callsForEvidence,
    forum.unansweredObligations.map((obligation) => [
      obligation.owner,
      obligation.role,
      obligation.participant,
      obligation.slot,
      obligation.agent,
      obligation.topic,
      obligation.topicAlias,
      obligation.source,
      obligation.kind,
      obligation.state,
      obligation.status,
      obligation.summary,
      obligation.question,
      obligation.text,
      obligation.mode,
      obligation.exposure,
      obligation.from,
      obligation.deadline,
      obligation.roundKey,
      obligation.round,
      obligation.responseStatus,
      obligation.lateResponse,
      ...obligation.evidence,
    ]),
    forum.missingRoles,
    forum.missingSlots,
    forum.roleStates.map((role) => [role.identity, role.state, role.membershipText]),
    forum.authorityRefs.map((ref) => [
      ref.id,
      ref.title,
      ref.alias,
      ref.name,
      ref.label,
      ref.slot,
      ref.status,
      ref.domain,
      ref.state,
      ref.relation,
      ref.href,
      ref.reference,
      ref.text,
    ]),
    forum.outcomes.map((outcome) => [
      outcome.id,
      outcome.title,
      outcome.status,
      outcome.outcome,
      outcome.category,
      outcome.issueType,
      outcome.state,
      outcome.href,
      outcome.reference,
      outcome.text,
      ...outcome.labels,
      ...outcome.relationTypes,
    ]),
    forum.lateCorrections.map((item) => [item.source, item.role, item.participant, item.summary, item.reason, item.text]),
    forum.cursorStatus,
    forum.cursorLabel,
    forum.stateHash,
  )
  const forumLinks = [
    ...forum.authorityRefs
      .filter((ref) => /^https?:\/\//i.test(ref.href))
      .map((ref, index) => ({
        key: `forum-ref-link-${index}`,
        href: ref.href,
        label: strategyPlainText(ref.text || ref.title || ref.id || ref.reference) || 'Authority reference',
      })),
    ...forum.outcomes
      .filter((outcome) => /^https?:\/\//i.test(outcome.href))
      .map((outcome, index) => ({
        key: `forum-outcome-link-${index}`,
        href: outcome.href,
        label: strategyPlainText(outcome.text || outcome.title || outcome.outcome || outcome.id || outcome.reference) || 'Linked outcome',
      })),
  ]
  return (
    <section
      data-testid="strategy-topic-forum"
      data-available="true"
      data-read-only="true"
      data-checkpoint={forum.checkpoint != null ? String(forum.checkpoint) : ''}
      aria-label="Forum readback"
      className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-card p-3"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[12px] font-semibold tracking-tight text-foreground">Forum readback</h3>
        <p data-testid="strategy-topic-forum-readonly" className="text-[11px] text-muted-foreground">
          Read-only projection · no live chat · no dispatch
        </p>
      </header>

      {visibleOriginalQuestion ? (
        <div className="min-w-0">
          <h4 className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Original question
          </h4>
          <p data-testid="strategy-topic-forum-question" className="break-words text-[11px] text-foreground">
            {visibleOriginalQuestion}
          </p>
        </div>
      ) : null}

      {forum.currentSynthesis ? (
        <div data-testid="strategy-topic-forum-synthesis-wrap" className="min-w-0">
          <SynthesisCard synthesis={forum.currentSynthesis} title="Forum synthesis" testId="strategy-topic-forum-synthesis" />
          {forum.throughRevision != null ? (
            <p data-testid="strategy-topic-forum-through" className="mt-1 text-[11px] text-muted-foreground">
              Through revision {forum.throughRevision}
            </p>
          ) : null}
        </div>
      ) : (
        <p data-testid="strategy-topic-forum-synthesis" className="text-[11px] text-muted-foreground">
          No forum synthesis recorded.
        </p>
      )}

      {showChanges ? (
        <div
          data-testid="strategy-topic-forum-changes"
          data-has-changes={forum.hasChangesSinceCheckpoint ? 'true' : 'false'}
          className="rounded-md border border-border bg-background p-2.5"
        >
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{changesHeading}</h4>
          {forum.hasChangesSinceCheckpoint ? (
            <>
              {visibleRevisions.length ? (
                <ul data-testid="strategy-topic-forum-changed-revisions" className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
                  {visibleRevisions.map((item, index) => (
                    <li key={`fr-${index}`} className="break-words">
                      {item}
                    </li>
                  ))}
                </ul>
              ) : null}
              {visibleCapturesSinceCheckpoint.length ? (
                <ul data-testid="strategy-topic-forum-changed-captures" className="mt-1.5 flex flex-col gap-1">
                  {visibleCapturesSinceCheckpoint.map((capture, index) => (
                    <li key={`fc-${capture.key || index}`} className="break-words text-[11px] text-foreground">
                      <span className="font-medium">{capture.identity}</span>
                      {` · ${capture.takeLabel} · ${capture.provenanceLabel} · ${capture.positionLabel}: ${capture.summary}`}
                    </li>
                  ))}
                </ul>
              ) : null}
              {visibleSynthesesSinceCheckpoint.length ? (
                <ul data-testid="strategy-topic-forum-changed-syntheses" className="mt-1.5 flex flex-col gap-1">
                  {visibleSynthesesSinceCheckpoint.map((entry, index) => (
                    <li key={`fs-${entry.key || index}`} className="break-words text-[11px] text-foreground">
                      Synthesis updated: {entry.summary}
                    </li>
                  ))}
                </ul>
              ) : null}
              {forum.postSynthesisChanges ? (
                <p data-testid="strategy-topic-forum-post-synthesis" className="mt-1.5 text-[11px] text-foreground">
                  Post-synthesis changes recorded after the current synthesis.
                </p>
              ) : null}
              {visibleLateCorrections.length ? (
                <ul data-testid="strategy-topic-forum-late-corrections" className="mt-1.5 flex flex-col gap-1">
                  {visibleLateCorrections.map((item, index) => (
                    <li
                      key={`fl-${item.key || index}`}
                      data-testid="strategy-topic-forum-late-correction"
                      className="break-words text-[11px] text-foreground"
                    >
                      Late correction
                      {item.source ? ` · ${item.source}` : ''}
                      {item.role ? ` · role ${item.role}` : ''}
                      {`: ${item.text}`}
                      {item.reason ? ` (${item.reason})` : ''}
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : (
            <p className="mt-0.5 text-[11px] text-muted-foreground">No changes recorded since the checkpoint.</p>
          )}
        </div>
      ) : null}

      <div className="grid min-w-0 gap-2.5 sm:grid-cols-2">
        <section className="min-w-0 rounded-md border border-border bg-background p-2.5">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Dissent and negative observations
          </h4>
          {visibleDissent.length ? (
            <ul data-testid="strategy-topic-forum-dissent" className="flex flex-col gap-1">
              {visibleDissent.map((item, index) => (
                <li key={`fd-${index}`} className="break-words text-[11px] text-foreground">
                  <span className="font-medium">{item.positionLabel}</span>
                  {item.identity ? ` · ${item.identity}` : ''}
                  {item.takeLabel ? ` · ${item.takeLabel}` : ''}
                  {`: ${item.text}`}
                </li>
              ))}
            </ul>
          ) : (
            <p data-testid="strategy-topic-forum-dissent" className="text-[11px] text-muted-foreground">
              No dissent recorded.
            </p>
          )}
        </section>

        <section className="min-w-0 rounded-md border border-border bg-background p-2.5">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Calls for evidence
          </h4>
          {visibleCallsForEvidence.length ? (
            <ul data-testid="strategy-topic-forum-evidence-calls" className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
              {visibleCallsForEvidence.map((item, index) => (
                <li key={`fe-${index}`} className="break-words">
                  {item}
                </li>
              ))}
            </ul>
          ) : (
            <p data-testid="strategy-topic-forum-evidence-calls" className="text-[11px] text-muted-foreground">
              No calls for evidence recorded.
            </p>
          )}
        </section>
      </div>

      <section className="min-w-0 rounded-md border border-border bg-background p-2.5">
        <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Who still owes a reply
        </h4>
        {visibleObligations.length ? (
          <ul data-testid="strategy-topic-forum-obligations" className="flex flex-col gap-1">
            {visibleObligations.map((obligation, index) => (
              <li
                key={`fo-${obligation.key}-${index}`}
                data-testid="strategy-topic-forum-obligation"
                className="break-words text-[11px] text-foreground"
              >
                <span className="font-medium">{obligation.owner}</span>
                {obligation.topic ? ` · ${obligation.topic}` : ''}
                {obligation.kind ? ` · ${obligation.kind}` : ''}
                {`: ${obligation.text}`}
                {obligation.deadline ? ` · due ${obligation.deadline}` : ''}
              </li>
            ))}
          </ul>
        ) : (
          <p data-testid="strategy-topic-forum-obligations" className="text-[11px] text-muted-foreground">
            No outstanding replies recorded.
          </p>
        )}
        {visibleMissingRoles.length || visibleMissingSlots.length ? (
          <p data-testid="strategy-topic-forum-missing" className="mt-1.5 break-words text-[11px] text-muted-foreground">
            {joinParts([
              visibleMissingRoles.length ? `Missing roles: ${visibleMissingRoles.join(', ')}` : '',
              visibleMissingSlots.length ? `Missing slots: ${visibleMissingSlots.join(', ')}` : '',
            ])}
          </p>
        ) : null}
        {visibleRoleStates.length ? (
          <ul data-testid="strategy-topic-forum-roles" className="mt-1.5 flex flex-col gap-1">
            {visibleRoleStates.map((role) => (
              <li
                key={`frl-${role.key}`}
                data-testid="strategy-topic-forum-role"
                data-role={role.role || role.identity}
                className="break-words text-[11px] text-foreground"
              >
                {joinParts([
                  role.identity,
                  role.state,
                  role.owedReply ? 'reply owed' : '',
                  role.joinedNoAnswer ? 'joined without a reply' : '',
                  role.membershipText,
                ])}
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <div className="grid min-w-0 gap-2.5 sm:grid-cols-2">
        <section className="min-w-0 rounded-md border border-border bg-background p-2.5">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Authority references
          </h4>
          {visibleAuthorityRefs.length ? (
            <ul data-testid="strategy-topic-forum-authority" className="flex flex-col gap-1">
              {visibleAuthorityRefs.map((ref) => (
                <li
                  key={`fa-${ref.key}`}
                  data-testid="strategy-topic-forum-authority-item"
                  className="break-words text-[11px] text-foreground"
                >
                  {ref.href ? (
                    <a
                      href={ref.href}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="underline underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {ref.text}
                    </a>
                  ) : (
                    <span>{ref.text}</span>
                  )}
                  {ref.reference && ref.reference !== ref.text ? (
                    <span className="text-muted-foreground"> · {ref.reference}</span>
                  ) : null}
                  {ref.status ? <span className="text-muted-foreground"> · {ref.status}</span> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p data-testid="strategy-topic-forum-authority" className="text-[11px] text-muted-foreground">
              No authority references recorded.
            </p>
          )}
        </section>

        <section className="min-w-0 rounded-md border border-border bg-background p-2.5">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Outcomes</h4>
          {visibleOutcomes.length ? (
            <ul data-testid="strategy-topic-forum-outcomes" className="flex flex-col gap-1">
              {visibleOutcomes.map((outcome) => (
                <li
                  key={`fout-${outcome.key}`}
                  data-testid="strategy-topic-forum-outcome"
                  className="break-words text-[11px] text-foreground"
                >
                  <span>{outcome.text}</span>
                  {outcome.category ? <span className="text-muted-foreground"> · {outcome.category}</span> : null}
                  {outcome.status ? <span className="text-muted-foreground"> · {outcome.status}</span> : null}
                  {outcome.outcome && outcome.outcome !== outcome.text ? (
                    <span className="text-muted-foreground"> · {outcome.outcome}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p data-testid="strategy-topic-forum-outcomes" className="text-[11px] text-muted-foreground">
              No linked outcomes recorded.
            </p>
          )}
        </section>
      </div>

      <p data-testid="strategy-topic-forum-cursor" className="break-words text-[11px] text-muted-foreground">
        {cursorLine}
      </p>
      {rawForumDetails.length || forumLinks.length ? (
        <details data-testid="strategy-topic-forum-sources" className="min-w-0 text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none font-medium">Sources &amp; details</summary>
          {rawForumDetails.length ? (
            <ul className="mt-1 flex flex-col gap-0.5 break-all">
              {rawForumDetails.map((item, index) => (
                <li key={`forum-src-${index}`}>{item}</li>
              ))}
            </ul>
          ) : null}
          {forumLinks.length ? (
            <ul className="mt-1 flex flex-col gap-0.5 break-all">
              {forumLinks.map((link) => (
                <li key={link.key}>
                  <a
                    href={link.href}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="underline underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {link.label}
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
        </details>
      ) : null}
    </section>
  )
}
export interface StrategyTopicReaderViewProps {
  topic: StrategyTopicView
  index: StrategyIndexResponse | null
  checkpoint: number | null
  initialTab?: ReaderTab
  onRefresh?: () => void
  onBack?: () => void
  onSetCheckpoint?: (revision: number | null) => void
  refreshing?: boolean
}

export function StrategyTopicReaderView({
  topic,
  index,
  checkpoint,
  initialTab = 'summary',
  onRefresh,
  onBack,
  onSetCheckpoint,
  refreshing = false,
}: StrategyTopicReaderViewProps) {
  const [tab, setTab] = useState<ReaderTab>(initialTab)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  useEffect(() => {
    setTab(initialTab)
  }, [topic.issueId, initialTab])
  const decisions = useMemo(() => buildStrategyDecisions(topic, index), [topic, index])
  const allCaptures = useMemo(() => uniqueCaptures(topic), [topic])
  const changes = topic.checkpointChanges

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, indexValue: number) => {
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (indexValue + 1) % TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (indexValue - 1 + TABS.length) % TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = TABS.length - 1
    if (nextIndex < 0) return
    event.preventDefault()
    const next = TABS[nextIndex]
    setTab(next.id)
    tabRefs.current[nextIndex]?.focus()
  }

  const title = strategyPlainText(topic.title) || strategyPlainText(topic.issueId) || 'Strategy topic'
  const headline = strategyPlainText(topic.headline) || strategyPlainExcerpt(title, 120) || 'Strategy discussion'
  const visibleTakeaway = strategyPlainText(topic.takeaway) || strategyPlainExcerpt(topic.takeaway)
  const visibleObservedAt = strategyPlainText(topic.observedAt)
  const topicSources = Array.from(
    new Set([
      topic.issueId,
      topic.alias && topic.alias !== topic.issueId ? topic.alias : '',
      ...(topic.sourcesDetails || []),
      ...strategySourcesDetails(
        topic.title,
        topic.currentSynthesis?.text,
        topic.synthesis?.text,
        topic.currentSynthesis,
        topic.synthesis,
        topic.openQuestions,
        topic.uncertainties,
        topic.evidence,
        topic.implications,
        topic.rounds,
        topic.forum,
      ),
    ]),
  ).filter(Boolean)
  const visibleOpenQuestions = plainItems(topic.openQuestions)
  const visibleUncertainties = plainItems(topic.uncertainties)
  const visibleImplications = plainItems(topic.implications)
  const visibleEvidence = topic.evidence
    .map((item) => ({ text: strategyPlainText(item.text), source: strategyPlainText(item.source) }))
    .filter((item) => item.text || item.source)
  const visibleEvidenceQuestions = [...visibleOpenQuestions, ...visibleUncertainties]
  const visibleWarnings = plainItems(topic.warnings)
  const visibleMemberships = plainItems(topic.memberships)
  const visibleInvitations = plainItems(topic.invitations)
  const visibleInvitationState = strategyPlainText(topic.invitationState)

  return (
    <div data-testid="strategy-topic-reader" data-topic-id={strategyPlainText(topic.issueId) || undefined} className="flex min-w-0 flex-col gap-3">
      <header className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <a
              data-testid="strategy-topic-back"
              href="#/strategy/discussions"
              onClick={(event) => {
                if (!onBack) return
                event.preventDefault()
                onBack()
              }}
              className="text-[11px] text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              ← Back to discussions
            </a>
            <h2 data-testid="strategy-topic-title" className="mt-1 break-words text-[14px] font-semibold text-foreground">
              {headline}
            </h2>
            <p className="break-words text-[11px] text-muted-foreground">
              {strategyPlainText(topic.issueId) || 'Unknown topic'}
              {topic.alias && topic.alias !== topic.issueId ? ` · ${strategyPlainText(topic.alias)}` : ''}
              {topic.revision != null ? ` · revision ${topic.revision}` : ''}
              {visibleObservedAt ? ` · observed ${visibleObservedAt}` : ''}
            </p>
            {visibleTakeaway ? (
              <p data-testid="strategy-topic-takeaway" className="mt-0.5 break-words text-[12px] text-foreground">
                {visibleTakeaway}
              </p>
            ) : null}
            {topicSources.length ? (
              <details data-testid="strategy-topic-sources" className="mt-1 text-[11px] text-muted-foreground">
                <summary className="cursor-pointer select-none font-medium">Sources &amp; details</summary>
                <ul className="mt-1 flex min-w-0 flex-col gap-0.5 break-all">
                  {topicSources.map((item, index) => (
                    <li key={`topic-src-${index}`}>{item}</li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              data-testid="strategy-topic-status"
              data-closed-non-dispatch={topic.closedNonDispatch ? 'true' : 'false'}
              className="rounded-sm border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground"
            >
              {topic.statusLabel}
            </span>
            {onRefresh ? (
              <button
                type="button"
                data-testid="strategy-topic-refresh"
                onClick={onRefresh}
                className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {refreshing ? 'Refreshing…' : 'Refresh topic'}
              </button>
            ) : null}
          </div>
        </div>
        {topic.homes.length ? (
          <ul data-testid="strategy-topic-homes" className="flex flex-wrap gap-1.5 text-[11px]">
            {topic.homes.map((home) => {
              const visibleHomeTitle = strategyPlainText(home.title) || 'Linked home'
              const visibleHomeDomain = strategyPlainText(home.domain)
              return (
                <li
                  key={home.id}
                  data-testid="strategy-topic-home"
                  data-home-id={strategyPlainText(home.id) || undefined}
                  className="rounded-sm border border-border bg-background px-1.5 py-0.5 text-foreground"
                >
                  {visibleHomeTitle}
                  {visibleHomeDomain ? ` · ${visibleHomeDomain}` : ''}
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="text-[11px] text-muted-foreground">No linked home recorded for this topic.</p>
        )}
        {topic.closedNonDispatch ? (
          <p
            data-testid="strategy-topic-closed-note"
            className="rounded-md border border-border bg-muted px-2.5 py-1.5 text-[11px] text-muted-foreground"
          >
            Ordinary closed topic — closure is not a decision and this topic is never treated as one.
          </p>
        ) : null}
        <div
          data-testid="strategy-topic-checkpoint"
          data-checkpoint={checkpoint != null ? String(checkpoint) : ''}
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-[11px] text-muted-foreground"
        >
          <span>
            {checkpoint != null
              ? `Checkpoint revision ${checkpoint}`
              : 'No checkpoint pinned — refresh shows the live topic without inventing a new delta.'}
          </span>
          {onSetCheckpoint && topic.revision != null && checkpoint !== topic.revision ? (
            <button
              type="button"
              data-testid="strategy-topic-set-checkpoint"
              onClick={() => onSetCheckpoint(topic.revision)}
              className="min-h-8 cursor-pointer rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              Set checkpoint at revision {topic.revision}
            </button>
          ) : null}
          {onSetCheckpoint && checkpoint != null ? (
            <button
              type="button"
              data-testid="strategy-topic-clear-checkpoint"
              onClick={() => onSetCheckpoint(null)}
              className="min-h-8 cursor-pointer rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              Clear checkpoint
            </button>
          ) : null}
        </div>
        {checkpoint != null && changes ? (
          <div
            data-testid="strategy-topic-checkpoint-changes"
            data-has-changes={changes.hasChanges ? 'true' : 'false'}
            className="rounded-md border border-border bg-background p-2.5"
          >
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              Changed since checkpoint {checkpoint}
            </h3>
            <p data-testid="strategy-topic-checkpoint-summary" className="mt-0.5 text-[11px] text-foreground">
              {strategyPlainText(changes.summary)}
            </p>
            {changes.captures.length ? (
              <ul data-testid="strategy-topic-checkpoint-captures" className="mt-1.5 flex flex-col gap-1.5">
                {changes.captures.map((capture, indexValue) => (
                  <li key={`cp-c-${capture.key || indexValue}`} className="text-[11px] text-foreground">
                    <span className="font-medium">{strategyPlainText(captureIdentityLabel(capture)) || 'Unattributed'}</span>
                    {` · ${capture.takeLabel} · ${capture.provenance.label} · ${capture.positionLabel}: ${strategyPlainText(capture.summary)}`}
                  </li>
                ))}
              </ul>
            ) : null}
            {changes.syntheses.length ? (
              <ul data-testid="strategy-topic-checkpoint-syntheses" className="mt-1.5 flex flex-col gap-1.5">
                {changes.syntheses.map((entry, indexValue) => (
                  <li key={`cp-s-${entry.key || indexValue}`} className="text-[11px] text-foreground">
                    Synthesis changed: {strategyPlainText(entry.summary) || strategyPlainText(entry.warning)}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        {topic.ambiguous ? (
          <p
            data-testid="strategy-topic-ambiguous-note"
            role="status"
            className="rounded-md border border-border bg-muted px-2.5 py-1.5 text-[11px] text-muted-foreground"
          >
            Some entries are ambiguous or malformed; they are shown explicitly and never treated as agreement.
          </p>
        ) : null}
      </header>

      <div
        data-testid="strategy-reader-tabs"
        role="tablist"
        aria-label="Topic reader sections"
        className="flex w-full flex-wrap gap-1 rounded-md border border-border bg-muted p-0.5 sm:w-fit"
      >
        {TABS.map((item, indexValue) => {
          const active = tab === item.id
          return (
            <button
              key={item.id}
              ref={(el) => {
                tabRefs.current[indexValue] = el
              }}
              type="button"
              role="tab"
              id={`strategy-reader-tab-${item.id}`}
              aria-selected={active}
              aria-controls="strategy-reader-panel"
              tabIndex={active ? 0 : -1}
              data-testid={`strategy-reader-tab-${item.id}`}
              className={
                active
                  ? 'min-h-11 flex-1 cursor-pointer rounded-sm border border-border bg-card px-2.5 text-xs font-medium text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:min-h-9 sm:flex-none'
                  : 'min-h-11 flex-1 cursor-pointer rounded-sm border border-transparent bg-transparent px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:min-h-9 sm:flex-none'
              }
              onClick={() => setTab(item.id)}
              onKeyDown={(event) => onTabKeyDown(event, indexValue)}
            >
              {item.label}
            </button>
          )
        })}
      </div>

      <div
        id="strategy-reader-panel"
        data-testid="strategy-reader-panel"
        data-tab={tab}
        role="tabpanel"
        aria-labelledby={`strategy-reader-tab-${tab}`}
        className="flex min-w-0 flex-col gap-3"
      >
        {tab === 'summary' ? (
          <>
            {topic.currentSynthesis ? (
              <section aria-label="Current synthesis" className="min-w-0">
                <SynthesisCard synthesis={topic.currentSynthesis} title="Current synthesis" testId="strategy-topic-synthesis" />
              </section>
            ) : (
              <section
                data-testid="strategy-topic-no-synthesis"
                className="rounded-lg border border-border bg-card p-3 text-[12px] text-foreground"
              >
                No synthesis yet. Nothing is synthesized to fill the space.
              </section>
            )}
            <ForumReadback forum={topic.forum} />
            <section aria-label="Subsequent contributions" className="flex min-w-0 flex-col gap-2">
              <h3 className="text-[12px] font-semibold tracking-tight text-foreground">Subsequent contributions</h3>
              <div data-testid="strategy-topic-later" className="flex min-w-0 flex-col gap-2">
                {topic.subsequent.length ? (
                  topic.subsequent.map((capture, indexValue) => (
                    <ContributionCard key={`later-${capture.key || indexValue}`} capture={capture} testId="strategy-topic-later-item" />
                  ))
                ) : (
                  <p className="text-[11px] text-muted-foreground">No subsequent contributions recorded.</p>
                )}
              </div>
            </section>
            <div className="grid min-w-0 gap-3 lg:grid-cols-2">
              <section aria-label="Agreement" className="min-w-0 rounded-lg border border-border bg-card p-3">
                <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Agreement</h3>
                <div data-testid="strategy-topic-agreement" className="flex min-w-0 flex-col gap-1.5">
                  {topic.agreement.length ? (
                    topic.agreement.map((item, indexValue) => (
                      <p key={`agree-${indexValue}`} className="break-words text-[11px] text-foreground">
                        <span className="font-medium">
                          {item.display || item.role || item.actor
                            ? strategyPlainText(captureIdentityLabel(item)) || 'Participant'
                            : 'Participant'}
                        </span>
                        {` · ${item.takeLabel} · ${item.provenanceLabel}: ${strategyPlainText(item.text)}`}
                      </p>
                    ))
                  ) : (
                    <p className="text-[11px] text-muted-foreground">No agreement recorded.</p>
                  )}
                </div>
              </section>
              <section aria-label="Dissent and uncertainty" className="min-w-0 rounded-lg border border-border bg-card p-3">
                <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Objections, amendments and uncertainty</h3>
                <div data-testid="strategy-topic-dissent" className="flex min-w-0 flex-col gap-1.5">
                  {topic.dissent.length ? (
                    topic.dissent.map((item, indexValue) => (
                      <p key={`dissent-${indexValue}`} className="break-words text-[11px] text-foreground">
                        <span className="font-medium">{item.positionLabel}</span>
                        {item.display || item.role || item.actor
                          ? ` · ${strategyPlainText(captureIdentityLabel(item))}`
                          : ''}
                        {` · ${item.takeLabel} · ${item.provenanceLabel}: ${strategyPlainText(item.text)}`}
                      </p>
                    ))
                  ) : (
                    <p className="text-[11px] text-muted-foreground">No dissent or objections recorded.</p>
                  )}
                </div>
              </section>
            </div>
            <div className="grid min-w-0 gap-3 lg:grid-cols-2">
              <section aria-label="Open questions" className="min-w-0 rounded-lg border border-border bg-card p-3">
                <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Open questions</h3>
                <ul data-testid="strategy-topic-questions" className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
                  {topic.openQuestions.length ? (
                    visibleOpenQuestions.map((item, indexValue) => (
                      <li key={`q-${indexValue}`} className="break-words">
                        {item}
                      </li>
                    ))
                  ) : (
                    <li className="list-none text-muted-foreground">No open questions recorded.</li>
                  )}
                </ul>
              </section>
              <section aria-label="Uncertainties" className="min-w-0 rounded-lg border border-border bg-card p-3">
                <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Uncertainties</h3>
                <ul data-testid="strategy-topic-uncertainties" className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
                  {topic.uncertainties.length ? (
                    visibleUncertainties.map((item, indexValue) => (
                      <li key={`u-${indexValue}`} className="break-words">
                        {item}
                      </li>
                    ))
                  ) : (
                    <li className="list-none text-muted-foreground">No uncertainties recorded.</li>
                  )}
                </ul>
              </section>
            </div>
          </>
        ) : null}

        {tab === 'discussion' ? (
          <>
            <section aria-label="Contributions" className="flex min-w-0 flex-col gap-2">
              <h3 className="text-[12px] font-semibold tracking-tight text-foreground">All contributions</h3>
              <div data-testid="strategy-topic-contributions" className="flex min-w-0 flex-col gap-2">
                {allCaptures.length ? (
                  allCaptures.map((capture, indexValue) => (
                    <ContributionCard key={`all-${capture.key || indexValue}`} capture={capture} testId="strategy-topic-contribution" />
                  ))
                ) : (
                  <p className="text-[11px] text-muted-foreground">No contributions yet.</p>
                )}
              </div>
            </section>
            <section aria-label="Rounds" className="min-w-0 rounded-lg border border-border bg-card p-3">
              <h3 className="mb-1 text-[12px] font-semibold tracking-tight text-foreground">Round markers and coordination receipts</h3>
              <p className="mb-2 text-[11px] text-muted-foreground">
                Round markers are coordination receipts, not votes; they never count as agreement or dissent.
              </p>
              <div data-testid="strategy-topic-rounds" className="flex min-w-0 flex-col gap-2">
                {topic.rounds.length ? (
                  topic.rounds.map((round, indexValue) => {
                    const visibleRoundKey = strategyPlainText(round.roundKey) || 'Round'
                    const visibleRoundMode = strategyPlainText(round.mode)
                    const visibleRoundQuestion = strategyPlainText(round.question)
                    const visibleRoundSummary = strategyPlainText(round.summary)
                    const visibleRoundWarning = strategyPlainText(round.warning)
                    const visibleParticipants = plainItems(round.participants)
                    const visibleFirstTakeRoles = plainItems(round.firstTakeRoles)
                    const visibleMissingFirstTakes = plainItems(round.missingFirstTakes)
                    return (
                      <article
                        key={`round-${round.roundKey || indexValue}`}
                        data-testid="strategy-topic-round"
                        data-round-key={strategyPlainText(round.roundKey) || undefined}
                        className="min-w-0 rounded-md border border-border bg-background p-2.5 text-[11px] text-foreground"
                      >
                        <p className="font-medium">
                          {visibleRoundKey}
                          {visibleRoundMode ? ` · mode ${visibleRoundMode}` : ''}
                          {round.complete ? ' · complete' : ' · incomplete'}
                          {round.relayed ? ' · relayed' : ''}
                        </p>
                        {visibleRoundQuestion ? <p className="mt-0.5 text-muted-foreground">Question: {visibleRoundQuestion}</p> : null}
                        {visibleRoundSummary ? <p className="mt-0.5">{visibleRoundSummary}</p> : null}
                        <p className="mt-0.5 text-muted-foreground">
                          Participants: {visibleParticipants.length ? visibleParticipants.join(', ') : 'none recorded'}
                        </p>
                        <p className="mt-0.5 text-muted-foreground">
                          First takes: {visibleFirstTakeRoles.length ? visibleFirstTakeRoles.join(', ') : 'none recorded'}
                        </p>
                        <p className="mt-0.5 text-muted-foreground">
                          Missing first takes: {visibleMissingFirstTakes.length ? visibleMissingFirstTakes.join(', ') : 'none'}
                        </p>
                        {visibleRoundWarning ? <p className="mt-0.5 text-muted-foreground">{visibleRoundWarning}</p> : null}
                      </article>
                    )
                  })
                ) : (
                  <p className="text-[11px] text-muted-foreground">No round markers recorded.</p>
                )}
              </div>
            </section>
            <section aria-label="Memberships and invitations" className="min-w-0 rounded-lg border border-border bg-card p-3">
              <h3 className="mb-1 text-[12px] font-semibold tracking-tight text-foreground">Memberships and invitations</h3>
              <p data-testid="strategy-topic-memberships" className="break-words text-[11px] text-muted-foreground">
                {joinParts([
                  visibleMemberships.length ? `memberships ${visibleMemberships.join(', ')}` : '',
                  visibleInvitations.length ? `invitations ${visibleInvitations.join(', ')}` : '',
                  visibleInvitationState ? `invitation state ${visibleInvitationState}` : '',
                ]) || 'No memberships or invitations recorded.'}
              </p>
            </section>
            {topic.warnings.length ? (
              <section
                data-testid="strategy-topic-warnings"
                className="min-w-0 rounded-lg border border-border bg-muted p-3 text-[11px] text-muted-foreground"
              >
                <h3 className="mb-1 text-[12px] font-semibold text-foreground">Data notes</h3>
                {visibleWarnings.length ? (
                  <ul className="list-disc space-y-0.5 pl-4">
                    {visibleWarnings.map((warning, indexValue) => (
                      <li key={`warn-${indexValue}`} className="break-words">
                        {warning}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}
          </>
        ) : null}

        {tab === 'evidence' ? (
          <>
            <section aria-label="Evidence" className="min-w-0 rounded-lg border border-border bg-card p-3">
              <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Evidence</h3>
              <div data-testid="strategy-topic-evidence" className="flex min-w-0 flex-col gap-1.5">
                {topic.evidence.length ? (
                  visibleEvidence.map((item, indexValue) => (
                    <p key={`ev-${indexValue}`} className="break-words text-[11px] text-foreground">
                      {item.text}
                      {item.source ? (
                        <span className="text-muted-foreground">{item.text ? ' · ' : ''}source: {item.source}</span>
                      ) : null}
                    </p>
                  ))
                ) : (
                  <p className="text-[11px] text-muted-foreground">No evidence recorded.</p>
                )}
              </div>
            </section>
            <section aria-label="Implications" className="min-w-0 rounded-lg border border-border bg-card p-3">
              <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Implications</h3>
              <ul data-testid="strategy-topic-implications" className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
                {topic.implications.length ? (
                  visibleImplications.map((item, indexValue) => (
                    <li key={`imp-${indexValue}`} className="break-words">
                      {item}
                    </li>
                  ))
                ) : (
                  <li className="list-none text-muted-foreground">No implications recorded.</li>
                )}
              </ul>
            </section>
            <section aria-label="Open questions and uncertainties" className="min-w-0 rounded-lg border border-border bg-card p-3">
              <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Open questions and uncertainties</h3>
              <ul data-testid="strategy-topic-evidence-questions" className="list-disc space-y-0.5 pl-4 text-[11px] text-foreground">
                {[...topic.openQuestions, ...topic.uncertainties].length ? (
                  visibleEvidenceQuestions.map((item, indexValue) => (
                    <li key={`eq-${indexValue}`} className="break-words">
                      {item}
                    </li>
                  ))
                ) : (
                  <li className="list-none text-muted-foreground">No open questions or uncertainties recorded.</li>
                )}
              </ul>
            </section>
          </>
        ) : null}

        {tab === 'decisions' ? (
          <>
            <section aria-label="Accepted decisions" className="min-w-0 rounded-lg border border-border bg-card p-3">
              <h3 className="mb-1 text-[12px] font-semibold tracking-tight text-foreground">Accepted decisions</h3>
              <p className="mb-2 text-[11px] text-muted-foreground">
                Only accepted decisions from the decisions index or recorded topic decisions appear here. Closed non-dispatch topics are not decisions.
              </p>
              <div data-testid="strategy-topic-decisions" className="flex min-w-0 flex-col gap-2">
                {decisions.accepted.length ? (
                  decisions.accepted.map((decision, indexValue) => {
                    const visibleTitle = strategyPlainExcerpt(decision.title, 120) || 'Untitled decision'
                    const visibleId = strategyPlainText(decision.id)
                    const visibleSummary = strategyPlainText(decision.summary) || strategyPlainExcerpt(decision.summary)
                    const visibleSourceVersion = strategyPlainText(decision.sourceVersion)
                    const visibleDomains = plainItems(decision.domains)
                    const visibleSourceLabel = strategyPlainText(decision.sourceLabel)
                    return (
                      <article
                        key={`dec-${decision.id || indexValue}`}
                        data-testid="strategy-topic-decision"
                        data-status={decision.status}
                        className="min-w-0 rounded-md border border-border bg-background p-2.5"
                      >
                        <p className="text-[12px] font-medium text-foreground">
                          {visibleTitle}
                          {visibleId ? <span className="ml-1 text-[11px] text-muted-foreground">({visibleId})</span> : null}
                        </p>
                        {visibleSummary ? <p className="mt-0.5 break-words text-[11px] text-foreground">{visibleSummary}</p> : null}
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          {decision.statusLabel}
                          {visibleSourceVersion ? ` · version ${visibleSourceVersion}` : ''}
                          {visibleDomains.length ? ` · domains ${visibleDomains.join(', ')}` : ''}
                        </p>
                        {visibleSourceLabel ? (
                          <p className="mt-0.5 text-[11px] text-muted-foreground">{visibleSourceLabel}</p>
                        ) : null}
                        <DecisionSourcesDetails decision={decision} testId="strategy-topic-decision-sources" />
                      </article>
                    )
                  })
                ) : (
                  <p className="text-[11px] text-muted-foreground">No accepted decisions recorded for this topic.</p>
                )}
              </div>
            </section>
            <section aria-label="Proposals" className="min-w-0 rounded-lg border border-border bg-card p-3">
              <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Proposals (not accepted)</h3>
              <div data-testid="strategy-topic-proposals" className="flex min-w-0 flex-col gap-1.5">
                {decisions.proposals.length ? (
                  decisions.proposals.map((decision, indexValue) => {
                    const visibleTitle = strategyPlainExcerpt(decision.title, 120) || 'Untitled proposal'
                    const visibleId = strategyPlainText(decision.id)
                    const visibleSummary = strategyPlainText(decision.summary) || strategyPlainExcerpt(decision.summary)
                    const visibleSourceLabel = strategyPlainText(decision.sourceLabel)
                    return (
                      <article
                        key={`prop-${decision.id || indexValue}`}
                        data-testid="strategy-topic-proposal"
                        data-status={decision.status}
                        className="min-w-0 rounded-md border border-border bg-background p-2.5 text-[11px] text-foreground"
                      >
                        <p className="break-words">
                          <span className="font-medium">{visibleTitle}</span>
                          {visibleId ? ` (${visibleId})` : ''} · {decision.statusLabel}
                          {visibleSummary ? `: ${visibleSummary}` : ''}
                        </p>
                        {visibleSourceLabel ? (
                          <p className="mt-0.5 text-[11px] text-muted-foreground">{visibleSourceLabel}</p>
                        ) : null}
                        <DecisionSourcesDetails decision={decision} testId="strategy-topic-proposal-sources" />
                      </article>
                    )
                  })
                ) : (
                  <p className="text-[11px] text-muted-foreground">No proposals recorded.</p>
                )}
              </div>
              {!decisions.indexAvailable && decisions.indexReason ? (
                <p className="mt-1.5 text-[11px] text-muted-foreground">
                  Decisions index unavailable ({strategyPlainText(decisions.indexReason)}); no decisions were inferred.
                </p>
              ) : null}
            </section>
          </>
        ) : null}

        {tab === 'history' ? (
          <>
            <section aria-label="Version history" className="flex min-w-0 flex-col gap-2">
              <h3 className="text-[12px] font-semibold tracking-tight text-foreground">Full version history</h3>
              <div data-testid="strategy-topic-history" className="flex min-w-0 flex-col gap-2">
                {topic.syntheses.length ? (
                  topic.syntheses.map((entry, indexValue) => {
                    const isCurrent =
                      topic.currentSynthesis &&
                      (entry.key || entry.summary) === (topic.currentSynthesis.key || topic.currentSynthesis.summary)
                    return (
                      <SynthesisCard
                        key={`hist-syn-${entry.key || indexValue}`}
                        synthesis={entry}
                        title={isCurrent ? 'Current synthesis' : `Prior synthesis version ${entry.revision ?? indexValue + 1}`}
                        testId="strategy-topic-history-synthesis"
                      />
                    )
                  })
                ) : topic.currentSynthesis ? (
                  <SynthesisCard synthesis={topic.currentSynthesis} title="Current synthesis" testId="strategy-topic-history-synthesis" />
                ) : (
                  <p className="text-[11px] text-muted-foreground">No synthesis versions recorded.</p>
                )}
              </div>
              <div data-testid="strategy-topic-history-entries" className="flex min-w-0 flex-col gap-1.5">
                {topic.history.length ? (
                  topic.history.map((entry, indexValue) => {
                    const visibleKind = strategyPlainText(entry.kind) || 'entry'
                    const visibleAt = strategyPlainText(entry.at)
                    const visibleRole = strategyPlainText(entry.role)
                    const visibleActor = strategyPlainText(entry.actor)
                    const visibleModel = strategyPlainText(entry.model)
                    const visibleSummary = strategyPlainText(entry.summary) || 'Details under Sources & details.'
                    return (
                      <p
                        key={`hist-${entry.kind}-${entry.key || indexValue}`}
                        data-testid="strategy-topic-history-entry"
                        data-kind={visibleKind}
                        className="break-words text-[11px] text-foreground"
                      >
                        <span className="font-medium uppercase">{visibleKind}</span>
                        {entry.revision != null ? ` · revision ${entry.revision}` : ''}
                        {visibleAt ? ` · ${visibleAt}` : ''}
                        {visibleRole ? ` · role ${visibleRole}` : ''}
                        {visibleActor ? ` · author ${visibleActor}` : ''}
                        {visibleModel ? ` · model ${visibleModel}` : ''}
                        {entry.positionLabel ? ` · ${entry.positionLabel}` : ''}
                        {entry.takeLabel ? ` · ${entry.takeLabel}` : ''}
                        {` · ${entry.provenanceLabel}: ${visibleSummary}`}
                      </p>
                    )
                  })
                ) : (
                  <p className="text-[11px] text-muted-foreground">No version history recorded.</p>
                )}
              </div>
            </section>
            <section aria-label="Preserved dissent" className="min-w-0 rounded-lg border border-border bg-card p-3">
              <h3 className="mb-1.5 text-[12px] font-semibold tracking-tight text-foreground">Preserved dissent and negative observations</h3>
              <div data-testid="strategy-topic-history-dissent" className="flex min-w-0 flex-col gap-1.5">
                {topic.dissent.length ? (
                  topic.dissent.map((item, indexValue) => (
                    <p key={`hd-${indexValue}`} className="break-words text-[11px] text-foreground">
                      <span className="font-medium">{item.positionLabel}</span>
                      {item.display || item.role || item.actor
                        ? ` · ${strategyPlainText(captureIdentityLabel(item))}`
                        : ''}: {strategyPlainText(item.text)}
                    </p>
                  ))
                ) : (
                  <p className="text-[11px] text-muted-foreground">No dissent or negative observations recorded.</p>
                )}
              </div>
            </section>
          </>
        ) : null}
      </div>
      <p className="text-[11px] text-muted-foreground">
        Read-only projection · no writes, enrollment or sends · first pass ({strategyTakeLabel('first')}) and follow-up ({strategyTakeLabel('followup')}) are kept distinct.
      </p>
    </div>
  )
}

const TOPIC_LOAD_TIMEOUT_MS = 12000

export function StrategyTopicReader({ topicId, checkpoint, onSetCheckpoint, onBack }: ReaderProps) {
  const [index, setIndex] = useState<StrategyIndexResponse | null>(null)
  const [tick, setTick] = useState(0)
  const [timedOut, setTimedOut] = useState(false)
  const topicResource = useStrategyTopicResource(topicId, checkpoint, tick)
  const data = topicResource.data
  const loading = topicResource.loading
  const error = topicResource.error

  useEffect(() => {
    if (!loading || data) {
      setTimedOut(false)
      return
    }
    const timer = setTimeout(() => setTimedOut(true), TOPIC_LOAD_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [loading, data, topicId, tick])

  useEffect(() => {
    let cancelled = false
    getStrategyIndex()
      .then((response) => {
        if (cancelled) return
        setIndex(response)
      })
      .catch(() => {
        if (cancelled) return
        setIndex(null)
      })
    return () => {
      cancelled = true
    }
  }, [topicId, checkpoint, tick])

  const topic = useMemo(() => buildStrategyTopic(data, { checkpoint }), [data, checkpoint])

  if (loading && !data && timedOut) {
    return (
      <div
        data-testid="strategy-topic-timeout"
        role="alert"
        className="mx-auto flex max-w-xl flex-col gap-2 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Topic discussion</h2>
        <p className="text-[12px] text-foreground">This topic discussion is taking longer than expected.</p>
        <p className="text-[11px] text-muted-foreground">
          The helper has not answered yet. Nothing was inferred while waiting.
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => {
              setTimedOut(false)
              setTick((value) => value + 1)
            }}
          >
            Retry
          </button>
          <a
            href="#/strategy/discussions"
            onClick={(event) => {
              event.preventDefault()
              onBack()
            }}
            className="inline-flex min-h-8 items-center rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground underline-offset-2 hover:underline"
          >
            Back to discussions
          </a>
        </div>
      </div>
    )
  }
  if (loading && !data) {
    return (
      <div
        data-testid="strategy-topic-loading"
        role="status"
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Topic discussion</h2>
        <p className="text-[12px] text-muted-foreground">Loading topic discussion…</p>
      </div>
    )
  }
  if (error) {
    return (
      <div
        data-testid="strategy-topic-error"
        role="alert"
        className="mx-auto flex max-w-xl flex-col gap-2 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Topic discussion</h2>
        <p className="text-[12px] text-foreground">Could not load this topic discussion.</p>
        <p className="break-words text-[11px] text-muted-foreground">{error}</p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => setTick((value) => value + 1)}
          >
            Retry
          </button>
          <a
            href="#/strategy/discussions"
            onClick={(event) => {
              event.preventDefault()
              onBack()
            }}
            className="inline-flex min-h-8 items-center rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground underline-offset-2 hover:underline"
          >
            Back to discussions
          </a>
        </div>
      </div>
    )
  }
  if (!data || data.available !== true) {
    return (
      <div
        data-testid="strategy-topic-unavailable"
        role="status"
        data-reason={data?.reason || undefined}
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Topic discussion</h2>
        <p className="text-[12px] text-foreground">This topic discussion is unavailable.</p>
        <p className="text-[11px] text-muted-foreground">{unavailableCopy(data?.reason)}</p>
        <div className="mt-1">
          <a
            href="#/strategy/discussions"
            onClick={(event) => {
              event.preventDefault()
              onBack()
            }}
            className="text-[11px] text-foreground underline underline-offset-2"
          >
            Back to discussions
          </a>
        </div>
      </div>
    )
  }
  return (
    <StrategyTopicReaderView
      topic={topic}
      index={index}
      checkpoint={checkpoint}
      refreshing={loading}
      onRefresh={() => setTick((value) => value + 1)}
      onBack={onBack}
      onSetCheckpoint={(revision) => onSetCheckpoint(topicId, revision)}
    />
  )
}
