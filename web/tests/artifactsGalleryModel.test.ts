/**
 * The artifact gallery's pure model: what the `#/artifacts` list shows for one
 * `/api/artifacts` listing, per repo.
 *
 * The listing is the server's manifest array (`GET /api/artifacts[?repo=]`).
 * The model never trusts it: a manifest that is not shaped like one, or an id
 * that is not opaque hex, is dropped rather than rendered, and a file is only
 * ever shown by the kind the server sniffed from its bytes.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  ARTIFACT_ID_RE,
  ARTIFACT_KINDS,
  REVIEW_JSON_KIND,
  artifactFileLabel,
  artifactKindLabel,
  buildArtifactsGallery,
  galleryRepoOptions,
  gallerySummary,
  hasReviewFile,
  isViewableFile,
  normalizeRepoFilter,
  primaryArtifactFile,
  viewerFile,
  type ArtifactManifest,
} from '../src/lib/artifactsGallery.ts'

const hex = (seed: string, n = 64) => (seed.repeat(Math.ceil(n / seed.length)) + seed).slice(0, n).replace(/[^0-9a-f]/g, '0')

const manifest = (over: Partial<ArtifactManifest> & { id?: string } = {}): ArtifactManifest =>
  ({
    id: hex('ab12'),
    repo: 'lumen-park',
    ownerTarget: 'lumen-park:oc',
    ownerHarness: 'opencode',
    title: 'Checkout flow prototype',
    createdAt: '2026-06-01T12:00:00Z',
    status: 'ready',
    files: [
      { name: 'checkout.html', path: 'files/1', kind: 'html', mime: 'text/html', bytes: 1200, sha256: '1' },
    ],
    widgets: [],
    ...over,
  }) as ArtifactManifest

const png = (name: string) => ({ name, path: `files/${name}`, kind: 'png', mime: 'image/png', bytes: 90, sha256: name })

describe('normalizeRepoFilter', () => {
  it('treats blank as "every repo" and trims what it keeps', () => {
    assert.equal(normalizeRepoFilter(''), null)
    assert.equal(normalizeRepoFilter('   '), null)
    assert.equal(normalizeRepoFilter(null), null)
    assert.equal(normalizeRepoFilter(undefined), null)
    assert.equal(normalizeRepoFilter('  lumen-park '), 'lumen-park')
  })

  it('refuses a value that is not a repository slug (the server would 400 on it)', () => {
    // The server's slug rule: starts alnum, then alnum . _ -, at most 64 chars.
    assert.equal(normalizeRepoFilter('../etc'), null)
    assert.equal(normalizeRepoFilter('a/b'), null)
    assert.equal(normalizeRepoFilter('-lead'), null)
    assert.equal(normalizeRepoFilter('x'.repeat(65)), null)
    assert.equal(normalizeRepoFilter('a.b_c-1'), 'a.b_c-1')
  })
})

describe('buildArtifactsGallery', () => {
  it('is newest first, tie-broken by id, so the order never depends on the server', () => {
    const a = manifest({ id: hex('aa'), createdAt: '2026-06-01T10:00:00Z', title: 'older' })
    const b = manifest({ id: hex('bb'), createdAt: '2026-06-02T10:00:00Z', title: 'newer' })
    const c = manifest({ id: hex('cc'), createdAt: '2026-06-01T10:00:00Z', title: 'same time, later id' })
    const g = buildArtifactsGallery([a, b, c], { repo: null })
    assert.deepEqual(
      g.rows.map((r) => r.manifest.title),
      ['newer', 'same time, later id', 'older'],
    )
  })

  it('filters by repo, and the repo choices still cover every repository', () => {
    const listing = [manifest({ id: hex('aa'), repo: 'lumen-park' }), manifest({ id: hex('bb'), repo: 'harbor-lane' })]
    const g = buildArtifactsGallery(listing, { repo: 'harbor-lane' })
    assert.deepEqual(g.rows.map((r) => r.manifest.repo), ['harbor-lane'])
    assert.deepEqual(galleryRepoOptions(g.all).map((o) => o.repo), ['', 'harbor-lane', 'lumen-park'])
  })

  it('offers every repo, sorted, with a count, when no filter is set', () => {
    const g = buildArtifactsGallery(
      [
        manifest({ id: hex('aa'), repo: 'zeta-line' }),
        manifest({ id: hex('bb'), repo: 'lumen-park' }),
        manifest({ id: hex('cc'), repo: 'lumen-park' }),
      ],
      { repo: null },
    )
    assert.deepEqual(galleryRepoOptions(g.all), [
      { repo: '', count: 3 },
      { repo: 'lumen-park', count: 2 },
      { repo: 'zeta-line', count: 1 },
    ])
    assert.equal(g.total, 3)
  })

  it('offers the same repo choices while a filter is active, so one repo leads to the next', () => {
    // The options come from the whole listing, never from the rows a filter left behind:
    // otherwise filtering to one repository would hide every other one for good.
    const listing = [
      manifest({ id: hex('aa'), repo: 'lumen-park' }),
      manifest({ id: hex('bb'), repo: 'lumen-park' }),
      manifest({ id: hex('cc'), repo: 'harbor-lane' }),
    ]
    const g = buildArtifactsGallery(listing, { repo: 'lumen-park' })
    assert.equal(g.rows.length, 2)
    assert.deepEqual(galleryRepoOptions(g.all), [
      { repo: '', count: 3 },
      { repo: 'harbor-lane', count: 1 },
      { repo: 'lumen-park', count: 2 },
    ])
  })

  it('counts across repos as `total`, so a filtered list can say "3 of 5"', () => {
    const all = [
      manifest({ id: hex('aa'), repo: 'lumen-park' }),
      manifest({ id: hex('bb'), repo: 'lumen-park' }),
      manifest({ id: hex('cc'), repo: 'harbor-lane' }),
      manifest({ id: hex('dd'), repo: 'harbor-lane' }),
      manifest({ id: hex('ee'), repo: 'harbor-lane' }),
    ]
    const g = buildArtifactsGallery(all, { repo: 'lumen-park' })
    assert.equal(g.rows.length, 2)
    assert.equal(g.total, 5)
  })

  it('drops anything that is not a well-shaped manifest instead of rendering it', () => {
    const good = manifest({ id: hex('ab12') })
    const bad: unknown[] = [
      null,
      undefined,
      'a string',
      42,
      {},
      manifest({ id: 'not-hex' }),
      manifest({ id: 'abc' }),
      manifest({ id: hex('ab12').toUpperCase() }),
      manifest({ repo: '' }),
      manifest({ title: undefined as unknown as string }),
      manifest({ createdAt: 123 as unknown as string }),
      // A `files` that is not an array is a malformed manifest. (An empty array is not:
      // that is a real artifact with nothing to show, kept below.)
      manifest({ files: 'checkout.html' }),
    ]
    const g = buildArtifactsGallery([bad[0], good, ...bad.slice(1)] as unknown[], { repo: null })
    assert.equal(g.rows.length, 1)
    assert.equal(g.rows[0].manifest.id, good.id)
  })

  it('keeps an artifact whose files are all unusable, so the viewer can say so', () => {
    const g = buildArtifactsGallery([manifest({ files: [] })], { repo: null })
    assert.equal(g.rows.length, 1)
    assert.equal(primaryArtifactFile(g.rows[0].manifest), null)
  })

  it('admits each file on its own, so one bad file never costs the whole artifact', () => {
    const m = manifest({ files: [null, 7, { name: 'x' }, png('ok.png')] })
    const g = buildArtifactsGallery([m], { repo: null })
    assert.equal(g.rows.length, 1)
    // `null`, `7` are not files and go; a bare name and the png are files and stay.
    assert.deepEqual(
      g.rows[0].manifest.files.map((f) => f.name),
      ['x', 'ok.png'],
    )
  })

  it('keeps the manifests it was given untouched', () => {
    const a = manifest({ id: hex('aa') })
    const before = JSON.stringify(a)
    buildArtifactsGallery([a], { repo: null })
    assert.equal(JSON.stringify(a), before)
  })

  it('takes a missing or malformed listing as empty', () => {
    assert.equal(buildArtifactsGallery(undefined as unknown as ArtifactManifest[], { repo: null }).rows.length, 0)
    assert.equal(buildArtifactsGallery(null as unknown as ArtifactManifest[], { repo: null }).rows.length, 0)
    assert.equal(buildArtifactsGallery('nope' as unknown as ArtifactManifest[], { repo: null }).rows.length, 0)
  })

  it('names the one row that is open, by id, when that id is in the list', () => {
    const a = manifest({ id: hex('aa') })
    const b = manifest({ id: hex('bb') })
    const g = buildArtifactsGallery([a, b], { repo: null, selectedId: b.id })
    assert.equal(g.selected?.manifest.id, b.id)
    assert.equal(g.rows.find((r) => r.selected)?.manifest.id, b.id)
    // Not in the list (other repo, or gone): nothing is selected, and nothing throws.
    const missing = buildArtifactsGallery([a], { repo: null, selectedId: hex('ff') })
    assert.equal(missing.selected, null)
    assert.equal(missing.rows.some((r) => r.selected), false)
  })

  it('does not select a row the repo filter hid', () => {
    const a = manifest({ id: hex('aa'), repo: 'lumen-park' })
    const b = manifest({ id: hex('bb'), repo: 'harbor-lane' })
    const g = buildArtifactsGallery([a, b], { repo: 'lumen-park', selectedId: b.id })
    assert.equal(g.selected, null)
  })
})

describe('primaryArtifactFile', () => {
  it('prefers the one file that can be viewed: HTML, then an image, then text', () => {
    const html = { name: 'a.html', path: 'files/a', kind: 'html', mime: 'text/html', bytes: 1, sha256: 'a' }
    const text = { name: 'b.md', path: 'files/b', kind: 'md', mime: 'text/markdown', bytes: 1, sha256: 'b' }
    const image = png('c.png')
    assert.equal(primaryArtifactFile(manifest({ files: [text, image, html] }))?.name, 'a.html')
    assert.equal(primaryArtifactFile(manifest({ files: [text, image] }))?.name, 'c.png')
    assert.equal(primaryArtifactFile(manifest({ files: [text] }))?.name, 'b.md')
  })

  it('keeps the file order among equals', () => {
    const first = png('one.png')
    const second = png('two.png')
    assert.equal(primaryArtifactFile(manifest({ files: [second, first] }))?.name, 'two.png')
  })

  it('refuses a file whose name could escape the store, wherever the manifest came from', () => {
    // The guard sits where a file becomes a request, not only at parse time: a manifest
    // handed straight to the picker is checked all the same.
    const evil = (name: string) => ({ name, path: 'files/x', kind: 'png', mime: 'image/png', bytes: 1, sha256: 'x' })
    for (const name of ['../secret.png', 'a/b.png', '..\\b.png', '', '.', '..']) {
      assert.equal(primaryArtifactFile(manifest({ files: [evil(name)] })), null, `must refuse ${JSON.stringify(name)}`)
      assert.equal(viewerFile(manifest({ files: [evil(name)] }), name), null, `viewerFile must refuse ${JSON.stringify(name)}`)
    }
    assert.equal(primaryArtifactFile(manifest({ files: [evil('c.png')] }))?.name, 'c.png')
  })

  it('takes the first file of a multi-file artifact and exposes the rest', () => {
    const shot = png('shot.png')
    const proto = { name: 'p.html', path: 'files/p', kind: 'html', mime: 'text/html', bytes: 1, sha256: 'p' }
    const m = manifest({ files: [shot, proto] })
    assert.equal(primaryArtifactFile(m)?.name, 'p.html')
    assert.equal(m.files.length, 2)
  })
})

describe('viewerFile', () => {
  const shot = png('shot.png')
  const proto = { name: 'p.html', path: 'files/p', kind: 'html', mime: 'text/html', bytes: 1, sha256: 'p' }
  const notes = { name: 'n.md', path: 'files/n', kind: 'md', mime: 'text/markdown', bytes: 1, sha256: 'n' }
  const dot = { name: 'd.dot', path: 'files/d', kind: 'dot', mime: 'text/vnd.graphviz', bytes: 1, sha256: 'd' }
  const weird = { name: 'w.bin', path: 'files/w', kind: 'bin', mime: 'application/octet-stream', bytes: 1, sha256: 'w' }
  const m = () => manifest({ files: [shot, proto, notes, dot, weird] })

  it('finds a file by the name the user picked, only within this manifest', () => {
    assert.equal(viewerFile(m(), 'shot.png')?.name, 'shot.png')
    assert.equal(viewerFile(m(), 'n.md')?.name, 'n.md')
  })

  it('falls back to the primary when the picked name is not this artifact\'s', () => {
    // A stale or foreign name must not blank the viewer: the route already names the
    // artifact, so it opens on the file it can show.
    assert.equal(viewerFile(m(), null)?.name, 'p.html')
    assert.equal(viewerFile(m(), undefined)?.name, 'p.html')
    assert.equal(viewerFile(m(), 'nope.png')?.name, 'p.html')
    assert.equal(viewerFile(manifest({ files: [] }), null), null)
  })

  it('does not open a file the viewer cannot show, even when it is the one picked', () => {
    // An unknown kind stays reachable in the file list but never becomes the shown file.
    assert.equal(viewerFile(m(), 'w.bin')?.name, 'p.html')
  })
})

describe('labels', () => {
  it('names each server kind in the founder\'s words', () => {
    assert.equal(artifactKindLabel('html'), 'Prototype')
    assert.equal(artifactKindLabel('png'), 'Screenshot')
    assert.equal(artifactKindLabel('jpeg'), 'Screenshot')
    assert.equal(artifactKindLabel('webp'), 'Screenshot')
    assert.equal(artifactKindLabel('gif'), 'Screenshot')
    assert.equal(artifactKindLabel('md'), 'Spec')
    assert.equal(artifactKindLabel('txt'), 'Text')
    assert.equal(artifactKindLabel('mmd'), 'Diagram')
    assert.equal(artifactKindLabel('dot'), 'Diagram')
    assert.equal(artifactKindLabel('svg'), 'Diagram')
    assert.equal(artifactKindLabel('reviewjson'), 'Review')
    assert.equal(artifactKindLabel('whatever'), 'File')
  })

  it('labels a file by kind and a readable size', () => {
    const notes = { name: 'n.md', path: 'files/n', kind: 'md', mime: 'text/markdown', bytes: 4096, sha256: 'n' }
    assert.equal(artifactFileLabel(png('shot.png')), 'Screenshot · 90 B')
    assert.equal(artifactFileLabel({ ...png('shot.png'), bytes: 2048 }), 'Screenshot · 2.0 KB')
    assert.equal(artifactFileLabel({ ...notes, bytes: 3_500_000 }), 'Spec · 3.3 MB')
    // A zero-byte file says its kind and skips the size, rather than "0 B".
    assert.equal(artifactFileLabel({ name: 'w.bin', path: 'files/w', kind: 'bin', mime: '', bytes: 0, sha256: 'w' }), 'File')
  })

  it('summarises a row: kind, then files and age as they grow', () => {
    const now = Date.parse('2026-06-01T13:00:00Z')
    const proto = { name: 'p.html', path: 'files/p', kind: 'html', mime: 'text/html', bytes: 1, sha256: 'p' }
    // One file: just what it is, and how old.
    assert.equal(gallerySummary(manifest({ createdAt: '2026-06-01T12:00:00Z' }), now), 'Prototype · 1h')
    // Several files: every kind once, then the count.
    const multi = manifest({ createdAt: '2026-06-01T12:00:00Z', files: [png('a.png'), png('b.png'), proto] })
    assert.equal(gallerySummary(multi, now), 'Screenshot, Prototype · 3 files · 1h')
    const kinds = manifest({ files: [png('a.png'), png('b.png')] })
    assert.equal(gallerySummary(kinds, now), 'Screenshot · 2 files · 1h')
    // Nothing to show yet still reads as a row.
    assert.equal(gallerySummary(manifest({ files: [] }), now), 'No files · 1h')
  })

  it('omits the age of a time it cannot read', () => {
    assert.equal(gallerySummary(manifest({ createdAt: 'not a date' }), Date.now()), 'Prototype')
  })
})

describe('ARTIFACT_ID_RE', () => {
  it('is exactly the server\'s opaque id shape', () => {
    assert.match(hex('ab12'), ARTIFACT_ID_RE)
    assert.doesNotMatch(hex('ab12').slice(63), ARTIFACT_ID_RE)
    assert.doesNotMatch(hex('ab12') + '0', ARTIFACT_ID_RE)
    assert.doesNotMatch(`${hex('ab12')}/files/x`, ARTIFACT_ID_RE)
    assert.doesNotMatch('ABCD'.repeat(16), ARTIFACT_ID_RE)
  })
})

describe('review artifacts', () => {
  const reviewFile = (name = 'checkout.review.json') => ({
    name,
    path: `files/${name}`,
    kind: REVIEW_JSON_KIND,
    mime: 'application/json',
    bytes: 2048,
    sha256: name,
  })

  it('advertises the review kind, labels it Review, and treats it as viewable text', () => {
    assert.ok((ARTIFACT_KINDS as readonly string[]).includes(REVIEW_JSON_KIND))
    assert.equal(REVIEW_JSON_KIND, 'reviewjson')
    assert.equal(artifactKindLabel(REVIEW_JSON_KIND), 'Review')
    assert.equal(isViewableFile(reviewFile()), true)
  })

  it('detects a manifest that carries a stored review file', () => {
    assert.equal(hasReviewFile(manifest({ files: [reviewFile()] })), true)
    assert.equal(hasReviewFile(manifest({ files: [png('shot.png'), reviewFile()] })), true)
    assert.equal(hasReviewFile(manifest({ files: [png('shot.png')] })), false)
    assert.equal(hasReviewFile(manifest({ files: [] })), false)
    // The same name guard as every viewer request: a traversal name is not a review.
    assert.equal(hasReviewFile(manifest({ files: [reviewFile('../evil.review.json')] })), false)
  })

  it('opens the review file as the primary when it is the only file', () => {
    const item = manifest({ files: [reviewFile()] })
    assert.equal(primaryArtifactFile(item)?.kind, REVIEW_JSON_KIND)
    assert.equal(primaryArtifactFile(item)?.name, 'checkout.review.json')
  })
})

describe('video artifacts', () => {
  const videoFile = (name: string, kind: string) => ({
    name,
    path: `files/${name}`,
    kind,
    mime: kind === 'webm' ? 'video/webm' : kind === 'mov' ? 'video/quicktime' : 'video/mp4',
    bytes: 1234,
    sha256: name,
  })

  it('advertises the three video kinds and labels them Video', () => {
    for (const kind of ['mp4', 'webm', 'mov']) {
      assert.ok((ARTIFACT_KINDS as readonly string[]).includes(kind), kind)
      assert.equal(artifactKindLabel(kind), 'Video')
    }
  })

  it('treats mp4, webm and mov as viewable files and opens them after images', () => {
    for (const kind of ['mp4', 'webm', 'mov']) {
      const item = manifest({ files: [videoFile(`clip.${kind}`, kind)] })
      assert.equal(isViewableFile(item.files[0]), true)
      assert.equal(primaryArtifactFile(item)?.name, `clip.${kind}`)
    }
    const shot = png('shot.png')
    const clip = videoFile('clip.webm', 'webm')
    assert.equal(primaryArtifactFile(manifest({ files: [clip, shot] }))?.name, 'shot.png')
    assert.equal(primaryArtifactFile(manifest({ files: [clip, shot] }))?.kind, 'png')
  })
})
