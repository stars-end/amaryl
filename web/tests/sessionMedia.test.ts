/**
 * Session Media: the `/api/opencode/sessions/:id/assets` client, the gallery's pure paging helpers,
 * and the gallery itself around a filter that has nothing to show.
 *
 * The client asks for one page at a time (the cursor page repeats the page size but neither the
 * first page's filters nor its counts), and gives every asset's content URL the pane's server
 * alone: an index page's own cursor, limit and type filters must never leak into a tile's URL
 * (they would turn the content route into a 404). An `available: false` page resolves, never
 * rejects, so the gallery can word it as its clean fallback.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { getOpenCodeSessionAssets } from '../src/api.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Swap in a fake fetch for one call; returns what it was asked. */
async function withFetch<T>(
  reply: (url: URL) => Response,
  run: () => Promise<T>,
): Promise<{ result: T; calls: URL[] }> {
  const calls: URL[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://amaryl.test')
    calls.push(url)
    return reply(url)
  }) as typeof fetch
  try {
    return { result: await run(), calls }
  } finally {
    globalThis.fetch = original
  }
}

const asset = (over: Record<string, unknown> = {}) => ({
  id: 'media_img_01',
  session_id: 'ses_fixture',
  type: 'image',
  source: 'tool',
  mime: 'image/png',
  name: 'plot-01.png',
  url: '/api/opencode/sessions/ses_fixture/assets/blob_plot_01/content',
  message_id: 'ses_fixture-m1',
  created_at: null,
  bytes: 2048,
  width: 1200,
  height: 675,
  duration_ms: null,
  ...over,
})
const page = (over: Record<string, unknown> = {}) => ({
  session_id: 'ses_fixture',
  server: 'local',
  assets: [asset()],
  has_more: false,
  cursor: null,
  counts: { image: 1 },
  available: true,
  ...over,
})

describe('getOpenCodeSessionAssets', () => {
  it('asks for the first page with its size, filters and counts, once', async () => {
    const { result, calls } = await withFetch(() => jsonResponse(page({ has_more: true, cursor: '24' })), () =>
      getOpenCodeSessionAssets('ses_fixture', { limit: 24, types: ['image', 'video'] }),
    )
    assert.equal(calls.length, 1)
    assert.equal(calls[0].pathname, '/api/opencode/sessions/ses_fixture/assets')
    assert.deepEqual([...calls[0].searchParams], [
      ['limit', '24'],
      ['counts', 'true'],
      ['type', 'image'],
      ['type', 'video'],
    ])
    assert.equal(result.has_more, true)
    assert.equal(result.cursor, '24')
    assert.equal(result.available, true)
  })

  it('asks for the next page with the cursor and the page size, repeating the filter but never the counts', async () => {
    const { calls } = await withFetch(() => jsonResponse(page()), () =>
      getOpenCodeSessionAssets('ses_fixture', { limit: 24, cursor: '24', types: ['image'] }),
    )
    assert.deepEqual([...calls[0].searchParams], [
      ['cursor', '24'],
      ['limit', '24'],
      ['type', 'image'],
    ])
  })

  it('never glues the index page query onto an asset content URL (local server)', async () => {
    const { result } = await withFetch(() => jsonResponse(page({ has_more: true, cursor: '24' })), () =>
      getOpenCodeSessionAssets('ses_fixture', { limit: 24, cursor: '24', types: ['image'] }),
    )
    assert.equal(result.assets[0].url, '/api/opencode/sessions/ses_fixture/assets/blob_plot_01/content')
  })

  it('gives a pool-host pane content URLs that carry the server alone', async () => {
    const { result, calls } = await withFetch(() => jsonResponse(page({ server: 'pool-b' })), () =>
      getOpenCodeSessionAssets('ses_fixture', { server: 'pool-b', limit: 24, types: ['image'] }),
    )
    assert.equal(calls[0].searchParams.get('server'), 'pool-b')
    const content = new URL(result.assets[0].url, 'http://amaryl.test')
    assert.equal(content.pathname, '/api/opencode/sessions/ses_fixture/assets/blob_plot_01/content')
    assert.deepEqual([...content.searchParams], [['server', 'pool-b']])
  })

  it('leaves a row without bytes without a URL', async () => {
    const { result } = await withFetch(
      () => jsonResponse(page({ assets: [asset({ id: 'media_doc_02', type: 'document', name: 'named-only.md', url: null, bytes: null })] })),
      () => getOpenCodeSessionAssets('ses_fixture', { server: 'pool-b' }),
    )
    assert.equal(result.assets[0].url, null)
  })

  it('resolves an available: false page with its status instead of rejecting', async () => {
    const { result } = await withFetch(() => jsonResponse(page({ assets: [], available: false, status: 503, counts: {} })), () =>
      getOpenCodeSessionAssets('ses_fixture'),
    )
    assert.equal(result.available, false)
    assert.equal(result.status, 503)
    assert.deepEqual(result.assets, [])
  })

  it('rejects only when Amaryl itself refuses the page', async () => {
    await assert.rejects(
      () =>
        withFetch(() => jsonResponse({ detail: 'Invalid session id.' }, 400), () => getOpenCodeSessionAssets('ses_fixture')),
      /Invalid session id/,
    )
  })
})

const gallery = (await loadTsx('src/components/SessionMediaGallery.tsx')) as Record<string, (...a: never[]) => unknown>
const reducePage = gallery.reducePage as (acc: unknown, pg: unknown) => { assets: unknown[]; cursor: string | null; exhausted: boolean }
const mediaFallback = gallery.mediaFallback as (status: number | undefined) => { title: string; body: string }
const formatBytes = gallery.formatBytes as (b: number | null | undefined) => string
const formatClip = gallery.formatClip as (ms: number | null | undefined) => string
const mediaAspect = gallery.mediaAspect as (a: { width: number | null; height: number | null; type: string }) => string

