import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  STRATEGY_AUTHORITY_PHRASE,
  STRATEGY_RESEARCH_AUTHORIZES_NOTHING,
  STRATEGY_RESEARCH_NOT_ADR,
  normalizeStrategyIndex,
  parseStrategyEntryFocus,
  safeStrategyBeadReference,
  safeStrategyHttpUrl,
  strategyDecisionDestinationHref,
  strategyLinkedBeadState,
  strategyOverviewDestinationHref,
  strategyResearchDestinationHref,
  strategyTopicDestinationHref,
} from '../src/components/strategy/strategyIndexModel.ts'
import type { StrategyIndexResponse } from '../src/types.ts'
import { loadTsx } from './helpers/loadTsx.ts'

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

function sampleResponse(): StrategyIndexResponse {
  return {
    available: true,
    observed_at: AT,
    warnings: ['XD-009: malformed row'],
    entries: [
      {
        id: 'XD-101',
        anchor: 'xd-101',
        title: 'Decision — synthetic alpha rollout',
        status: 'accepted',
        source: {
          label: 'Synthetic decision record',
          href: 'https://example.com/decisions/XD-101',
          version: 'v2',
          reference: 'fixture-ref-101',
        },
        what_it_decides: 'Accept the synthetic alpha rollout with a rollback test.',
        evidence: ['Alpha evidence one', 'Alpha evidence two'],
        unknowns: ['Cost range unverified'],
        status_change_rule: 'Revisit when evidence changes.',
        reference_bead: 'fx-rec-101',
        domains: [
          { domain: 'domain-alpha', disposition: 'adopted', pinned_evidence: 'Alpha evidence one', owner: 'owner-alpha', owner_reference: 'fixture-ref-alpha', smallest_independent_test: 'rollback test' },
          { domain: 'domain-beta', disposition: 'adapted', pinned_evidence: 'Beta evidence', owner_reference: 'fixture-ref-beta', smallest_independent_test: 'beta smoke test' },
          { domain: 'domain-gamma', disposition: 'rejected', pinned_evidence: 'Gamma evidence', owner_reference: 'fixture-ref-gamma', smallest_independent_test: 'gamma test' },
          { domain: 'domain-delta', disposition: 'not applicable', pinned_evidence: '', owner_reference: '', smallest_independent_test: '' },
          { domain: 'domain-epsilon', disposition: 'unknown', pinned_evidence: '', owner_reference: 'fixture-ref-epsilon', smallest_independent_test: 'unknown test' },
        ],
      },
      {
        id: 'XD-103',
        anchor: 'xd-103',
        title: 'Decision — superseded synthetic gamma record',
        status: 'superseded',
        source: { label: 'Archived record', href: null, version: 'v1', reference: 'archive/XD-103.md' },
        what_it_decides: 'Old synthetic gamma decision.',
        evidence: ['Gamma historical evidence'],
        unknowns: [],
        status_change_rule: 'Superseded by XD-101.',
        reference_bead: null,
        domains: [{ domain: 'domain-gamma', disposition: 'rejected', pinned_evidence: 'Gamma historical evidence', owner_reference: 'fixture-ref-gamma-old', smallest_independent_test: 'gamma old test' }],
      },
      {
        id: 'XD-102',
        anchor: 'xd-102',
        title: 'Proposal — synthetic beta budget',
        status: 'proposal',
        source: { label: 'Synthetic proposal record', href: 'https://example.com/decisions/XD-102', version: 'v1', reference: 'fixture-ref-102' },
        what_it_proposes: 'Propose the synthetic beta budget line.',
        evidence: ['Beta shared evidence'],
        unknowns: ['Budget line ownership unresolved', 'Timeline unknown'],
        status_change_rule: 'Moves to a decision only after review.',
        reference_bead: 'fx-rec-102',
        domains: [
          { domain: 'domain-beta', disposition: 'not applicable', pinned_evidence: '', owner_reference: '', smallest_independent_test: '' },
          { domain: 'domain-alpha', disposition: 'adapted', pinned_evidence: 'Alpha proposal evidence', owner_reference: 'fixture-ref-alpha-proposal', smallest_independent_test: 'proposal alpha test' },
        ],
      },
      {
        id: 'XD-104',
        anchor: 'xd-104',
        title: 'Entry with unrecognized status',
        status: 'deferred',
        source: { label: 'Unrecognized record', href: 'javascript:alert(1)', version: '', reference: '' },
        what_it_decides: 'Never treated as accepted or proposal.',
        evidence: [],
        unknowns: [],
        status_change_rule: '',
        domains: [],
      },
      {
        title: 'Partial record without id',
        status: 'accepted',
        source: { label: 'Relative record', href: 'docs/relative.md', version: 'v1', reference: 'docs/relative.md' },
        what_it_decides: 'Kept as recorded.',
        evidence: [],
        unknowns: [],
        status_change_rule: '',
        domains: [],
      },
      'Unstructured partial entry',
    ],
  }
}

