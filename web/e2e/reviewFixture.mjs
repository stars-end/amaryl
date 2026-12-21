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

/** Pick the payload `/api/review` serves for a fixture mode; `notFound` serves 404, anything else is valid. */
export function reviewPayload(fixture) {
  if (fixture === 'notFound') return null
  return fixture === 'invalid'
    ? { guide: REVIEW_INVALID_GUIDE, patch: REVIEW_PATCH, session: 'lumen-park:oc' }
    : { guide: REVIEW_GUIDE, patch: REVIEW_PATCH, session: 'lumen-park:oc' }
}

/** The head the fixture review was written against (the reviewed head). */
export const REVIEW_PR = {
  repo: 'acme/widgets',
  number: 42,
  head_sha: 'abc1234def5678abc1234def5678abc1234def56',
}

/** The `pr` + `gate` fields a session sends with a review linked to a pull request and a gate. */
export const REVIEW_PR_PAYLOAD = { pr: REVIEW_PR, gate: 'bd-7777.1' }

/** The Red Zone gate the fixture review resolves, as the queue lists it. */
export const REVIEW_GATE = {
  id: 'bd-7777.1',
  title: 'Ship the checkout tax split to production',
  ask: 'Approve the checkout tax split for the production deploy?',
  red_zone: 'This change touches the money path and ships to production.',
}
