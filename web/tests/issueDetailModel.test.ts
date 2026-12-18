import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import type { DetailResponse } from '../src/types.ts'
import {
  buildContinuationDraft,
  computeStepNeighbors,
  CONTINUATION_MODES,
  extractEvidenceLinks,
  resolveDominantSignal,
  resolveIssueRepoHint,
} from '../src/components/issueDetailModel.ts'

function sampleDetail(overrides: Partial<DetailResponse> = {}): DetailResponse {
  return {
    issue: {
      id: 'bd-demo1',
      title: 'Fix flaky worker pool drain on Colab',
      status: 'in_progress',
      priority: 1,
      assignee: 'lead-skills',
      description: 'See https://github.com/example-org/example-repo/pull/2142 and run https://github.com/example-org/example-repo/actions/runs/49092313102.',
      acceptance_criteria: 'Drain staggers one VM at a time.',
      labels: ['repo:example-repo', 'ux'],
      metadata: { repo: 'example-repo' },
    },
    comments: [
      {
        id: 'c1',
        author: 'worker-1',
        text: 'Initial patch pushed in https://github.com/example-org/example-repo/commit/abcdef1234567.',
        created_at: '2026-12-13T10:00:00Z',
      },
      {
        id: 'c2',
        author: 'lead-ops',
        text: 'Re-ran PR https://github.com/example-org/example-repo/pull/2142 and verified green.',
        created_at: '2026-12-13T11:00:00Z',
      },
    ],
    peer_reviews: [],
    blocked_by: [],
    blocks: [],
    ...overrides,
  }
}

describe('issueDetailModel (bd-wyf4q)', () => {
  it('extracts deduped clickable evidence links ordered PR -> CI run -> commit -> link', () => {
    const links = extractEvidenceLinks(sampleDetail())
    assert.equal(links.length, 3)
    assert.equal(links[0].kind, 'pr')
    assert.equal(links[0].label, 'example-repo#2142')
    assert.equal(links[1].kind, 'run')
    assert.match(links[1].label, /CI run/)
    assert.equal(links[2].kind, 'commit')
    assert.equal(links[2].label, 'example-repo@abcdef1')
  })

  it('ranks active peer-review HOLD above open blockers and in-progress status', () => {
    const holdSignal = resolveDominantSignal(
      sampleDetail({
        blocked_by: [{ id: 'bd-dep1', title: 'Upstream dep', status: 'open' }],
        peer_reviews: [
          {
            verdict: 'HOLD',
            reviewer: 'lumen-park:agy',
            summary: 'Missing regression test',
            blockers: ['Add test for zero-capacity drain'],
            notes: [],
          },
        ],
      }),
    )
    assert.equal(holdSignal?.tone, 'risk')
    assert.equal(holdSignal?.badge, 'Peer review HOLD')
    assert.equal(holdSignal?.headline, 'Add test for zero-capacity drain')

    const depSignal = resolveDominantSignal(
      sampleDetail({
        blocked_by: [
          { id: 'bd-done', title: 'Already closed', status: 'closed' },
          { id: 'bd-dep1', title: 'Upstream dep', status: 'open' },
        ],
      }),
    )
    assert.equal(depSignal?.tone, 'warn')
    assert.equal(depSignal?.badge, 'Blocked by 1 dep')
    assert.match(depSignal?.headline || '', /bd-dep1/)
  })

  it('uses the first non-PASS blocker for a HOLD and never labels an expired merge as fixed', () => {
    const holdReview = {
      verdict: 'HOLD',
      reviewer: 'peer-a',
      sha: 'abc1234',
      summary: 'desktop clean',
      blockers: ['PASS on desktop', 'phone trigger regressed'],
      notes: [],
      blocker_count: 2,
      created_at: '2026-12-10T10:00:00Z',
    }
    const active = resolveDominantSignal(sampleDetail({ peer_reviews: [holdReview] }))
    assert.equal(active?.badge, 'Peer review HOLD')
    assert.equal(active?.headline, 'phone trigger regressed')

    const expired = resolveDominantSignal(
      sampleDetail({ peer_reviews: [{ ...holdReview, expired: true } as typeof holdReview] }),
    )
    assert.notEqual(expired?.badge, 'Peer review HOLD')
    assert.notEqual(expired?.badge, 'Fixed')

    const activeDraft = buildContinuationDraft(
      sampleDetail({ peer_reviews: [holdReview] }),
      'continue',
    )
    assert.match(activeDraft, /Blocker: phone trigger regressed/)
    assert.doesNotMatch(activeDraft, /Blocker: PASS/)
    const expiredDraft = buildContinuationDraft(
      sampleDetail({ peer_reviews: [{ ...holdReview, expired: true } as typeof holdReview] }),
      'continue',
    )
    assert.doesNotMatch(expiredDraft, /Active peer-review HOLD/)
  })

  it('builds compact continuation drafts for all 4 modes with goal, blockers, evidence, and comments', () => {
    const detail = sampleDetail({
      blocked_by: [{ id: 'bd-dep1', title: 'Need token', status: 'open' }],
    })
    assert.equal(CONTINUATION_MODES.length, 4)
    for (const mode of CONTINUATION_MODES) {
      const text = buildContinuationDraft(detail, mode.id)
      assert.ok(text.startsWith(mode.instruction))
      assert.match(text, /bd-demo1/)
      assert.match(text, /## Open blockers/)
      assert.match(text, /## Evidence & PRs/)
      assert.match(text, /## Latest comments/)
      assert.ok(text.length <= 2800)
    }
    assert.equal(resolveIssueRepoHint(detail), 'example-repo')
  })

  it('computes prev/next neighbors cleanly for Alt+Up/Down stepping', () => {
    const ids = ['bd-1', 'bd-2', 'bd-3']
    assert.deepEqual(computeStepNeighbors(ids, 'bd-1'), { prevId: null, nextId: 'bd-2', index: 0, total: 3 })
    assert.deepEqual(computeStepNeighbors(ids, 'bd-2'), { prevId: 'bd-1', nextId: 'bd-3', index: 1, total: 3 })
    assert.deepEqual(computeStepNeighbors(ids, 'bd-3'), { prevId: 'bd-2', nextId: null, index: 2, total: 3 })
    assert.deepEqual(computeStepNeighbors(ids, 'bd-missing'), { prevId: null, nextId: null, index: -1, total: 3 })
  })

  it('keeps composer continuation non-auto-sending with dirty-draft protection in AgyComposer', () => {
    const composerSrc = readFileSync(
      path.resolve(import.meta.dirname, '../src/components/AgyComposer.tsx'),
      'utf8',
    )
    assert.match(composerSrc, /pendingDraftByTarget/)
    assert.match(composerSrc, /composer-incoming-draft/)
    assert.match(composerSrc, /Replace draft/)
  })
})