describe('Strategy decisions/research index model', () => {
  it('separates accepted, superseded, proposal and unknown statuses without guessing', () => {
    const view = normalizeStrategyIndex(sampleResponse())
    assert.equal(view.available, true)
    assert.equal(view.observedAt, AT)
    assert.deepEqual(
      view.decisions.map((entry) => [entry.id, entry.status]),
      [
        ['XD-101', 'accepted'],
        ['XD-103', 'superseded'],
        ['', 'accepted'],
      ],
    )
    assert.deepEqual(view.research.map((entry) => entry.id), ['XD-102'])
    assert.deepEqual(view.unknownStatus.map((entry) => entry.id), ['XD-104', ''])
    assert.equal(view.malformedCount, 2)
    assert.equal(view.missingDomainsCount, 3)
    assert.deepEqual(view.warnings, ['XD-009: malformed row'])
  })

  it('normalizes all five dispositions and preserves unknowns', () => {
    const view = normalizeStrategyIndex(sampleResponse())
    const accepted = view.decisions[0]
    assert.deepEqual(
      accepted.domains.map((row) => row.disposition),
      ['adopted', 'adapted', 'rejected', 'not applicable', 'unknown'],
    )
    assert.equal(accepted.domains[0].ownerReference, 'fixture-ref-alpha')
    assert.deepEqual(accepted.unknowns, ['Cost range unverified'])
    const research = view.research[0]
    assert.deepEqual(research.unknowns, ['Budget line ownership unresolved', 'Timeline unknown'])
  })

  it('keeps only http(s) source links and leaves relative references as plain text', () => {
    const view = normalizeStrategyIndex(sampleResponse())
    const accepted = view.decisions[0]
    assert.equal(accepted.source.href, 'https://example.com/decisions/XD-101')
    assert.equal(accepted.source.version, 'v2')
    assert.equal(accepted.source.reference, 'fixture-ref-101')
    const superseded = view.decisions[1]
    assert.equal(superseded.source.href, null)
    assert.equal(superseded.source.reference, 'archive/XD-103.md')
    const unknown = view.unknownStatus[0]
    assert.equal(unknown.source.href, null)
    assert.equal(unknown.source.reference, '')
    const partial = view.decisions[2]
    assert.equal(partial.source.href, null)
    assert.equal(partial.source.reference, 'docs/relative.md')
    assert.equal(safeStrategyHttpUrl('javascript:alert(1)'), null)
    assert.equal(safeStrategyHttpUrl('file:///tmp/secret.md'), null)
    assert.equal(safeStrategyHttpUrl('https://example.com/x'), 'https://example.com/x')
  })

  it('reports unavailable and missing payloads honestly', () => {
    const unavailable = normalizeStrategyIndex({ available: false, reason: 'index_malformed', observed_at: AT })
    assert.equal(unavailable.available, false)
    assert.equal(unavailable.reason, 'index_malformed')
    assert.equal(unavailable.decisions.length, 0)
    const missing = normalizeStrategyIndex(null)
    assert.equal(missing.available, false)
    assert.equal(missing.entries.length, 0)
  })

  it('classifies linked record detail state without inventing a record', () => {
    assert.equal(strategyLinkedBeadState('fx-rec-101', { issue: { title: 'Linked record', status: 'closed' } }).state, 'ready')
    assert.equal(strategyLinkedBeadState('fx-rec-101', { issue: { title: 'Linked record', status: 'closed' } }).title, 'Linked record')
    assert.equal(strategyLinkedBeadState('fx-rec-101', { detail: 'unavailable' }).state, 'unavailable')
    assert.equal(strategyLinkedBeadState('', { issue: { title: 'x' } }).state, 'unavailable')
    assert.equal(strategyLinkedBeadState('../bad ref', { issue: { title: 'x' } }).state, 'unavailable')
  })

  it('strips trailing sentence punctuation and rejects dot-dot or trailing-dot references', () => {
    assert.equal(safeStrategyBeadReference('fx-rec-101'), 'fx-rec-101')
    assert.equal(safeStrategyBeadReference('fx-rec-101.'), 'fx-rec-101')
    assert.equal(safeStrategyBeadReference('fx-rec-101!'), 'fx-rec-101')
    assert.equal(safeStrategyBeadReference('fx-rec-101,'), 'fx-rec-101')
    assert.equal(safeStrategyBeadReference('bd-1234.5'), 'bd-1234.5')
    assert.equal(safeStrategyBeadReference('bd-1234.5.'), 'bd-1234.5')
    assert.equal(safeStrategyBeadReference('..'), '')
    assert.equal(safeStrategyBeadReference('fx-rec-101..'), '')
    assert.equal(safeStrategyBeadReference('fx..rec-101'), '')
    assert.equal(safeStrategyBeadReference('../bad ref'), '')
    const view = normalizeStrategyIndex({
      available: true,
      observed_at: AT,
      entries: [
        { id: 'XD-201', title: 'Trailing punctuation', status: 'accepted', reference_bead: 'fx-rec-201.' },
        { id: 'XD-202', title: 'Invalid reference', status: 'accepted', reference_bead: 'fx-rec-202..' },
      ],
    })
    assert.equal(view.decisions[0].referenceBead, 'fx-rec-201')
    assert.equal(view.decisions[0].referenceBeadReference, '')
    assert.equal(view.decisions[1].referenceBead, '')
    assert.equal(view.decisions[1].referenceBeadReference, 'fx-rec-202..')
  })

  it('builds direct destination hrefs and parses safe entry focus', () => {
    assert.equal(strategyTopicDestinationHref('fx-dest-topic-alpha'), '#/strategy/discussions/fx-dest-topic-alpha')
    assert.equal(strategyTopicDestinationHref('topic one'), '#/strategy/discussions/topic%20one')
    assert.equal(strategyTopicDestinationHref(''), '#/strategy/discussions')
    assert.equal(strategyDecisionDestinationHref(), '#/strategy/decisions')
    assert.equal(strategyResearchDestinationHref(), '#/strategy/research')
    assert.equal(strategyOverviewDestinationHref(), '#/strategy')
    assert.equal(parseStrategyEntryFocus('#/strategy/decisions?entry=XD-101'), 'XD-101')
    assert.equal(parseStrategyEntryFocus('#/strategy/decisions?entry=..%2Fbad'), '')
    assert.equal(parseStrategyEntryFocus('#/strategy/decisions'), '')
  })
})

