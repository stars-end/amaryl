/**
 * Session Media: every image, screenshot, plot, video and document a session produced, as one
 * lazy, infinite-scroll gallery. It pages through Amaryl's proxy of OpenCode's experimental
 * session asset index (`GET /api/opencode/sessions/:id/assets`); a server without that index
 * answers an `available: false` page, which the gallery words as a clean fallback by status
 * (404: this OpenCode build has no media index; 503: the index is switched off on the server;
 * 401: the server would not let Amaryl read it) instead of an error banner.
 *
 * Each tile reserves its shape from the index row's pixel box before the bytes load, and the
 * first page is fetched only when the drawer opens, so a closed gallery costs nothing.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { FileText, Film, Image as ImageIcon, Loader2, Music2, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { getOpenCodeSessionAssets } from '../api'
import type { OpenCodeSessionAsset, OpenCodeSessionAssetPage } from '../types'
import { useLightbox } from './lightboxContext'

export type MediaFilter = 'all' | 'image' | 'video' | 'document'

export const MEDIA_FILTERS: ReadonlyArray<{ key: MediaFilter; label: string; types: OpenCodeSessionAsset['type'][] }> = [  { key: 'all', label: 'All', types: ['image', 'video', 'audio', 'document'] },
  { key: 'image', label: 'Images', types: ['image'] },
  { key: 'video', label: 'Video', types: ['video'] },
  { key: 'document', label: 'Documents', types: ['document'] },
]

export const PAGE_SIZE = 24

/** The words for an index the server could not give: one sentence per status, never an error. */
export function mediaFallback(status: number | undefined): { title: string; body: string } {
  if (status === 503) {
    return {
      title: 'The media index is switched off',
      body: 'This OpenCode server has the session asset index disabled, so Amaryl cannot list what the session produced.',
    }
  }
  if (status === 401) {
    return {
      title: 'The media index is not readable',
      body: 'Amaryl could not authenticate to this OpenCode server to read the session media index.',
    }
  }
  return {
    title: 'No media index on this server',
    body: 'This OpenCode build does not expose a session media index. Media stays in the transcript, where images and diagrams still open in a lightbox.',
  }
}

/** Human-readable byte count: `12 KB`, `1.4 MB`. */
export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0 || !Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** `1:05` for a clip's length; '' when the index row has none. */
export function formatClip(ms: number | null | undefined): string {
  if (!ms || ms <= 0 || !Number.isFinite(ms)) return ''
  const total = Math.round(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return m > 0 ? `${m}:${String(s).padStart(2, '0')}` : `0:${String(s).padStart(2, '0')}`
}

/** A tile's reserved shape from the index row's pixel box (default 4:3), so paging never jumps. */
export function mediaAspect(asset: Pick<OpenCodeSessionAsset, 'width' | 'height' | 'type'>): string {
  if (asset.width && asset.height && asset.width > 0 && asset.height > 0) {
    // Clamp extreme boxes (a tall screenshot or a wide plot) so tiles stay a browsable size.
    const ratio = asset.width / asset.height
    return `${Math.min(16, Math.max(0.5, ratio)).toFixed(3)} / 1`
  }
  return asset.type === 'video' ? '16 / 9' : '4 / 3'
}

function assetLabel(asset: OpenCodeSessionAsset): string {
  return asset.name && asset.name !== `${asset.type} asset` ? asset.name : asset.type
}

/** The paging state of one gallery: `idle` until it opens, then the first page, then pages appended. */
type LoadState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; page: OpenCodeSessionAssetPage; loadingMore: boolean }
  | { phase: 'error'; message: string }

export interface MediaList {
  assets: OpenCodeSessionAsset[]
  cursor: string | null
  exhausted: boolean
}

export const EMPTY_MEDIA_LIST: MediaList = { assets: [], cursor: null, exhausted: false }

/**
 * Fold one fetched page into the gallery's list: de-duplicated by id, and `exhausted` once a
 * page comes back without a next cursor (or brings nothing new). Pure, so the paging contract
 * is unit-tested without a browser.
 */
export function reducePage(acc: MediaList, page: OpenCodeSessionAssetPage): MediaList {
  const seen = new Set(acc.assets.map((a) => a.id))
  const merged = [...acc.assets]
  for (const a of page.assets) {
    if (!seen.has(a.id)) {
      seen.add(a.id)
      merged.push(a)
    }
  }
  const cursor = page.has_more && page.cursor ? page.cursor : null
  return { assets: merged, cursor, exhausted: !cursor || merged.length === acc.assets.length }
}

