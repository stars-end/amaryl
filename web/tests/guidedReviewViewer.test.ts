/**
 * Guided review viewer component (static render): the Walkthrough | All files
 * tabs, per-chapter Reviewed checkboxes, unplaced chapter last, side-by-side
 * desktop diff with line numbers and safe syntax highlighting, unified phone
 * fallback, and the invalid-guide alert that names missing/unknown/duplicate
 * files while rendering no diff.
 *
 * The code line deliberately contains HTML to prove the viewer renders diff
 * content as React text nodes: no element from the line appears in the markup,
 * and the component source has no innerHTML sink.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'

const { GuidedReviewViewer } = (await loadTsx('src/components/review/GuidedReviewViewer.tsx')) as Record<
  string,
  (props: never) => unknown
>

const render = (props: Record<string, unknown>) =>
  String(renderToStaticMarkup(createElement(GuidedReviewViewer as never, props as never)))

const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -10,3 +10,4 @@',
  ' const before = 1',
  '-const unsafe = "old"',
  '+const unsafe = "<img src=x onerror=alert(1)>"',
  '+const added = 2',
  ' return before',
  'diff --git a/src/old/cartStore.ts b/src/new/cartStore.ts',
  'similarity index 100%',
  'rename from src/old/cartStore.ts',
  'rename to src/new/cartStore.ts',
  'diff --git a/assets/logo.png b/assets/logo.png',
  'new file mode 100644',
  'index 0000000..5555555',
  'Binary files /dev/null and b/assets/logo.png differ',
  'diff --git a/src/extra.ts b/src/extra.ts',
  'new file mode 100644',
  'index 0000000..6666666',
  '--- /dev/null',
  '+++ b/src/extra.ts',
  '@@ -0,0 +1,2 @@',
  '+export const extra = true',
  '+export const count = 2',
].join('\n') + '\n'

const GUIDE = {
  title: 'Checkout review',
  intent: 'Read the server change first, then the rename and the asset.',
  sections: [
    {
      title: 'Server guard',
      overview: 'Adds the guard before the request.',
      diffs: [{ file: 'src/app.ts', summary: 'Guards the unsafe value.' }],
    },
    {
      title: 'Client rename',
      overview: 'Moves the cart store without changing it.',
      diffs: [{ file: 'src/new/cartStore.ts', summary: 'Renamed only.' }],
    },
    {
      title: 'Assets',
      overview: 'Replaces the logo.',
      diffs: [{ file: 'assets/logo.png', summary: 'Binary logo.' }],
    },
  ],
  unplacedFiles: ['src/extra.ts'],
}

describe('GuidedReviewViewer: valid review', () => {
  it('renders the title, intent, Walkthrough and All files tabs, and chapters in guide order with unplaced last', () => {
    const html = render({ guide: GUIDE, patch: PATCH })
    assert.match(html, /data-testid="guided-review"/)
    assert.match(html, /Checkout review/)
    assert.match(html, /Read the server change first/)
    assert.match(html, /data-testid="review-tab-walkthrough"[^>]*>Walkthrough/)
    assert.match(html, /data-testid="review-tab-all-files"[^>]*>All files/)
    const titles = [...html.matchAll(/data-testid="review-chapter"[^>]*data-chapter-title="([^"]*)"/g)].map((m) => m[1])
    assert.deepEqual(titles, ['Server guard', 'Client rename', 'Assets', 'Unplaced files'])
    assert.match(html, /data-testid="review-chapter"[^>]*data-chapter-title="Server guard"[\s\S]*Adds the guard before the request\./)
    assert.match(html, /data-testid="review-chapter-reviewed"/)
    assert.match(html, /Reviewed/)
    // Every file in the guide is shown in its chapter, and unplacedFiles lands last.
    assert.match(html, /src\/app\.ts/)
    assert.match(html, /src\/old\/cartStore\.ts/)
    assert.match(html, /src\/new\/cartStore\.ts/)
    assert.match(html, /assets\/logo\.png/)
    assert.match(html, /src\/extra\.ts/)
    assert.match(html, /data-testid="review-binary-note"/)
  })

  it('renders a side-by-side diff with old/new line numbers and syntax tokens as text, never raw markup', () => {
    const html = render({ guide: GUIDE, patch: PATCH })
    assert.match(html, /data-testid="review-diff"[^>]*data-layout="side-by-side"/)
    assert.match(html, /data-testid="review-line-number"[^>]*data-side="old"[^>]*>10</)
    assert.match(html, /data-testid="review-line-number"[^>]*data-side="new"[^>]*>10</)
    assert.match(html, /data-testid="review-hunk"[^>]*>@@ -10,3 \+10,4 @@/)
    assert.match(html, /data-token="keyword"/)
    assert.match(html, /data-token="string"/)
    // The diff line's HTML is escaped text; it never becomes an element.
    assert.doesNotMatch(html, /<img\b/)
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
    const source = readFileSync(
      new URL('../src/components/review/GuidedReviewViewer.tsx', import.meta.url),
      'utf8',
    )
    assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML\s*=|outerHTML\s*=|insertAdjacentHTML/)
  })

  it('falls back to a unified single-column diff on a phone', () => {
    const html = render({ guide: GUIDE, patch: PATCH, narrow: true })
    assert.match(html, /data-testid="review-diff"[^>]*data-layout="unified"/)
    assert.doesNotMatch(html, /data-layout="side-by-side"/)
    assert.match(html, /data-testid="review-line"[^>]*data-kind="add"/)
    assert.match(html, /data-testid="review-line"[^>]*data-kind="remove"/)
    // Both old and new numbers are present in the unified table.
    assert.match(html, /data-testid="review-line-number"[^>]*data-side="old"/)
    assert.match(html, /data-testid="review-line-number"[^>]*data-side="new"/)
  })

  it('offers a click target on every diff line and a global review comment, in both diff layouts', () => {
    const html = render({ guide: GUIDE, patch: PATCH, session: 'lumen-park:oc' })
    assert.match(html, /data-testid="review-comments-panel"/)
    assert.match(html, /data-testid="review-global-comment-input"/)
    assert.match(html, /data-testid="review-global-comment-add"/)
    assert.match(html, /data-testid="review-comments-send-draft"/)
    assert.match(html, /data-testid="review-comments-skip-all"/)
    assert.match(
      html,
      /data-testid="review-line-comment-target"[^>]*data-file="src\/app\.ts"[^>]*data-side="new"[^>]*data-line="11"/,
    )
    assert.match(
      html,
      /data-testid="review-line-comment-target"[^>]*data-file="src\/app\.ts"[^>]*data-side="old"[^>]*data-line="11"/,
    )
    assert.doesNotMatch(html, /data-testid="review-comment-item"/)

    const phone = render({ guide: GUIDE, patch: PATCH, narrow: true, session: 'lumen-park:oc' })
    assert.match(
      phone,
      /data-testid="review-line-comment-target"[^>]*data-file="src\/app\.ts"[^>]*data-side="new"[^>]*data-line="12"/,
    )
    assert.doesNotMatch(phone, /data-testid="review-comment-item"/)
  })

  it('disables Send to draft with a reason when the payload has no owning session', () => {
    const html = render({ guide: GUIDE, patch: PATCH })
    const send = /<button\b[^>]*data-testid="review-comments-send-draft"[^>]*>/.exec(html)?.[0] || ''
    assert.ok(send, 'the Send to draft button renders')
    assert.match(send, /\bdisabled\b/)
    assert.match(html, /data-testid="review-comments-send-reason"[^>]*>[^<]*owning session/i)

    const withSession = render({ guide: GUIDE, patch: PATCH, session: 'lumen-park:oc' })
    const sendWithSession = /<button\b[^>]*data-testid="review-comments-send-draft"[^>]*>/.exec(withSession)?.[0] || ''
    assert.match(sendWithSession, /\bdisabled\b/, 'Send stays disabled until there is a comment')
    assert.match(withSession, /data-testid="review-comments-send-reason"[^>]*>[^<]*Add a comment/i)
  })

  it('paints the tab pill immediately, without a colour transition', () => {
    const html = render({ guide: GUIDE, patch: PATCH })
    const tag = (testid: string) => new RegExp(`<button\\b[^>]*data-testid="${testid}"[^>]*>`).exec(html)?.[0] || ''
    const walkthrough = tag('review-tab-walkthrough')
    const allFiles = tag('review-tab-all-files')
    assert.ok(walkthrough && allFiles, 'both review tabs are buttons')
    assert.doesNotMatch(walkthrough, /transition-colors/, 'the active pill paints at once, never mid-fade')
    assert.doesNotMatch(allFiles, /transition-colors/, 'the active pill paints at once, never mid-fade')
  })

  it('uses break-words for hunk headers and a fixed-width coloured +/- prefix in the unified diff', () => {
    const desktop = render({ guide: GUIDE, patch: PATCH })
    const hunk = /<td\b[^>]*data-testid="review-hunk"[^>]*>/.exec(desktop)?.[0] || ''
    assert.ok(hunk, 'the hunk separator renders')
    assert.match(hunk, /\bbreak-words\b/)
    assert.doesNotMatch(hunk, /\bbreak-all\b/)
    const phone = render({ guide: GUIDE, patch: PATCH, narrow: true })
    const prefixes = [...phone.matchAll(/<span\b[^>]*aria-hidden="true"[^>]*>/g)].map((m) => m[0])
    assert.ok(prefixes.length > 0, 'the unified diff renders +/- prefixes')
    for (const prefix of prefixes) {
      assert.match(prefix, /\binline-block\b/)
      assert.match(prefix, /\bw-3\b/)
    }
    assert.ok(prefixes.some((prefix) => /--color-diff-add/.test(prefix)), 'added lines colour their prefix')
    assert.ok(prefixes.some((prefix) => /--color-diff-del/.test(prefix)), 'removed lines colour their prefix')
    assert.ok(prefixes.some((prefix) => /text-muted-foreground/.test(prefix)), 'context lines use the muted prefix')
  })
})

describe('GuidedReviewViewer: invalid guide', () => {
  const invalidGuide = {
    title: 'Broken coverage',
    intent: 'This guide leaves files out and invents another.',
    sections: [
      {
        title: 'Server guard',
        overview: 'Only one file listed twice and one invented.',
        diffs: [
          { file: 'src/app.ts', summary: 'First listing.' },
          { file: 'src/ghost.ts', summary: 'Not in the patch.' },
        ],
      },
      {
        title: 'Again',
        overview: 'Duplicate.',
        diffs: [{ file: 'src/app.ts', summary: 'Second listing.' }],
      },
    ],
    unplacedFiles: [],
  }

  it('names missing, unknown, and duplicate files and shows no diff', () => {
    const html = render({ guide: invalidGuide, patch: PATCH })
    assert.match(html, /data-testid="review-invalid-guide"[^>]*role="alert"/)
    assert.match(html, /data-testid="review-invalid-missing"/)
    assert.match(html, /data-testid="review-invalid-unknown"/)
    assert.match(html, /data-testid="review-invalid-duplicate"/)
    for (const name of [
      'src/new/cartStore.ts',
      'assets/logo.png',
      'src/extra.ts',
      'src/ghost.ts',
      'src/app.ts',
    ]) {
      assert.ok(html.includes(name), `alert must name ${name}`)
    }
    assert.match(html, /missing/i)
    assert.match(html, /unknown/i)
    assert.match(html, /duplicate/i)
    assert.doesNotMatch(html, /data-testid="review-diff"/)
    assert.doesNotMatch(html, /data-testid="review-tab-walkthrough"/)
  })

  it('shows a clear error instead of a diff for a malformed guide or patch', () => {
    const badGuide = render({ guide: { title: 'no sections' }, patch: PATCH })
    assert.match(badGuide, /data-testid="review-invalid-guide"/)
    assert.doesNotMatch(badGuide, /data-testid="review-diff"/)
    const badPatch = render({ guide: GUIDE, patch: 'not a diff' })
    assert.match(badPatch, /data-testid="review-invalid-guide"/)
    assert.doesNotMatch(badPatch, /data-testid="review-diff"/)
  })
})

describe('GuidedReviewViewer: fetch states', () => {
  it('shows the no-review empty state instead of an error alert on 404', () => {
    const html = render({ guide: null, patch: '', notFound: true })
    assert.match(html, /data-testid="guided-review"/)
    assert.match(html, /data-testid="review-empty-state"/)
    assert.match(html, /No review loaded\. Reviews open here when a session sends one\./)
    assert.doesNotMatch(html, /role="alert"/)
    assert.doesNotMatch(html, /data-testid="review-error"/)
    assert.doesNotMatch(html, /data-testid="review-diff"/)
    assert.doesNotMatch(html, /data-testid="review-tab-walkthrough"/)
    // The wrapper pads the card off the 390px phone edges.
    const wrapper = /<div\b[^>]*data-testid="guided-review"[^>]*>/.exec(html)?.[0] || ''
    assert.match(wrapper, /\bp-4\b/)
    assert.match(wrapper, /\bmax-sm:p-3\b/)
  })

  it('keeps the error alert for other fetch failures', () => {
    const html = render({ guide: null, patch: '', error: 'Failed to load review (500)' })
    assert.match(html, /data-testid="review-error"[^>]*role="alert"/)
    assert.match(html, /Failed to load review \(500\)/)
    assert.doesNotMatch(html, /data-testid="review-empty-state"/)
    assert.doesNotMatch(html, /No review loaded\./)
  })
})
