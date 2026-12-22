/**
 * Published artifacts in the Inbox's Discussions & Artifacts section.
 *
 * A published `/api/artifacts` item with `status: "ready"` is something the
 * founder has not looked at yet, so it is listed beside the inline session
 * widgets and counts toward the section badge. Done/Dismiss is a client-side
 * mark, persisted by artifact id: the row leaves the Inbox, the artifact stays
 * in `#/artifacts`, and nothing is written server-side.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'
import {
  publishedArtifactKey,
  buildPublishedArtifactItems,
  buildHomeInboxData,
  findHomeInboxSelection,
  defaultHomeInboxSelection,
  artifactKey,
  updateKey,
  HOME_INBOX_SECTION_LABELS,
} from '../src/inbox/inboxUnifiedModel.ts'
import {
  ARTIFACT_REVIEWED_KEY,
  artifactPaneWidth,
  ARTIFACT_PANE_CHOICES,
  loadReviewedArtifacts,
  saveReviewedArtifacts,
  ULTRA_PX,
} from '../src/lib/feedDock.ts'
import type { ArtifactManifest } from '../src/lib/artifactsGallery.ts'
import type { QueueItem } from '../src/types.ts'

const { UnifiedInboxList } = (await loadTsx('src/inbox/UnifiedInboxList.tsx')) as {
  UnifiedInboxList: (p: never) => unknown
}

const hex = (n: number) => n.toString(16).padStart(64, '0')

const manifest = (over: Partial<ArtifactManifest> & { id: string }): ArtifactManifest => ({
  id: over.id,
  repo: 'repo-one',
  ownerTarget: 'repo-one:oc',
  ownerHarness: 'opencode',
  title: 'Checkout flow',
  createdAt: '2026-06-01T12:00:00Z',
  status: 'ready',
  files: [{ name: 'index.html', path: 'files/x', kind: 'html', mime: 'text/html', bytes: 10, sha256: 'x' }],
  widgets: [],
  ...over,
})

const memoryStorage = (init: Record<string, string> = {}) => {
  const map = new Map(Object.entries(init))
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    dump: () => Object.fromEntries(map),
  }
}

const gate = (id: string): QueueItem => ({
  id,
  title: `Gate ${id}`,
  subtitle: '',
  detail: '',
  section: 'NEEDS YOU',
  needs_you: true,
  ask: `Question ${id}`,
  ask_headline: `Gate ${id}`,
})

const withPublished = (artifacts: ArtifactManifest[], reviewed: ReadonlySet<string> = new Set()) =>
  buildHomeInboxData({ needs: [], artifacts, reviewedArtifacts: reviewed })

describe('published artifacts in the Inbox', () => {
  it('lists a ready artifact beside the session widgets and counts it in the badge', () => {
    const data = withPublished([manifest({ id: hex(1) })])
    assert.equal(data.artifacts.length, 1)
    assert.equal(data.artifacts[0].kind, 'published')
    assert.equal(data.artifacts[0].key, publishedArtifactKey(hex(1)))
    assert.equal(data.artifacts[0].title, 'Checkout flow')
    assert.equal(data.artifacts[0].targetName, 'repo-one:oc')
  })

  it('drops artifacts that are not ready', () => {
    const data = withPublished([
      manifest({ id: hex(1), status: 'draft' }),
      manifest({ id: hex(2), status: '' }),
      manifest({ id: hex(3), status: 'READY' }),
    ])
    // Case-insensitive like the server's slug rules; a blank status is not "ready".
    assert.deepEqual(
      data.artifacts.map((a) => a.key),
      [publishedArtifactKey(hex(3))],
    )
  })

  it('drops manifests that are not shaped like one, as the gallery does', () => {
    const bad = { id: 'not-hex', repo: 'repo-one', title: 'x', createdAt: 'now', status: 'ready', files: [] }
    const data = withPublished([bad as unknown as ArtifactManifest, manifest({ id: hex(4) })])
    assert.deepEqual(
      data.artifacts.map((a) => a.key),
      [publishedArtifactKey(hex(4))],
    )
  })

  it('leaves a reviewed artifact out of the Inbox', () => {
    const data = withPublished([manifest({ id: hex(1) }), manifest({ id: hex(2) })], new Set([hex(1)]))
    assert.deepEqual(
      data.artifacts.map((a) => a.key),
      [publishedArtifactKey(hex(2))],
    )
  })

  it('keeps inline session widgets in the same section, ahead of published artifacts', () => {
    const data = buildHomeInboxData({
      needs: [],
      artifacts: [manifest({ id: hex(1) })],
      sessions: [
        {
          targetName: 'repo-one:oc',
          sessionId: 's1',
          harness: 'opencode',
          repo: 'repo-one',
          label: 'A session',
          messages: [
            {
              id: 'm1',
              role: 'assistant',
              text: 'hi',
              widgets: [{ widget: { kind: 'table', title: 'T', columns: [], rows: [] } }],
            } as never,
          ],
        },
      ],
    })
    assert.deepEqual(
      data.artifacts.map((a) => a.kind),
      ['artifact', 'published'],
    )
  })

  it('orders published artifacts newest first', () => {
    const data = withPublished([
      manifest({ id: hex(1), createdAt: '2026-06-01T12:00:00Z' }),
      manifest({ id: hex(2), createdAt: '2026-06-03T12:00:00Z' }),
      manifest({ id: hex(3), createdAt: '2026-06-02T12:00:00Z' }),
    ])
    assert.deepEqual(
      data.artifacts.map((a) => a.key),
      [publishedArtifactKey(hex(2)), publishedArtifactKey(hex(3)), publishedArtifactKey(hex(1))],
    )
  })

  it('dedupes a listing that repeats an id', () => {
    const data = withPublished([manifest({ id: hex(1) }), manifest({ id: hex(1) })])
    assert.equal(data.artifacts.length, 1)
  })

  it('resolves a published selection by its key, as its own kind', () => {
    const data = withPublished([manifest({ id: hex(1) })])
    const sel = findHomeInboxSelection(data, publishedArtifactKey(hex(1)))
    // Its own kind, not `artifact`: a published file set opens in the side pane, a session
    // widget opens in the reading pane.
    assert.equal(sel.kind, 'published')
    assert.equal(sel.item.kind, 'published')
    assert.equal(sel.item.artifactId, hex(1))
    // An `artifact:` key never matches a published row, and an unknown id resolves to none.
    assert.equal(findHomeInboxSelection(data, `artifact:${hex(1)}`).kind, 'none')
    assert.equal(findHomeInboxSelection(data, publishedArtifactKey(hex(2))).kind, 'none')
  })

  it('orders a built list newest first', () => {
    const rows = buildPublishedArtifactItems([manifest({ id: hex(1) }), manifest({ id: hex(2), createdAt: '2026-06-05T00:00:00Z' })])
    assert.equal(rows[0].key, publishedArtifactKey(hex(2)))
  })

  it('never makes a published artifact the default selection: a pane opens only on purpose', () => {
    // A default selection would open the side-by-side Artifact pane unprompted, taking the
    // workspace beside a session the founder is reading. So the default skips published
    // rows entirely, even when they are all the Inbox has, and even ahead of an older update.
    const newest = manifest({ id: hex(9), createdAt: '2026-06-09T00:00:00Z' })
    const alone = withPublished([newest])
    assert.equal(defaultHomeInboxSelection(alone), null)
    const withUpdate = buildHomeInboxData({
      needs: [],
      artifacts: [newest],
      feed: [{ id: 'u1', kind: 'shipped', title: 'Shipped', meta: 'Shipped', age: '1m', ts: 1, preview: '' }],
    })
    assert.equal(defaultHomeInboxSelection(withUpdate), updateKey('u1'))
    // A session widget is still the default, as before.
    const withWidget = buildHomeInboxData({
      needs: [],
      artifacts: [newest],
      sessions: [
        {
          targetName: 'repo-one:oc', sessionId: 's1', harness: 'opencode', repo: 'repo-one', label: 'A session',
          messages: [{ id: 'm1', role: 'assistant', text: 'hi', widgets: [{ widget: { kind: 'table', title: 'T', columns: [], rows: [] } } as never] } as never],
        },
      ],
    })
    assert.equal(defaultHomeInboxSelection(withWidget), artifactKey('repo-one:oc', 'm1'))
    // Inbox badge counts both kinds, so the founder still sees the artifact waiting.
    assert.equal(withUpdate.artifacts.length, 1)
  })

  it('renders a published row with a Done action in the Discussions & Artifacts section', () => {
    const data = withPublished([manifest({ id: hex(1) })])
    const html = renderToStaticMarkup(
      createElement(UnifiedInboxList as never, {
        data,
        selected: { kind: 'none', key: null, item: null },
        todayLabel: 'Today',
        answeredOpen: false,
        onToggleAnswered: () => {},
        withdrawnOpen: false,
        onToggleWithdrawn: () => {},
        onDismissWithdrawn: () => {},
        onSelect: () => {},
        onDoneArtifact: () => {},
      } as never),
    )
    const section = html.slice(html.indexOf('data-testid="inbox-section-discussions"'), html.indexOf('data-testid="inbox-section-briefings"'))
    assert.match(section, new RegExp(`data-testid="inbox-published-artifact-row"[^>]*data-key="${publishedArtifactKey(hex(1))}"`))
    const doneTag = /<button[^>]*data-testid="inbox-artifact-done"[^>]*>/.exec(section)?.[0] ?? ''
    assert.ok(doneTag, 'the row renders a Done button')
    // A 36px tap target on the phone tier.
    assert.match(doneTag, /max-md:h-\[36px\]/)
    assert.match(section, />Checkout flow</)
    assert.match(section, /Discussions &amp; Artifacts/)
    // The badge counts the published row.
    const badge = /data-testid="inbox-section-discussions".*?<h2[^>]*>.*?<\/h2>\s*<[^>]*>\s*(\d+)\s*</.exec(html)
    assert.ok(badge, 'the section badge is rendered')
    assert.equal(badge[1], '1')
    assert.equal(HOME_INBOX_SECTION_LABELS.discussions, 'Discussions & Artifacts')
  })

  it('renders no Done action and no row once the artifact is reviewed', () => {
    const data = withPublished([manifest({ id: hex(1) })], new Set([hex(1)]))
    const html = renderToStaticMarkup(
      createElement(UnifiedInboxList as never, {
        data,
        selected: { kind: 'none', key: null, item: null },
        todayLabel: 'Today',
        answeredOpen: false,
        onToggleAnswered: () => {},
        withdrawnOpen: false,
        onToggleWithdrawn: () => {},
        onDismissWithdrawn: () => {},
        onSelect: () => {},
        onDoneArtifact: () => {},
      } as never),
    )
    assert.doesNotMatch(html, /data-testid="inbox-published-artifact-row"/)
    assert.doesNotMatch(html, /data-testid="inbox-artifact-done"/)
  })
})

describe('reviewed artifact persistence', () => {
  it('starts empty with nothing stored and on unreadable storage', () => {
    assert.equal(loadReviewedArtifacts(memoryStorage()).size, 0)
    assert.equal(loadReviewedArtifacts(null).size, 0)
    const throwing = { getItem: () => { throw new Error('denied') } }
    assert.equal(loadReviewedArtifacts(throwing as never).size, 0)
  })

  it('round-trips a reviewed id through localStorage under one key', () => {
    const storage = memoryStorage()
    saveReviewedArtifacts(new Set([hex(1), hex(2)]), storage)
    const raw = storage.getItem(ARTIFACT_REVIEWED_KEY)
    assert.ok(raw, 'the set was written')
    assert.deepEqual([...loadReviewedArtifacts(storage)].sort(), [hex(1), hex(2)].sort())
  })

  it('reads only well-shaped ids and ignores junk', () => {
    const storage = memoryStorage({ [ARTIFACT_REVIEWED_KEY]: JSON.stringify([hex(1), 'nope', 42, null, hex(2)]) })
    assert.deepEqual([...loadReviewedArtifacts(storage)].sort(), [hex(1), hex(2)].sort())
    assert.equal(loadReviewedArtifacts(memoryStorage({ [ARTIFACT_REVIEWED_KEY]: '{not json' })).size, 0)
  })

  it('tolerates a storage that refuses to write', () => {
    const refusing = { setItem: () => { throw new Error('quota') } }
    assert.doesNotThrow(() => saveReviewedArtifacts(new Set([hex(1)]), refusing as never))
  })
})

describe('artifact pane width', () => {
  it('offers the compact width choices', () => {
    assert.deepEqual([...ARTIFACT_PANE_CHOICES], ['third', 'half', 'full'])
  })

  it('defaults to about 45% on ultrawide and about 55% on a laptop', () => {
    const ultra = artifactPaneWidth(3440, 'half')
    const laptop = artifactPaneWidth(1440, 'half')
    assert.ok(ultra >= 0.44 * 3440 && ultra <= 0.46 * 3440, `ultra ${ultra}`)
    assert.ok(laptop >= 0.54 * 1440 && laptop <= 0.56 * 1440, `laptop ${laptop}`)
    assert.equal(ULTRA_PX, 2200)
  })

  it('grows by thirds on ultrawide, to the full workspace on Full', () => {
    assert.ok(artifactPaneWidth(3440, 'third') < artifactPaneWidth(3440, 'half'))
    assert.ok(artifactPaneWidth(3440, 'half') < artifactPaneWidth(3440, 'full'))
    assert.ok(Math.abs(artifactPaneWidth(3440, 'third') - 3440 / 3) <= 2, `third ${artifactPaneWidth(3440, 'third')}`)
  })

  it('is the whole screen on a phone, whatever the choice', () => {
    assert.equal(artifactPaneWidth(390, 'half'), 390)
    assert.equal(artifactPaneWidth(390, 'third'), 390)
    assert.equal(artifactPaneWidth(390, 'full'), 390)
  })
})
