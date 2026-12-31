import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  EMPTY_STRATEGY_DISCUSSION_FILTERS,
  buildStrategyCompare,
  buildStrategyDecisions,
  buildStrategyDiscussions,
  buildStrategyForum,
  buildStrategyOverview,
  normalizeStrategyParticipant,
  buildStrategyTopic,
  captureIdentityLabel,
  filterStrategyDiscussions,
  normalizeDomainKey,
  parseStrategyHashQuery,
  resolveStrategyCheckpoint,
  strategyCapabilityLabel,
  strategyDiscussionFacets,
  strategyTakeLabel,
} from '../src/components/strategy/strategyModel.ts'
import {
  STRATEGY_OVERVIEW_KEY,
  acquireStrategyResource,
  refreshStrategyResource,
  releaseStrategyResource,
  resetStrategyReadCache,
  strategyResourceSnapshot,
  strategyTopicResourceKey,
  subscribeStrategyResource,
} from '../src/components/strategy/strategyReadCache.ts'
import { normalizeStrategyIndex } from '../src/components/strategy/strategyIndexModel.ts'
import type { StrategyIndexResponse, StrategyOverviewResponse, StrategyTopicResponse } from '../src/types.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const { StrategyDiscussionsView } = (await loadTsx('src/components/strategy/StrategyDiscussions.tsx')) as {
  StrategyDiscussionsView: (props: Record<string, unknown>) => unknown
}
const { StrategyTopicReaderView } = (await loadTsx('src/components/strategy/StrategyTopicReader.tsx')) as {
  StrategyTopicReaderView: (props: Record<string, unknown>) => unknown
}
const { StrategyCompare } = (await loadTsx('src/components/strategy/StrategyCompare.tsx')) as {
  StrategyCompare: (props: Record<string, unknown>) => unknown
}
const { StrategyOverview } = (await loadTsx('src/components/strategy/StrategyOverview.tsx')) as {
  StrategyOverview: (props: Record<string, unknown>) => unknown
}
const { StrategyDecisionsView } = (await loadTsx('src/components/strategy/StrategyDecisions.tsx')) as {
  StrategyDecisionsView: (props: Record<string, unknown>) => unknown
}
const { StrategyResearchView } = (await loadTsx('src/components/strategy/StrategyResearch.tsx')) as {
  StrategyResearchView: (props: Record<string, unknown>) => unknown
}

const AT = '2030-06-01T00:00:00.000Z'

function stripTags(text: string): string {
  let out = ''
  let inTag = false
  for (const char of text) {
    if (char === '<') {
      inTag = true
      continue
    }
    if (char === '>' && inTag) {
      inTag = false
      continue
    }
    if (!inTag) out += char
  }
  return out.trim()
}

function capture(key: string, role: string, extra: Record<string, unknown> = {}) {
  return {
    capture_key: key,
    role,
    display: role.replace(/^role-/, '').replace(/^./, (c) => c.toUpperCase()) + ' Lead',
    actor: 'actor-' + role,
    model: 'model-' + role,
    client: 'client-' + role,
    round_key: 'round-1',
    take: 'first',
    provenance: 'direct',
    relayed_from: null,
    position: 'agree',
    summary: 'Summary ' + key,
    created_at: AT,
    comment_revision: 1,
    legacy: false,
    attribution_missing: false,
    attributed: true,
    malformed: false,
    evidence: [],
    ...extra,
  }
}

function synthesis(key: string, extra: Record<string, unknown> = {}) {
  return {
    synthesis_key: key,
    summary: 'Synthesis ' + key,
    through: 2,
    coverage: 'Covers comments through #2',
    actor: 'actor-alpha',
    model: 'model-alpha-synth',
    role: 'role-alpha',
    created_at: AT,
    revision: 1,
    comment_revision: 1,
    provenance: 'direct',
    relayed_from: null,
    legacy: false,
    attribution_missing: false,
    attributed: true,
    malformed: false,
    evidence: [],
    open_questions: [],
    uncertainties: [],
    implications: [],
    ...extra,
  }
}

function topicResponse(extra: Record<string, unknown> = {}): StrategyTopicResponse {
  const alphaFirst = capture('alpha-first', 'role-alpha', {
    comment_revision: 1,
    evidence: ['Alpha evidence one'],
    open_question: 'Which alpha constraint matters most?',
  })
  const betaFirst = capture('beta-first', 'role-beta', {
    actor: 'guest-beta',
    take: 'first',
    provenance: 'guest',
    guest: true,
    position: 'object',
    summary: 'Beta first take objects on cost grounds.',
    comment_revision: 2,
    evidence: ['Beta evidence one'],
    uncertainty: 'Cost range unverified',
  })
  const betaFollow = capture('beta-follow', 'role-beta', {
    take: 'followup',
    provenance: 'relayed',
    relayed_from: 'role-alpha',
    position: 'amend',
    summary: 'Beta informed follow-up after relay.',
    comment_revision: 3,
    evidence: ['Alpha evidence one'],
    open_question: 'Should the rollback path be tested?',
  })
  const syn1 = synthesis('syn-1', {
    summary: 'Initial synthesis.',
    through: 2,
    revision: 1,
    comment_revision: 1,
    evidence: ['Alpha evidence one'],
    open_question: 'Which alpha constraint matters most?',
    implications: ['Initial implication'],
  })
  const syn2 = synthesis('syn-2', {
    summary: 'Updated synthesis.',
    through: 3,
    revision: 2,
    comment_revision: 3,
    evidence: ['Alpha evidence one', 'Beta evidence one'],
    open_questions: ['Should the rollback path be tested?'],
    implications: ['Rollback test implication'],
  })
  return {
    available: true,
    observed_at: AT,
    issue_id: 'fx-dest-topic-alpha',
    title: 'Discussion topic for domain-alpha',
    alias: 'fx-dest-alias-alpha',
    domain: 'domain-alpha',
    revision: 3,
    since_revision: null,
    status: 'open',
    synthesis: syn2,
    current_synthesis: syn2,
    syntheses: [syn1, syn2],
    captures: [alphaFirst, betaFirst, betaFollow],
    deltas: [betaFollow],
    uncovered_deltas: [betaFollow],
    later_deltas: [betaFollow],
    new_captures: [],
    new_syntheses: [],
    dissent: [betaFirst, betaFollow],
    open_questions: ['Which alpha constraint matters most?', 'Should the rollback path be tested?'],
    uncertainties: ['Cost range unverified'],
    evidence: ['Alpha evidence one', 'Beta evidence one'],
    version_history: [{ version: 1, revision: 1, at: AT, summary: 'First version recorded.', actor: 'actor-alpha', model: 'model-alpha-synth' }],
    homes: [
      { id: 'fx-dest-home-alpha', title: 'Domain Alpha home', domain: 'domain-alpha', slot: 'alpha', status: 'open' },
    ],
    home_slots: ['alpha'],
    participants: [
      {
        role: 'role-alpha',
        display: 'Alpha Lead',
        bound: true,
        binding: { slot: 'alpha-slot', revision: 3, state: 'live', harness: 'harness-alpha', host: 'host-alpha' },
        state: 'live',
        membership: 'joined',
        revision: 3,
        checkpoint: 2,
        comment_revision: 3,
        open_request: { rounds: [], invitations: [], pending: [], missing_first_takes: [] },
        preference: { status: 'recorded', summary: 'Option A' },
      },
      {
        role: 'role-beta',
        display: 'Beta Lead',
        bound: true,
        binding: { slot: 'beta-slot', revision: 3, state: 'live', harness: 'harness-beta', host: 'host-beta' },
        state: 'live',
        membership: 'joined',
        revision: 3,
        checkpoint: 2,
        comment_revision: 3,
        open_request: { rounds: [], invitations: [], pending: [], missing_first_takes: [] },
        preference: { status: 'unknown' },
      },
    ],
    rounds: [
      {
        round_key: 'round-alpha-1',
        mode: 'first-pass',
        participants: ['role-alpha', 'role-beta'],
        question: 'Should domain alpha roll out first?',
        summary: 'First-pass round.',
        revision: 1,
        first_takes: [alphaFirst, betaFirst],
        first_take_roles: ['role-alpha', 'role-beta'],
        missing_first_takes: [],
        relayed: false,
        complete: true,
      },
      {
        round_key: 'round-alpha-2',
        mode: 'followup',
        participants: ['role-alpha', 'role-beta'],
        question: 'What should the rollback test cover?',
        summary: 'Follow-up round.',
        revision: 2,
        first_takes: [],
        first_take_roles: [],
        missing_first_takes: [],
        relayed: true,
        complete: false,
      },
    ],
    memberships: ['role-alpha (joined)'],
    invitations: ['role-beta (accepted)'],
    invitation_state: 'accepted',
    approval: null,
    approval_asserted: false,
    ...extra,
  }
}

function overview(): StrategyOverviewResponse {
  return {
    available: true,
    observed_at: AT,
    homes: [
      {
        id: 'fx-dest-home-alpha',
        slot: 'alpha',
        domain: 'domain-alpha',
        title: 'Domain Alpha home',
        status: 'open',
        state: 'live',
        linked_topics: [
          {
            id: 'fx-dest-topic-alpha',
            title: 'Discussion topic for domain-alpha',
            alias: 'fx-dest-alias-alpha',
            status: 'open',
          },
          {
            id: 'fx-dest-topic-shared',
            title: 'Shared discussion topic',
            alias: 'fx-dest-alias-shared',
            status: 'open',
          },
        ],
      },
      {
        id: 'fx-dest-home-beta',
        slot: 'beta',
        domain: 'domain-beta',
        title: 'Domain Beta home',
        status: 'open',
        state: 'live',
        linked_topics: [
          {
            id: 'fx-dest-topic-beta',
            title: 'Discussion topic for domain-beta',
            alias: 'fx-dest-alias-beta',
            status: 'open',
          },
          {
            id: 'fx-dest-topic-shared',
            title: 'Shared discussion topic',
            alias: 'fx-dest-alias-shared',
            status: 'open',
          },
        ],
      },
    ],
    participants: [],
  }
}

function indexResponse(): StrategyIndexResponse {
  return {
    available: true,
    observed_at: AT,
    entries: [
      {
        id: 'XD-101',
        title: 'Decision — domain alpha rollout',
        status: 'accepted',
        source: { label: 'Fixture decision record', href: 'https://example.com/decisions/XD-101', version: 'v2' },
        what_it_decides: 'Accept the domain alpha rollout with a rollback test.',
        domains: [{ domain: 'domain-alpha', disposition: 'adopted' }],
      },
      {
        id: 'XD-102',
        title: 'Proposal — domain beta budget',
        status: 'proposal',
        source: { label: 'Fixture decision record', href: 'https://example.com/decisions/XD-102', version: 'v1' },
        what_it_proposes: 'Propose the domain beta budget line.',
        domains: [{ domain: 'domain-beta', disposition: 'not applicable' }],
      },
    ],
  }
}