function Tile({ asset, index }: { asset: OpenCodeSessionAsset; index: number }) {
  const openLightbox = useLightbox()
  const label = assetLabel(asset)
  const meta = [asset.width && asset.height ? `${asset.width}×${asset.height}` : '', formatBytes(asset.bytes)]
    .filter(Boolean)
    .join(' · ')
  const missing = !asset.url
  const aspect = mediaAspect(asset)

  const open = () => {
    if (asset.type === 'image' && asset.url) {
      openLightbox({ src: asset.url, alt: label, title: label, caption: [label, meta].filter(Boolean).join(' — ') })
    }
  }

  return (
    <button
      type="button"
      data-testid="media-tile"
      data-media-type={asset.type}
      data-media-index={index}
      aria-label={asset.type === 'image' && asset.url ? `Open image: ${label}` : `${asset.type}: ${label}`}
      aria-disabled={missing || asset.type !== 'image' || undefined}
      onClick={open}
      title={label}
      className={cn(
        'group relative flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-md border border-border bg-card text-left transition-colors',
        asset.type === 'image' && asset.url ? 'hover:border-input' : 'cursor-default',
        'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
      )}
    >
      <span className="relative block w-full overflow-hidden bg-muted" style={{ aspectRatio: aspect }}>
        {asset.type === 'image' && asset.url ? (
          <img
            src={asset.url}
            alt=""
            loading="lazy"
            decoding="async"
            data-testid="media-thumb"
            onError={(e) => {
              const el = e.currentTarget
              el.onerror = null
              el.removeAttribute('src')
              el.setAttribute('data-fallback', 'media-tile')
            }}
            className="absolute inset-0 size-full object-cover transition-transform duration-150 group-hover:scale-[1.02]"
          />
        ) : (
          <span className="absolute inset-0 grid place-items-center text-muted-foreground" data-testid="media-tile-icon">
            {asset.type === 'video' ? <Film className="size-6" aria-hidden /> : <FileText className="size-6" aria-hidden />}
          </span>
        )}
        {asset.type === 'video' && asset.duration_ms ? (
          <span className="absolute right-1.5 bottom-1.5 rounded-sm bg-background/90 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
            {formatClip(asset.duration_ms)}
          </span>
        ) : null}
        {asset.type === 'audio' ? <Music2 className="absolute right-1.5 bottom-1.5 size-3.5 text-muted-foreground" aria-hidden /> : null}
      </span>
      <span className="block min-w-0 truncate px-2 py-1.5 text-[11.5px] text-foreground">{label}</span>
      {meta ? <span className="block truncate px-2 pb-1.5 font-mono text-[10px] text-muted-foreground">{meta}</span> : null}
    </button>
  )
}