describe('reducePage', () => {
  it('appends a page, keeps its cursor, and is not exhausted while one remains', () => {
    const acc = { assets: [], cursor: null, exhausted: false }
    const out = reducePage(acc, { assets: [asset({ id: 'a' }), asset({ id: 'b' })], has_more: true, cursor: '2' })
    assert.deepEqual(out.assets.map((a) => (a as { id: string }).id), ['a', 'b'])
    assert.equal(out.cursor, '2')
    assert.equal(out.exhausted, false)
  })

  it('ends on a page without a cursor', () => {
    const out = reducePage({ assets: [asset({ id: 'a' })], cursor: '1', exhausted: false }, { assets: [asset({ id: 'b' })], has_more: false, cursor: null })
    assert.equal(out.exhausted, true)
    assert.equal(out.cursor, null)
  })

  it('drops a row it already has and ends when a page brings nothing new', () => {
    const out = reducePage({ assets: [asset({ id: 'a' })], cursor: '1', exhausted: false }, { assets: [asset({ id: 'a' })], has_more: true, cursor: '2' })
    assert.deepEqual(out.assets.map((a) => (a as { id: string }).id), ['a'])
    assert.equal(out.exhausted, true)
  })
})

describe('mediaFallback', () => {
  it('words each unavailable status, never an error', () => {
    assert.equal(mediaFallback(404).title, 'No media index on this server')
    assert.equal(mediaFallback(503).title, 'The media index is switched off')
    assert.equal(mediaFallback(401).title, 'The media index is not readable')
    assert.equal(mediaFallback(undefined).title, 'No media index on this server')
    for (const status of [404, 503, 401, undefined]) assert.ok(!/error|failed|exception/i.test(mediaFallback(status).title))
  })
})

describe('the filter bar around an empty filter', () => {
  it('stays on a filter with nothing to show, and All restores the gallery', async () => {
    // The review's stranded-user case: an images-only session has no video, so Video lists nothing.
    // The bar must survive that empty page, or the user cannot leave the filter they chose.
    const { installDomGlobals } = await import('./helpers/installDom.ts')
    installDomGlobals()
    const React = await import('react')
    const { createRoot } = await import('react-dom/client')
    const calls: URL[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://amaryl.test')
      calls.push(url)
      const types = url.searchParams.getAll('type')
      const assets = types.length === 1 && types[0] === 'video' ? [] : [asset({ id: 'a' }), asset({ id: 'b' })]
      return jsonResponse(page({ assets, counts: {} }))
    }) as typeof fetch
    const host = (globalThis as { document: Document }).document.createElement('div')
    const root = createRoot(host)
    // Effects, a fetch round trip and the state update it triggers each need their own tick.
    const settle = () =>
      React.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    const click = async (testId: string) => {
      const el = host.querySelector(`[data-testid="${testId}"]`)
      assert.ok(el, `the gallery renders ${testId}`)
      await React.act(async () => {
        (el as HTMLElement).click()
      })
      await settle()
    }
    const facts = () => ({
      filters: [...host.querySelectorAll('[data-testid^="media-filter-"]')].map((el) => el.getAttribute('data-testid')),
      tiles: host.querySelectorAll('[data-testid="media-tile"]').length,
      empty: host.querySelector('[data-testid="media-empty"]')?.textContent ?? '',
    })
    try {
      await React.act(async () => {
        root.render(
          React.createElement(gallery.SessionMediaGallery as never, { sessionId: 'ses_fixture', server: 'local', onClose: () => {} }),
        )
      })
      await settle()
      assert.equal(facts().tiles, 2, 'the gallery opens on All with its images')

      await click('media-filter-video')
      const stranded = facts()
      assert.equal(stranded.tiles, 0)
      assert.match(stranded.empty, /No video in this session yet/)
      assert.deepEqual(
        stranded.filters,
        ['media-filter-all', 'media-filter-image', 'media-filter-video', 'media-filter-document'],
        'an empty filter keeps the whole bar, so the user is never stranded',
      )

      await click('media-filter-all')
      const restored = facts()
      assert.equal(restored.tiles, 2, 'All lists the images again')
      assert.equal(restored.empty, '')
      assert.equal(host.querySelector('[data-testid="media-filter-all"]')?.getAttribute('aria-pressed'), 'true')
      // Each filter change re-asks the index for its own first page, never a cursor page.
      assert.deepEqual(
        calls.map((u) => u.searchParams.getAll('type')),
        [
          ['image', 'video', 'audio', 'document'],
          ['video'],
          ['image', 'video', 'audio', 'document'],
        ],
      )
    } finally {
      globalThis.fetch = originalFetch
      await React.act(async () => root.unmount())
    }
  })
})

describe('tile meta', () => {
  it('formats bytes, clip lengths and the reserved shape', () => {
    assert.equal(formatBytes(null), '')
    assert.equal(formatBytes(0), '')
    assert.equal(formatBytes(2048), '2 KB')
    assert.equal(formatBytes(182_000), '178 KB')
    assert.equal(formatBytes(4_200_000), '4.0 MB')
    assert.equal(formatClip(65_000), '1:05')
    assert.equal(formatClip(45_000), '0:45')
    assert.equal(formatClip(null), '')
    assert.equal(mediaAspect({ width: 1200, height: 675, type: 'image' }), '1.778 / 1')
    assert.equal(mediaAspect({ width: 1920, height: 1080, type: 'video' }), '1.778 / 1')
    assert.equal(mediaAspect({ width: null, height: null, type: 'document' }), '4 / 3')
    assert.equal(mediaAspect({ width: null, height: null, type: 'video' }), '16 / 9')
  })
})