describe('Strategy Decisions view', () => {
  it('listens to popstate alongside hashchange so ?entry= focus tracks history navigation', () => {
    const src = readFileSync(new URL('../src/components/strategy/StrategyDecisions.tsx', import.meta.url), 'utf8')
    assert.match(src, /addEventListener\('hashchange', sync\)/)
    assert.match(src, /addEventListener\('popstate', sync\)/)
    assert.match(src, /removeEventListener\('hashchange', sync\)/)
    assert.match(src, /removeEventListener\('popstate', sync\)/)
  })
  it('renders accepted and superseded decisions with authority, source, evidence, rule and dispositions', () => {
    const view = normalizeStrategyIndex(sampleResponse())
    const html = renderToStaticMarkup(createElement(StrategyDecisionsView, { view, focusEntryId: 'XD-101' }))
    const text = stripTags(html)
    assert.ok(html.includes('data-testid="strategy-decisions"'))
    assert.ok(html.includes('data-entry-id="XD-101"'))
    assert.ok(html.includes('data-entry-status="accepted"'))
    assert.ok(html.includes('data-entry-status="superseded"'))
    assert.ok(html.includes('data-focused="true"'))
    assert.ok(text.includes(STRATEGY_AUTHORITY_PHRASE))
    assert.ok(html.includes('href="https://example.com/decisions/XD-101"'))
    assert.ok(html.includes('rel="noopener noreferrer"'))
    assert.ok(text.includes('Pinned version: v2'))
    assert.ok(text.includes('Accept the synthetic alpha rollout with a rollback test.'))
    assert.ok(text.includes('Alpha evidence one'))
    assert.ok(text.includes('Revisit when evidence changes.'))
    assert.ok(text.includes('Cost range unverified'))
    for (const disposition of ['adopted', 'adapted', 'rejected', 'not applicable', 'unknown']) {
      assert.ok(html.includes(`data-disposition="${disposition}"`), `missing disposition ${disposition}`)
    }
    assert.ok(text.includes('recorded durable pointer, not a live assignee'))
    assert.ok(text.includes('fixture-ref-alpha'))
    assert.ok(text.includes('rollback test'))
    assert.ok(text.includes('Superseded decision record'))
    assert.ok(text.includes('Superseded record kept for history'))
    assert.ok(text.includes('Partial index: 2 malformed entries'))
    assert.ok(text.includes('Index warnings'))
    assert.ok(text.includes('XD-009: malformed row'))
  })

  it('keeps relative and non-http sources as plain text and never links them', () => {
    const view = normalizeStrategyIndex(sampleResponse())
    const html = renderToStaticMarkup(createElement(StrategyDecisionsView, { view }))
    assert.ok(!html.includes('href="docs/relative.md"'))
    assert.ok(!html.includes('href="archive/XD-103.md"'))
    assert.ok(!html.includes('href="javascript:'))
    assert.ok(!html.includes('javascript:alert'))
    const text = stripTags(html)
    assert.ok(text.includes('Relative record'))
    assert.ok(text.includes('docs/relative.md'))
  })

  it('never shows proposal entries as accepted decisions and keeps unknown statuses separate', () => {
    const view = normalizeStrategyIndex(sampleResponse())
    const html = renderToStaticMarkup(createElement(StrategyDecisionsView, { view }))
    const text = stripTags(html)
    assert.ok(!html.includes('Proposal — synthetic beta budget'))
    assert.ok(!text.includes('Proposal — synthetic beta budget'))
    assert.ok(html.includes('data-testid="strategy-decisions-proposals-note"'))
    assert.ok(html.includes('data-testid="strategy-decisions-unknown-status"'))
    assert.ok(text.includes('Entry with unrecognized status'))
    const decisionEntries = (html.match(/data-testid="strategy-decision-entry"/g) || []).length
    assert.equal(decisionEntries, 3)
    assert.ok(!html.includes('data-entry-status="proposal"'))
  })

  it('renders an honest empty state when the index has no decisions', () => {
    const view = normalizeStrategyIndex({ available: true, observed_at: AT, entries: [] })
    const html = renderToStaticMarkup(createElement(StrategyDecisionsView, { view }))
    const text = stripTags(html)
    assert.ok(html.includes('data-testid="strategy-decisions-empty"'))
    assert.ok(text.includes('No accepted decisions recorded'))
  })
})

