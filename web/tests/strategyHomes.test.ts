import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import type { DetailResponse } from '../src/types.ts'
import {
  STRATEGY_ARCHIVED_LABEL,
  STRATEGY_BINDING_MARKER,
  STRATEGY_CAPTURE_MARKER,
  STRATEGY_HOME_LABEL,
  STRATEGY_OPTED_OUT_LABEL,
  STRATEGY_STALE_DAYS,
  STRATEGY_SYNTHESIS_MARKER,
  STRATEGY_TOPIC_LABEL,
  STRATEGY_UNAVAILABLE_LABEL,
  STRATEGY_UNBOUND_LABEL,
  buildStrategyBoard,
  buildStrategyDiscussion,
  buildStrategyHomes,
  buildStrategyTopics,
  capturePositionLabel,
  collectStrategyRecords,
  decisionLinksForTopic,
  formatStrategyRevision,
  homeStateLabel,
  isSensitiveMetadataKey,
  isStrategyDiscussionRecord,
  isStrategyMarkerComment,
  isStrategyRecord,
  linkedDecisionsFromDetail,
  parseStrategyComments,
  participatingHomesFromDetail,
  redactSensitiveText,
  resumeGuidance,
  sanitizeStrategyCommentText,
  sanitizeStrategyMetadataValue,
  synthesisCoverage,
  topicStateLabel,
} from '../src/components/issues/strategyHomesModel.ts'
import {
  buildContinuationDraft,
  extractEvidenceLinks,
  isBlockingDependency,
  resolveDominantSignal,
} from '../src/components/issueDetailModel.ts'

const NOW = Date.parse('2026-12-27T12:00:00Z')
const FRESH = '2026-12-26T12:00:00Z'

function issue(id: string, title: string, labels: string[], extra: Record<string, unknown> = {}) {
  return {
    id,
    title,
    status: 'open',
    human_status: 'Open',
    assignee: 'lead',
    updated_at: FRESH,
    labels,
    ...extra,
  }
}

describe('strategy homes: classification is truthful and never guesses', () => {
  it('finds homes by strategy-home + single domain label and dedupes across board arrays', () => {
    const records = collectStrategyRecords({
      issues: [
        issue('h-alpha', 'Strategy home — alpha', [STRATEGY_HOME_LABEL, 'domain-alpha']),
        issue('h-beta', 'Strategy home — beta', [STRATEGY_HOME_LABEL, ' Domain-Beta ']),
        issue('h-gamma', 'Strategy home — gamma', [STRATEGY_HOME_LABEL, 'domain-gamma']),
        issue('h-alpha', 'Strategy home — alpha', [STRATEGY_HOME_LABEL, 'domain-alpha', 'extra']),
      ],
      closed: [
        {
          id: 'h-delta',
          title: 'Closed home — delta',
          closed_at: FRESH,
          age: '1d',
          labels: [STRATEGY_HOME_LABEL, 'domain-delta'],
        },
      ],
      deferred: [],
    })
    assert.equal(records.length, 4)
    const merged = records.find((r) => r.id === 'h-alpha')
    assert.deepEqual(merged?.labels, [STRATEGY_HOME_LABEL, 'domain-alpha', 'extra'])
    const homes = buildStrategyHomes(records, NOW)
    const alpha = homes.find((h) => h.id === 'h-alpha')
    assert.equal(alpha?.domain, '')
    assert.equal(alpha?.state, 'ambiguous')
    const beta = homes.find((h) => h.id === 'h-beta')
    assert.equal(beta?.domain, 'domain-beta')
    assert.equal(beta?.state, 'ready')
    const delta = homes.find((h) => h.id === 'h-delta')
    assert.equal(delta?.domain, 'domain-delta')
    assert.equal(delta?.state, 'ready')
    assert.equal(delta?.status, 'closed')
  })

  it('collects durable strategy rows absent from all_issues/closed/deferred and merges labels across sources', () => {
    const old = new Date(NOW - (STRATEGY_STALE_DAYS + 5) * 86_400_000).toISOString()
    const records = collectStrategyRecords({
      strategy: [
        issue('h-alpha', 'Closed home alpha', [STRATEGY_HOME_LABEL, 'domain-alpha'], {
          status: 'closed',
          updated_at: old,
          closed_at: old,
        }),
        issue('t-alpha-closed', 'Closed topic alpha', [STRATEGY_TOPIC_LABEL, 'domain-alpha'], {
          status: 'closed',
          closed_at: old,
        }),
      ],
      issues: [issue('h-alpha', 'Closed home alpha', [STRATEGY_HOME_LABEL, 'domain-alpha', 'extra-label'], { status: 'closed' })],
      closed: [],
      deferred: [],
    })
    assert.equal(records.length, 2)
    const homeRecord = records.find((r) => r.id === 'h-alpha')
    assert.equal(homeRecord?.source, 'strategy')
    assert.deepEqual(homeRecord?.labels, [STRATEGY_HOME_LABEL, 'domain-alpha', 'extra-label'])
    const board = buildStrategyBoard({
      strategy: [
        issue('h-alpha', 'Closed home alpha', [STRATEGY_HOME_LABEL, 'domain-alpha'], {
          status: 'closed',
          updated_at: old,
          closed_at: old,
        }),
        issue('t-alpha-closed', 'Closed topic alpha', [STRATEGY_TOPIC_LABEL, 'domain-alpha'], {
          status: 'closed',
          closed_at: old,
        }),
        issue('t-alpha-deferred', 'Deferred topic alpha', [STRATEGY_TOPIC_LABEL, 'domain-alpha'], {
          status: 'deferred',
        }),
      ],
    }, NOW)
    const alpha = board.domains.find((d) => d.domain === 'domain-alpha')
    assert.equal(alpha?.state, 'ready')
    assert.equal(alpha?.homes[0]?.state, 'ready')
    assert.equal(alpha?.homes[0]?.stale, false)
    assert.deepEqual(alpha?.topics.map((t) => [t.id, t.state]), [
      ['t-alpha-closed', 'closed'],
      ['t-alpha-deferred', 'deferred'],
    ])
  })

  it('distinguishes unknown, ambiguous, duplicate, archived, unavailable and stale homes', () => {
    const old = new Date(NOW - (STRATEGY_STALE_DAYS + 2) * 86_400_000).toISOString()
    const homes = buildStrategyHomes(
      collectStrategyRecords({
        issues: [
          issue('h-unknown', 'No domain', [STRATEGY_HOME_LABEL]),
          issue('h-ambiguous', 'Two domains', [STRATEGY_HOME_LABEL, 'domain-a', 'domain-b']),
          issue('h-dup-1', 'Dup one', [STRATEGY_HOME_LABEL, 'domain-dup']),
          issue('h-dup-2', 'Dup two', [STRATEGY_HOME_LABEL, 'domain-dup']),
          issue('h-closed', 'Closed', [STRATEGY_HOME_LABEL, 'domain-closed'], {
            status: 'closed',
            updated_at: old,
            closed_at: old,
          }),
          issue('h-deferred', 'Deferred', [STRATEGY_HOME_LABEL, 'domain-deferred'], { status: 'deferred' }),
          issue('h-stale', 'Stale', [STRATEGY_HOME_LABEL, 'domain-stale'], { updated_at: old }),
          issue('h-missing-ts', 'No timestamp', [STRATEGY_HOME_LABEL, 'domain-untimed'], { updated_at: null }),
          issue('h-archived', 'Archived label', [STRATEGY_HOME_LABEL, STRATEGY_ARCHIVED_LABEL, 'domain-arch']),
          issue('h-closed-archived', 'Closed archived', [STRATEGY_HOME_LABEL, STRATEGY_ARCHIVED_LABEL, 'domain-closed-arch'], { status: 'closed' }),
          issue('h-unavailable', 'Unavailable label', [STRATEGY_HOME_LABEL, STRATEGY_UNAVAILABLE_LABEL, 'domain-unavail']),
        ],
      }),
      NOW,
    )
    const byId = Object.fromEntries(homes.map((h) => [h.id, h]))
    assert.equal(byId['h-unknown'].state, 'unknown')
    assert.equal(byId['h-unknown'].domain, '')
    assert.equal(byId['h-ambiguous'].state, 'ambiguous')
    assert.deepEqual(byId['h-ambiguous'].domainCandidates, ['domain-a', 'domain-b'])
    assert.equal(byId['h-dup-1'].state, 'duplicate')
    assert.equal(byId['h-dup-2'].state, 'duplicate')
    assert.equal(byId['h-dup-1'].domain, 'domain-dup')
    assert.equal(byId['h-closed'].state, 'ready')
    assert.equal(byId['h-closed'].stale, false)
    assert.equal(byId['h-deferred'].state, 'unavailable')
    assert.equal(byId['h-stale'].state, 'stale')
    assert.equal(byId['h-missing-ts'].state, 'stale')
    assert.equal(byId['h-archived'].state, 'archived')
    assert.equal(byId['h-archived'].stateDetail, 'The strategy home for domain-arch is archived.')
    assert.equal(byId['h-closed-archived'].state, 'archived')
    assert.equal(byId['h-unavailable'].state, 'unavailable')
    assert.equal(homeStateLabel('duplicate'), 'Duplicate homes')
    assert.equal(homeStateLabel('unknown'), 'Unknown domain')
    assert.equal(homeStateLabel('stale'), 'Stale')
  })
})

