import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { deriveWorkObligation } from '../src/components/workObligationsModel.ts'
import type { WorkEntry, WorkLane } from '../src/types.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const { WorkView } = (await loadTsx('src/components/WorkView.tsx')) as { WorkView: (p: never) => unknown }

const entry = (over: Partial<WorkEntry> & { issue?: Partial<WorkEntry['issue']> } = {}): WorkEntry => ({
  why: '',
  at: '2030-06-15T15:50:00Z',
  ...over,
  issue: {
    id: 'fx-1',
    title: 'Ship retry budget',
    status: 'in_progress',
    assignee: 'worker-1',
    priority: 1,
    ...(over.issue || {}),
  },
})

test('work obligations: derive outcome, owner, progress, next transition and founder decision', () => {
  const inFlight = deriveWorkObligation(entry(), 'in_flight')
  assert.equal(inFlight.outcome, 'Ship retry budget')
  assert.equal(inFlight.owner, 'Worker')
  assert.equal(inFlight.lastProgressAt, '2030-06-15T15:50:00Z')
  assert.match(inFlight.nextTransition, /pull request/i)
  assert.equal(inFlight.founderDecisionNeeded, false)

  const founder = deriveWorkObligation(entry({ why: 'waiting on you' }), 'stuck')
  assert.equal(founder.owner, 'Founder')
  assert.equal(founder.founderDecisionNeeded, true)
  assert.match(founder.nextTransition, /Founder decision required/)
  assert.equal(founder.founderDecision, 'waiting on you')

  const blocked = deriveWorkObligation(entry({ why: 'blocked' }), 'stuck')
  assert.equal(blocked.owner, 'Lead')
  assert.match(blocked.nextTransition, /unblock/i)

  const ci = deriveWorkObligation(entry({ why: 'stuck', issue: { pr_number: 42 } }), 'stuck')
  assert.equal(ci.owner, 'GitHub')
  assert.match(ci.nextTransition, /CI or merge queue/i)

  const idle = deriveWorkObligation(entry({ why: 'idle 25m' }), 'stuck')
  assert.equal(idle.owner, 'Worker')
  assert.match(idle.nextTransition, /resume/i)

  const shipped = deriveWorkObligation(entry({ issue: { status: 'closed' } }), 'shipped')
  assert.equal(shipped.owner, 'Release')
  assert.match(shipped.nextTransition, /shipped/i)
})

test('work view: existing lanes render obligation details over raw activity', () => {
  const lanes: WorkLane[] = [
    {
      lane: 'repo-alpha',
      in_flight: [entry({ issue: { id: 'fx-live', title: 'Live outcome' } })],
      stuck: [
        entry({
          why: 'waiting on you',
          at: null,
          issue: { id: 'fx-wait', title: 'Needs founder call' },
        }),
      ],
      shipped: [entry({ issue: { id: 'fx-done', title: 'Shipped outcome', status: 'closed' } })],
    },
  ]
  const html = String(
    renderToStaticMarkup(
      createElement(WorkView as never, {
        lanes,
        asOf: '2030-06-15T16:00:00Z',
        onOpenDetail: () => {},
      } as never),
    ),
  )
  // Existing lane headings stay intact.
  assert.match(html, /Stuck/)
  assert.match(html, /In flight/)
  assert.match(html, /Shipped in 24h/)
  // Obligation strip for each item carries owner, progress, next transition and founder decision.
  assert.match(html, /data-testid="work-obligation-fx-live"[^>]*data-owner="Worker"/)
  assert.match(html, /data-testid="work-obligation-fx-wait"[^>]*data-owner="Founder"[^>]*data-founder-decision="true"/)
  assert.match(html, /data-testid="work-obligation-fx-done"[^>]*data-owner="Release"/)
  assert.match(html, /data-testid="work-obligation-outcome"[^>]*>Needs founder call</)
  assert.match(html, /data-testid="work-obligation-owner"[^>]*>Owner: Founder</)
  assert.match(html, /data-testid="work-obligation-progress"[^>]*>Progress: —</)
  assert.match(html, /data-testid="work-obligation-next"[^>]*>Next: Founder decision required</)
  assert.match(html, /data-testid="work-obligation-founder"[\s\S]*?Founder decision: waiting on you/)
})
