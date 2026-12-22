/**
 * The gallery's `/api/artifacts` client against a fake fetch, and the two
 * surfaces that read it.
 *
 * List: `GET /api/artifacts[?repo=<slug>]` with same-origin credentials.
 * Viewer: HTML is rendered ONLY by `SandboxedArtifactFrame` (sandbox="allow-scripts",
 * srcDoc, never a fetchable src); an image is a plain same-origin `<img>`; text is
 * text; no artifact bytes are ever placed in the host document as markup.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'
import { listArtifacts, UNREACHABLE } from '../src/api.ts'
import { REVIEW_GUIDE, REVIEW_PATCH } from '../e2e/reviewFixture.mjs'

const hex = (seed: string) => seed.repeat(64 / seed.length)

const file = (name: string, kind: string, mime: string) =>
  ({ name, path: `files/${name}`, kind, mime, bytes: 4096, sha256: name })

const manifest = (over: Record<string, unknown> = {}) => ({
  id: hex('ab12'),
  repo: 'lumen-park',
  ownerTarget: 'lumen-park:oc',
  ownerHarness: 'opencode',
  title: 'Checkout flow prototype',
  createdAt: '2026-06-01T12:00:00Z',
  status: 'ready',
  files: [file('checkout.html', 'html', 'text/html')],
  widgets: [],
  ...over,
})

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Swap in a fake fetch for one call; returns what it was asked. */
async function withFetch<T>(
  reply: (url: string, init: RequestInit | undefined) => Response,
  run: () => Promise<T>,
): Promise<{ result: T; calls: Array<{ url: string; init?: RequestInit }> }> {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, init })
    return reply(url, init)
  }) as typeof fetch
  try {
    return { result: await run(), calls }
  } finally {
    globalThis.fetch = original
  }
}

describe('listArtifacts', () => {
  it('lists every artifact with same-origin credentials', async () => {
    const { result, calls } = await withFetch(() => jsonResponse({ artifacts: [manifest()] }), () => listArtifacts())
    assert.deepEqual(result, [manifest()])
    assert.equal(calls.length, 1)
    assert.equal(new URL(calls[0].url, 'http://localhost').pathname, '/api/artifacts')
    assert.equal(new URL(calls[0].url, 'http://localhost').search, '')
    assert.equal(calls[0].init?.credentials, 'same-origin')
  })

  it('scopes the listing to one repo', async () => {
    const { calls } = await withFetch(() => jsonResponse({ artifacts: [] }), () => listArtifacts('lumen-park'))
    const u = new URL(calls[0].url, 'http://localhost')
    assert.equal(u.pathname, '/api/artifacts')
    assert.equal(u.searchParams.get('repo'), 'lumen-park')
  })

  it('never sends a blank repo filter', async () => {
    const { calls } = await withFetch(() => jsonResponse({ artifacts: [] }), () => listArtifacts(''))
    assert.equal(new URL(calls[0].url, 'http://localhost').search, '')
  })

  it('reads a bare array as the listing too, and an empty or malformed body as none', async () => {
    const bare = await withFetch(() => jsonResponse([manifest()]), () => listArtifacts())
    assert.equal(bare.result.length, 1)
    const empty = await withFetch(() => jsonResponse({}), () => listArtifacts())
    assert.deepEqual(empty.result, [])
    const junk = await withFetch(() => jsonResponse({ artifacts: { nope: true } }), () => listArtifacts())
    assert.deepEqual(junk.result, [])
  })

  it('surfaces the server\'s reason on a rejected listing', async () => {
    await assert.rejects(
      () =>
        withFetch(() => jsonResponse({ detail: 'Invalid repository slug: x' }, 400), () => listArtifacts('x')).then(
          (r) => r.result,
        ),
      /Invalid repository slug/,
    )
  })

  it('reports a transient gateway failure as unreachable, not as a raw proxy page', async () => {
    // 502/503/504 are retried inside an 8s budget. Rather than sleep it away, move the
    // clock the budget is measured against: the first 502 is retried, and once the budget
    // is spent the readable message is what escapes, never the proxy's HTML.
    const realNow = Date.now
    let attempts = 0
    let clock = realNow()
    Date.now = () => clock
    try {
      await assert.rejects(
        () =>
          withFetch(
            () => {
              attempts += 1
              // Each answer lands later in the budget, as a slow retry would.
              clock += 4000
              return new Response('<html>bad gateway</html>', { status: 502 })
            },
            () => listArtifacts(),
          ).then((r) => r.result),
        (err: unknown) => err instanceof Error && err.message === UNREACHABLE,
      )
    } finally {
      Date.now = realNow
    }
    assert.ok(attempts >= 2, `a 502 must be retried (saw ${attempts} attempt(s))`)
  })

  it('does not let a network failure escape as a raw error', async () => {
    await assert.rejects(
      () =>
        withFetch(() => {
          throw new TypeError('Failed to fetch')
        }, () => listArtifacts()).then((r) => r.result),
      (err: unknown) => err instanceof Error && err.message === UNREACHABLE,
    )
  })
})