describe('strategy topic reader projection', () => {
  it('projects synthesis, subsequent contributions, dissent, questions, evidence and history', () => {
    const topic = buildStrategyTopic(topicResponse())
    assert.equal(topic.available, true)
    assert.equal(topic.currentSynthesis?.summary, 'Updated synthesis.')
    assert.equal(topic.syntheses.length, 2)
    assert.equal(topic.subsequent.length, 1)
    assert.equal(topic.subsequent[0].key, 'beta-follow')
    assert.equal(topic.agreement.length, 1)
    assert.equal(topic.dissent.length, 2)
    assert.equal(topic.dissent[0].positionLabel, 'Object')
    assert.deepEqual(topic.openQuestions, [
      'Which alpha constraint matters most?',
      'Should the rollback path be tested?',
    ])
    assert.deepEqual(topic.uncertainties, ['Cost range unverified'])
    assert.ok(topic.evidence.some((item) => item.text === 'Alpha evidence one'))
    assert.deepEqual(topic.implications, ['Rollback test implication'])
    assert.equal(topic.history.filter((entry) => entry.kind === 'synthesis').length, 2)
    assert.equal(topic.history.filter((entry) => entry.kind === 'version').length, 1)
    assert.equal(topic.rounds.length, 2)
    assert.equal(topic.rounds[1].relayed, true)
    assert.equal(topic.rounds[1].complete, false)
    assert.equal(topic.hasOpenRequest, true)
  })

  it('carries topic title, alias, domain and dispatch-aware status with fallbacks', () => {
    const topic = buildStrategyTopic(topicResponse())
    assert.equal(topic.title, 'Discussion topic for domain-alpha')
    assert.equal(topic.alias, 'fx-dest-alias-alpha')
    assert.equal(topic.domain, 'domain-alpha')
    assert.equal(topic.status, 'open')
    assert.equal(topic.statusLabel, 'Open')
    assert.equal(topic.closedNonDispatch, false)

    const fallback = buildStrategyTopic(
      topicResponse({ title: '', alias: '', domain: '', status: '' }),
      { title: 'Fallback topic', alias: 'fallback-alias', domain: 'domain-gamma', status: 'closed', dispatch: false },
    )
    assert.equal(fallback.title, 'Fallback topic')
    assert.equal(fallback.alias, 'fallback-alias')
    assert.equal(fallback.domain, 'domain-gamma')
    assert.equal(fallback.status, 'closed')
    assert.equal(fallback.closedNonDispatch, true)
    assert.equal(fallback.statusLabel, 'Closed · not a decision')

    const absentDispatch = buildStrategyTopic(topicResponse({ status: 'closed', dispatch: undefined }))
    assert.equal(absentDispatch.closedNonDispatch, true)
    assert.equal(absentDispatch.statusLabel, 'Closed · not a decision')

    const noTitle = buildStrategyTopic(topicResponse({ title: '', alias: '', domain: '' }))
    assert.equal(noTitle.title, 'fx-dest-topic-alpha')
    assert.equal(noTitle.alias, '')
    assert.equal(noTitle.domain, '')

    const unavailable = buildStrategyTopic(
      { available: false, reason: 'helper_timeout' },
      { title: 'Fallback topic', alias: 'fallback-alias', domain: 'domain-gamma', status: 'closed', dispatch: false },
    )
    assert.equal(unavailable.title, 'Fallback topic')
    assert.equal(unavailable.alias, 'fallback-alias')
    assert.equal(unavailable.domain, 'domain-gamma')
    assert.equal(unavailable.closedNonDispatch, true)
    assert.equal(unavailable.statusLabel, 'Closed · not a decision')
  })

  it('derives capture identity from display, role or actor without inventing attribution', () => {
    assert.equal(captureIdentityLabel({ display: 'Alpha Lead', role: 'role-alpha', actor: 'actor-alpha' }), 'Alpha Lead')
    assert.equal(captureIdentityLabel({ display: '', role: 'role-alpha', actor: 'actor-alpha' }), 'role-alpha')
    assert.equal(captureIdentityLabel({ display: '', role: '', actor: 'actor-standalone' }), 'actor-standalone')
    assert.equal(captureIdentityLabel({ display: '', role: '', actor: '' }), 'Unattributed')
    assert.equal(
      captureIdentityLabel({ display: 'Alpha Lead', role: 'role-alpha', actor: 'actor-alpha', attributionMissing: true }),
      'Unattributed',
    )
  })

  it('shows an actor-only attributed capture in reader agreement/contributions and compare columns', () => {
    const raw = topicResponse()
    raw.captures = [
      ...(raw.captures as Array<Record<string, unknown>>),
      capture('standalone', '', {
        display: '',
        actor: 'actor-standalone',
        position: 'agree',
        take: 'first',
        comment_revision: 4,
        summary: 'Actor-only attributed contribution.',
      }),
    ]
    const topic = buildStrategyTopic(raw)
    const standalone = topic.captures.find((item) => item.key === 'standalone')
    assert.equal(standalone?.role, '')
    assert.equal(standalone?.display, '')
    assert.equal(standalone?.actor, 'actor-standalone')
    assert.equal(standalone?.attributed, true)
    assert.equal(standalone ? captureIdentityLabel(standalone) : '', 'actor-standalone')
    assert.ok(topic.agreement.some((item) => item.display === 'actor-standalone' && item.actor === 'actor-standalone'))
    const summaryHtml = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'summary',
      }),
    )
    assert.match(summaryHtml, /actor-standalone/)
    const discussionHtml = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'discussion',
      }),
    )
    assert.match(discussionHtml, /actor-standalone/)
    const view = buildStrategyCompare([topic], { scope: 'across' })
    const column = view.columns.find((item) => item.role === 'actor-standalone')
    assert.ok(column)
    assert.equal(column?.display, 'actor-standalone')
    assert.equal(column?.takes.length, 1)
    const compareHtml = renderToStaticMarkup(createElement(StrategyCompare, { topics: [topic] }))
    assert.match(compareHtml, /data-role="actor-standalone"/)
    assert.match(compareHtml, /actor-standalone/)
  })

  it('keeps first pass vs informed follow-up, guest and relayed provenance distinct', () => {
    const topic = buildStrategyTopic(topicResponse())
    const first = topic.captures[0]
    const guest = topic.captures[1]
    const followup = topic.captures[2]
    assert.equal(first.take, 'first')
    assert.equal(first.takeLabel, 'First pass (independent)')
    assert.equal(first.provenance.label, 'Direct')
    assert.equal(guest.take, 'first')
    assert.equal(guest.provenance.isGuest, true)
    assert.equal(guest.provenance.label, 'Guest contribution')
    assert.equal(followup.take, 'followup')
    assert.equal(followup.takeLabel, 'Follow-up (informed response)')
    assert.equal(followup.provenance.isRelay, true)
    assert.equal(followup.provenance.label, 'Relayed from role-alpha')
    assert.equal(strategyTakeLabel('first'), 'First pass (independent)')
  })

  it('never treats malformed positions as agreement and preserves legacy/attribution flags', () => {
    const raw = topicResponse()
    raw.captures = [
      ...(raw.captures as Array<Record<string, unknown>>),
      capture('bad', 'role-alpha', {
        position: 'maybe',
        malformed: true,
        attribution_missing: true,
        actor: '',
        model: '',
        summary: 'Malformed contribution.',
        comment_revision: 4,
      }),
      capture('legacy', 'role-beta', { legacy: true, summary: 'Legacy contribution.', comment_revision: 5 }),
    ]
    const topic = buildStrategyTopic(raw)
    assert.equal(topic.ambiguous, true)
    assert.equal(topic.dissent.length, 2)
    assert.equal(topic.agreement.length, 1)
    const malformed = topic.captures.find((item) => item.key === 'bad')
    assert.equal(malformed?.position, 'unknown')
    assert.equal(malformed?.positionLabel, 'Unknown')
    assert.equal(malformed?.malformed, true)
    assert.equal(malformed?.attributionMissing, true)
    const legacy = topic.captures.find((item) => item.key === 'legacy')
    assert.equal(legacy?.legacy, true)
    assert.ok(topic.warnings.some((warning) => /unknown or malformed/i.test(warning)))
    assert.ok(topic.warnings.some((warning) => /legacy/i.test(warning)))
    assert.ok(topic.warnings.some((warning) => /missing attribution/i.test(warning)))
  })

  it('redacts session ids, home paths and binding aliases from all displayed strings', () => {
    const raw = topicResponse({
      captures: [
        capture('sensitive', 'role-alpha', {
          summary: 'See ses_fixture_dest_topic_must_not_render and /var/fixture/secret and root_ref: fixture-root',
          evidence: ['Path /private/fixture/private'],
        }),
      ],
      session_id: 'ses_fixture_dest_topic_must_not_render',
      root_ref: 'fixture-dest-root-ref-must-not-render',
    })
    const topic = buildStrategyTopic(raw)
    const serialized = JSON.stringify(topic)
    assert.ok(!serialized.includes('ses_fixture_dest_topic_must_not_render'))
    assert.ok(!serialized.includes('/var/fixture/secret'))
    assert.ok(!serialized.includes('/private/fixture/private'))
  })

  it('reports checkpoint changes by comment revision and no changes when nothing is newer', () => {
    const changed = buildStrategyTopic(topicResponse(), { checkpoint: 2 })
    assert.equal(changed.checkpointChanges?.hasChanges, true)
    assert.deepEqual(changed.checkpointChanges?.captures.map((item) => item.key), ['beta-follow'])
    assert.equal(changed.checkpointChanges?.revisionAdvanced, true)
    assert.match(changed.checkpointChanges?.summary || '', /1 new contribution/i)

    const quietRaw = topicResponse()
    const quiet = buildStrategyTopic(quietRaw, { checkpoint: 3 })
    assert.equal(quiet.checkpointChanges?.hasChanges, false)
    assert.equal(quiet.checkpointChanges?.captures.length, 0)
    assert.match(quiet.checkpointChanges?.summary || '', /No changes since checkpoint 3/)
    assert.equal(quiet.synthesis?.summary, 'Updated synthesis.')
  })

  it('shows closed non-dispatch topics as not a decision and never settled', () => {
    const closed = buildStrategyTopic(topicResponse({ status: 'closed', dispatch: false }))
    assert.equal(closed.closedNonDispatch, true)
    assert.equal(closed.statusLabel, 'Closed · not a decision')
    const dispatch = buildStrategyTopic(topicResponse({ status: 'closed', dispatch: true }))
    assert.equal(dispatch.closedNonDispatch, false)
    assert.equal(dispatch.statusLabel, 'Closed dispatch')
  })

  it('keeps unavailable topics honest and never synthesizes content', () => {
    const topic = buildStrategyTopic({ available: false, reason: 'helper_timeout', observed_at: AT })
    assert.equal(topic.available, false)
    assert.equal(topic.reason, 'helper_timeout')
    assert.equal(topic.synthesis, null)
    assert.equal(topic.captures.length, 0)
  })

  it('matches accepted decisions from the index by domain without inventing decisions', () => {
    const topic = buildStrategyTopic(topicResponse())
    const decisions = buildStrategyDecisions(topic, indexResponse())
    assert.equal(decisions.accepted.length, 1)
    assert.equal(decisions.accepted[0].id, 'XD-101')
    assert.equal(decisions.proposals.length, 0)
    const betaTopic = buildStrategyTopic(
      topicResponse({
        issue_id: 'fx-dest-topic-beta',
        homes: [{ id: 'fx-dest-home-beta', title: 'Domain Beta home', domain: 'domain-beta', slot: 'beta' }],
      }),
    )
    const betaDecisions = buildStrategyDecisions(betaTopic, indexResponse())
    assert.equal(betaDecisions.accepted.length, 0)
    assert.equal(betaDecisions.proposals.length, 1)
    assert.equal(normalizeDomainKey('domain-alpha'), 'alpha')
  })
})