describe('retained topics: closed, deferred and ad-hoc states stay distinct', () => {
  it('surfaces retained topics with domain and keeps unbound/archived/unavailable/opted-out separate', () => {
    const records = collectStrategyRecords({
      issues: [
        issue('t-open', 'Open topic', [STRATEGY_TOPIC_LABEL, 'domain-alpha']),
        issue('t-closed', 'Closed topic', [STRATEGY_TOPIC_LABEL, 'domain-alpha'], { status: 'closed' }),
        issue('t-deferred', 'Deferred topic', [STRATEGY_TOPIC_LABEL, 'domain-alpha'], { status: 'deferred' }),
        issue('t-archived', 'Archived topic', [STRATEGY_TOPIC_LABEL, STRATEGY_ARCHIVED_LABEL, 'domain-alpha']),
        issue('t-unavailable', 'Unavailable topic', [STRATEGY_TOPIC_LABEL, STRATEGY_UNAVAILABLE_LABEL, 'domain-alpha']),
        issue('t-opted', 'Opted-out topic', [STRATEGY_TOPIC_LABEL, STRATEGY_OPTED_OUT_LABEL, 'domain-alpha']),
        issue('t-unbound-marker', 'Unbound marker', [STRATEGY_TOPIC_LABEL, STRATEGY_UNBOUND_LABEL, 'domain-alpha']),
        issue('t-no-domain', 'No domain', [STRATEGY_TOPIC_LABEL]),
        issue('t-multi', 'Two domains', [STRATEGY_TOPIC_LABEL, 'domain-a', 'domain-b']),
      ],
      deferred: [
        issue('t-deferred-list', 'Deferred list topic', [STRATEGY_TOPIC_LABEL, 'domain-beta'], { status: 'deferred' }),
      ],
    })
    const topics = buildStrategyTopics(records)
    const byId = Object.fromEntries(topics.map((t) => [t.id, t]))
    assert.equal(byId['t-open'].state, 'open')
    assert.equal(byId['t-closed'].state, 'closed')
    assert.equal(byId['t-deferred'].state, 'deferred')
    assert.equal(byId['t-deferred-list'].state, 'deferred')
    assert.equal(byId['t-archived'].state, 'archived')
    assert.equal(byId['t-unavailable'].state, 'unavailable')
    assert.equal(byId['t-opted'].state, 'opted-out')
    assert.equal(byId['t-unbound-marker'].state, 'unbound')
    assert.equal(byId['t-no-domain'].state, 'unbound')
    assert.equal(byId['t-no-domain'].domain, '')
    assert.equal(byId['t-multi'].state, 'ambiguous')
    assert.equal(byId['t-multi'].domain, '')
    assert.equal(topicStateLabel('opted-out'), 'Opted out')
    assert.equal(topicStateLabel('unbound'), 'Unbound')
  })

  it('groups open retained-topic counts by domain and keeps topics without a home unbound', () => {
    const board = buildStrategyBoard(
      {
        issues: [
          issue('h-alpha', 'Home alpha', [STRATEGY_HOME_LABEL, 'domain-alpha']),
          issue('t-alpha-open', 'Open alpha', [STRATEGY_TOPIC_LABEL, 'domain-alpha']),
          issue('t-alpha-closed', 'Closed alpha', [STRATEGY_TOPIC_LABEL, 'domain-alpha'], { status: 'closed' }),
          issue('t-alpha-deferred', 'Deferred alpha', [STRATEGY_TOPIC_LABEL, 'domain-alpha'], { status: 'deferred' }),
          issue('t-beta-open', 'Open beta', [STRATEGY_TOPIC_LABEL, 'domain-beta']),
          issue('t-unbound', 'Unbound', [STRATEGY_TOPIC_LABEL]),
        ],
        closed: [],
        deferred: [],
      },
      NOW,
    )
    const alpha = board.domains.find((d) => d.domain === 'domain-alpha')
    assert.equal(alpha?.state, 'ready')
    assert.equal(alpha?.openTopicCount, 1)
    assert.deepEqual(alpha?.topics.map((t) => t.id), ['t-alpha-closed', 't-alpha-deferred', 't-alpha-open'])
    const beta = board.domains.find((d) => d.domain === 'domain-beta')
    assert.equal(beta?.state, 'none')
    assert.equal(beta?.homes.length, 0)
    assert.equal(beta?.openTopicCount, 1)
    assert.deepEqual(board.unboundTopics.map((t) => t.id), ['t-unbound'])
    assert.equal(board.hasAny, true)
    assert.equal(buildStrategyBoard({ issues: [] }).hasAny, false)
  })

  it('keeps homes without a single domain label out of domain groups', () => {
    const board = buildStrategyBoard(
      {
        issues: [
          issue('h-ambiguous', 'Ambiguous home', [STRATEGY_HOME_LABEL, 'domain-a', 'domain-b']),
          issue('h-unknown', 'Unknown home', [STRATEGY_HOME_LABEL]),
          issue('h-alpha', 'Home alpha', [STRATEGY_HOME_LABEL, 'domain-alpha']),
          issue('t-orphan', 'Orphan topic', [STRATEGY_TOPIC_LABEL, 'domain-orphan']),
        ],
      },
      NOW,
    )
    assert.deepEqual(board.domains.map((d) => d.domain), ['domain-alpha', 'domain-orphan'])
    assert.equal(board.domains[0].state, 'ready')
    assert.equal(board.domains[1].state, 'none')
    assert.deepEqual(board.unclassifiedHomes.map((h) => h.id), ['h-ambiguous', 'h-unknown'])
    assert.equal(board.unclassifiedHomes.every((h) => h.domain === ''), true)
    assert.equal(board.unclassifiedHomes[0].state, 'ambiguous')
    assert.equal(board.unclassifiedHomes[1].state, 'unknown')
    assert.equal(board.hasAny, true)
  })
})