describe('Strategy Research view', () => {
  it('renders proposals with explicit not-an-ADR/authorizes-nothing wording, unknowns and per-domain rows', () => {
    const view = normalizeStrategyIndex(sampleResponse())
    const html = renderToStaticMarkup(createElement(StrategyResearchView, { view }))
    const text = stripTags(html)
    assert.ok(html.includes('data-testid="strategy-research"'))
    assert.ok(html.includes('data-entry-id="XD-102"'))
    assert.ok(html.includes('data-entry-status="proposal"'))
    assert.ok(text.includes(STRATEGY_RESEARCH_NOT_ADR))
    assert.ok(text.includes(STRATEGY_RESEARCH_AUTHORIZES_NOTHING))
    assert.ok(text.includes('Propose the synthetic beta budget line.'))
    assert.ok(text.includes('Beta shared evidence'))
    assert.ok(text.includes('Budget line ownership unresolved'))
    assert.ok(text.includes('Timeline unknown'))
    assert.ok(text.includes('Moves to a decision only after review.'))
    assert.ok(text.includes('Pinned version: v1'))
    assert.ok(html.includes('data-testid="strategy-domain-row"'))
    assert.ok(html.includes('data-disposition="adapted"'))
    assert.ok(html.includes('data-disposition="not applicable"'))
    assert.ok(html.includes('data-reference="fx-rec-102"'))
  })

  it('never lists accepted or superseded decisions as proposals', () => {
    const view = normalizeStrategyIndex(sampleResponse())
    const html = renderToStaticMarkup(createElement(StrategyResearchView, { view }))
    const text = stripTags(html)
    assert.ok(!html.includes('Decision — synthetic alpha rollout'))
    assert.ok(!html.includes('Decision — superseded synthetic gamma record'))
    assert.ok(!text.includes('Decision — synthetic alpha rollout'))
    assert.equal((html.match(/data-testid="strategy-research-entry"/g) || []).length, 1)
    assert.ok(html.includes('data-testid="strategy-research-unknown-status"'))
    assert.ok(text.includes('Entry with unrecognized status'))
    assert.ok(html.includes('data-testid="strategy-research-decisions-note"'))
  })

  it('renders an honest empty state when the index has no proposals', () => {
    const view = normalizeStrategyIndex({ available: true, observed_at: AT, entries: [] })
    const html = renderToStaticMarkup(createElement(StrategyResearchView, { view }))
    assert.ok(html.includes('data-testid="strategy-research-empty"'))
    assert.ok(stripTags(html).includes('No proposals recorded'))
  })
})