describe('strategy discussions list projection', () => {
  const alphaTopic = buildStrategyTopic(topicResponse())
  const betaTopic = buildStrategyTopic(
    topicResponse({
      issue_id: 'fx-dest-topic-beta',
      title: 'Discussion topic for domain-beta',
      alias: 'fx-dest-alias-beta',
      domain: 'domain-beta',
      revision: 2,
      homes: [{ id: 'fx-dest-home-beta', title: 'Domain Beta home', domain: 'domain-beta', slot: 'beta' }],
      participants: [],
      rounds: [
        {
          round_key: 'round-beta-1',
          mode: 'first-pass',
          participants: ['role-beta', 'role-delta'],
          first_takes: [capture('beta-first', 'role-beta')],
          first_take_roles: ['role-beta'],
          missing_first_takes: ['role-delta'],
          complete: false,
          relayed: false,
        },
      ],
    }),
  )
  const sharedTopic = buildStrategyTopic(
    topicResponse({
      issue_id: 'fx-dest-topic-shared',
      title: 'Shared discussion topic',
      alias: 'fx-dest-alias-shared',
      domain: 'domain-alpha, domain-beta',
      homes: [
        { id: 'fx-dest-home-alpha', title: 'Domain Alpha home', domain: 'domain-alpha', slot: 'alpha' },
        { id: 'fx-dest-home-beta', title: 'Domain Beta home', domain: 'domain-beta', slot: 'beta' },
      ],
      rounds: [
        {
          round_key: 'round-shared-1',
          mode: 'followup',
          participants: ['role-alpha', 'role-beta'],
          question: 'Shared follow-up question?',
          summary: 'Shared follow-up round.',
          revision: 2,
          first_takes: [],
          first_take_roles: [],
          missing_first_takes: [],
          relayed: true,
          complete: true,
        },
      ],
    }),
  )

  it('aggregates one entry per question under every linked home', () => {
    const entries = buildStrategyDiscussions(overview(), {
      'fx-dest-topic-alpha': alphaTopic,
      'fx-dest-topic-beta': betaTopic,
      'fx-dest-topic-shared': sharedTopic,
    })
    assert.equal(entries.length, 3)
    const shared = entries.find((entry) => entry.id === 'fx-dest-topic-shared')
    assert.ok(shared)
    assert.deepEqual(shared?.homes.map((home) => home.id).sort(), ['fx-dest-home-alpha', 'fx-dest-home-beta'])
    assert.equal(entries.filter((entry) => entry.id === 'fx-dest-topic-shared').length, 1)
    const alpha = entries.find((entry) => entry.id === 'fx-dest-topic-alpha')
    assert.equal(alpha?.hasOpenRequest, true)
    assert.equal(alpha?.modes.join(','), 'first-pass,followup')
    assert.equal(alpha?.activityKind, 'active')
    assert.equal(alpha?.revision, 3)
    assert.equal(alpha?.title, 'Discussion topic for domain-alpha')
    assert.equal(alpha?.alias, 'fx-dest-alias-alpha')
    assert.equal(alpha?.status, 'open')
    assert.equal(alpha?.stateLabel, 'Open')
    assert.equal(shared?.title, 'Shared discussion topic')
    assert.equal(shared?.alias, 'fx-dest-alias-shared')
  })

  it('prefers loaded topic metadata and overview fallbacks without downgrading closed to unknown', () => {
    const overviewData = overview()
    const alphaHome = overviewData.homes?.[0] as Record<string, unknown>
    alphaHome.linked_topics = [
      { id: 'fx-dest-topic-alpha', title: 'Overview alpha title', alias: 'overview-alias-alpha', status: 'open' },
      { id: 'fx-dest-topic-closed', title: 'Overview closed title', alias: 'overview-alias-closed', status: 'closed' },
      {
        id: 'fx-dest-topic-unavailable',
        title: 'Overview unavailable title',
        alias: 'overview-alias-unavailable',
        status: 'open',
      },
    ]
    const loadedAlpha = buildStrategyTopic(topicResponse())
    const unknownClosed = buildStrategyTopic(
      topicResponse({
        issue_id: 'fx-dest-topic-closed',
        title: '',
        alias: '',
        domain: '',
        status: 'unknown',
        dispatch: undefined,
      }),
    )
    const unavailableTopic = buildStrategyTopic({ available: false, reason: 'helper_timeout' })
    const entries = buildStrategyDiscussions(
      overviewData,
      {
        'fx-dest-topic-alpha': loadedAlpha,
        'fx-dest-topic-closed': unknownClosed,
        'fx-dest-topic-unavailable': unavailableTopic,
      },
      {},
    )
    const alphaEntry = entries.find((entry) => entry.id === 'fx-dest-topic-alpha')
    assert.equal(alphaEntry?.title, 'Discussion topic for domain-alpha')
    assert.equal(alphaEntry?.alias, 'fx-dest-alias-alpha')
    assert.equal(alphaEntry?.status, 'open')
    const closedEntry = entries.find((entry) => entry.id === 'fx-dest-topic-closed')
    assert.equal(closedEntry?.title, 'Overview closed title')
    assert.equal(closedEntry?.alias, 'overview-alias-closed')
    assert.equal(closedEntry?.status, 'closed')
    assert.equal(closedEntry?.stateLabel, 'Closed · not a decision')
    assert.ok(!/Status unknown/.test(closedEntry?.stateLabel || ''))
    const unavailableEntry = entries.find((entry) => entry.id === 'fx-dest-topic-unavailable')
    assert.equal(unavailableEntry?.title, 'Overview unavailable title')
    assert.equal(unavailableEntry?.alias, 'overview-alias-unavailable')
    assert.equal(unavailableEntry?.status, 'open')
    assert.equal(unavailableEntry?.state, 'unavailable')
    assert.equal(unavailableEntry?.stateLabel, 'Topic unavailable')
  })

  it('keeps entries with pending or failed topic reads instead of dropping them', () => {
    const entries = buildStrategyDiscussions(overview(), {}, { 'fx-dest-topic-beta': 'Network down' })
    assert.equal(entries.length, 3)
    const beta = entries.find((entry) => entry.id === 'fx-dest-topic-beta')
    assert.equal(beta?.state, 'error')
    assert.equal(beta?.reason, 'Network down')
    const alpha = entries.find((entry) => entry.id === 'fx-dest-topic-alpha')
    assert.equal(alpha?.state, 'pending')
  })

  it('searches by alias/title and filters by domain, participant, mode, open request and activity', () => {
    const entries = buildStrategyDiscussions(overview(), {
      'fx-dest-topic-alpha': alphaTopic,
      'fx-dest-topic-beta': betaTopic,
      'fx-dest-topic-shared': sharedTopic,
    })
    const facets = strategyDiscussionFacets(entries)
    assert.ok(facets.domains.some((item) => item.value === 'domain-alpha'))
    assert.ok(facets.roles.some((item) => item.value === 'role-beta'))
    assert.ok(facets.modes.includes('followup'))
    assert.deepEqual(
      filterStrategyDiscussions(entries, { ...EMPTY_STRATEGY_DISCUSSION_FILTERS, query: 'shared' }).map((entry) => entry.id),
      ['fx-dest-topic-shared'],
    )
    assert.deepEqual(
      filterStrategyDiscussions(entries, { ...EMPTY_STRATEGY_DISCUSSION_FILTERS, query: 'fx-dest-topic-alpha' }).map(
        (entry) => entry.id,
      ),
      ['fx-dest-topic-alpha'],
    )
    assert.deepEqual(
      filterStrategyDiscussions(entries, { ...EMPTY_STRATEGY_DISCUSSION_FILTERS, query: 'fx-dest-alias-alpha' }).map(
        (entry) => entry.id,
      ),
      ['fx-dest-topic-alpha'],
    )
    assert.deepEqual(
      filterStrategyDiscussions(entries, { ...EMPTY_STRATEGY_DISCUSSION_FILTERS, domain: 'domain-beta' }).map(
        (entry) => entry.id,
      ),
      ['fx-dest-topic-shared', 'fx-dest-topic-beta'],
    )
    assert.deepEqual(
      filterStrategyDiscussions(entries, { ...EMPTY_STRATEGY_DISCUSSION_FILTERS, role: 'role-beta' }).map(
        (entry) => entry.id,
      ),
      ['fx-dest-topic-alpha', 'fx-dest-topic-shared'],
    )
    assert.deepEqual(
      filterStrategyDiscussions(entries, { ...EMPTY_STRATEGY_DISCUSSION_FILTERS, mode: 'followup' }).map(
        (entry) => entry.id,
      ),
      ['fx-dest-topic-alpha', 'fx-dest-topic-shared'],
    )
    assert.deepEqual(
      filterStrategyDiscussions(entries, { ...EMPTY_STRATEGY_DISCUSSION_FILTERS, openRequest: 'with' }).map(
        (entry) => entry.id,
      ),
      ['fx-dest-topic-alpha', 'fx-dest-topic-beta'],
    )
    assert.deepEqual(
      filterStrategyDiscussions(entries, { ...EMPTY_STRATEGY_DISCUSSION_FILTERS, activity: 'idle' }).map(
        (entry) => entry.id,
      ),
      [],
    )
  })

  it('parses hash query checkpoint and view without changing routes', () => {
    assert.deepEqual(parseStrategyHashQuery('#/strategy/discussions/fx-dest-topic-alpha?since=2'), {
      since: 2,
      view: 'list',
      topicId: null,
    })
    assert.deepEqual(parseStrategyHashQuery('#/strategy/discussions?view=compare&since=bad'), {
      since: null,
      view: 'compare',
      topicId: null,
    })
    assert.deepEqual(parseStrategyHashQuery('#/strategy/discussions'), { since: null, view: 'list', topicId: null })
  })

  it('resolves checkpoints with own-property semantics so a cleared URL checkpoint stays cleared', () => {
    assert.equal(resolveStrategyCheckpoint({}, 'fx-dest-topic-alpha', 3), 3)
    assert.equal(resolveStrategyCheckpoint({ 'fx-dest-topic-alpha': 2 }, 'fx-dest-topic-alpha', 3), 2)
    assert.equal(resolveStrategyCheckpoint({ 'fx-dest-topic-alpha': null }, 'fx-dest-topic-alpha', 3), null)
    assert.equal(resolveStrategyCheckpoint({ 'fx-dest-topic-alpha': 0 }, 'fx-dest-topic-alpha', 3), 0)
    assert.equal(resolveStrategyCheckpoint({}, 'fx-dest-topic-alpha', null), null)
  })
})