describe('linked decisions come only from existing detail reads', () => {
  const detail: DetailResponse = {
    issue: { id: 't-open' },
    comments: [],
    blocked_by: [
      { id: 'd-closed', title: 'Named decision closed', status: 'closed', dependency_type: 'relates-to' },
      { id: 'd-blocker', title: 'Blocking item', status: 'open', dependency_type: 'blocks' },
      { id: 'd-missing-type', title: 'No relation type', status: 'open' },
      { id: 't-open', title: 'Self link', status: 'open', dependency_type: 'related' },
    ],
    blocks: [
      { id: 'd-related', title: 'Related decision', status: 'open', dependency_type: 'related' },
      { id: 'd-closed', title: 'Duplicate link', status: 'closed', dependency_type: 'relates-to' },
      { id: 'd-parent', title: 'Parent child', status: 'open', dependency_type: 'parent-child' },
    ],
  }

  it('keeps non-blocking related links including closed ones, and never infers a missing type', () => {
    const links = linkedDecisionsFromDetail(detail, 't-open')
    assert.deepEqual(links.map((l) => l.id), ['d-closed', 'd-related'])
    assert.equal(links[0].status, 'closed')
    assert.equal(links[0].relation, 'relates-to')
    assert.equal(links[0].sourceTopicId, 't-open')
    assert.equal(links.some((l) => l.id === 'd-missing-type'), false)
    assert.equal(links.some((l) => l.id === 'd-blocker'), false)
    assert.equal(links.some((l) => l.id === 'd-parent'), false)
    assert.deepEqual(linkedDecisionsFromDetail(null), [])
  })
})

describe('resume guidance is by name only and honest about desktop resume', () => {
  it('distinguishes the same native chat from a fresh chat and never claims to launch', () => {
    const text = resumeGuidance('domain-alpha')
    assert.match(text, /Resume domain-alpha/)
    assert.match(text, /same native chat/)
    assert.match(text, /fresh chat/)
    assert.match(text, /recover the shared state from the Beads home for domain-alpha/)
    assert.match(text, /does not launch a desktop app or prove that a session is active/)
    assert.doesNotMatch(text, /https?:\/\/|\/|ses_|[0-9a-f]{8,}/)
  })

  it('states duplicate, ambiguous, unknown, archived, unavailable, stale and missing homes truthfully', () => {
    assert.match(resumeGuidance('domain-alpha', 'duplicate'), /Multiple strategy homes/)
    assert.match(resumeGuidance('domain-alpha', 'ambiguous'), /more than one candidate domain label/)
    assert.match(resumeGuidance('domain-alpha', 'unknown'), /has no domain label/)
    assert.match(resumeGuidance('domain-alpha', 'archived'), /is archived/)
    assert.match(resumeGuidance('domain-alpha', 'unavailable'), /deferred or marked unavailable/)
    assert.match(resumeGuidance('domain-alpha', 'stale'), /no recent update/)
    assert.match(resumeGuidance('domain-alpha', 'none'), /No strategy home is configured/)
  })
})

const comment = (text: string, extra: Record<string, unknown> = {}) => ({
  id: 'fx-comment',
  author: 'fixture',
  author_label: 'Fixture participant',
  created_at: FRESH,
  text,
  ...extra,
})

const marker = (name: string, fields: Array<[string, string]>) =>
  [name, ...fields.map(([key, value]) => `${key}: ${value}`)].join('\n')

