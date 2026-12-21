/**
 * Open review from an Inbox item or a PR link: the pure matching model.
 *
 * A published review is a `*.review.json` artifact (kind `reviewjson`) in the
 * `/api/artifacts` listing. A review matches an Inbox item by its owning
 * session (`ownerTarget`, the item's `targetName`), and a PR link by the
 * review's `pr` repository and number. Several matches resolve to the newest;
 * no match means no action at all.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildReviewLinks,
  parsePrUrl,
  reviewForInboxItem,
  reviewForPr,
  reviewForPrUrl,
  type ReviewLinkIndex,
} from '../src/lib/reviewLinks.ts'
import type { ArtifactManifest } from '../src/lib/artifactsGallery.ts'

const hex = (seed: string, n = 64) => (seed.repeat(Math.ceil(n / seed.length)) + seed).slice(0, n).replace(/[^0-9a-f]/g, '0')

const reviewFile = (pr?: { repo: string; number: number }) => ({
  name: 'checkout.review.json',
  path: 'files/aa',
  kind: 'reviewjson',
  mime: 'application/json',
  bytes: 900,
  sha256: 'aa',
  ...(pr ? { pr } : {}),
})

const review = (
  seed: string,
  over: Partial<ArtifactManifest> = {},
  pr?: { repo: string; number: number },
): ArtifactManifest =>
  ({
    id: hex(seed),
    repo: 'lumen-park',
    ownerTarget: 'lumen-park:oc',
    ownerHarness: 'opencode',
    title: 'Checkout flow review',
    createdAt: '2026-06-01T12:00:00Z',
    status: 'ready',
    files: [reviewFile(pr)],
    widgets: [],
    ...over,
  }) as ArtifactManifest

/** A non-review artifact owned by the same session: never an answer to any lookup. */
const screenshot = (seed: string, ownerTarget = 'lumen-park:oc'): ArtifactManifest =>
  ({
    id: hex(seed),
    repo: 'lumen-park',
    ownerTarget,
    ownerHarness: 'opencode',
    title: 'Checkout flow screenshot',
    createdAt: '2026-06-01T12:00:00Z',
    status: 'ready',
    files: [{ name: 'checkout.png', path: 'files/bb', kind: 'png', mime: 'image/png', bytes: 90, sha256: 'bb' }],
    widgets: [],
  }) as ArtifactManifest

const item = (targetName: string) => ({
  kind: 'artifact' as const,
  key: `artifact:${targetName}:m1`,
  targetName,
  sessionId: 's1',
  harness: 'opencode' as const,
  repo: 'lumen-park',
  label: 'Lumen Park',
  messageId: 'm1',
  text: '',
  widgets: [],
  rejections: [],
})

describe('parsePrUrl', () => {
  it('reads owner/name and number from a github.com pull URL', () => {
    assert.deepEqual(parsePrUrl('https://github.com/acme-co/widgets/pull/412'), { repo: 'acme-co/widgets', number: 412 })
    assert.deepEqual(parsePrUrl('https://github.com/acme-co/widgets/pull/412#discussion_r1'), {
      repo: 'acme-co/widgets',
      number: 412,
    })
    assert.deepEqual(parsePrUrl('https://github.com/acme-co/widgets/pull/412/files'), { repo: 'acme-co/widgets', number: 412 })
    assert.deepEqual(parsePrUrl('http://GitHub.com/acme-co/widgets/pull/7'), { repo: 'acme-co/widgets', number: 7 })
    // Trailing slashes and whitespace never change the answer.
    assert.deepEqual(parsePrUrl('  https://github.com/acme-co/widgets/pull/412/  '), { repo: 'acme-co/widgets', number: 412 })
  })

  it('is null for anything that is not a pull request URL', () => {
    assert.equal(parsePrUrl('https://github.com/acme-co/widgets/issues/412'), null)
    assert.equal(parsePrUrl('https://github.com/acme-co/widgets'), null)
    assert.equal(parsePrUrl('https://github.com/acme-co/widgets/pull/'), null)
    assert.equal(parsePrUrl('https://github.com/acme-co/widgets/pull/0'), null)
    assert.equal(parsePrUrl('https://github.com/acme-co/widgets/pull/-4'), null)
    assert.equal(parsePrUrl('https://gitlab.com/acme-co/widgets/pull/412'), null)
    assert.equal(parsePrUrl('github.com/acme-co/widgets/pull/412'), null)
    assert.equal(parsePrUrl(''), null)
    assert.equal(parsePrUrl(null), null)
    assert.equal(parsePrUrl(undefined), null)
    // A look-alike host is not github.com.
    assert.equal(parsePrUrl('https://github.com.evil.example/acme/widgets/pull/412'), null)
    assert.equal(parsePrUrl('https://evil.example/github.com/acme/widgets/pull/412'), null)
  })
})