describe('strategy participant compare projection', () => {
  const alpha = buildStrategyTopic(topicResponse())
  const beta = buildStrategyTopic(
    topicResponse({
      issue_id: 'fx-dest-topic-beta',
      title: 'Discussion topic for domain-beta',
      alias: 'fx-dest-alias-beta',
      domain: 'domain-beta',
      homes: [{ id: 'fx-dest-home-beta', title: 'Domain Beta home', domain: 'domain-beta', slot: 'beta' }],
      captures: [
        capture('beta-only', 'role-beta', {
          summary: 'Beta unique take on the beta question.',
          evidence: ['Beta unique evidence'],
          position: 'agree',
          comment_revision: 1,
        }),
      ],
      deltas: [],
      uncovered_deltas: [],
      later_deltas: [],
      rounds: [
        {
          round_key: 'round-beta-1',
          mode: 'first-pass',
          participants: ['role-beta', 'role-delta'],
          first_takes: [capture('beta-only', 'role-beta')],
          first_take_roles: ['role-beta'],
          missing_first_takes: ['role-delta'],
          complete: false,
          relayed: false,
        },
      ],
      participants: [
        { role: 'role-beta', display: 'Beta Lead', state: 'live', binding: { state: 'live' } },
        { role: 'role-delta', display: 'Delta Lead', state: 'unbound' },
      ],
      synthesis: synthesis('beta-syn', { summary: 'Beta synthesis.' }),
      current_synthesis: synthesis('beta-syn', { summary: 'Beta synthesis.' }),
      syntheses: [synthesis('beta-syn', { summary: 'Beta synthesis.' })],
    }),
  )

  it('compares across domains with all takes, unique additions, disagreement, convergence and synthesis changes', () => {
    const view = buildStrategyCompare([alpha, beta], { scope: 'across' })
    assert.equal(view.scope, 'across')
    assert.ok(view.columns.length >= 3)
    const betaColumn = view.columns.find((column) => column.topicId === 'fx-dest-topic-beta' && column.role === 'role-beta')
    assert.ok(betaColumn)
    assert.equal(betaColumn?.takes.length, 1)
    assert.equal(betaColumn?.missing, false)
    assert.ok(betaColumn?.uniqueAdditions.includes('Beta unique take on the beta question.'))
    assert.ok(betaColumn?.uniqueAdditions.includes('Beta unique evidence'))
    const alphaBetaColumn = view.columns.find((column) => column.topicId === 'fx-dest-topic-alpha' && column.role === 'role-beta')
    assert.equal(alphaBetaColumn?.topicTitle, 'Discussion topic for domain-alpha')
    assert.equal(betaColumn?.topicTitle, 'Discussion topic for domain-beta')
    assert.equal(alphaBetaColumn?.takes.length, 2)
    assert.ok(alphaBetaColumn?.takes.some((take) => take.take === 'first' && take.isGuest))
    assert.ok(alphaBetaColumn?.takes.some((take) => take.take === 'followup' && take.isRelay))
    assert.ok(view.disagreement.some((item) => item.positionLabel === 'Object'))
    assert.ok(view.disagreement.some((item) => item.positionLabel === 'Amend'))
    assert.ok(view.convergence.some((item) => item === 'Alpha evidence one'))
    assert.ok(view.questions.some((item) => item.includes('Should domain alpha roll out first?')))
    assert.ok(view.evidence.includes('Alpha evidence one'))
    assert.equal(view.synthesis.length, 2)
    const alphaSynth = view.synthesis.find((item) => item.topicId === 'fx-dest-topic-alpha')
    assert.equal(alphaSynth?.changed, true)
    assert.equal(alphaSynth?.versions.length, 2)
    assert.equal(alphaSynth?.href, '#/strategy/discussions/fx-dest-topic-alpha')
    assert.equal(alphaSynth?.topicTitle, 'Discussion topic for domain-alpha')
  })

  it('compares within one domain and reports missing first takes clearly', () => {
    const within = buildStrategyCompare([alpha, beta], { scope: 'within', domain: 'domain-beta' })
    assert.equal(within.columns.every((column) => column.topicId === 'fx-dest-topic-beta'), true)
    const deltaColumn = within.columns.find((column) => column.role === 'role-delta')
    assert.equal(deltaColumn?.missing, true)
    assert.match(deltaColumn?.missingLabel || '', /Missing first take/)
    const missingDelta = within.missing.find((item) => item.role === 'role-delta')
    assert.equal(missingDelta?.display, 'Delta Lead')
    assert.ok(within.roles.some((item) => item.role === 'role-beta'))
    const html = stripTags(renderToStaticMarkup(createElement(StrategyCompare, { topics: [alpha, beta] })))
    assert.match(html, /Delta Lead \(role-delta\)/)
  })

  it('keeps actor-only captures in distinct columns and formats missing role parentheses without duplicates', () => {
    const raw = topicResponse()
    raw.captures = [
      ...(raw.captures as Array<Record<string, unknown>>),
      capture('standalone-one', '', {
        display: '',
        actor: 'actor-standalone',
        position: 'agree',
        take: 'first',
        comment_revision: 4,
        summary: 'Actor-only one.',
      }),
      capture('standalone-two', '', {
        display: '',
        actor: 'actor-other',
        position: 'agree',
        take: 'first',
        comment_revision: 5,
        summary: 'Actor-only two.',
      }),
    ]
    raw.rounds = [
      ...(raw.rounds as Array<Record<string, unknown>>),
      {
        round_key: 'round-actor-missing',
        mode: 'first-pass',
        participants: ['actor-standalone', 'actor-other', 'actor-missing'],
        first_takes: [],
        first_take_roles: [],
        missing_first_takes: ['actor-missing'],
        relayed: false,
        complete: false,
      },
    ]
    const topic = buildStrategyTopic(raw)
    const view = buildStrategyCompare([topic], { scope: 'across' })
    const standalone = view.columns.find((column) => column.role === 'actor-standalone')
    const other = view.columns.find((column) => column.role === 'actor-other')
    assert.ok(standalone)
    assert.ok(other)
    assert.notEqual(standalone?.key, other?.key)
    assert.equal(standalone?.display, 'actor-standalone')
    assert.equal(other?.display, 'actor-other')
    const missing = view.missing.find((item) => item.role === 'actor-missing')
    assert.ok(missing)
    assert.equal(missing?.display, 'actor-missing')
    const rawHtml = renderToStaticMarkup(createElement(StrategyCompare, { topics: [topic] }))
    const html = stripTags(rawHtml)
    assert.match(rawHtml, /data-role="actor-standalone"/)
    assert.match(rawHtml, /data-role="actor-other"/)
    assert.match(html, /actor-missing: Missing first take/)
    assert.ok(!/actor-missing \(actor-missing\)/.test(html))
  })

  it('never fabricates unanimity or conflict when no positions or dissent are recorded', () => {
    const quiet = buildStrategyTopic(
      topicResponse({
        captures: [],
        deltas: [],
        uncovered_deltas: [],
        later_deltas: [],
        dissent: [],
        rounds: [],
        participants: [{ role: 'role-alpha', display: 'Alpha Lead', state: 'live', binding: { state: 'live' } }],
      }),
    )
    const view = buildStrategyCompare([quiet], { scope: 'across' })
    assert.equal(view.disagreement.length, 0)
    assert.equal(view.convergence.length, 0)
    assert.equal(view.columns.length, 1)
    assert.equal(view.columns[0].missing, true)
  })
})

describe('strategy discussions and reader markup', () => {
  const alpha = buildStrategyTopic(topicResponse())
  const shared = buildStrategyTopic(
    topicResponse({
      issue_id: 'fx-dest-topic-shared',
      homes: [
        { id: 'fx-dest-home-alpha', title: 'Domain Alpha home', domain: 'domain-alpha', slot: 'alpha' },
        { id: 'fx-dest-home-beta', title: 'Domain Beta home', domain: 'domain-beta', slot: 'beta' },
      ],
    }),
  )
  const entries = buildStrategyDiscussions(overview(), {
    'fx-dest-topic-alpha': alpha,
    'fx-dest-topic-shared': shared,
  })

  it('renders the discussions list with one entry per question under every linked home and filter controls', () => {
    const html = renderToStaticMarkup(
      createElement(StrategyDiscussionsView, {
        entries,
        topics: [alpha, shared],
        checkpoints: { 'fx-dest-topic-alpha': 2 },
        onSetCheckpoint: () => {},
        onOpenTopic: () => {},
      }),
    )
    assert.equal((html.match(/data-testid="strategy-discussion-entry"/g) || []).length, 3)
    assert.match(html, /data-homes="fx-dest-home-alpha,fx-dest-home-beta"/)
    assert.match(html, /data-testid="strategy-discussion-search"/)
    assert.match(html, /data-testid="strategy-discussion-filter-domain"/)
    assert.match(html, /data-testid="strategy-discussion-filter-role"/)
    assert.match(html, /data-testid="strategy-discussion-filter-mode"/)
    assert.match(html, /data-testid="strategy-discussion-filter-open-request"/)
    assert.match(html, /data-testid="strategy-discussion-filter-activity"/)
    assert.match(html, /Catch up from revision 3/)
    assert.match(html, /Checkpoint pinned at revision 2/)
    assert.ok(!/data-testid="strategy-discussion-entry"[^>]*data-topic-id="fx-dest-topic-alpha"[\s\S]*data-topic-id="fx-dest-topic-alpha"/.test(html))
  })

  it('renders the reader summary with synthesis, later contributions, dissent, questions and no write controls', () => {
    const html = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic: buildStrategyTopic(topicResponse(), { checkpoint: 2 }),
        index: indexResponse(),
        checkpoint: 2,
        initialTab: 'summary',
        onRefresh: () => {},
        onSetCheckpoint: () => {},
        onBack: () => {},
      }),
    )
    assert.match(html, /Updated synthesis\./)
    assert.match(html, /Beta informed follow-up after relay\./)
    assert.match(html, /First pass \(independent\)/)
    assert.match(html, /Follow-up \(informed response\)/)
    assert.match(html, /Guest contribution/)
    assert.match(html, /Relayed from role-alpha/)
    assert.match(html, /Objections, amendments and uncertainty/)
    assert.match(html, /Which alpha constraint matters most\?/)
    assert.match(html, /Changed since checkpoint 2/)
    assert.match(html, /1 new contribution/i)
    assert.match(html, /data-testid="strategy-topic-questions"/)
    assert.match(html, /data-testid="strategy-topic-synthesis"/)
    assert.ok(!/data-testid="strategy-topic-error"/.test(html))
    assert.ok(!/\b(settled|unanimous|consensus)\b/i.test(html))
    const buttons = [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((match) => stripTags(match[1]))
    assert.ok(buttons.length > 0)
    assert.ok(buttons.every((label) => !/\b(bind|enroll|send|write|save|delete|remove|approve|reject|submit|answer|launch)\b/i.test(label)))
  })

  it('renders evidence, decisions, history and closed non-dispatch states without claiming decided', () => {
    const closed = buildStrategyTopic(topicResponse({ status: 'closed', dispatch: false }))
    const decisionsHtml = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic: closed,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'decisions',
      }),
    )
    assert.match(decisionsHtml, /Closed · not a decision/)
    assert.match(decisionsHtml, /Decision — domain alpha rollout/)
    assert.match(decisionsHtml, /Accepted/)
    assert.ok(!/\b(settled|decided)\b/i.test(decisionsHtml.replace(/not a decision/gi, '')))
    const evidenceHtml = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic: alpha,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'evidence',
      }),
    )
    assert.match(evidenceHtml, /Alpha evidence one/)
    assert.match(evidenceHtml, /Rollback test implication/)
    const historyHtml = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic: alpha,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'history',
      }),
    )
    assert.match(historyHtml, /Prior synthesis version/)
    assert.match(historyHtml, /Initial synthesis\./)
    assert.match(historyHtml, /Preserved dissent and negative observations/)
    const discussionHtml = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic: alpha,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'discussion',
      }),
    )
    assert.match(discussionHtml, /Round markers are coordination receipts, not votes/)
    assert.match(discussionHtml, /data-testid="strategy-topic-round"/)
  })

  it('renders compare columns side-by-side on desktop and stacked on phone with missing responses and synthesis links', () => {
    const html = renderToStaticMarkup(createElement(StrategyCompare, { topics: [alpha, shared] }))
    assert.match(html, /data-testid="strategy-compare-grid" class="grid grid-cols-1 gap-3 lg:grid-cols-2"/)
    assert.match(html, /data-testid="strategy-compare-question-evidence" class="grid grid-cols-1 gap-3 lg:grid-cols-2"/)
    assert.match(html, /data-testid="strategy-compare-synthesis-link"/)
    assert.match(html, /Discussion topic for domain-alpha/)
    assert.match(html, /data-testid="strategy-compare-disagreement"/)
    assert.match(html, /data-testid="strategy-compare-convergence"/)
    assert.match(html, /data-testid="strategy-compare-missing-list"/)
    assert.ok(!/\b(settled|unanimous|consensus)\b/i.test(html))
  })
})

function collaboratorFixture(extra: Record<string, unknown> = {}) {
  return {
    role: 'role-alpha',
    display: 'Alpha Lead',
    slot: 'alpha',
    agent: 'agent-alpha',
    harness: 'harness-alpha',
    available: true,
    capability: 'board-only',
    capability_reason: null,
    state: 'bound',
    handoff: {
      label: 'Continue in native Desktop app',
      instructions:
        'Read-only here. Continue this strategy conversation in your native Desktop app through the Beads strategy forum.',
    },
    current_conversation: {
      conversation_key: 'conv-alpha-current',
      app: 'Desktop',
      profile: 'profile-alpha',
      alias: 'alias-alpha',
      state: 'active',
      status: 'open',
      actor: 'actor-alpha',
      created_at: AT,
      binding_revision: 3,
      comment_revision: 2,
      is_current: true,
    },
    conversation_history: [
      {
        conversation_key: 'conv-alpha-old',
        app: 'Desktop',
        profile: 'profile-alpha',
        alias: 'alias-alpha-old',
        state: 'replaced',
        status: 'closed',
        is_fork: true,
        replaced_by: { app: 'Desktop', profile: 'profile-alpha', alias: 'alias-alpha' },
      },
    ],
    replaced_conversations: [
      {
        conversation_key: 'conv-alpha-old',
        app: 'Desktop',
        profile: 'profile-alpha',
        alias: 'alias-alpha-old',
        state: 'replaced',
        status: 'closed',
        is_fork: true,
      },
    ],
    positions: [
      {
        target: 'fx-dest-topic-alpha',
        target_title: 'Discussion topic for domain-alpha',
        role: 'role-alpha',
        summary: 'Alpha position on the rollout.',
        open_question: 'Which constraint matters most?',
        call_for_evidence: 'Rollback test evidence',
        uncertainty: 'Cost range unverified',
        position: 'agree',
        take: 'first',
        provenance: 'direct',
        round_key: 'round-alpha-1',
        created_at: AT,
        evidence: ['Alpha evidence one'],
        authority_references: ['XD-101'],
      },
    ],
    evidence: ['Alpha collaborator evidence'],
    open_obligations: [
      {
        role: 'role-beta',
        topic: 'fx-dest-topic-alpha',
        kind: 'reply',
        summary: 'Beta still owes a follow-up.',
        outstanding: true,
        deadline: '2030-06-05',
      },
    ],
    open_questions: ['Should the rollback path be tested?'],
    history_count: 1,
    replaced_count: 1,
    ...extra,
  }
}