describe('shared strategy discussion: strict chronological parsing', () => {
  it('parses only exact capture and synthesis markers with repeated evidence and optional fields', () => {
    const comments = [
      comment('Invitation: please join the strategy chat. Not a vote.'),
      comment(
        marker(STRATEGY_CAPTURE_MARKER, [
          ['CAPTURE_KEY', 'cap-alpha'],
          ['ACTOR', 'fixture-alpha'],
          ['MODEL', 'model-fixture-a'],
          ['POSITION', 'agree'],
          ['SUMMARY', 'Alpha agrees with the baseline.'],
          ['EVIDENCE', 'Evidence alpha one.'],
          ['EVIDENCE', 'Evidence alpha two.'],
          ['OPEN_QUESTION', 'When should the freeze start?'],
          ['UNCERTAINTY', 'Timing depends on fixture capacity.'],
          ['FOUNDER_DIRECTION', 'Keep the rollout reversible.'],
        ]),
      ),
      comment(
        marker(STRATEGY_BINDING_MARKER, [
          ['SESSION', 'ses_fixture_binding_token'],
          ['LOCATOR', 'op://fixture/shared/binding'],
        ]),
      ),
      comment(marker('STRATEGY_UNKNOWN_MARKER', [['NOTE', 'unknown marker block']])),
      comment(
        marker(STRATEGY_CAPTURE_MARKER, [
          ['CAPTURE_KEY', 'cap-beta'],
          ['ACTOR', 'fixture-beta'],
          ['MODEL', 'model-fixture-b'],
          ['POSITION', 'amend'],
          ['SUMMARY', 'Beta amends the rollout to stage it.'],
          ['EVIDENCE', 'Evidence beta one.'],
        ]),
      ),
      comment(
        marker(STRATEGY_SYNTHESIS_MARKER, [
          ['SYNTHESIS_KEY', 'syn-1'],
          ['ACTOR', 'fixture-synth'],
          ['MODEL', 'model-fixture-synth'],
          ['THROUGH', '5'],
          ['SUMMARY', 'Synthesis adopts a staged rollout.'],
          ['EVIDENCE', 'Synthesis evidence one.'],
          ['EVIDENCE', 'Synthesis evidence two.'],
          ['OPEN_QUESTION', 'Who owns the checkpoint?'],
        ]),
      ),
      comment(
        marker(STRATEGY_CAPTURE_MARKER, [
          ['CAPTURE_KEY', 'cap-gamma'],
          ['ACTOR', 'fixture-gamma'],
          ['MODEL', 'model-fixture-c'],
          ['POSITION', 'object'],
          ['SUMMARY', 'Gamma objects to the freeze window.'],
        ]),
      ),
      comment('Plain discussion after the synthesis is not a capture.'),
    ]

    const parsed = parseStrategyComments(comments)
    assert.deepEqual(parsed.entries.map((entry) => [entry.kind, entry.commentIndex]), [
      ['capture', 1],
      ['capture', 4],
      ['synthesis', 5],
      ['capture', 6],
    ])
    assert.equal(parsed.captures.length, 3)
    assert.equal(parsed.syntheses.length, 1)
    assert.equal(parsed.ignoredCommentCount, 2)
    assert.equal(parsed.unknownMarkerCount, 2)
    assert.equal(parsed.bindingMarkerCount, 1)
    assert.equal(parsed.malformedCount, 0)

    const alpha = parsed.captures[0]
    assert.equal(alpha.captureKey, 'cap-alpha')
    assert.equal(alpha.actor, 'fixture-alpha')
    assert.equal(alpha.model, 'model-fixture-a')
    assert.equal(alpha.position, 'agree')
    assert.equal(alpha.summary, 'Alpha agrees with the baseline.')
    assert.deepEqual(alpha.evidence, ['Evidence alpha one.', 'Evidence alpha two.'])
    assert.equal(alpha.openQuestion, 'When should the freeze start?')
    assert.equal(alpha.uncertainty, 'Timing depends on fixture capacity.')
    assert.equal(alpha.founderDirection, 'Keep the rollout reversible.')
    assert.equal(alpha.malformed, false)

    const synthesis = parsed.syntheses[0]
    assert.equal(synthesis.synthesisKey, 'syn-1')
    assert.equal(synthesis.through, 5)
    assert.equal(synthesis.summary, 'Synthesis adopts a staged rollout.')
    assert.deepEqual(synthesis.evidence, ['Synthesis evidence one.', 'Synthesis evidence two.'])
    assert.equal(synthesis.openQuestion, 'Who owns the checkpoint?')
    assert.equal(synthesis.malformed, false)
    assert.equal(parsed.captures[1].position, 'amend')
    assert.equal(parsed.captures[2].position, 'object')
    assert.equal(parsed.bindingMarkerCount, 1)
  })

  it('treats invitations and marker-like prose as plain comments, never votes', () => {
    const comments = [
      comment('STRATEGY_CAPTURE is mentioned here but this is not an exact marker comment.'),
      comment(`Invitation:\n${STRATEGY_CAPTURE_MARKER}\nPOSITION: agree`),
      comment('   \n  STRATEGY_SYNTHESIS extra\nTHROUGH: 0'),
      comment(''),
    ]
    const parsed = parseStrategyComments(comments)
    assert.deepEqual(parsed.entries, [])
    assert.equal(parsed.captures.length, 0)
    assert.equal(parsed.syntheses.length, 0)
    assert.equal(parsed.ignoredCommentCount, 3)
    assert.equal(parsed.unknownMarkerCount, 0)
    const discussion = buildStrategyDiscussion({
      topicId: 'fx-topic',
      comments,
      labels: [STRATEGY_TOPIC_LABEL, 'domain-alpha'],
    })
    assert.equal(discussion.noSynthesisYet, true)
    assert.equal(discussion.noCapturesYet, true)
    assert.equal(discussion.hasData, false)
    assert.equal(discussion.latestSynthesis, null)
    assert.equal(discussion.latestCoverage, null)
    assert.deepEqual(discussion.positionCounts, { agree: 0, amend: 0, object: 0, uncertain: 0, unknown: 0 })
  })

  it('computes coverage, incremental captures, dissent, and aggregated questions/evidence', () => {
    const comments = [
      comment(marker(STRATEGY_CAPTURE_MARKER, [
        ['CAPTURE_KEY', 'cap-0'],
        ['ACTOR', 'fixture-alpha'],
        ['MODEL', 'model-a'],
        ['POSITION', 'agree'],
        ['SUMMARY', 'Alpha agrees.'],
        ['EVIDENCE', 'Shared evidence.'],
        ['OPEN_QUESTION', 'Shared question?'],
      ])),
      comment(marker(STRATEGY_SYNTHESIS_MARKER, [
        ['SYNTHESIS_KEY', 'syn-1'],
        ['ACTOR', 'fixture-synth'],
        ['MODEL', 'model-synth'],
        ['THROUGH', '1'],
        ['SUMMARY', 'First synthesis.'],
        ['EVIDENCE', 'Shared evidence.'],
      ])),
      comment(marker(STRATEGY_CAPTURE_MARKER, [
        ['CAPTURE_KEY', 'cap-2'],
        ['ACTOR', 'fixture-beta'],
        ['MODEL', 'model-b'],
        ['POSITION', 'object'],
        ['SUMMARY', 'Beta objects.'],
        ['EVIDENCE', 'Beta evidence.'],
        ['OPEN_QUESTION', 'Shared question?'],
      ])),
      comment(marker(STRATEGY_SYNTHESIS_MARKER, [
        ['SYNTHESIS_KEY', 'syn-2'],
        ['ACTOR', 'fixture-synth'],
        ['MODEL', 'model-synth'],
        ['THROUGH', '3'],
        ['SUMMARY', 'Second synthesis.'],
        ['EVIDENCE', 'Second synthesis evidence.'],
        ['OPEN_QUESTION', 'Who owns the checkpoint?'],
      ])),
      comment(marker(STRATEGY_CAPTURE_MARKER, [
        ['CAPTURE_KEY', 'cap-4'],
        ['ACTOR', 'fixture-gamma'],
        ['MODEL', 'model-c'],
        ['POSITION', 'amend'],
        ['SUMMARY', 'Gamma amends.'],
      ])),
      comment(marker(STRATEGY_CAPTURE_MARKER, [
        ['CAPTURE_KEY', 'cap-5'],
        ['ACTOR', 'fixture-founder'],
        ['MODEL', 'model-lead'],
        ['POSITION', 'uncertain'],
        ['SUMMARY', 'Founder is uncertain.'],
        ['EVIDENCE', 'Beta evidence.'],
      ])),
    ]
    const parsed = parseStrategyComments(comments)
    const discussion = buildStrategyDiscussion({
      topicId: 'fx-topic',
      comments,
      labels: [STRATEGY_TOPIC_LABEL, 'domain-alpha'],
    })
    assert.equal(discussion.syntheses.length, 2)
    assert.equal(discussion.latestSynthesis?.synthesisKey, 'syn-2')
    assert.deepEqual(discussion.earlierSyntheses.map((entry) => entry.synthesisKey), ['syn-1'])
    assert.equal(discussion.latestCoverage?.status, 'ok')
    assert.equal(discussion.latestCoverage?.through, 3)
    assert.equal(discussion.latestCoverage?.note, 'Covers comments through #3')
    assert.equal(discussion.latestCoverage?.warning, '')
    assert.deepEqual(discussion.coveredCaptureIndices, [0, 2])
    assert.deepEqual(discussion.incrementalCaptures.map((capture) => capture.captureKey), ['cap-4', 'cap-5'])
    assert.deepEqual(discussion.dissentCaptures.map((capture) => capture.captureKey), ['cap-2', 'cap-4', 'cap-5'])
    assert.deepEqual(discussion.positionCounts, { agree: 1, amend: 1, object: 1, uncertain: 1, unknown: 0 })
    assert.deepEqual(discussion.openQuestions.map((item) => item.text), ['Shared question?', 'Who owns the checkpoint?'])
    assert.deepEqual(discussion.openQuestions.map((item) => [item.sourceKind, item.commentIndex, item.actor]), [
      ['capture', 0, 'fixture-alpha'],
      ['synthesis', 3, 'fixture-synth'],
    ])
    assert.deepEqual(discussion.evidence.map((item) => item.text), [
      'Shared evidence.',
      'Beta evidence.',
      'Second synthesis evidence.',
    ])
    assert.equal(discussion.noSynthesisYet, false)
    assert.equal(discussion.noCapturesYet, false)
    assert.equal(discussion.hasData, true)
    assert.equal(capturePositionLabel('agree'), 'Agree')
    assert.equal(capturePositionLabel('unknown'), 'Unknown')
    assert.equal(parsed.malformedCount, 0)
  })

  it('reports missing, malformed, non-positive and out-of-range coverage truthfully', () => {
    const malformedCapture = parseStrategyComments([
      comment(marker(STRATEGY_CAPTURE_MARKER, [
        ['CAPTURE_KEY', 'cap-bad'],
        ['SUMMARY', 'Missing model, position and actor.'],
      ])),
    ]).captures[0]
    assert.equal(malformedCapture.malformed, true)
    assert.equal(malformedCapture.position, 'unknown')
    assert.deepEqual(malformedCapture.missingFields, ['ACTOR', 'MODEL', 'POSITION'])
    assert.equal(capturePositionLabel(malformedCapture.position), 'Unknown')

    const capture = parseStrategyComments([
      comment(marker(STRATEGY_CAPTURE_MARKER, [
        ['CAPTURE_KEY', 'cap-1'],
        ['ACTOR', 'fixture-alpha'],
        ['MODEL', 'model-a'],
        ['POSITION', 'agree'],
        ['SUMMARY', 'Alpha agrees.'],
      ])),
    ]).captures[0]

    const synthesisAt = (index: number, fields: Array<[string, string]>) => {
      const comments = Array.from({ length: index }, () => comment('plain'))
      comments.push(comment(marker(STRATEGY_SYNTHESIS_MARKER, fields)))
      return parseStrategyComments(comments).syntheses[0]
    }

    const missing = synthesisAt(2, [
      ['SYNTHESIS_KEY', 'syn-missing'],
      ['ACTOR', 'fixture-synth'],
      ['MODEL', 'model-synth'],
      ['SUMMARY', 'No THROUGH field.'],
    ])
    const missingCoverage = synthesisCoverage(missing, [capture])
    assert.equal(missing.malformed, true)
    assert.equal(missing.through, null)
    assert.equal(missingCoverage.status, 'missing')
    assert.deepEqual(missingCoverage.coveredCaptureIndices, [])
    assert.deepEqual(missingCoverage.uncoveredCaptureIndices, [0])
    assert.match(missingCoverage.warning, /THROUGH is missing or malformed/)

    const malformed = synthesisAt(2, [
      ['SYNTHESIS_KEY', 'syn-bad'],
      ['ACTOR', 'fixture-synth'],
      ['MODEL', 'model-synth'],
      ['THROUGH', 'not-a-number'],
      ['SUMMARY', 'Bad THROUGH.'],
    ])
    assert.equal(malformed.through, null)
    assert.equal(malformed.malformed, true)
    assert.equal(synthesisCoverage(malformed, [capture]).status, 'malformed')

    const nonPositive = synthesisAt(2, [
      ['SYNTHESIS_KEY', 'syn-zero'],
      ['ACTOR', 'fixture-synth'],
      ['MODEL', 'model-synth'],
      ['THROUGH', '0'],
      ['SUMMARY', 'Zero coverage.'],
    ])
    assert.equal(nonPositive.through, 0)
    const zeroCoverage = synthesisCoverage(nonPositive, [capture])
    assert.equal(zeroCoverage.status, 'non-positive')
    assert.deepEqual(zeroCoverage.coveredCaptureIndices, [])
    assert.match(zeroCoverage.warning, /covers no prior comments/)

    const outOfRange = synthesisAt(1, [
      ['SYNTHESIS_KEY', 'syn-oob'],
      ['ACTOR', 'fixture-synth'],
      ['MODEL', 'model-synth'],
      ['THROUGH', '99'],
      ['SUMMARY', 'Too far.'],
    ])
    const oobCoverage = synthesisCoverage(outOfRange, [capture])
    assert.equal(oobCoverage.status, 'out-of-range')
    assert.deepEqual(oobCoverage.coveredCaptureIndices, [])
    assert.deepEqual(oobCoverage.uncoveredCaptureIndices, [0])
    assert.match(oobCoverage.warning, /exceeds the 1 prior comments/)

    const discussion = buildStrategyDiscussion({
      topicId: 'fx-topic',
      comments: [
        comment(marker(STRATEGY_CAPTURE_MARKER, [
          ['CAPTURE_KEY', 'cap-1'],
          ['ACTOR', 'fixture-alpha'],
          ['MODEL', 'model-a'],
          ['POSITION', 'agree'],
          ['SUMMARY', 'Alpha agrees.'],
        ])),
        comment(marker(STRATEGY_SYNTHESIS_MARKER, [
          ['SYNTHESIS_KEY', 'syn-oob'],
          ['ACTOR', 'fixture-synth'],
          ['MODEL', 'model-synth'],
          ['THROUGH', '99'],
          ['SUMMARY', 'Too far.'],
        ])),
      ],
      labels: [STRATEGY_TOPIC_LABEL, 'domain-alpha'],
    })
    assert.equal(discussion.latestCoverage?.status, 'out-of-range')
    assert.equal(discussion.incrementalCaptures.length, 1)
    assert.equal(discussion.malformedCount, 0)
  })
})