// Loaded at module scope: node:test's `describe` callback is not async, so the TSX
// component is compiled once here, before any suite is declared.
const { ArtifactsView } = (await loadTsx('src/views/ArtifactsView.tsx')) as Record<string, (p: never) => unknown>

describe('ArtifactsView (static render)', () => {
  const render = (props: Record<string, unknown>) => String(renderToStaticMarkup(createElement(ArtifactsView as never, props as never)))

  const htmlManifest = manifest({ id: hex('ab12') })
  const shotManifest = manifest({
    id: hex('cd34'),
    title: 'Order confirmation screen',
    createdAt: '2026-06-02T09:30:00Z',
    files: [file('confirm.png', 'png', 'image/png')],
  })
  const specManifest = manifest({
    id: hex('ef56'),
    repo: 'harbor-lane',
    title: 'Pricing spec',
    createdAt: '2026-06-03T18:00:00Z',
    files: [file('pricing.md', 'md', 'text/markdown')],
  })
  const seriesV1 = manifest({
    id: hex('a1a1'),
    title: 'Checkout flow',
    createdAt: '2026-06-01T12:00:00Z',
    files: [file('checkout-v1.html', 'html', 'text/html')],
  })
  const seriesV2 = manifest({
    id: hex('b2b2'),
    title: 'Checkout flow v2',
    createdAt: '2026-06-02T12:00:00Z',
    files: [file('checkout-v2.html', 'html', 'text/html')],
  })
  const seriesV3 = manifest({
    id: hex('c3c3'),
    title: 'Checkout flow v3',
    createdAt: '2026-06-04T12:00:00Z',
    files: [file('checkout-v3.html', 'html', 'text/html')],
  })
  const listing = [htmlManifest, shotManifest, specManifest]
  const noop = () => {}
  const base = { artifacts: listing, repo: null, selectedId: null, onRepoChange: noop, onSelect: noop, onClose: noop }
  // The row is its button: that is the clickable control, so that is what carries the testid.
  const rows = (html: string) => [...html.matchAll(/<button\b[^>]*data-testid="gallery-row"[^>]*>/g)]
  const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag)?.[1]

  it('lists every artifact as a row: title, repo, kind and age, newest first', () => {
    const html = render(base)
    assert.equal(rows(html).length, 3)
    const titles = rows(html).map((m) => /data-title="([^"]*)"/.exec(m[0])?.[1])
    assert.deepEqual(titles, ['Pricing spec', 'Order confirmation screen', 'Checkout flow prototype'])
    assert.match(html, /data-testid="gallery-row-kind">Spec</)
    assert.match(html, /data-testid="gallery-row-kind">Prototype</)
    assert.match(html, /data-testid="gallery-row-kind">Screenshot</)
    assert.match(html, /data-repo="lumen-park"/)
    assert.match(html, /data-repo="harbor-lane"/)
  })

  it('shows a lead display_name on the repo chip, while the filter key stays the canonical repo', () => {
    const leads = [
      {
        slug: 'lumen-park', lead: 'lead-lumen', repo: 'lumen-park', status: 'idle', summary: '', age: '',
        display_name: 'Lumen Park Studio',
      },
      { slug: 'harbor-lane', lead: 'lead-harbor', repo: 'harbor-lane', status: 'idle', summary: '', age: '' },
    ]
    const picked: Array<string | null> = []
    const html = render({ ...base, leads, onRepoChange: (r: string | null) => picked.push(r) })
    const options = [...html.matchAll(/<button\b[^>]*data-testid="gallery-repo-option"[^>]*>([\s\S]*?)<\/button>/g)]
    const textOf = (repo: string) => options.find((m) => attr(m[0], 'data-repo') === repo)?.[1].replace(/<[^>]+>/g, '').trim()
    // The visible label carries the display name; the unrenamed repo is untouched.
    assert.match(textOf('lumen-park') ?? '', /Lumen Park Studio/)
    assert.match(textOf('harbor-lane') ?? '', /harbor-lane/)
    assert.doesNotMatch(textOf('harbor-lane') ?? '', /Lumen/)
    // The key never changes: the option's data-repo is the canonical slug.
    assert.ok(options.some((m) => attr(m[0], 'data-repo') === 'lumen-park'))
    assert.ok(!options.some((m) => attr(m[0], 'data-repo') === 'Lumen Park Studio'))
  })

  it('shows only the one repo when filtered, and marks that option active', () => {
    const html = render({ ...base, repo: 'lumen-park' })
    assert.equal(rows(html).length, 2)
    assert.doesNotMatch(html, /Pricing spec/)
    const active = [...html.matchAll(/<button\b[^>]*data-testid="gallery-repo-option"[^>]*>/g)].filter((m) =>
      /\saria-pressed="true"/.test(m[0]),
    )
    assert.equal(active.length, 1)
    assert.equal(attr(active[0][0], 'data-repo'), 'lumen-park')
  })

  it('offers "All repos" plus each repo with a count', () => {
    const html = render(base)
    const options = [...html.matchAll(/<button\b[^>]*data-testid="gallery-repo-option"[^>]*>/g)]
    assert.deepEqual(
      options.map((m) => [attr(m[0], 'data-repo'), attr(m[0], 'data-count')]),
      [
        ['', '3'],
        ['harbor-lane', '1'],
        ['lumen-park', '2'],
      ],
    )
  })

  it('says so when there are no artifacts, and differently from a failed load', () => {
    const empty = render({ ...base, artifacts: [], repo: 'lumen-park' })
    assert.match(empty, /data-testid="gallery-empty"/)
    assert.doesNotMatch(empty, /data-testid="gallery-error"/)
    const failed = render({ ...base, error: UNREACHABLE })
    assert.match(failed, /data-testid="gallery-error"/)
    assert.doesNotMatch(failed, /data-testid="gallery-empty"/)
    assert.match(failed, /role="alert"/)
    assert.match(failed, /restarting/, 'the error says what happened in the founder\'s words')
  })

  it('marks the open row selected', () => {
    const html = render({ ...base, selectedId: shotManifest.id })
    const selected = rows(html).filter((m) => /\saria-current="true"/.test(m[0]))
    assert.equal(selected.length, 1)
    assert.equal(attr(selected[0][0], 'data-id'), shotManifest.id)
  })

  it('renders an HTML artifact ONLY inside SandboxedArtifactFrame', () => {
    const html = render({ ...base, selectedId: htmlManifest.id })
    assert.match(html, /data-testid="artifact-viewer"/)
    const frames = html.match(/<iframe\b[^>]*>/g) || []
    assert.equal(frames.length, 1, 'one frame for the one open artifact')
    assert.equal(attr(frames[0], 'sandbox'), 'allow-scripts')
    assert.doesNotMatch(frames[0], /\bsrc=/i, 'the frame is fed by srcDoc, not a fetchable src')
    assert.match(html, /data-testid="sandboxed-artifact-frame"/)
  })

  it('renders an image artifact with a plain same-origin img, never an iframe', () => {
    const html = render({ ...base, selectedId: shotManifest.id })
    assert.doesNotMatch(html, /<iframe/)
    const img = /<img\b[^>]*data-testid="artifact-viewer-image"[^>]*>/.exec(html)
    assert.ok(img, 'the image viewer renders an img')
    assert.equal(attr(img[0], 'src'), `/api/artifacts/${shotManifest.id}/files/confirm.png`)
    assert.equal(attr(img[0], 'alt'), 'Order confirmation screen')
    assert.equal(attr(img[0], 'referrerpolicy'), 'no-referrer')
    // Only this one image: nothing else in the listing leaks in as a source.
    assert.equal((html.match(/<img\b/g) || []).length, 1)
  })

  it('shows a text artifact as text, never as markup', () => {
    const html = render({
      ...base,
      artifacts: [specManifest],
      selectedId: specManifest.id,
      text: '<img src=x onerror=alert(1)><script>alert(2)</script>',
    })
    assert.doesNotMatch(html, /<script>alert/)
    assert.doesNotMatch(html, /<img src=x onerror/)
    assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/)
    assert.match(html, /data-testid="artifact-viewer-text"/)
  })

  it('gives the viewer a heading naming the artifact and a close control', () => {
    const html = render({ ...base, selectedId: shotManifest.id })
    const heading = /<h2\b[^>]*>([^<]*)<\/h2>/.exec(html)
    assert.ok(heading, 'the viewer has a heading')
    assert.equal(heading[1], 'Order confirmation screen')
    assert.match(html, /data-testid="artifact-viewer-close"/)
    assert.equal(attr(/<button\b[^>]*data-testid="artifact-viewer-close"[^>]*>/.exec(html)?.[0] || '', 'aria-label'), 'Close artifact')
  })

  it('separates the list from the viewer with a border, and only while they are side by side', () => {
    const listTag = (html: string) => /<section\b[^>]*data-testid="gallery-list"[^>]*>/.exec(html)?.[0] || ''
    const split = render({ ...base, selectedId: shotManifest.id })
    assert.match(attr(listTag(split), 'class') || '', /\bborder-r\b/)
    assert.match(attr(listTag(split), 'class') || '', /\bborder-border\b/)
    // The list alone has nothing on its right to be separated from.
    const alone = render(base)
    assert.doesNotMatch(attr(listTag(alone), 'class') || '', /\bborder-r\b/)
  })

  it('on a phone the detail has one way back, not a Back and a Close side by side', () => {
    // Both do the same thing (leave the artifact, keep the repo filter), so the second is a
    // duplicate control in a 390px bar.
    const narrow = render({ ...base, selectedId: shotManifest.id, narrow: true })
    assert.match(narrow, /data-testid="artifact-viewer-back"/)
    assert.doesNotMatch(narrow, /data-testid="artifact-viewer-close"/)
    // Split view keeps its Close: the list is showing, so there is no Back to duplicate.
    const split = render({ ...base, selectedId: shotManifest.id })
    assert.match(split, /data-testid="artifact-viewer-close"/)
    assert.doesNotMatch(split, /data-testid="artifact-viewer-back"/)
  })

  it('lists an artifact\'s files so a multi-file artifact is reachable file by file', () => {
    const multi = manifest({ id: hex('ab12'), files: [file('checkout.html', 'html', 'text/html'), file('notes.png', 'png', 'image/png')] })
    const html = render({ ...base, artifacts: [multi], selectedId: multi.id })
    const files = [...html.matchAll(/<button\b[^>]*data-testid="artifact-viewer-file"[^>]*>/g)]
    assert.deepEqual(
      files.map((m) => attr(m[0], 'data-file')),
      ['checkout.html', 'notes.png'],
    )
  })

  it('offers "Open review" in the viewer only for an artifact with a review file', () => {
    const reviewManifest = manifest({
      id: hex('9a8b'),
      title: 'Checkout review',
      files: [file('checkout.review.json', 'reviewjson', 'application/json')],
    })
    const open = render({ ...base, artifacts: [reviewManifest], selectedId: reviewManifest.id, onOpenReview: noop })
    const button = /<button\b[^>]*data-testid="artifact-viewer-open-review"[^>]*>([^<]*)<\/button>/.exec(open)
    assert.ok(button, 'the viewer offers Open review for a review artifact')
    assert.equal(button[1], 'Open review')
    assert.match(open, /data-testid="gallery-row-kind">Review</)
    // Without a handler, or on an artifact with no review file, the action is absent.
    assert.doesNotMatch(render({ ...base, artifacts: [reviewManifest], selectedId: reviewManifest.id }), /artifact-viewer-open-review/)
    assert.doesNotMatch(render({ ...base, selectedId: htmlManifest.id, onOpenReview: noop }), /artifact-viewer-open-review/)
  })

  it('shows a compact review card instead of raw JSON for a review artifact, with a primary Open review action', () => {
    const reviewManifest = manifest({
      id: hex('9a8b'),
      title: 'Checkout review',
      files: [file('checkout.review.json', 'reviewjson', 'application/json')],
    })
    const reviewText = JSON.stringify({
      guide: REVIEW_GUIDE,
      patch: REVIEW_PATCH,
      pr: { repo: 'acme/widgets', number: 42, head_sha: 'abc1234def5678abc1234def5678abc1234def56' },
    })
    const html = render({ ...base, artifacts: [reviewManifest], selectedId: reviewManifest.id, onOpenReview: noop, text: reviewText })
    assert.match(html, /data-testid="artifact-review-card"/)
    assert.doesNotMatch(html, /data-testid="artifact-viewer-text"/)
    assert.doesNotMatch(html, /<pre\b/)
    assert.match(html, /Checkout flow review/)
    assert.match(html, /Read the server request path first/)
    assert.match(html, /6 files/)
    assert.match(html, /acme\/widgets#42/)
    const primary = /<button\b[^>]*data-testid="artifact-review-card-open"[^>]*>([^<]*)<\/button>/.exec(html)
    assert.ok(primary, 'the review card offers its own Open review button')
    assert.equal(primary[1], 'Open review')
    assert.match(primary[0], /\bbg-primary\b/)

    // No PR in the file: the card simply omits the PR line.
    const noPr = render({
      ...base,
      artifacts: [reviewManifest],
      selectedId: reviewManifest.id,
      onOpenReview: noop,
      text: JSON.stringify({ guide: REVIEW_GUIDE, patch: REVIEW_PATCH }),
    })
    assert.match(noPr, /data-testid="artifact-review-card"/)
    assert.doesNotMatch(noPr, /artifact-review-card-pr/)
    // Malformed stored content is a readable alert, not raw JSON in a pre.
    const bad = render({ ...base, artifacts: [reviewManifest], selectedId: reviewManifest.id, text: '{not json' })
    assert.match(bad, /data-testid="artifact-review-card-error"/)
    assert.match(bad, /role="alert"/)
    assert.doesNotMatch(bad, /data-testid="artifact-viewer-text"/)
  })

  it('on a phone hides the viewer meta and keeps Open review touch-sized for a review artifact', () => {
    const reviewManifest = manifest({
      id: hex('9a8b'),
      title: 'Checkout review',
      files: [file('checkout.review.json', 'reviewjson', 'application/json')],
    })
    const diagramManifest = manifest({
      id: hex('7c6d'),
      title: 'Flow diagram',
      files: [file('flow.diagram.json', 'diagramjson', 'application/json')],
    })
    const reviewText = JSON.stringify({ guide: REVIEW_GUIDE, patch: REVIEW_PATCH })
    const phone = render({
      ...base,
      artifacts: [reviewManifest, diagramManifest],
      selectedId: reviewManifest.id,
      onOpenReview: noop,
      narrow: true,
      text: reviewText,
    })
    assert.doesNotMatch(phone, /data-testid="artifact-viewer-meta"/)
    const openTag = /<button\b[^>]*data-testid="artifact-viewer-open-review"[^>]*>/.exec(phone)?.[0] || ''
    assert.ok(openTag, 'the phone header keeps Open review')
    assert.match(openTag, /\bmax-sm:h-8\b/)
    // Desktop keeps the meta; a phone artifact that is neither annotatable nor a review keeps it too.
    const wide = render({
      ...base,
      artifacts: [reviewManifest],
      selectedId: reviewManifest.id,
      onOpenReview: noop,
      narrow: false,
      text: reviewText,
    })
    assert.match(wide, /data-testid="artifact-viewer-meta"/)
    const phoneDiagram = render({
      ...base,
      artifacts: [diagramManifest],
      selectedId: diagramManifest.id,
      narrow: true,
    })
    assert.match(phoneDiagram, /data-testid="artifact-viewer-meta"/)
  })

  it('renders no viewer, no frame and no image while nothing is selected', () => {
    const html = render(base)
    assert.doesNotMatch(html, /data-testid="artifact-viewer"/)
    assert.doesNotMatch(html, /<iframe/)
    assert.doesNotMatch(html, /<img/)
  })

  it('collapses a series to its newest entry with a version-count pill, leaving standalone rows unchanged', () => {
    const html = render({ ...base, artifacts: [...listing, seriesV1, seriesV2, seriesV3] })
    // The three versions collapse into one row; the three standalone artifacts stay three rows.
    assert.equal(rows(html).length, 4)
    const seriesRow = rows(html).find((m) => attr(m[0], 'data-id') === seriesV3.id)
    assert.ok(seriesRow, 'the collapsed row represents the newest version')
    assert.equal(attr(seriesRow![0], 'data-title'), 'Checkout flow v3')
    assert.equal(attr(seriesRow![0], 'data-version-count'), '3')
    assert.match(html, /data-testid="gallery-row-versions"[^>]*>3 versions</)
    assert.equal((html.match(/data-testid="gallery-row-versions"/g) || []).length, 1)
    for (const standalone of [htmlManifest, shotManifest, specManifest]) {
      assert.ok(rows(html).some((r) => attr(r[0], 'data-id') === standalone.id), standalone.title)
    }
  })

  it('gives a series viewer the compact version stepper and Go to newest, and marks the newest version', () => {
    const html = render({ ...base, artifacts: [seriesV1, seriesV2, seriesV3], selectedId: seriesV3.id })
    const seriesTag = /<div\b[^>]*data-testid="artifact-viewer-series"[^>]*>/.exec(html)?.[0] || ''
    assert.ok(seriesTag, 'the viewer header carries the series bar')
    assert.equal(attr(seriesTag, 'data-version'), '3')
    assert.equal(attr(seriesTag, 'data-version-count'), '3')
    assert.equal(attr(seriesTag, 'data-newest'), 'true')
    assert.match(html, /data-testid="artifact-viewer-version-label"[^>]*>v3 \/ 3</)
    const prev = /<button\b[^>]*data-testid="artifact-viewer-version-prev"[^>]*>/.exec(html)?.[0] || ''
    const next = /<button\b[^>]*data-testid="artifact-viewer-version-next"[^>]*>/.exec(html)?.[0] || ''
    const goNewest = /<button\b[^>]*data-testid="artifact-viewer-go-newest"[^>]*>/.exec(html)?.[0] || ''
    assert.ok(prev && next && goNewest)
    assert.doesNotMatch(prev, /\sdisabled=""/)
    assert.match(next, /\sdisabled=""/, 'there is no version newer than the newest')
    assert.match(goNewest, /\sdisabled=""/)
    assert.match(html, /data-testid="artifact-viewer-go-newest"[^>]*>Go to newest</)
    assert.doesNotMatch(html, /data-testid="artifact-viewer-older"/)
    const viewerTag = /<section\b[^>]*data-testid="artifact-viewer"[^>]*>/.exec(html)?.[0] || ''
    assert.equal(attr(viewerTag, 'data-id'), seriesV3.id)
    assert.equal(attr(viewerTag, 'data-version'), '3')
    assert.equal(attr(viewerTag, 'data-newest'), 'true')
  })

  it('marks an older version as not newest and offers Go to newest while the collapsed row stays selected', () => {
    const html = render({ ...base, artifacts: [seriesV1, seriesV2, seriesV3], selectedId: seriesV2.id })
    const seriesTag = /<div\b[^>]*data-testid="artifact-viewer-series"[^>]*>/.exec(html)?.[0] || ''
    assert.equal(attr(seriesTag, 'data-version'), '2')
    assert.equal(attr(seriesTag, 'data-version-count'), '3')
    assert.equal(attr(seriesTag, 'data-newest'), 'false')
    assert.match(html, /data-testid="artifact-viewer-version-label"[^>]*>v2 \/ 3</)
    assert.match(html, /data-testid="artifact-viewer-older"[^>]*>Older version</)
    const prev = /<button\b[^>]*data-testid="artifact-viewer-version-prev"[^>]*>/.exec(html)?.[0] || ''
    const next = /<button\b[^>]*data-testid="artifact-viewer-version-next"[^>]*>/.exec(html)?.[0] || ''
    const goNewest = /<button\b[^>]*data-testid="artifact-viewer-go-newest"[^>]*>/.exec(html)?.[0] || ''
    assert.doesNotMatch(prev, /\sdisabled=""/)
    assert.doesNotMatch(next, /\sdisabled=""/)
    assert.doesNotMatch(goNewest, /\sdisabled=""/)
    const viewerTag = /<section\b[^>]*data-testid="artifact-viewer"[^>]*>/.exec(html)?.[0] || ''
    assert.equal(attr(viewerTag, 'data-id'), seriesV2.id)
    assert.equal(attr(viewerTag, 'data-newest'), 'false')
    const selectedRows = rows(html).filter((m) => /\saria-current="true"/.test(m[0]))
    assert.equal(selectedRows.length, 1)
    assert.equal(attr(selectedRows[0][0], 'data-id'), seriesV3.id, 'the collapsed row still represents the newest version')
    // The older version is still HTML, so it still renders only in the sandboxed frame.
    assert.equal((html.match(/<iframe\b/g) || []).length, 1)
    assert.match(html, /sandbox="allow-scripts"/)

    // The oldest version has no previous version.
    const first = render({ ...base, artifacts: [seriesV1, seriesV2, seriesV3], selectedId: seriesV1.id })
    const prevFirst = /<button\b[^>]*data-testid="artifact-viewer-version-prev"[^>]*>/.exec(first)?.[0] || ''
    assert.match(prevFirst, /\sdisabled=""/)
  })

  it('gives the series stepper 36px phone touch targets and keeps it out of standalone viewers', () => {
    const html = render({ ...base, artifacts: [seriesV1, seriesV2, seriesV3], selectedId: seriesV2.id, narrow: true })
    const prev = /<button\b[^>]*data-testid="artifact-viewer-version-prev"[^>]*>/.exec(html)?.[0] || ''
    const next = /<button\b[^>]*data-testid="artifact-viewer-version-next"[^>]*>/.exec(html)?.[0] || ''
    const goNewest = /<button\b[^>]*data-testid="artifact-viewer-go-newest"[^>]*>/.exec(html)?.[0] || ''
    assert.match(prev, /max-sm:size-\[36px\]/)
    assert.match(next, /max-sm:size-\[36px\]/)
    assert.match(goNewest, /max-sm:h-\[36px\]/)
    // A standalone artifact behaves exactly as before: no stepper, no older badge.
    const standalone = render({ ...base, selectedId: shotManifest.id })
    assert.doesNotMatch(standalone, /data-testid="artifact-viewer-series"/)
    assert.doesNotMatch(standalone, /data-testid="artifact-viewer-go-newest"/)
  })
})