function forumFixture(extra: Record<string, unknown> = {}) {
  return {
    available: true,
    observed_at: AT,
    schema: 'strategy-forum-projection-v1',
    checkpoint: 3,
    explicit_checkpoint: 3,
    original_question: 'Should domain alpha roll out first?',
    current_synthesis: synthesis('forum-syn', {
      summary: 'Forum synthesis on the alpha rollout.',
      through: 3,
      revision: 2,
      comment_revision: 3,
    }),
    through_revision: 3,
    revisions_since_checkpoint: ['Revision 4 added beta follow-up.'],
    captures_since_checkpoint: [
      capture('forum-follow', 'role-beta', {
        take: 'followup',
        position: 'amend',
        summary: 'Beta follow-up after checkpoint.',
      }),
    ],
    syntheses_since_checkpoint: [
      synthesis('forum-syn-2', { summary: 'Forum synthesis revised after checkpoint.', through: 4 }),
    ],
    dissent: [capture('forum-dissent', 'role-beta', { position: 'object', summary: 'Beta objects on cost grounds.' })],
    calls_for_evidence: ['Rollback test evidence needed.'],
    unanswered_obligations: [
      {
        role: 'role-beta',
        topic: 'fx-dest-topic-alpha',
        kind: 'reply',
        summary: 'Beta still owes a reply on rollback cost.',
        outstanding: true,
        deadline: '2030-06-05',
      },
    ],
    missing_roles: ['role-gamma'],
    missing_slots: ['slot-gamma'],
    role_states: [
      {
        role: 'role-alpha',
        display: 'Alpha Lead',
        state: 'bound',
        joined: true,
        has_reply: true,
        membership: { state: 'joined', role: 'role-alpha', topic: 'fx-dest-topic-alpha', checkpoint: 3 },
      },
      {
        role: 'role-beta',
        display: 'Beta Lead',
        state: 'bound',
        joined: true,
        joined_no_answer: true,
        owed_reply: true,
        outstanding: true,
      },
    ],
    authoritative_decisions: [
      {
        id: 'XD-101',
        title: 'Decision — domain alpha rollout',
        status: 'accepted',
        href: 'https://example.com/decisions/XD-101',
        reference: 'XD-101',
      },
      { id: 'bad-link', title: 'Unsafe link reference', href: '#/strategy/fake', reference: 'bad' },
    ],
    linked_outcomes: [
      {
        id: 'OUT-1',
        title: 'Rollout outcome',
        status: 'tracking',
        category: 'Implementation outcome',
        href: 'https://example.com/outcomes/OUT-1',
      },
    ],
    implementation_outcomes: [{ id: 'OUT-2', title: 'Rollback experiment', status: 'running' }],
    experiment_outcomes: ['Experiment outcome text'],
    post_synthesis_changes: true,
    late_corrections: [
      {
        key: 'late-1',
        source: 'comment',
        role: 'role-beta',
        summary: 'Late correction on rollback cost.',
        reason: 'arrived after synthesis',
        position: 'amend',
        revision: 4,
      },
    ],
    cursor: {
      status: 'current',
      action: 'refresh',
      effective_checkpoint: 3,
      revision: 4,
      stale: false,
      recovered: false,
    },
    cursor_status: 'current',
    state_hash: 'hash-forum-fixture',
    zero_inference: true,
    ...extra,
  }
}

describe('strategy forum and collaborator readback projection', () => {
  it('projects the additive forum readback with authority references, outcomes, obligations and late corrections', () => {
    const topic = buildStrategyTopic(topicResponse({ forum: forumFixture() }), { checkpoint: 3 })
    const view = topic.forum
    assert.equal(view.available, true)
    assert.equal(view.schema, 'strategy-forum-projection-v1')
    assert.equal(view.checkpoint, 3)
    assert.equal(view.explicitCheckpoint, 3)
    assert.equal(view.originalQuestion, 'Should domain alpha roll out first?')
    assert.equal(view.currentSynthesis?.summary, 'Forum synthesis on the alpha rollout.')
    assert.equal(view.throughRevision, 3)
    assert.deepEqual(view.revisionsSinceCheckpoint, ['Revision 4 added beta follow-up.'])
    assert.equal(view.capturesSinceCheckpoint.length, 1)
    assert.equal(view.capturesSinceCheckpoint[0].summary, 'Beta follow-up after checkpoint.')
    assert.equal(view.synthesesSinceCheckpoint.length, 1)
    assert.equal(view.dissent.length, 1)
    assert.equal(view.dissent[0].positionLabel, 'Object')
    assert.deepEqual(view.callsForEvidence, ['Rollback test evidence needed.'])
    assert.equal(view.unansweredObligations.length, 1)
    assert.equal(view.unansweredObligations[0].owner, 'role-beta')
    assert.equal(view.unansweredObligations[0].text, 'Beta still owes a reply on rollback cost.')
    assert.deepEqual(view.missingRoles, ['role-gamma'])
    assert.deepEqual(view.missingSlots, ['slot-gamma'])
    assert.equal(view.roleStates.length, 2)
    assert.equal(view.roleStates[1].owedReply, true)
    assert.equal(view.authorityRefs.length, 2)
    assert.equal(view.authorityRefs[0].href, 'https://example.com/decisions/XD-101')
    assert.equal(view.authorityRefs[1].href, '')
    assert.equal(view.outcomes.length, 3)
    assert.ok(view.outcomes.some((item) => item.category === 'Implementation outcome'))
    assert.equal(view.postSynthesisChanges, true)
    assert.equal(view.lateCorrections.length, 1)
    assert.equal(view.lateCorrections[0].text, 'Late correction on rollback cost.')
    assert.match(view.cursorLabel, /current/)
    assert.match(view.cursorLabel, /effective revision 3/)
    assert.match(view.cursorLabel, /revision 4/)
    assert.equal(view.cursorStatus, 'current')
    assert.equal(view.stateHash, 'hash-forum-fixture')
    assert.equal(view.readOnly, true)
    assert.equal(view.nonDispatching, true)
    assert.equal(view.zeroInference, true)
    assert.equal(view.hasChangesSinceCheckpoint, true)
    assert.equal(buildStrategyForum(forumFixture({ zero_inference: false })).zeroInference, false)
  })

  it('unions decision references and authority references when the primary list is empty', () => {
    const view = buildStrategyForum(
      forumFixture({
        authoritative_decisions: [],
        decision_references: [
          {
            id: 'XD-201',
            title: 'Decision reference one',
            status: 'accepted',
            href: 'https://example.com/decisions/XD-201',
          },
        ],
        authority_references: [
          {
            id: 'XD-202',
            title: 'Authority reference two',
            status: 'accepted',
            reference: 'XD-202',
          },
        ],
      }),
    )
    assert.deepEqual(
      view.authorityRefs.map((item) => item.id),
      ['XD-201', 'XD-202'],
    )
    assert.equal(view.authorityRefs[0].href, 'https://example.com/decisions/XD-201')
    assert.equal(view.authorityRefs[1].reference, 'XD-202')
  })

  it('falls back to an unavailable forum projection without inferring capability or changes', () => {
    const missing = buildStrategyTopic(topicResponse())
    assert.equal(missing.forum.available, false)
    assert.equal(missing.forum.hasChangesSinceCheckpoint, false)
    assert.equal(missing.forum.readOnly, true)
    assert.equal(missing.forum.nonDispatching, true)
    const unavailable = buildStrategyForum({ available: false, reason: 'helper_failed' } as never)
    assert.equal(unavailable.available, false)
    assert.equal(unavailable.reason, 'helper_failed')
    assert.equal(unavailable.readOnly, true)
    assert.equal(unavailable.nonDispatching, true)
  })

  it('redacts sensitive locators and session-shaped text inside forum fields', () => {
    const view = buildStrategyTopic(
      topicResponse({
        forum: forumFixture({
          original_question: 'Question ses_fixture_forum_secret /var/fixture/forum-private',
          state_hash: 'hash-ses_fixture_hash_must_not_render',
        }),
      }),
    ).forum
    assert.match(view.originalQuestion, /\[redacted-session\]/)
    assert.match(view.originalQuestion, /\[redacted-path\]/)
    assert.ok(!view.originalQuestion.includes('ses_fixture_forum_secret'))
    assert.ok(!view.originalQuestion.includes('/var/fixture/forum-private'))
    assert.ok(!view.stateHash.includes('ses_fixture_hash_must_not_render'))
  })

  it('projects collaborators with explicit capability, native handoff, history and no live chat', () => {
    const raw = overview()
    raw.collaborators = [
      collaboratorFixture(),
      collaboratorFixture({
        role: 'role-beta',
        display: 'Beta Lead',
        capability: 'attach existing',
        handoff: null,
      }),
      collaboratorFixture({
        role: 'role-gamma',
        display: 'Gamma Lead',
        available: false,
        capability: 'board-only',
        capability_reason: 'helper_failed',
        reason: 'helper_failed',
        handoff: null,
        current_conversation: null,
        conversation_history: [],
        replaced_conversations: [],
        positions: [],
        open_obligations: [],
        open_questions: [],
        evidence: [],
      }),
      collaboratorFixture({
        role: 'role-delta',
        display: 'Delta Lead',
        capability: 'made-up-capability',
        handoff: null,
      }),
    ] as never
    const view = buildStrategyOverview(raw)
    assert.equal(view.collaborators.length, 4)
    const [alpha, beta, gamma, delta] = view.collaborators
    assert.equal(alpha.capability, 'board-only')
    assert.equal(alpha.capabilityLabel, 'Board-only')
    assert.equal(alpha.liveChatEnabled, false)
    assert.equal(alpha.handoff.label, 'Continue in native Desktop app')
    assert.equal(alpha.currentConversation?.label, 'Desktop · profile-alpha · alias-alpha')
    assert.equal(alpha.currentConversation?.isCurrent, true)
    assert.equal(alpha.replacedConversations.length, 1)
    assert.equal(alpha.positions.length, 1)
    assert.equal(alpha.positions[0].positionLabel, 'Agree')
    assert.equal(alpha.positions[0].takeLabel, 'First pass (independent)')
    assert.deepEqual(alpha.positions[0].authorityReferences, ['XD-101'])
    assert.equal(alpha.openObligations.length, 1)
    assert.equal(alpha.openObligations[0].owner, 'role-beta')
    assert.deepEqual(alpha.openQuestions, ['Should the rollback path be tested?'])
    assert.equal(alpha.historyCount, 1)
    assert.equal(alpha.replacedCount, 1)
    assert.equal(beta.capability, 'attach existing')
    assert.equal(beta.capabilityLabel, 'Attach existing')
    assert.equal(beta.liveChatEnabled, false)
    assert.equal(beta.handoff.label, 'Attach an existing conversation')
    assert.equal(gamma.available, false)
    assert.equal(gamma.capability, 'unavailable')
    assert.equal(gamma.capabilityLabel, 'Unavailable')
    assert.equal(gamma.liveChatEnabled, false)
    assert.equal(gamma.handoff.label, 'Capability unavailable')
    assert.equal(delta.capability, 'unavailable')
    assert.equal(delta.capabilityLabel, 'Unavailable')
    assert.equal(delta.liveChatEnabled, false)
    assert.equal(strategyCapabilityLabel('continue in Amaryl'), 'Continue in Amaryl')
    assert.equal(strategyCapabilityLabel('board-only'), 'Board-only')
  })

  it('renders collaborators with capability, handoff and history but zero buttons and no sensitive locators', () => {
    const raw = overview()
    raw.collaborators = [
      collaboratorFixture({
        session_id: 'ses_fixture_collab_secret',
        root_ref: 'root_ref_fixture_secret',
        transcript: 'transcript-fixture-secret',
      }),
      collaboratorFixture({
        role: 'role-gamma',
        display: 'Gamma Lead',
        available: false,
        capability: 'board-only',
        capability_reason: 'helper_failed',
        reason: 'helper_failed',
        handoff: null,
        current_conversation: null,
        conversation_history: [],
        replaced_conversations: [],
        positions: [],
        open_obligations: [],
        open_questions: [],
        evidence: [],
      }),
    ] as never
    const html = renderToStaticMarkup(createElement(StrategyOverview, { data: raw }))
    assert.match(html, /data-testid="strategy-collaborators"/)
    assert.equal((html.match(/data-testid="strategy-collaborator"/g) || []).length, 2)
    assert.match(html, /data-capability="board-only"/)
    assert.match(html, /data-capability="unavailable"/)
    assert.match(html, /data-live-chat="false"/)
    assert.match(html, /Continue in native Desktop app/)
    assert.match(html, /Live chat: not hosted in Amaryl/)
    assert.match(html, /Alpha position on the rollout\./)
    assert.match(html, /Beta still owes a follow-up\./)
    assert.match(html, /Desktop · profile-alpha · alias-alpha/)
    assert.match(html, /Capability unavailable/)
    assert.match(html, /helper_failed/)
    assert.ok(!/<button\b/i.test(html), 'overview must keep zero buttons')
    const collaboratorsSlice = html.slice(html.indexOf('data-testid="strategy-collaborators"'))
    assert.ok(collaboratorsSlice.length > 0)
    assert.ok(!/<button\b/i.test(collaboratorsSlice))
    assert.ok(!/<a\b/i.test(collaboratorsSlice))
    for (const token of [
      'ses_fixture_collab_secret',
      'root_ref_fixture_secret',
      'transcript-fixture-secret',
      'session_id',
      'root_ref',
      '/var/fixture',
      '/home/',
      '/Users/',
      'STRATEGY_BINDING',
    ]) {
      assert.ok(!html.includes(token), `collaborator markup leaked ${token}`)
    }
    assert.ok(!/\b(settled|decided|unanimous|consensus)\b/i.test(html))
  })

  it('renders forum readback in the summary tab with changes, obligations, references and safe links only', () => {
    const topic = buildStrategyTopic(topicResponse({ forum: forumFixture() }), { checkpoint: null })
    const html = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'summary',
        onRefresh: () => {},
        onSetCheckpoint: () => {},
        onBack: () => {},
      }),
    )
    assert.match(html, /data-testid="strategy-topic-forum"/)
    assert.match(html, /data-available="true"/)
    assert.match(html, /data-testid="strategy-topic-forum-synthesis"/)
    assert.match(html, /Forum synthesis on the alpha rollout\./)
    assert.match(html, /Original question/)
    assert.match(html, /Should domain alpha roll out first\?/)
    assert.match(html, /Through revision 3/)
    assert.match(html, /Changes since checkpoint 3/)
    assert.match(html, /Revision 4 added beta follow-up\./)
    assert.match(html, /Beta follow-up after checkpoint\./)
    assert.match(html, /Forum synthesis revised after checkpoint\./)
    assert.match(html, /Beta objects on cost grounds\./)
    assert.match(html, /Rollback test evidence needed\./)
    assert.match(html, /Beta still owes a reply on rollback cost\./)
    assert.match(html, /Missing roles: role-gamma/)
    assert.match(html, /reply owed/)
    assert.match(html, /Decision — domain alpha rollout/)
    assert.match(html, /Rollout outcome/)
    assert.match(html, /Rollback experiment/)
    assert.match(html, /Late correction on rollback cost\./)
    assert.match(html, /State hash: hash-forum-fixture/)
    assert.match(html, /Cursor:/)
    assert.match(html, /Read-only projection · no live chat · no dispatch/)
    assert.ok(!/Changed since checkpoint/.test(html))
    assert.ok(!/href="#\/strategy\/fake"/.test(html))
    const forumSlice = html.slice(
      html.indexOf('data-testid="strategy-topic-forum"'),
      html.indexOf('aria-label="Subsequent contributions"'),
    )
    assert.ok(forumSlice.length > 0)
    assert.ok(!/<button\b/i.test(forumSlice), 'forum readback must not add controls')
    const hrefs = [...forumSlice.matchAll(/href="([^"]*)"/g)].map((match) => match[1])
    assert.ok(hrefs.length > 0)
    assert.ok(hrefs.every((href) => /^https?:\/\//i.test(href)))
    assert.ok(!/\b(settled|decided|unanimous|consensus)\b/i.test(forumSlice))
  })

  it('uses Recent changes when no checkpoint is explicit and falls back to unavailable forum readback', () => {
    const recent = buildStrategyTopic(
      topicResponse({ forum: forumFixture({ checkpoint: null, explicit_checkpoint: null }) }),
      { checkpoint: null },
    )
    const recentHtml = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic: recent,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'summary',
      }),
    )
    assert.match(recentHtml, /Recent changes/)
    assert.ok(!/Changed since checkpoint/.test(recentHtml))
    const unavailableTopic = buildStrategyTopic(
      topicResponse({ forum: { available: false, reason: 'helper_failed' } }),
    )
    const unavailableHtml = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic: unavailableTopic,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'summary',
      }),
    )
    assert.match(unavailableHtml, /data-testid="strategy-topic-forum"/)
    assert.match(unavailableHtml, /data-available="false"/)
    assert.match(unavailableHtml, /Forum readback is unavailable right now\./)
    assert.match(unavailableHtml, /The strategy helper failed to answer\./)
    assert.ok(!/Changed since checkpoint/.test(unavailableHtml))
  })

  it('keeps closed non-dispatch forum readback free of decision claims and forbidden words', () => {
    const closed = buildStrategyTopic(
      topicResponse({ status: 'closed', dispatch: false, forum: forumFixture() }),
      { checkpoint: null },
    )
    const html = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic: closed,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'summary',
      }),
    )
    assert.match(html, /Closed · not a decision/)
    assert.match(html, /Ordinary closed topic/)
    assert.ok(!/\b(settled|decided|unanimous|consensus)\b/i.test(html))
  })
})

