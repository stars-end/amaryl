/**
 * Synthetic guided code review fixture for the fixture server and the
 * `#/review` Playwright gate.
 *
 * The patch is a git-style unified diff with every shape the viewer must
 * render: a modified TypeScript file with two hunks, an added file, a deleted
 * file, a pure rename, a binary asset, and one file the guide leaves unplaced.
 * The guide places the first five in two chapters and lists the notes file in
 * `unplacedFiles`, so the viewer appends it as the final chapter.
 *
 * `REVIEW_INVALID_GUIDE` deliberately omits three files, invents one, and lists
 * a file twice, so the invalid-guide alert has a name in every category.
 */

export const REVIEW_PATCH = [
  'diff --git a/src/server/checkout.ts b/src/server/checkout.ts',
  'index 1a2b3c4..5d6e7f8 100644',
  '--- a/src/server/checkout.ts',
  '+++ b/src/server/checkout.ts',
  '@@ -12,4 +12,5 @@ export function checkout(cart: Cart) {',
  '   const items = cart.items',
  '-  const total = items.reduce((sum, item) => sum + item.price, 0)',
  '+  const subtotal = items.reduce((sum, item) => sum + item.price, 0)',
  '+  const total = applyTax(subtotal)',
  '   return { items, total }',
  ' }',
  '@@ -40,3 +41,3 @@ export function confirm(order: Order) {',
  '   await store.save(order)',
  '-  return { ok: true, order }',
  '+  return { ok: true, order, receiptId: order.receiptId }',
  ' }',
  'diff --git a/src/server/pricing.ts b/src/server/pricing.ts',
  'new file mode 100644',
  'index 0000000..abcdef1',
  '--- /dev/null',
  '+++ b/src/server/pricing.ts',
  '@@ -0,0 +1,4 @@',
  '+export function applyTax(amount: number): number {',
  '+  // Flat demo rate.',
  '+  return Math.round(amount * 1.08)',
  '+}',
  'diff --git a/src/legacy/cart.ts b/src/legacy/cart.ts',
  'deleted file mode 100644',
  'index 1111111..0000000',
  '--- a/src/legacy/cart.ts',
  '+++ /dev/null',
  '@@ -1,3 +0,0 @@',
  '-export type LegacyCart = { total: number }',
  '-export const EMPTY_CART: LegacyCart = { total: 0 }',
  "-export const LEGACY_FLAG = 'cart-v1'",
  'diff --git a/src/client/cartStore.ts b/src/client/cartStoreV2.ts',
  'similarity index 100%',
  'rename from src/client/cartStore.ts',
  'rename to src/client/cartStoreV2.ts',
  'diff --git a/assets/checkout-banner.png b/assets/checkout-banner.png',
  'new file mode 100644',
  'index 0000000..2222222',
  'Binary files /dev/null and b/assets/checkout-banner.png differ',
  'diff --git a/docs/checkout-notes.md b/docs/checkout-notes.md',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/docs/checkout-notes.md',
  '@@ -0,0 +1,2 @@',
  '+# Checkout notes',
  '+The legacy cart path is retired.',
].join('\n') + '\n'

export const REVIEW_GUIDE = {
  title: 'Checkout flow review',
  intent: 'Read the server request path first, then the client rename and the asset; the notes file is unplaced.',
  sections: [
    {
      title: 'Request path',
      overview: 'Splits tax out of the checkout total and retires the legacy cart type.',
      diffs: [
        { file: 'src/server/checkout.ts', summary: 'Computes tax in a second hunk and returns a receipt id.' },
        { file: 'src/server/pricing.ts', summary: 'Adds the flat demo tax helper.' },
        { file: 'src/legacy/cart.ts', summary: 'Removes the retired legacy cart module.' },
      ],
    },
    {
      title: 'Client handoff',
      overview: 'Moves the cart store without changing its contents and swaps the banner image.',
      diffs: [
        { file: 'src/client/cartStoreV2.ts', summary: 'Pure rename of the cart store.' },
        { file: 'assets/checkout-banner.png', summary: 'Replaces the checkout banner asset.' },
      ],
    },
  ],
  unplacedFiles: ['docs/checkout-notes.md'],
}

export const REVIEW_INVALID_GUIDE = {
  title: 'Broken checkout review',
  intent: 'Leaves three files out, invents a ghost file, and lists the checkout module twice.',
  sections: [
    {
      title: 'Request path',
      overview: 'Lists the checkout module, the new pricing helper, the retired legacy module, and a ghost.',
      diffs: [
        { file: 'src/server/checkout.ts', summary: 'Computes tax in a second hunk.' },
        { file: 'src/server/pricing.ts', summary: 'Adds the flat demo tax helper.' },
        { file: 'src/legacy/cart.ts', summary: 'Removes the retired legacy cart module.' },
        { file: 'src/server/ghost.ts', summary: 'Invented file not in the patch.' },
      ],
    },
    {
      title: 'Duplicate listing',
      overview: 'Lists the checkout module a second time.',
      diffs: [{ file: 'src/server/checkout.ts', summary: 'Listed twice.' }],
    },
  ],
  unplacedFiles: [],
}

/**
 * The verdict fixtures, one per state of the Approve gate. Each is a whole scenario: what
 * the owning session sends with the review (`payload`) and what GitHub answers about the
 * pull request (`status`), so the fixture server can never serve the two out of step.
 *
 * The reviewed head is `abc1234`; the stale fixture's live head is `def5678`, so the
 * moved-head reason reads `abc1234 -> def5678`. `ci: unknown` is the real server's
 * fail-closed answer (no head, no verdict) when `gh` cannot be reached.
 */