describe('shared strategy discussion: redaction and record detection', () => {
  it('never exposes binding blocks, locators, session ids or credentials in display text', () => {
    const binding = marker(STRATEGY_BINDING_MARKER, [
      ['SESSION', 'ses_fixture_binding_token'],
      ['LOCATOR', 'op://fixture/shared/binding'],
    ])
    assert.equal(sanitizeStrategyCommentText(binding), 'Strategy binding details are not displayed.')
    assert.equal(
      sanitizeStrategyCommentText(marker(STRATEGY_CAPTURE_MARKER, [['SUMMARY', 'fixture summary']])),
      'Structured strategy comment — parsed in the shared discussion.',
    )
    assert.equal(
      sanitizeStrategyCommentText(marker(STRATEGY_SYNTHESIS_MARKER, [['SUMMARY', 'fixture summary']])),
      'Structured strategy comment — parsed in the shared discussion.',
    )
    assert.equal(
      sanitizeStrategyCommentText(marker('STRATEGY_UNKNOWN', [['NOTE', 'fixture']])),
      'Unrecognized strategy metadata omitted.',
    )
    const plain = [
      'token=fixture-secret-value',
      'Authorization: Bearer fixture-bearer-value',
      'locator op://fixture/shared/binding',
      'path /var/fixture/secret/file',
      'session ses_fixture_session_token',
      `inline ${STRATEGY_BINDING_MARKER} mention`,
    ].join(' ')
    const sanitized = sanitizeStrategyCommentText(plain)
    for (const forbidden of [
      'fixture-secret-value',
      'fixture-bearer-value',
      'op://',
      '/var/fixture',
      'ses_fixture_session_token',
      STRATEGY_BINDING_MARKER,
    ]) {
      assert.equal(sanitized.includes(forbidden), false, `sanitized text must not include ${forbidden}`)
    }
    assert.match(sanitized, /\[redacted\]/)
    assert.match(sanitized, /\[redacted-session\]/)
    assert.match(sanitized, /\[redacted-locator\]/)

    const parsed = parseStrategyComments([
      comment(binding),
      comment(marker(STRATEGY_CAPTURE_MARKER, [
        ['CAPTURE_KEY', 'cap-secret'],
        ['ACTOR', 'fixture-alpha'],
        ['MODEL', 'model-a'],
        ['POSITION', 'agree'],
        ['SUMMARY', 'Uses session ses_fixture_summary_token.'],
        ['UNCERTAINTY', 'Locator op://fixture/secret/locator and token=fixture-field-secret.'],
      ])),
    ])
    const capture = parsed.captures[0]
    assert.equal(parsed.bindingMarkerCount, 1)
    assert.equal(parsed.unknownMarkerCount, 1)
    assert.equal(parsed.entries.length, 1)
    assert.equal(capture.summary.includes('ses_fixture_summary_token'), false)
    assert.equal(capture.uncertainty.includes('op://'), false)
    assert.equal(capture.uncertainty.includes('fixture-field-secret'), false)
    assert.match(capture.summary, /\[redacted-session\]/)
    assert.equal(redactSensitiveText('op://fixture/secret').includes('op://'), false)
  })

  it('detects strategy records and exact marker comments without treating plain comments as markers', () => {
    assert.equal(isStrategyMarkerComment(marker(STRATEGY_CAPTURE_MARKER, [])), true)
    assert.equal(isStrategyMarkerComment(`\n  ${STRATEGY_SYNTHESIS_MARKER}\nTHROUGH: 0`), true)
    assert.equal(isStrategyMarkerComment(`Invitation:\n${STRATEGY_CAPTURE_MARKER}`), false)
    assert.equal(isStrategyMarkerComment('Plain comment mentioning STRATEGY_CAPTURE'), false)

    assert.equal(isStrategyRecord([STRATEGY_HOME_LABEL], []), true)
    assert.equal(isStrategyRecord([STRATEGY_TOPIC_LABEL], []), true)
    assert.equal(isStrategyRecord([], [comment(marker(STRATEGY_CAPTURE_MARKER, []))]), true)
    assert.equal(isStrategyRecord(['decision'], [comment('plain comment')]), false)

    assert.equal(isStrategyDiscussionRecord([STRATEGY_TOPIC_LABEL], []), true)
    assert.equal(isStrategyDiscussionRecord([], [comment(marker(STRATEGY_SYNTHESIS_MARKER, []))]), true)
    assert.equal(isStrategyDiscussionRecord([STRATEGY_HOME_LABEL], [comment('plain')]), false)
    assert.equal(isStrategyDiscussionRecord([], [comment(bindingMarker())]), false)
  })
})