describe('buildReviewLinks', () => {
  it('indexes review artifacts only, by owning session and by pr', () => {
    const a = review('01', {}, { repo: 'acme-co/widgets', number: 11 })
    const shot = screenshot('02')
    const index = buildReviewLinks([a, shot])
    assert.equal(reviewForInboxItem(index, item('lumen-park:oc'))?.id, a.id)
    assert.equal(reviewForPr(index, 'acme-co/widgets', 11)?.id, a.id)
    // A non-review artifact is never an answer, even for the same owner.
    assert.equal(reviewForInboxItem(index, item('lumen-park:agy')), null)
  })

  it('matches an Inbox item by its owning session, case-insensitively and trimmed', () => {
    const a = review('01', { ownerTarget: 'Lumen-Park:OC' })
    const index = buildReviewLinks([a])
    assert.equal(reviewForInboxItem(index, item('lumen-park:oc'))?.id, a.id)
    assert.equal(reviewForInboxItem(index, item(' lumen-park:oc '))?.id, a.id)
    assert.equal(reviewForInboxItem(index, item('lumen-park:agy')), null)
    assert.equal(reviewForInboxItem(index, item('harbor-lane:oc')), null)
  })

  it('uses the newest of several reviews for one session', () => {
    const older = review('01', { createdAt: '2026-06-01T10:00:00Z', title: 'Older' })
    const newer = review('02', { createdAt: '2026-06-02T10:00:00Z' }, { repo: 'acme-co/widgets', number: 2 })
    const index = buildReviewLinks([older, newer])
    assert.equal(reviewForInboxItem(index, item('lumen-park:oc'))?.id, newer.id)
    assert.equal(reviewForInboxItem(buildReviewLinks([newer, older]), item('lumen-park:oc'))?.id, newer.id)
  })

  it('matches a PR by the review pr repository and number, and takes the newest', () => {
    const older = review('01', { createdAt: '2026-06-01T10:00:00Z' }, { repo: 'acme-co/widgets', number: 412 })
    const newer = review('02', { createdAt: '2026-06-03T10:00:00Z' }, { repo: 'acme-co/widgets', number: 412 })
    const other = review('03', { createdAt: '2026-06-04T10:00:00Z' }, { repo: 'acme-co/widgets', number: 413 })
    const otherRepo = review('04', { createdAt: '2026-06-05T10:00:00Z' }, { repo: 'other-org/widgets', number: 412 })
    const index = buildReviewLinks([older, newer, other, otherRepo])
    assert.equal(reviewForPr(index, 'acme-co/widgets', 412)?.id, newer.id)
    assert.equal(reviewForPr(index, 'acme-co/widgets', 413)?.id, other.id)
    assert.equal(reviewForPr(index, 'other-org/widgets', 412)?.id, otherRepo.id)
    // The repository is case-insensitive like GitHub's own names.
    assert.equal(reviewForPr(index, 'ACME-co/Widgets', 412)?.id, newer.id)
    assert.equal(reviewForPr(index, 'acme-co/widgets', 999), null)
    assert.equal(reviewForPr(index, 'acme-co/other', 412), null)
  })

  it('answers null with no matching review and for empty or hostile input', () => {
    const empty: ReviewLinkIndex = buildReviewLinks(null)
    assert.equal(reviewForInboxItem(empty, item('lumen-park:oc')), null)
    assert.equal(reviewForPr(empty, 'acme-co/widgets', 1), null)
    const index = buildReviewLinks([
      // A review with no `pr` is only reachable from its session.
      review('01', {}, undefined),
      // A file record with a malformed pr is ignored, never matched.
      review('02', { createdAt: '2026-06-09T00:00:00Z' }, { repo: 'bad repo', number: 0 }),
      // A manifest that is not shaped like one is dropped.
      { id: 'nope', repo: 'lumen-park', title: 'x', createdAt: 'y', files: [reviewFile({ repo: 'a/b', number: 1 })], widgets: [] },
    ] as unknown as ArtifactManifest[])
    assert.equal(reviewForPr(index, 'bad repo', 0), null)
    assert.equal(reviewForPr(index, 'a/b', 1), null)
    // A malformed pr only costs the PR match: the artifact is still that session's
    // newest review, and the unshaped manifest is nowhere.
    assert.equal(reviewForInboxItem(index, item('lumen-park:oc'))?.id, hex('02'))
    assert.equal(reviewForPr(index, 'acme-co/widgets', 11), null)
    assert.equal(reviewForInboxItem(index, ''), null)
    assert.equal(reviewForInboxItem(index, undefined as unknown as string), null)
    assert.equal(reviewForInboxItem(index, null), null)
    assert.equal(reviewForInboxItem(index, { targetName: undefined }), null)
  })

  it('reviewForPrUrl goes from a PR link straight to the review', () => {
    const a = review('01', {}, { repo: 'acme-co/widgets', number: 412 })
    const index = buildReviewLinks([a])
    assert.equal(reviewForPrUrl(index, 'https://github.com/acme-co/widgets/pull/412')?.id, a.id)
    assert.equal(reviewForPrUrl(index, 'https://github.com/acme-co/widgets/issues/412'), null)
    assert.equal(reviewForPrUrl(index, 'acme-co/widgets#412'), null)
  })

  it('is stable across equal timestamps by id, so the answer never flips', () => {
    const a = review('0a', { createdAt: '2026-06-01T10:00:00Z' })
    const b = review('0b', { createdAt: '2026-06-01T10:00:00Z' })
    assert.equal(reviewForInboxItem(buildReviewLinks([a, b]), item('lumen-park:oc'))?.id, b.id)
    assert.equal(reviewForInboxItem(buildReviewLinks([b, a]), item('lumen-park:oc'))?.id, b.id)
  })
})