export function SessionMediaGallery({
  sessionId,
  server,
  onClose,
}: {
  sessionId: string
  server: string
  onClose: () => void
}) {
  const [filter, setFilter] = useState<MediaFilter>('all')
  const [state, setState] = useState<LoadState>({ phase: 'idle' })
  const [list, setList] = useState<MediaList>(EMPTY_MEDIA_LIST)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  // A stale page (an older filter, or a pane that switched sessions) must never land.
  const requestSeq = useRef(0)
  // Bumped after a failed page so the sentinel re-arms and offers the next attempt.
  const [retryTick, setRetryTick] = useState(0)

  // The first page loads when the gallery opens and again for every new filter or session.
  useEffect(() => {
    const seq = ++requestSeq.current
    setList(EMPTY_MEDIA_LIST)
    setState({ phase: 'loading' })
    let cancelled = false
    const types = MEDIA_FILTERS.find((f) => f.key === filter)?.types
    getOpenCodeSessionAssets(sessionId, { server, limit: PAGE_SIZE, types })
      .then((page) => {
        if (cancelled || seq !== requestSeq.current) return
        setState({ phase: 'ready', page, loadingMore: false })
        setList(reducePage(EMPTY_MEDIA_LIST, page))
      })
      .catch((err: unknown) => {
        if (cancelled || seq !== requestSeq.current) return
        setState({ phase: 'error', message: err instanceof Error ? err.message : 'Failed to load session media' })
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, server, filter])

  const loadMore = useCallback(async () => {
    if (state.phase !== 'ready' || state.loadingMore || !list.cursor || list.exhausted) return
    const seq = requestSeq.current
    const types = MEDIA_FILTERS.find((f) => f.key === filter)?.types
    setState({ ...state, loadingMore: true })
    try {
      const page = await getOpenCodeSessionAssets(sessionId, { server, cursor: list.cursor, limit: PAGE_SIZE, types })
      if (seq !== requestSeq.current) return
      setState({ phase: 'ready', page, loadingMore: false })
      setList((prev) => reducePage(prev, page))
    } catch (err: unknown) {
      if (seq !== requestSeq.current) return
      // A failed page is not fatal: the tiles already on screen stay, and the sentinel offers a retry.
      setState({ ...state, loadingMore: false })
      setRetryTick((n) => n + 1)
    }
  }, [state, list.cursor, list.exhausted, sessionId, server, filter])

  // Infinite scroll: the sentinel at the end of the grid calls for the next page once it is
  // within 240px of the drawer's scrollport, so the next page is usually there before it shows.
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || state.phase !== 'ready' || state.loadingMore || list.exhausted) return
    if (typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMore()
      },
      { root: scrollRef.current, rootMargin: '240px' }
    )
    io.observe(el)
    return () => io.disconnect()
    // retryTick re-arms the observer after a failed page.
  }, [state, list.exhausted, list.cursor, list.assets.length, loadMore, retryTick])

  const unavailable = state.phase === 'ready' && !state.page.available
  const empty = state.phase === 'ready' && state.page.available && list.assets.length === 0
  const fallback = unavailable ? mediaFallback(state.page.status) : null

  return (
    <div
      data-testid="session-media"
      data-state={unavailable ? 'unavailable' : state.phase}
      role="region"
      aria-label="Session media"
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-card"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <ImageIcon className="size-4 text-muted-foreground" aria-hidden />
        <h3 className="m-0 min-w-0 truncate text-sm font-semibold text-foreground">Session media</h3>
        {state.phase === 'ready' && state.page.available && list.assets.length > 0 ? (
          <span data-testid="media-count" className="shrink-0 rounded-full border border-border px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
            {list.assets.length}
          </span>
        ) : null}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close session media"
          data-testid="media-close"
          className="ml-auto inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <X className="size-4" />
        </button>
      </div>

      {/* Kept on an empty filtered page too: hiding it would strand the user on a filter they cannot
          leave. It goes on the first load of "All", on an error, on the no-index fallback, and on an
          empty "All" page (nothing to filter); while a chosen filter reloads it stays put. */}
      {(state.phase === 'ready' && !unavailable && (list.assets.length > 0 || filter !== 'all')) ||
      (state.phase === 'loading' && filter !== 'all') ? (
        <div role="group" aria-label="Filter media" className="flex shrink-0 gap-1 overflow-x-auto border-b border-border px-3 py-1.5">
          {MEDIA_FILTERS.map((f) => {
            return (
              <button
                key={f.key}
                type="button"
                data-testid={`media-filter-${f.key}`}
                aria-pressed={filter === f.key}
                onClick={() => setFilter(f.key)}
                className={cn(
                  'shrink-0 cursor-pointer rounded-md px-2.5 py-1 text-[11.5px] font-medium',
                  filter === f.key ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {f.label}
              </button>
            )
          })}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="media-scroll" ref={scrollRef}>
        {state.phase === 'loading' ? (
          <p className="px-3 py-10 text-center text-xs text-muted-foreground" data-testid="media-loading">Loading session media…</p>
        ) : state.phase === 'error' ? (
          <p className="px-3 py-10 text-center text-xs text-muted-foreground" data-testid="media-error">{state.message}</p>
        ) : unavailable ? (
          <div data-testid="media-unavailable" data-status={state.page.status} className="px-4 py-10 text-center">
            <ImageIcon className="mx-auto mb-3 size-7 text-muted-foreground/70" aria-hidden />
            <p className="m-0 text-sm font-medium text-foreground">{fallback?.title}</p>
            <p className="mx-auto mt-1 max-w-sm text-xs leading-5 text-muted-foreground">{fallback?.body}</p>
          </div>
        ) : empty ? (
          <p className="px-3 py-10 text-center text-xs text-muted-foreground" data-testid="media-empty">
            No {filter === 'all' ? 'media' : MEDIA_FILTERS.find((f) => f.key === filter)?.label.toLowerCase()} in this session yet.
          </p>
        ) : state.phase === 'ready' ? (
          <div
            data-testid="media-grid"
            className="grid grid-cols-2 gap-2 p-3 @[360px]:grid-cols-3 @[560px]:grid-cols-4"
          >
            {list.assets.map((asset, i) => (
              <Tile key={asset.id} asset={asset} index={i} />
            ))}
            {!list.exhausted && (
              <div ref={sentinelRef} data-testid="media-sentinel" className="col-span-full flex justify-center py-3">
                {state.loadingMore ? (
                  <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label="Loading more media" />
                ) : null}
              </div>
            )}
            {list.exhausted && list.assets.length >= PAGE_SIZE ? (
              <p className="col-span-full py-2 text-center text-[11px] text-muted-foreground" data-testid="media-end">
                End of media
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}