function bindingMarker() {
  return marker(STRATEGY_BINDING_MARKER, [['LOCATOR', 'op://fixture/shared/binding']])
}

describe('shared strategy discussion: participating homes and shared discovery', () => {
  const board = buildStrategyBoard(
    {
      strategy: [
        issue('fx-home-alpha', 'Strategy home — domain alpha', [STRATEGY_HOME_LABEL, 'domain-alpha'], { status: 'closed' }),
        issue('fx-home-beta', 'Strategy home — domain beta', [STRATEGY_HOME_LABEL, 'domain-beta'], { status: 'closed' }),
        issue('fx-home-gamma', 'Strategy home — domain gamma', [STRATEGY_HOME_LABEL, 'domain-gamma'], { status: 'closed' }),
        issue('fx-topic-shared', 'Shared topic', [STRATEGY_TOPIC_LABEL, 'domain-alpha']),
      ],
    },
    NOW,
  )

  it('discovers every linked home once and ignores decisions or blocking links', () => {
    const detail: DetailResponse = {
      issue: { id: 'fx-topic-shared', labels: [STRATEGY_TOPIC_LABEL, 'domain-alpha'] },
      comments: [],
      blocks: [
        { id: 'fx-home-alpha', title: 'Strategy home — domain alpha', status: 'closed', dependency_type: 'relates-to' },
        { id: 'fx-home-beta', title: 'Strategy home — domain beta', status: 'closed', dependency_type: 'related' },
        { id: 'fx-decision-one', title: 'Decision one', status: 'open', dependency_type: 'related' },
        { id: 'fx-blocker', title: 'Blocker', status: 'open', dependency_type: 'blocks' },
      ],
      blocked_by: [
        { id: 'fx-home-gamma', title: 'Strategy home — domain gamma', status: 'closed', dependency_type: 'relates_to' },
        { id: 'fx-home-alpha', title: 'Duplicate alpha link', status: 'closed', dependency_type: 'relates-to' },
      ],
    }
    const homes = participatingHomesFromDetail(detail, 'fx-topic-shared', board)
    assert.deepEqual(homes.map((home) => [home.id, home.name, home.domain, home.status, home.matched]), [
      ['fx-home-alpha', 'domain-alpha', 'domain-alpha', 'closed', true],
      ['fx-home-beta', 'domain-beta', 'domain-beta', 'closed', true],
      ['fx-home-gamma', 'domain-gamma', 'domain-gamma', 'closed', true],
    ])
    assert.equal(homes.some((home) => home.id === 'fx-decision-one'), false)
    assert.equal(homes.some((home) => home.id === 'fx-blocker'), false)
    assert.deepEqual(participatingHomesFromDetail(detail, 'fx-topic-shared', null), [])
    assert.deepEqual(participatingHomesFromDetail({ issue: {}, comments: [], blocks: [], blocked_by: [] }, 'fx-topic-shared', board), [])
  })

  it('builds shared and legacy views truthfully, including unlinked and domain-less topics', () => {
    const sharedDetail: DetailResponse = {
      issue: { id: 'fx-topic-shared', labels: [STRATEGY_TOPIC_LABEL, 'domain-alpha'] },
      comments: [comment(marker(STRATEGY_CAPTURE_MARKER, [
        ['CAPTURE_KEY', 'cap-1'],
        ['ACTOR', 'fixture-alpha'],
        ['MODEL', 'model-a'],
        ['POSITION', 'agree'],
        ['SUMMARY', 'Alpha agrees.'],
      ]))],
      blocks: [
        { id: 'fx-home-alpha', title: 'Strategy home — domain alpha', status: 'closed', dependency_type: 'relates-to' },
        { id: 'fx-home-beta', title: 'Strategy home — domain beta', status: 'closed', dependency_type: 'related' },
        { id: 'fx-home-gamma', title: 'Strategy home — domain gamma', status: 'closed', dependency_type: 'relates-to' },
      ],
      blocked_by: [],
    }
    const shared = buildStrategyDiscussion({
      topicId: 'fx-topic-shared',
      detail: sharedDetail,
      labels: [STRATEGY_TOPIC_LABEL, 'domain-alpha'],
      board,
    })
    assert.equal(shared.isShared, true)
    assert.deepEqual(shared.participatingHomes.map((home) => home.name), ['domain-alpha', 'domain-beta', 'domain-gamma'])
    assert.deepEqual(shared.resumeDomains, ['domain-alpha', 'domain-beta', 'domain-gamma'])
    assert.equal(shared.noSynthesisYet, true)
    assert.equal(shared.noCapturesYet, false)

    const singleDetail: DetailResponse = {
      issue: { id: 'fx-topic-legacy', labels: [STRATEGY_TOPIC_LABEL, 'domain-beta'] },
      comments: [],
      blocks: [{ id: 'fx-home-beta', title: 'Strategy home — domain beta', status: 'closed', dependency_type: 'related' }],
      blocked_by: [],
    }
    const single = buildStrategyDiscussion({
      topicId: 'fx-topic-legacy',
      detail: singleDetail,
      labels: [STRATEGY_TOPIC_LABEL, 'domain-beta'],
      board,
    })
    assert.equal(single.isShared, false)
    assert.deepEqual(single.participatingHomes.map((home) => home.name), ['domain-beta'])
    assert.deepEqual(single.resumeDomains, ['domain-beta'])
    assert.equal(single.noSynthesisYet, true)
    assert.equal(single.noCapturesYet, true)

    const unlinked = buildStrategyDiscussion({
      topicId: 'fx-topic-unlinked',
      detail: { issue: {}, comments: [], blocks: [], blocked_by: [] },
      labels: [STRATEGY_TOPIC_LABEL, 'domain-gamma'],
      board,
    })
    assert.equal(unlinked.isShared, false)
    assert.deepEqual(unlinked.participatingHomes, [])
    assert.deepEqual(unlinked.resumeDomains, ['domain-gamma'])

    const domainless = buildStrategyDiscussion({
      topicId: 'fx-topic-domainless',
      detail: { issue: {}, comments: [], blocks: [], blocked_by: [] },
      labels: [STRATEGY_TOPIC_LABEL],
      board,
    })
    assert.deepEqual(domainless.participatingHomes, [])
    assert.deepEqual(domainless.resumeDomains, [])
  })
})
describe('shared strategy discussion: review boundary hardening', () => {
  it('redacts quoted JSON and unquoted sensitive keys while keeping safe text', () => {
    const json = redactSensitiveText(
      '{"session_id":"fixture-json-session","root_ref":"fixture-root-ref","binding":"op://fixture/shared/binding","safe":"fixture-safe-value"}',
    )
    assert.equal(json.includes('fixture-json-session'), false)
    assert.equal(json.includes('fixture-root-ref'), false)
    assert.equal(json.includes('op://'), false)
    assert.match(json, /fixture-safe-value/)
    assert.match(json, /\[redacted\]/)

    const single = redactSensitiveText("'session_id': 'fixture-single-session', token: 'fixture-single-token'")
    assert.equal(single.includes('fixture-single-session'), false)
    assert.equal(single.includes('fixture-single-token'), false)
    assert.match(single, /\[redacted\]/)

    const nested = redactSensitiveText('{"nested":{"locator":"op://fixture/nested","ref":"fixture-ref-value"},"ok":true}')
    assert.equal(nested.includes('op://'), false)
    assert.equal(nested.includes('fixture-ref-value'), false)
    assert.match(nested, /"ok":true/)

    const title = sanitizeStrategyCommentText('Title {"session_id":"fixture-title-session"} token=fixture-title-token')
    assert.equal(title.includes('fixture-title-session'), false)
    assert.equal(title.includes('fixture-title-token'), false)
    assert.match(title, /[redacted]/)
  })

  it('redacts sensitive metadata keys and nested objects directly', () => {
    for (const key of [
      'session_id',
      'binding',
      'locator',
      'token',
      'secret',
      'ref',
      'root_ref',
      'owner_session',
      'authorization',
      'api_key',
      'clientSecret',
      'credentials',
      'nested_token',
    ]) {
      assert.equal(isSensitiveMetadataKey(key), true, `${key} should be sensitive`)
    }
    for (const key of ['repo', 'note', 'title', 'domain']) {
      assert.equal(isSensitiveMetadataKey(key), false, `${key} should be safe`)
    }
    assert.equal(sanitizeStrategyMetadataValue('session_id', 'fixture-direct-session'), '[redacted]')
    assert.equal(sanitizeStrategyMetadataValue('root_ref', { ref: 'fixture-direct-ref' }), '[redacted]')
    const nested = sanitizeStrategyMetadataValue('details', {
      session_id: 'fixture-nested-session',
      binding: 'op://fixture/shared/binding',
      nested: { token: 'fixture-nested-token', root_ref: 'fixture-nested-root' },
      safe: 'fixture-safe-value',
    })
    for (const forbidden of [
      'fixture-nested-session',
      'op://',
      'fixture-nested-token',
      'fixture-nested-root',
    ]) {
      assert.equal(nested.includes(forbidden), false, `metadata must not include ${forbidden}`)
    }
    assert.match(nested, /fixture-safe-value/)
    assert.match(nested, /\[redacted\]/)
    const note = sanitizeStrategyMetadataValue(
      'note',
      '{"session_id":"fixture-note-session"} token=fixture-note-token',
    )
    assert.equal(note.includes('fixture-note-session'), false)
    assert.equal(note.includes('fixture-note-token'), false)
  })

  it('never treats a strategy home as a discussion topic even when it carries capture markers', () => {
    const capture = comment(marker(STRATEGY_CAPTURE_MARKER, [['CAPTURE_KEY', 'cap-home']]))
    assert.equal(isStrategyDiscussionRecord([STRATEGY_HOME_LABEL], [capture]), false)
    assert.equal(isStrategyDiscussionRecord([STRATEGY_HOME_LABEL, STRATEGY_TOPIC_LABEL], [capture]), true)
    assert.equal(isStrategyRecord([STRATEGY_HOME_LABEL], [capture]), true)
  })

  it('formats 1-based human revision labels from zero-based comment indexes', () => {
    assert.equal(formatStrategyRevision(0), '#1')
    assert.equal(formatStrategyRevision(1), '#2')
    assert.equal(formatStrategyRevision(5), '#6')
    assert.equal(formatStrategyRevision(6), '#7')
  })

  it('excludes a topic’s own strategy-home link from decision chips', () => {
    const board = buildStrategyBoard(
      {
        strategy: [
          issue('fx-home-alpha', 'Strategy home — domain alpha', [STRATEGY_HOME_LABEL, 'domain-alpha'], {
            status: 'closed',
          }),
          issue('fx-home-beta', 'Strategy home — domain beta', [STRATEGY_HOME_LABEL, 'domain-beta'], {
            status: 'closed',
          }),
        ],
      },
      NOW,
    )
    const detail: DetailResponse = {
      issue: { id: 'fx-topic-shared', labels: [STRATEGY_TOPIC_LABEL, 'domain-alpha'] },
      comments: [],
      blocked_by: [],
      blocks: [
        {
          id: 'fx-home-alpha',
          title: 'Strategy home — domain alpha',
          status: 'closed',
          dependency_type: 'relates-to',
        },
        {
          id: 'fx-home-beta',
          title: 'Strategy home — domain beta',
          status: 'closed',
          dependency_type: 'related',
        },
        { id: 'fx-decision-one', title: 'Decision one', status: 'open', dependency_type: 'related' },
      ],
    }
    assert.deepEqual(decisionLinksForTopic(detail, 'fx-topic-shared', board).map((link) => link.id), [
      'fx-decision-one',
    ])
    const noBoard = decisionLinksForTopic(detail, 'fx-topic-shared', null).map((link) => link.id)
    assert.equal(noBoard.includes('fx-home-alpha'), true)
    assert.equal(noBoard.includes('fx-decision-one'), true)
  })
})