describe('strategy read cache sharing', () => {
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  it('shares one in-flight fetch across concurrent consumers and refetches fresh after release', async () => {
    resetStrategyReadCache()
    let resolveFirst!: (value: { ok: boolean }) => void
    const firstPromise = new Promise<{ ok: boolean }>((resolve) => {
      resolveFirst = resolve
    })
    let calls = 0
    const loader = () => {
      calls += 1
      if (calls === 1) return firstPromise
      return Promise.resolve({ ok: true, call: calls })
    }
    const notifications: number[] = []
    acquireStrategyResource(STRATEGY_OVERVIEW_KEY, loader)
    const unsubscribe = subscribeStrategyResource(STRATEGY_OVERVIEW_KEY, () => notifications.push(1))
    acquireStrategyResource(STRATEGY_OVERVIEW_KEY, loader)
    assert.equal(calls, 1)
    assert.deepEqual(strategyResourceSnapshot<{ ok: boolean }>(STRATEGY_OVERVIEW_KEY), {
      data: null,
      error: null,
      loading: true,
    })
    resolveFirst({ ok: true })
    await flush()
    assert.deepEqual(strategyResourceSnapshot<{ ok: boolean }>(STRATEGY_OVERVIEW_KEY), {
      data: { ok: true },
      error: null,
      loading: false,
    })
    assert.ok(notifications.length >= 1)
    releaseStrategyResource(STRATEGY_OVERVIEW_KEY)
    releaseStrategyResource(STRATEGY_OVERVIEW_KEY)
    unsubscribe()
    assert.deepEqual(strategyResourceSnapshot<{ ok: boolean }>(STRATEGY_OVERVIEW_KEY), {
      data: null,
      error: null,
      loading: true,
    })
    acquireStrategyResource(STRATEGY_OVERVIEW_KEY, loader)
    assert.equal(calls, 2)
    const during = strategyResourceSnapshot<{ ok: boolean; call?: number }>(STRATEGY_OVERVIEW_KEY)
    assert.equal(during.loading, true)
    assert.equal(during.data, null)
    await flush()
    const after = strategyResourceSnapshot<{ ok: boolean; call?: number }>(STRATEGY_OVERVIEW_KEY)
    assert.equal(after.loading, false)
    assert.equal(after.data?.call, 2)
    releaseStrategyResource(STRATEGY_OVERVIEW_KEY)
    assert.deepEqual(strategyResourceSnapshot<{ ok: boolean }>(STRATEGY_OVERVIEW_KEY), {
      data: null,
      error: null,
      loading: true,
    })
    resetStrategyReadCache()
  })

  it('evicts an idle entry after the last consumer unmounts and fetches fresh on remount', async () => {
    resetStrategyReadCache()
    let calls = 0
    const loader = () => {
      calls += 1
      return Promise.resolve({ ok: true, call: calls })
    }
    const unsubscribeFirst = subscribeStrategyResource(STRATEGY_OVERVIEW_KEY, () => {})
    acquireStrategyResource(STRATEGY_OVERVIEW_KEY, loader)
    await flush()
    assert.deepEqual(strategyResourceSnapshot<{ ok: boolean; call: number }>(STRATEGY_OVERVIEW_KEY), {
      data: { ok: true, call: 1 },
      error: null,
      loading: false,
    })
    unsubscribeFirst()
    releaseStrategyResource(STRATEGY_OVERVIEW_KEY)
    assert.deepEqual(strategyResourceSnapshot<{ ok: boolean; call: number }>(STRATEGY_OVERVIEW_KEY), {
      data: null,
      error: null,
      loading: true,
    })
    const unsubscribeSecond = subscribeStrategyResource(STRATEGY_OVERVIEW_KEY, () => {})
    acquireStrategyResource(STRATEGY_OVERVIEW_KEY, loader)
    assert.equal(calls, 2)
    assert.equal(strategyResourceSnapshot<{ ok: boolean; call: number }>(STRATEGY_OVERVIEW_KEY).loading, true)
    await flush()
    assert.equal(strategyResourceSnapshot<{ ok: boolean; call: number }>(STRATEGY_OVERVIEW_KEY).data?.call, 2)
    unsubscribeSecond()
    releaseStrategyResource(STRATEGY_OVERVIEW_KEY)
    resetStrategyReadCache()
  })

  it('keeps one shared in-flight fetch across unmount and remount and evicts after final release', async () => {
    resetStrategyReadCache()
    let resolveFetch!: (value: { ok: boolean }) => void
    const pending = new Promise<{ ok: boolean }>((resolve) => {
      resolveFetch = resolve
    })
    let calls = 0
    const loader = () => {
      calls += 1
      return pending
    }
    const unsubscribeFirst = subscribeStrategyResource(STRATEGY_OVERVIEW_KEY, () => {})
    acquireStrategyResource(STRATEGY_OVERVIEW_KEY, loader)
    assert.equal(calls, 1)
    unsubscribeFirst()
    releaseStrategyResource(STRATEGY_OVERVIEW_KEY)
    assert.deepEqual(strategyResourceSnapshot<{ ok: boolean }>(STRATEGY_OVERVIEW_KEY), {
      data: null,
      error: null,
      loading: true,
    })
    const unsubscribeSecond = subscribeStrategyResource(STRATEGY_OVERVIEW_KEY, () => {})
    acquireStrategyResource(STRATEGY_OVERVIEW_KEY, loader)
    assert.equal(calls, 1)
    resolveFetch({ ok: true })
    await flush()
    assert.deepEqual(strategyResourceSnapshot<{ ok: boolean }>(STRATEGY_OVERVIEW_KEY), {
      data: { ok: true },
      error: null,
      loading: false,
    })
    unsubscribeSecond()
    releaseStrategyResource(STRATEGY_OVERVIEW_KEY)
    assert.deepEqual(strategyResourceSnapshot<{ ok: boolean }>(STRATEGY_OVERVIEW_KEY), {
      data: null,
      error: null,
      loading: true,
    })
    resetStrategyReadCache()
  })

  it('evicts an in-flight fetch that resolves after its last consumer unmounted', async () => {
    resetStrategyReadCache()
    let resolveFetch!: (value: { ok: boolean }) => void
    const pending = new Promise<{ ok: boolean }>((resolve) => {
      resolveFetch = resolve
    })
    let calls = 0
    const loader = () => {
      calls += 1
      return calls === 1 ? pending : Promise.resolve({ ok: true, call: calls })
    }
    const unsubscribe = subscribeStrategyResource(STRATEGY_OVERVIEW_KEY, () => {})
    acquireStrategyResource(STRATEGY_OVERVIEW_KEY, loader)
    unsubscribe()
    releaseStrategyResource(STRATEGY_OVERVIEW_KEY)
    resolveFetch({ ok: true })
    await flush()
    assert.deepEqual(strategyResourceSnapshot<{ ok: boolean }>(STRATEGY_OVERVIEW_KEY), {
      data: null,
      error: null,
      loading: true,
    })
    acquireStrategyResource(STRATEGY_OVERVIEW_KEY, loader)
    assert.equal(calls, 2)
    await flush()
    assert.equal(strategyResourceSnapshot<{ ok: boolean; call: number }>(STRATEGY_OVERVIEW_KEY).data?.call, 2)
    releaseStrategyResource(STRATEGY_OVERVIEW_KEY)
    resetStrategyReadCache()
  })

  it('joins an in-flight refresh instead of issuing a duplicate request and reports loader errors', async () => {
    resetStrategyReadCache()
    let resolveRefresh!: (value: { call: number }) => void
    const refreshPromise = new Promise<{ call: number }>((resolve) => {
      resolveRefresh = resolve
    })
    let calls = 0
    const loader = () => {
      calls += 1
      return refreshPromise
    }
    acquireStrategyResource('test:join', loader)
    const p1 = refreshStrategyResource('test:join', loader)
    const p2 = refreshStrategyResource('test:join', loader)
    assert.equal(calls, 1)
    resolveRefresh({ call: 1 })
    await Promise.all([p1, p2])
    assert.equal(strategyResourceSnapshot<{ call: number }>('test:join').data?.call, 1)
    releaseStrategyResource('test:join')

    const failing = refreshStrategyResource('test:error', () => Promise.reject(new Error('helper down')))
    await failing
    assert.deepEqual(strategyResourceSnapshot<unknown>('test:error'), {
      data: null,
      error: null,
      loading: true,
    })
    const unsubscribeError = subscribeStrategyResource('test:error', () => {})
    acquireStrategyResource('test:error', () => Promise.reject(new Error('helper down')))
    await flush()
    assert.deepEqual(strategyResourceSnapshot<unknown>('test:error'), {
      data: null,
      error: 'helper down',
      loading: false,
    })
    unsubscribeError()
    releaseStrategyResource('test:error')
    assert.deepEqual(strategyResourceSnapshot<unknown>('test:error'), {
      data: null,
      error: null,
      loading: true,
    })
    resetStrategyReadCache()
  })

  it('keys topic resources by checkpoint and clears the module cache on reset', () => {
    resetStrategyReadCache()
    assert.equal(strategyTopicResourceKey('topic-a', null), 'topic:topic-a:live')
    assert.equal(strategyTopicResourceKey('topic-a', 3), 'topic:topic-a:3')
    assert.deepEqual(strategyResourceSnapshot<unknown>('topic:topic-a:3'), {
      data: null,
      error: null,
      loading: true,
    })
    resetStrategyReadCache()
    assert.deepEqual(strategyResourceSnapshot<unknown>('topic:topic-a:3'), {
      data: null,
      error: null,
      loading: true,
    })
  })
})


