import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import type { DetailResponse } from '../src/types.ts'
import {
  STRATEGY_ARCHIVED_LABEL,
  STRATEGY_HOME_LABEL,
  STRATEGY_OPTED_OUT_LABEL,
  STRATEGY_STALE_DAYS,
  STRATEGY_TOPIC_LABEL,
  STRATEGY_UNAVAILABLE_LABEL,
  STRATEGY_UNBOUND_LABEL,
  buildStrategyBoard,
  buildStrategyHomes,
  buildStrategyTopics,
  collectStrategyRecords,
  homeStateLabel,
  linkedDecisionsFromDetail,
  resumeGuidance,
  topicStateLabel,
} from '../src/components/issues/strategyHomesModel.ts'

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