const PR_REPO = 'acme/widgets'
const PR_NUMBER = 42
const PR_SESSION = 'lumen-park:oc'
const PR_TITLE = REVIEW_GUIDE.title
/** The Red Zone gate the fixture reviews resolve. */
export const REVIEW_GATE_ID = 'bd-7777.1'

const prStatus = (over = {}) => ({
  head_sha: 'abc1234def5678abc1234def5678abc1234def56',
  ci: 'passing',
  failing_count: 0,
  pending_count: 0,
  ...over,
})

/** What a session sends for a review linked to the pull request; `gate` is optional. */
const prPayload = (gate) => ({
  guide: REVIEW_GUIDE,
  patch: REVIEW_PATCH,
  session: PR_SESSION,
  pr: { repo: PR_REPO, number: PR_NUMBER, head_sha: prStatus().head_sha },
  ...(gate ? { gate } : {}),
})

export const REVIEW_VERDICT_FIXTURES = {
  /** Green and current, linked to a gate: Approve goes through the passkey confirm. */
  prPassing: { payload: prPayload(REVIEW_GATE_ID), status: prStatus() },
  /** The PR gained commits after the review was written. */
  prStale: {
    payload: prPayload(REVIEW_GATE_ID),
    status: prStatus({ head_sha: 'def5678abc123def5678abc123def5678abc123' }),
  },
  prFailing: {
    payload: prPayload(REVIEW_GATE_ID),
    status: prStatus({ ci: 'failing', failing_count: 2, pending_count: 1 }),
  },
  prPending: {
    payload: prPayload(REVIEW_GATE_ID),
    status: prStatus({ ci: 'pending', failing_count: 0, pending_count: 3 }),
  },
  prUnknown: {
    payload: prPayload(REVIEW_GATE_ID),
    status: prStatus({ head_sha: '', ci: 'unknown', failing_count: 0, pending_count: 0 }),
  },
  /** Green, current, and linked to no gate: Approve only drafts. */
  prUngated: { payload: prPayload(null), status: prStatus() },
}

/**
 * The exact verdict drafts, built here rather than read back off the screen. `note` is
 * collapsed to one trimmed line, and every line is `key: value` so a reader (or the
 * session) can parse it.
 */
export function expectedVerdictDraft(kind, { title = PR_TITLE, gate = null, note = '' } = {}) {
  const head = prStatus().head_sha.slice(0, 7)
  const lines = [`REVIEW_VERDICT ${kind}`, `title: ${title}`, `pr: ${PR_REPO}#${PR_NUMBER}`, `head_sha: ${head}`]
  if (gate) lines.push(`gate: ${gate}`)
  if (kind === 'feedback') lines.push(`note: ${note.replace(/\s+/g, ' ').trim()}`)
  return lines.join('\n')
}

/** Pick the payload `/api/review` serves for a fixture mode; `notFound` serves 404. */
export function reviewPayload(fixture) {
  if (fixture === 'notFound') return null
  if (REVIEW_VERDICT_FIXTURES[fixture]) return REVIEW_VERDICT_FIXTURES[fixture].payload
  return fixture === 'invalid'
    ? { guide: REVIEW_INVALID_GUIDE, patch: REVIEW_PATCH, session: 'lumen-park:oc' }
    : { guide: REVIEW_GUIDE, patch: REVIEW_PATCH, session: 'lumen-park:oc' }
}

/**
 * The synthetic stored review artifact the review-artifact e2e publishes through
 * `POST /api/artifacts`: a `*.review.json` file holding `{guide, patch}` only. It
 * carries no `session`; the owning session (`ownerTarget`) comes from the artifact
 * manifest, exactly as the real `/api/review?artifact=<id>` derives it.
 */
export const REVIEW_ARTIFACT_PATH = 'worktrees/lumen-park/.amaryl-artifacts/checkout.review.json'
export const REVIEW_ARTIFACT_BODY = Buffer.from(JSON.stringify({ guide: REVIEW_GUIDE, patch: REVIEW_PATCH }), 'utf8')

/**
 * A second synthetic stored review, about the fixture pull request (`acme/widgets#42`).
 * It is owned by ANOTHER session than the first (`harbor-lane:oc`, which has no Inbox
 * row): so the Open review e2e proves a PR link is matched by the PR it names, and never
 * by the session that happens to own a review.
 */
export const REVIEW_PR_ARTIFACT_PATH = 'worktrees/harbor-lane/.amaryl-artifacts/pr-42.review.json'
export const REVIEW_PR_ARTIFACT_BODY = Buffer.from(
  JSON.stringify({ guide: REVIEW_GUIDE, patch: REVIEW_PATCH, pr: { repo: PR_REPO, number: PR_NUMBER, head_sha: prStatus().head_sha } }),
  'utf8',
)

/** The live PR status `/api/review/pr-status` serves for a verdict fixture. */
export function reviewPrStatus(fixture) {
  return REVIEW_VERDICT_FIXTURES[fixture]?.status ?? null
}

/** The pull request a verdict fixture's review is about, as `{repo, number}`. */
export const REVIEW_PR = { repo: PR_REPO, number: PR_NUMBER }