describe('ArtifactsView source: the viewer cannot render artifact HTML itself', () => {
  const source = readFileSync(new URL('../src/views/ArtifactsView.tsx', import.meta.url), 'utf8')
  it('has no markup-injection sink, no frame and no srcDoc of its own', () => {
    assert.doesNotMatch(source, /dangerouslySetInnerHTML/)
    assert.doesNotMatch(source, /\bsrcDoc=|\bsrcdoc=/i, 'only SandboxedArtifactFrame builds a srcDoc')
    assert.doesNotMatch(source, /<iframe/)
    assert.match(source, /<SandboxedArtifactFrame\b/)
  })
})

describe('ArtifactsView source: frame errors surface in the bar and draft only through the handoff', () => {
  // Errors arrive from the frame's postMessage, in an effect a static render never fires, so
  // the view's wiring is pinned on its source here, the parts on artifactErrorPanel.test.ts,
  // and the whole path in artifactsErrors.e2e.mjs.
  const source = readFileSync(new URL('../src/views/ArtifactsView.tsx', import.meta.url), 'utf8')
  // The viewer's header is a column: the bar row (title, errors pill, actions), then the
  // version stepper as a row of its own when the artifact is one of a series. The bar row
  // is found by its testid, so the pill is pinned to the row whatever the header wraps.
  const bar = /<div\b[^>]*data-testid="artifact-viewer-bar"[^>]*>/.exec(source)?.[0] || ''
  const barAt = source.indexOf('data-testid="artifact-viewer-bar"')
  const headerAt = source.lastIndexOf('<header', barAt)
  const headerEndAt = source.indexOf('</header>', barAt)
  // The whole header: its bar row and, under it, the optional version row.
  const header = barAt > 0 && headerEndAt > barAt ? source.slice(headerAt, headerEndAt) : ''
  // The bar row's own extent: where it opens to where the version row or the header ends.
  const barRow = barAt > 0 && headerEndAt > barAt ? source.slice(barAt, headerEndAt) : ''
  const viewer = /data-testid="artifact-viewer"[\s\S]*?<\/section>/.exec(source)?.[0] || ''
  const frames = source.match(/<(SandboxedArtifactFrame|ArtifactAnnotator)\b[\s\S]*?\/>/g) || []

  it('gives every surface that can mount the artifact frame a way to report its errors', () => {
    assert.ok(frames.length >= 2, 'the body and the annotator both render the frame')
    for (const tag of frames) assert.match(tag, /onArtifactError=\{/, `${tag.slice(0, 40)} would drop its errors`)
    assert.match(source, /onArtifactError=\{\(manifest, fileName, error\) => onFrameError\(manifest\.id, fileName, error\)\}/, 'the carousel too')
  })

  it('puts the pill in the bar and the list in a row of its own under it', () => {
    assert.ok(bar && header && viewer, 'the viewer and its bar are there')
    assert.ok(header.startsWith('<header'), 'the bar row belongs to the viewer header')
    // The bar row is the header's first child, and the version row, when there is one,
    // is a sibling under it rather than a neighbour inside it.
    assert.doesNotMatch(source.slice(headerAt, barAt), /data-testid="artifact-viewer-series"/, 'no version row above the bar')
    const seriesAt = header.indexOf('data-testid="artifact-viewer-series"')
    if (seriesAt > 0) assert.ok(seriesAt > header.indexOf('data-testid="artifact-viewer-bar"'), 'the version row is under the bar')
    assert.match(barRow, /errorsPanelPill\(/, 'the pill belongs in the bar')
    assert.match(bar, /\bh-9\b/, 'the bar keeps its single-row height')
    assert.doesNotMatch(header, /errorsPanelList\(/, 'the list would wrap the bar on a phone')
    const pillAt = barRow.indexOf('errorsPanelPill(')
    const seriesInBarAt = barRow.indexOf('data-testid="artifact-viewer-series"')
    assert.ok(pillAt > 0, 'the pill is rendered in the bar row')
    // Before the version row starts (when there is one) and before the bar closes.
    assert.ok(seriesInBarAt < 0 || pillAt < seriesInBarAt, 'the pill sits in the bar, above the version row')
    const closeTagAt = barRow.indexOf('data-testid="artifact-viewer-expand"')
    assert.ok(closeTagAt > 0 && pillAt < closeTagAt, 'the pill is rendered before the bar closes')
    const listAt = viewer.indexOf('errorsPanelList(')
    assert.ok(listAt > viewer.indexOf('</header>'), 'the list is a sibling after the bar')
    assert.match(viewer.slice(listAt - 120, listAt), /errorsOpenKey === /, 'only while it is open')
  })

  it('drafts the errors only through onSendArtifactErrors, and keeps the list to text', () => {
    assert.match(source, /drafted = onSendArtifactErrors\(manifest, fileName, errors\)/)
    assert.doesNotMatch(source, /dangerouslySetInnerHTML/, 'no error text may become markup')
    assert.doesNotMatch(source, /\/api\/answer|fetch\(/, 'the view never sends; it hands the draft to the app')
    assert.match(source, /if \(!drafted\) setErrorsUnownedKey\(key\)/, 'an owner that is not live turns Send off, with its reason')
  })
})

describe('ArtifactsView source: a text file that cannot be read says so', () => {
  // The read runs in an effect, which a static render never fires, so the hook's failure
  // path is pinned on its source here and on its behaviour in the gallery's e2e (a routed
  // 500 must show the server's reason).
  const source = readFileSync(new URL('../src/views/ArtifactsView.tsx', import.meta.url), 'utf8')
  const hook = /function useArtifactText\([\s\S]*?\n}\n/.exec(source)?.[0] || ''

  it('does not swallow the read failure into an empty pane', () => {
    assert.ok(hook, 'the text hook is there')
    assert.doesNotMatch(hook, /\.catch\(\(\) => \{/, 'a bare catch drops the reason on the floor')
    assert.match(hook, /\.catch\(\(err: unknown\) => \{[\s\S]*?error: err instanceof Error \? err\.message : String\(err\)/)
  })

  it('hands the error to the body, which shows it as an alert instead of an empty <pre>', () => {
    assert.match(source, /error: textError \} = useArtifactText\(/)
    assert.match(source, /textError=\{textError\}/)
    const body = /function ViewerBody\([\s\S]*?\n}\n/.exec(source)?.[0] || ''
    assert.ok(body, 'the body is there')
    const errorAt = body.indexOf('data-testid="artifact-viewer-error"')
    const preAt = body.indexOf('data-testid="artifact-viewer-text"')
    assert.ok(errorAt > 0 && preAt > 0, 'both the error and the text pane are rendered by the body')
    assert.ok(errorAt < preAt, 'the error is decided before the text pane, which would otherwise show empty')
    assert.match(body, /if \(textError\) \{[\s\S]*?role="alert"[\s\S]*?data-testid="artifact-viewer-error"/)
  })

  it('never shows an empty pane while a new file is still loading', () => {
    // The text of the previous file must not linger under the new one's name, and "Loading…"
    // must show until it arrives: a keyed state that does not match reads as loading.
    assert.match(hook, /if \(state\.key !== key\) return \{ text: null, loading: true, error: null \}/)
    assert.match(hook, /setState\(\{ key, text: null, loading: true, error: null \}\)/, 'a retry clears the last error')
  })
})