const { StrategyCompanionRailView, selectSharedStrategyArtifacts } = (await loadTsx(
  'src/components/strategy/StrategyCompanionRail.tsx',
)) as {
  StrategyCompanionRailView: (props: Record<string, unknown>) => unknown
  selectSharedStrategyArtifacts: (raw: unknown) => Array<Record<string, unknown>>
}

function visibleOutsideDetails(html: string): string {
  return html.replace(/<details\b[\s\S]*?<\/details>/g, ' ')
}

function mentionsExactToken(text: string, needle: string): boolean {
  return text.split(/[\s"'\x60<>()\[\],;]+/).some((token) => token === needle)
}

function detailsMarkup(html: string): string {
  return [...html.matchAll(/<details\b[\s\S]*?<\/details>/g)].map((match) => match[0]).join(' ')
}

describe('Strategy companion rail and screenshot defect fixes', () => {
  it('renders Discussions, Artifacts and Decisions tabs with a collapse control and independent section states', () => {
    const entry = {
      id: 'fx-topic-alpha',
      title: 'Discussion topic for domain-alpha',
      headline: 'Should domain alpha roll out first?',
      takeaway: 'Alpha can roll out first once the rollback test is written.',
      alias: 'fx-alias-alpha',
      status: 'open',
      href: '#/strategy/discussions/fx-topic-alpha',
      homes: [{ id: 'fx-home-alpha', title: 'Domain Alpha home', domain: 'domain-alpha', domainKey: 'domain-alpha', status: 'open' }],
      participants: [],
      roles: [],
      modes: [],
      hasOpenRequest: false,
      openRequestText: '',
      hasActivity: true,
      activityKind: 'active',
      activityLabel: 'Activity recorded',
      latestAt: AT,
      revision: 3,
      synthesisSummary: 'Alpha synthesis.',
      available: true,
      reason: null,
      state: 'pending',
      stateLabel: 'Loading topic…',
      ambiguous: false,
      searchText: '',
      sourcesDetails: ['https://example.com/raw/link', 'bd-abc123.4', 'a'.repeat(40)],
    }
    const sharedArtifact = {
      id: 'a'.repeat(64),
      repo: 'demo-repo',
      ownerTarget: 'demo:harness',
      ownerHarness: 'harness',
      title: 'Shared rollout artifact',
      createdAt: AT,
      status: 'published',
      files: [{ name: 'index.html', path: 'files/x', kind: 'html', mime: 'text/html', bytes: 12, sha256: 'b'.repeat(64) }],
      widgets: [{ private: true }],
      shared: true,
      shared_with: ['strategy'],
    }
    const privateArtifact = { ...sharedArtifact, id: 'c'.repeat(64), title: 'Private message widget', shared: false, shared_with: [] }
    assert.equal(selectSharedStrategyArtifacts([sharedArtifact, privateArtifact]).length, 1)

    const html = renderToStaticMarkup(
      createElement(StrategyCompanionRailView, {
        activeTab: 'discussions',
        collapsed: false,
        discussions: {
          entries: [entry],
          loading: true,
          pendingTopicIds: ['fx-topic-alpha'],
          onRetryTopic: () => {},
          onOpenTopic: () => {},
        },
        artifacts: { items: [sharedArtifact], onSelect: () => {} },
        decisions: { entries: [], error: 'index unavailable', onRetry: () => {} },
      }),
    )
    assert.match(html, /data-testid="strategy-companion-rail"/)
    assert.match(html, /data-collapsed="false"/)
    assert.match(html, /Discussions/)
    assert.match(html, /Artifacts/)
    assert.match(html, /Decisions/)
    assert.match(html, /data-testid="strategy-companion-collapse"/)
    assert.match(html, /aria-expanded="true"/)
    assert.match(html, /Pending replies/)
    assert.ok(!/>0 replies</.test(html))
    assert.match(html, /data-testid="strategy-companion-retry-topic"/)
    assert.match(html, /Should domain alpha roll out first\?/)
    assert.match(html, /Sources &amp; details/)
    assert.ok(!mentionsExactToken(visibleOutsideDetails(html), 'https://example.com/raw/link'))
    assert.ok(!mentionsExactToken(visibleOutsideDetails(html), 'bd-abc123.4'))
    assert.ok(!mentionsExactToken(visibleOutsideDetails(html), 'a'.repeat(40)))

    const collapsedHtml = renderToStaticMarkup(
      createElement(StrategyCompanionRailView, {
        activeTab: 'artifacts',
        collapsed: true,
        discussions: { entries: [] },
        artifacts: { items: [sharedArtifact], selectedId: sharedArtifact.id, onSelect: () => {}, onClose: () => {} },
        decisions: { entries: [] },
      }),
    )
    assert.match(collapsedHtml, /data-collapsed="true"/)
    assert.match(collapsedHtml, /aria-expanded="false"/)

    const artifactsHtml = renderToStaticMarkup(
      createElement(StrategyCompanionRailView, {
        activeTab: 'artifacts',
        discussions: { entries: [] },
        artifacts: { items: [sharedArtifact], selectedId: sharedArtifact.id, onSelect: () => {}, onClose: () => {} },
        decisions: { entries: [] },
      }),
    )
    assert.match(artifactsHtml, /data-testid="strategy-companion-artifact-pane"/)
    assert.match(artifactsHtml, /Shared rollout artifact/)

    const errorHtml = renderToStaticMarkup(
      createElement(StrategyCompanionRailView, {
        activeTab: 'decisions',
        discussions: { entries: [] },
        artifacts: { items: [] },
        decisions: { entries: [], error: 'index unavailable', onRetry: () => {} },
      }),
    )
    assert.match(errorHtml, /data-testid="strategy-companion-error-decisions"/)
    assert.match(errorHtml, /data-testid="strategy-companion-retry-decisions"/)
  })

  it('hides raw bead ids, github urls, 40-char shas and contract boilerplate inside Sources & details', () => {
    const rawId = 'bd-raw123.4'
    const rawUrl = 'https://github.com/example-org/example-repo/pull/42'
    const rawSha = '0123456789abcdef0123456789abcdef01234567'
    const topic = buildStrategyTopic(
      topicResponse({
        headline: `Plain headline for rollout ${rawId} ${rawUrl}`,
        tldr: `Plain takeaway: test the rollback first. ${rawSha}`,
        current_synthesis: {
          synthesis_key: 'syn-2',
          summary: `Summary with ${rawUrl} and ${rawSha} plus contract boilerplate: read-only projection no writes enrollment or sends.`,
          through: 3,
          revision: 2,
        },
        evidence: [rawUrl, `commit ${rawSha}`],
      }),
    )
    assert.ok(topic.headline)
    assert.ok(!mentionsExactToken(topic.headline, rawUrl))
    assert.ok(!mentionsExactToken(topic.headline, rawId))
    assert.ok(!mentionsExactToken(topic.headline, rawSha))
    assert.ok(mentionsExactToken(topic.takeaway, 'rollback'))
    assert.ok(!mentionsExactToken(topic.takeaway, rawSha))
    assert.ok(topic.sourcesDetails.some((item) => mentionsExactToken(item, rawUrl)))
    assert.ok(topic.sourcesDetails.some((item) => mentionsExactToken(item, rawSha)))

    const html = renderToStaticMarkup(
      createElement(StrategyTopicReaderView, {
        topic,
        index: indexResponse(),
        checkpoint: null,
        initialTab: 'summary',
        onRefresh: () => {},
        onSetCheckpoint: () => {},
        onBack: () => {},
      }),
    )
    assert.match(html, /Sources &amp; details/)
    const visible = visibleOutsideDetails(html)
    assert.ok(!mentionsExactToken(visible, rawUrl), 'raw url must be hidden outside Sources & details')
    assert.ok(!mentionsExactToken(visible, rawSha), 'raw sha must be hidden outside Sources & details')
    assert.ok(!mentionsExactToken(visible, rawId), 'raw id must be hidden outside Sources & details')
    assert.ok(mentionsExactToken(html, rawUrl), 'raw url must remain available under Sources & details')

    const listHtml = renderToStaticMarkup(
      createElement(StrategyDiscussionsView, {
        entries: buildStrategyDiscussions(overview(), {
          'fx-dest-topic-alpha': topic,
        }),
        topics: [topic],
        checkpoints: {},
        onSetCheckpoint: () => {},
        onOpenTopic: () => {},
      }),
    )
    assert.match(listHtml, /Sources &amp; details/)
    assert.ok(!mentionsExactToken(visibleOutsideDetails(listHtml), rawUrl))
    assert.ok(!mentionsExactToken(visibleOutsideDetails(listHtml), rawSha))
  })

  it('never renders Unbound twice and keeps participant and collaborator projections complete', () => {
    const unbound = normalizeStrategyParticipant({
      role: 'role-unbound',
      display: 'Unbound Lead',
      agent: 'agent-unbound',
      harness: 'harness-unbound',
      host: 'host-unbound',
      bound: false,
      binding: null,
      state: 'unbound',
    } as never)
    for (const field of ['harness', 'model', 'version', 'binding'] as const) {
      assert.equal(unbound.observed[field].state, 'unbound')
      assert.notEqual(
        unbound.observed[field].value.trim().toLowerCase(),
        unbound.observed[field].stateLabel.trim().toLowerCase(),
        `observed ${field} must not duplicate the Unbound label`,
      )
    }
    const roleKeys = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']
    const raw = overview()
    raw.participants = [
      ...roleKeys.map((key) => ({
        role: `role-${key}`,
        display: `${key[0].toUpperCase()}${key.slice(1)} Lead`,
        agent: `agent-${key}`,
        harness: `harness-${key}`,
        host: `host-${key}`,
        bound: key !== 'delta',
        binding: key !== 'delta' ? { state: 'live' } : null,
        state: key === 'delta' ? 'unbound' : 'live',
      })),
      {
        role: 'role-alpha',
        display: 'Alpha Lead duplicate',
        agent: 'agent-alpha-duplicate',
        harness: 'harness-alpha',
        host: 'host-alpha',
        bound: true,
        binding: { state: 'live' },
        state: 'live',
      },
    ] as never
    raw.collaborators = [
      collaboratorFixture(),
      collaboratorFixture({ role: 'role-beta', display: 'Beta Lead' }),
      collaboratorFixture({ role: 'role-gamma', display: 'Gamma Lead' }),
      collaboratorFixture({ role: 'role-alpha', display: 'Alpha Lead duplicate' }),
    ] as never
    const view = buildStrategyOverview(raw)
    assert.equal(view.participants.length, 6)
    assert.equal(new Set(view.participants.map((participant) => participant.role)).size, 6)
    assert.deepEqual(
      view.participants.map((participant) => participant.role),
      roleKeys.map((key) => `role-${key}`),
    )
    assert.equal(view.collaborators.length, 3)
    assert.equal(new Set(view.collaborators.map((collaborator) => collaborator.role)).size, 3)
    assert.deepEqual(
      view.collaborators.map((collaborator) => collaborator.role),
      ['role-alpha', 'role-beta', 'role-gamma'],
    )
    for (const role of ['role-alpha', 'role-beta', 'role-gamma']) {
      assert.ok(view.participants.some((participant) => participant.role === role), `${role} participant survives alongside collaborator`)
      assert.ok(view.collaborators.some((collaborator) => collaborator.role === role), `${role} collaborator survives alongside participant`)
    }
    const html = stripTags(renderToStaticMarkup(createElement(StrategyOverview, { data: raw })))
    assert.ok(!/Unbound\s+Unbound/i.test(html), 'Unbound must never render twice')
  })

  it('excludes disposable trial and scratch records from ordinary discussion views', () => {
    const raw = overview()
    raw.homes = [
      ...raw.homes,
      {
        id: 'fx-home-trial',
        slot: 'trial',
        domain: 'trial-domain',
        title: 'Trial scratch home',
        status: 'open',
        linked_topics: [{ id: 'trial-scratch-topic', title: 'Trial scratch topic', status: 'open' }],
      },
      {
        id: 'fx-home-disposable',
        slot: 'scratch',
        domain: 'scratch-domain',
        title: 'Disposable scratch home',
        status: 'open',
        linked_topics: [{ id: 'bd-scratch-disposable', title: 'Disposable topic', status: 'open' }],
      },
    ] as never
    raw.homes[0].linked_topics.push({ id: 'trial-alpha-topic', title: 'Trial alpha topic', status: 'open' } as never)
    const entries = buildStrategyDiscussions(raw, {})
    assert.ok(entries.every((entry) => !entry.id.startsWith('trial-') && !entry.id.includes('disposable')))
    const view = buildStrategyOverview(raw)
    assert.ok(view.homes.every((home) => !home.id.includes('trial') && !home.title.toLowerCase().includes('disposable')))
    assert.ok(view.homes.every((home) => home.topics.every((topic) => !topic.id.startsWith('trial-') && !topic.id.includes('disposable'))))
  })

  it('keeps raw locators in decisions, research and companion decision entries inside Sources & details', () => {
    const rawUrl = 'https://github.com/example-org/example-repo/pull/99'
    const rawSha = 'fedcba9876543210fedcba9876543210fedcba98'
    const rawId = 'bd-raw999.2'
    const response = indexResponse()
    response.entries = [
      {
        id: 'XD-201',
        title: `Accepted rollout ${rawId} ${rawUrl}`,
        status: 'accepted',
        source: { label: 'Fixture decision record', href: 'https://example.com/decisions/XD-201', version: 'v1' },
        what_it_decides: `Accept rollout after ${rawSha} and ${rawUrl}.`,
        evidence: [`Evidence at ${rawUrl}`, `commit ${rawSha}`],
        unknowns: [`Open question tracked in ${rawId}`],
        domains: [{ domain: 'domain-alpha', disposition: 'adopted' }],
      },
      {
        id: 'XD-202',
        title: `Proposed budget ${rawSha} ${rawId}`,
        status: 'proposal',
        source: { label: 'Fixture proposal record', href: 'https://example.com/decisions/XD-202', version: 'v1' },
        what_it_proposes: `Propose budget using ${rawUrl} and ${rawId}.`,
        evidence: [`Proposal evidence ${rawUrl}`],
        unknowns: [`Proposal unknown ${rawSha}`],
        domains: [{ domain: 'domain-beta', disposition: 'not applicable' }],
      },
      {
        id: 'XD-203',
        title: 'Unresolved decision',
        status: 'pending',
        source: { label: 'Fixture unknown record', href: 'https://example.com/decisions/XD-203', version: 'v1' },
        what_it_decides: `Status unclear for ${rawSha} ${rawUrl}.`,
        evidence: [`Unknown evidence ${rawSha}`],
        unknowns: [`Unknown locator ${rawId}`],
        domains: [{ domain: 'domain-gamma', disposition: 'unknown' }],
      },
    ] as never
    const view = normalizeStrategyIndex(response)

    const decisionsHtml = renderToStaticMarkup(
      createElement(StrategyDecisionsView, { view, refreshing: false }),
    )
    const decisionsVisible = visibleOutsideDetails(decisionsHtml)
    for (const raw of [rawUrl, rawSha, rawId]) {
      assert.ok(!mentionsExactToken(decisionsVisible, raw), `decision view leaked ${raw}`)
      assert.ok(mentionsExactToken(decisionsHtml, raw), `decision Sources & details missing ${raw}`)
    }

    const researchHtml = renderToStaticMarkup(
      createElement(StrategyResearchView, { view, refreshing: false }),
    )
    const researchVisible = visibleOutsideDetails(researchHtml)
    for (const raw of [rawUrl, rawSha, rawId]) {
      assert.ok(!mentionsExactToken(researchVisible, raw), `research view leaked ${raw}`)
      assert.ok(mentionsExactToken(researchHtml, raw), `research Sources & details missing ${raw}`)
    }

    const companionHtml = renderToStaticMarkup(
      createElement(StrategyCompanionRailView, {
        activeTab: 'decisions',
        discussions: { entries: [] },
        artifacts: { items: [] },
        decisions: { entries: view.entries },
      }),
    )
    const companionVisible = visibleOutsideDetails(companionHtml)
    for (const raw of [rawUrl, rawSha, rawId]) {
      assert.ok(!mentionsExactToken(companionVisible, raw), `companion decisions leaked ${raw}`)
      assert.ok(mentionsExactToken(companionHtml, raw), `companion Sources & details missing ${raw}`)
    }
    assert.match(companionVisible, /Accepted rollout/)
    assert.match(companionVisible, /Proposed budget/)
    assert.match(companionVisible, /Unresolved decision/)
  })

  it('hides raw locators across reader tabs and keeps them under Sources & details', () => {
    const rawUrl = 'https://github.com/example-org/example-repo/pull/321'
    const rawId = 'bd-raw321.7'
    const rawSha = 'abcdef0123456789abcdef0123456789abcdef01'
    const rawTokens = [rawUrl, rawId, rawSha]
    const rawText = (label: string) => `${label} ${rawUrl} ${rawId} ${rawSha}`
    const rawSynthesis = synthesis('syn-raw', {
      summary: rawText('Synthesis summary'),
      evidence: [rawText('Synthesis evidence')],
      open_questions: [rawText('Synthesis question')],
      uncertainties: [rawText('Synthesis uncertainty')],
      implications: [rawText('Synthesis implication')],
    })
    const topic = buildStrategyTopic(
      topicResponse({
        title: rawText('Topic title'),
        tldr: rawText('Topic takeaway'),
        current_synthesis: rawSynthesis,
        synthesis: rawSynthesis,
        evidence: [rawText('Topic evidence')],
        open_questions: [rawText('Topic question')],
        uncertainties: [rawText('Topic uncertainty')],
        implications: [rawText('Topic implication')],
        captures: [
          capture('raw-capture', 'role-alpha', {
            summary: rawText('Capture summary'),
            evidence: [rawText('Capture evidence')],
            open_question: rawText('Capture question'),
            uncertainty: rawText('Capture uncertainty'),
            implications: [rawText('Capture implication')],
          }),
        ],
        rounds: [
          {
            round_key: 'round-raw',
            mode: 'first-pass',
            participants: ['role-alpha'],
            question: rawText('Round question'),
            summary: rawText('Round summary'),
            evidence: [rawText('Round evidence')],
            warning: rawText('Round warning'),
            revision: 1,
            first_takes: [],
            first_take_roles: [],
            missing_first_takes: [],
            relayed: false,
            complete: true,
          },
        ],
        decisions: [
          {
            id: 'XD-301',
            title: rawText('Accepted decision'),
            status: 'accepted',
            what_it_decides: rawText('Accepted summary'),
            source: { label: rawText('Accepted source'), href: `https://example.com/decisions/${rawSha}` },
          },
          {
            id: rawId,
            title: rawText('Proposal decision'),
            status: 'proposal',
            what_it_proposes: rawText('Proposal summary'),
            source: { label: rawText('Proposal source'), href: rawUrl },
          },
        ],
        forum: forumFixture({
          authoritative_decisions: [
            { id: rawId, title: rawText('Forum reference'), status: 'accepted', href: rawUrl, reference: rawSha },
          ],
          linked_outcomes: [
            {
              id: rawId,
              title: rawText('Forum outcome'),
              status: 'tracking',
              category: 'Implementation outcome',
              href: rawUrl,
              outcome: rawText('Outcome detail'),
            },
          ],
        }),
      }),
    )
    const renderReader = (initialTab: 'summary' | 'discussion' | 'evidence' | 'decisions' | 'history') =>
      renderToStaticMarkup(
        createElement(StrategyTopicReaderView, {
          topic,
          index: indexResponse(),
          checkpoint: null,
          initialTab,
          onRefresh: () => {},
          onSetCheckpoint: () => {},
          onBack: () => {},
        }),
      )
    for (const initialTab of ['decisions', 'summary', 'discussion', 'evidence', 'history'] as const) {
      const html = renderReader(initialTab)
      const visible = visibleOutsideDetails(html)
      const details = detailsMarkup(html)
      for (const token of rawTokens) {
        assert.ok(!mentionsExactToken(visible, token), `${initialTab} leaked ${token}`)
        assert.ok(mentionsExactToken(html, token), `${initialTab} missing ${token} under Sources & details`)
        assert.ok(mentionsExactToken(details, token), `${initialTab} must place ${token} inside details`)
      }
      if (initialTab === 'decisions') {
        assert.match(visible, /Accepted decision/)
        assert.match(visible, /Proposal decision/)
      } else if (initialTab === 'summary') {
        assert.match(visible, /Synthesis evidence/)
        assert.match(visible, /Synthesis question/)
        assert.match(visible, /Capture summary/)
        assert.match(visible, /Forum reference/)
        assert.match(visible, /Forum outcome/)
      } else if (initialTab === 'evidence') {
        assert.match(visible, /Topic evidence/)
        assert.match(visible, /Topic question/)
      } else if (initialTab === 'discussion') {
        assert.match(visible, /Round question/)
        assert.match(visible, /Round summary/)
      } else {
        assert.match(visible, /Round summary/)
      }
    }
    const decisionsHtml = renderReader('decisions')
    assert.match(decisionsHtml, /data-testid="strategy-topic-decision-sources"/)
    assert.match(decisionsHtml, /data-testid="strategy-topic-proposal-sources"/)
    assert.match(visibleOutsideDetails(decisionsHtml), /XD-301/)
  })
})