describe('strategy read-only boundaries in issue detail model', () => {
  it('treats related links as non-blocking and keeps missing dependency types blocking', () => {
    assert.equal(isBlockingDependency({ id: 'a', title: 'A', dependency_type: 'relates-to' }), false)
    assert.equal(isBlockingDependency({ id: 'a', title: 'A', dependency_type: 'relates_to' }), false)
    assert.equal(isBlockingDependency({ id: 'a', title: 'A', dependency_type: 'related' }), false)
    assert.equal(isBlockingDependency({ id: 'a', title: 'A', dependency_type: 'related-to' }), false)
    assert.equal(isBlockingDependency({ id: 'a', title: 'A', dependency_type: 'relates' }), false)
    assert.equal(isBlockingDependency({ id: 'a', title: 'A', dependency_type: 'blocks' }), true)
    assert.equal(isBlockingDependency({ id: 'a', title: 'A', status: 'open' }), true)
  })

  it('does not feed related links into the dominant signal or continuation draft', () => {
    const detail: DetailResponse = {
      issue: {
        id: 'fx-topic-shared',
        title: 'Shared topic',
        status: 'open',
        labels: [STRATEGY_TOPIC_LABEL, 'domain-alpha'],
      },
      comments: [],
      peer_reviews: [],
      blocked_by: [
        {
          id: 'fx-related-open',
          title: 'Related open decision',
          status: 'open',
          dependency_type: 'relates-to',
        },
        {
          id: 'fx-related-underscore',
          title: 'Related underscore',
          status: 'open',
          dependency_type: 'relates_to',
        },
      ],
      blocks: [
        { id: 'fx-related-block', title: 'Related block', status: 'open', dependency_type: 'related' },
      ],
    }
    assert.equal(resolveDominantSignal(detail), null)
    for (const mode of ['continue', 'unblock', 'verify', 'handoff'] as const) {
      const draft = buildContinuationDraft(detail, mode)
      assert.equal(draft.includes('fx-related-open'), false)
      assert.equal(draft.includes('fx-related-underscore'), false)
      assert.equal(draft.includes('fx-related-block'), false)
      assert.equal(draft.includes('## Open blockers'), false)
    }

    const blocking: DetailResponse = {
      ...detail,
      blocked_by: [
        { id: 'fx-blocker-open', title: 'Real blocker', status: 'open', dependency_type: 'blocks' },
        ...(detail.blocked_by || []),
      ],
    }
    const signal = resolveDominantSignal(blocking)
    assert.equal(signal?.badge, 'Blocked by 1 dep')
    assert.match(signal?.headline || '', /fx-blocker-open/)
    const draft = buildContinuationDraft(blocking, 'unblock')
    assert.match(draft, /fx-blocker-open/)
    assert.equal(draft.includes('fx-related-open'), false)
  })

  it('skips sensitive metadata keys and redacts evidence text before extracting links', () => {
    const detail: DetailResponse = {
      issue: {
        id: 'fx-topic-shared',
        labels: [STRATEGY_TOPIC_LABEL, 'domain-alpha'],
        description: 'Visible https://example.com/visible-pr/1 and {"session_id":"fixture-session-id"}',
        metadata: {
          binding: 'https://example.com/binding-leak',
          locator: 'https://example.com/locator-leak',
          root_ref: 'https://example.com/root-ref-leak',
          token: 'https://example.com/token-leak',
          note: 'https://example.com/note-safe',
        },
      },
      comments: [],
      peer_reviews: [],
      blocked_by: [],
      blocks: [],
    }
    const urls = extractEvidenceLinks(detail).map((link) => link.url)
    assert.equal(urls.some((u) => u === 'https://example.com/visible-pr/1'), true)
    assert.equal(urls.some((u) => u === 'https://example.com/note-safe'), true)
    for (const forbidden of [
      'https://example.com/binding-leak',
      'https://example.com/locator-leak',
      'https://example.com/root-ref-leak',
      'https://example.com/token-leak',
    ]) {
      assert.equal(urls.some((u) => u === forbidden), false, `evidence must not include ${forbidden}`)
    }
  })
})