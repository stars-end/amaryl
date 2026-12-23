/**
 * Listen: hands-free readback of a briefing or a Needs Decision card.
 *
 * One control for both surfaces, mounted by the reading pane. The text is the
 * identity: it is hashed to a cache key, so a briefing that did not change is
 * synthesised once and replayed from memory on every later press; a changed
 * one never replays stale speech. Play/pause and 1x / 1.25x / 1.5x.
 *
 * Renders nothing when speech is unavailable, and hides itself after an
 * upstream 503 rather than showing a broken button.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Pause, Volume2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { synthesizeSpeech, ApiError } from '../api'
import { ensureAudioCapabilities, useAudioCapabilities } from '../lib/audioCapabilities'
import {
  InFlight,
  READBACK_RATES,
  SpeechCache,
  nextReadbackRate,
  readbackCacheKey,
  speechUnavailable,
  type ReadbackRate,
} from '../lib/voiceModel'

/** One cache and one in-flight map for the whole app: the Home card and the rail card reading one briefing share both. */
const cache = new SpeechCache()
const inflight = new InFlight<string, { blob: Blob; contentType: string }>()

/** The `<audio>` elements and object URLs of this app, so a re-mount never leaks one. */
function useObjectUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!blob) {
      setUrl(null)
      return
    }
    const next = URL.createObjectURL(blob)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [blob])
  return url
}

export interface ListenButtonProps {
  /** Exactly what is read aloud. Its SHA is the cache key, so pass the rendered text, not an id. */
  text: string
  className?: string
  /** Distinguishes the briefing control from the decision one for tests and telemetry. */
  surface: 'brief' | 'decision'
}

export const ListenButton = memo(function ListenButton({ text, className, surface }: ListenButtonProps) {
  const caps = useAudioCapabilities()
  const [hidden, setHidden] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [loading, setLoading] = useState(false)
  const [rate, setRate] = useState<ReadbackRate>(1)
  const [error, setError] = useState<string | null>(null)
  const [entry, setEntry] = useState<{ blob: Blob; contentType: string } | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const url = useObjectUrl(entry?.blob ?? null)

  const key = useMemo(() => readbackCacheKey(text), [text])

  useEffect(() => {
    ensureAudioCapabilities()
  }, [])

  const stop = useCallback(() => {
    const el = audioRef.current
    if (el && !el.paused) el.pause()
    setPlaying(false)
  }, [])

  // A new text stops the old readback; the cache keeps the old speech under its own key.
  useEffect(() => {
    stop()
    setEntry(null)
    setError(null)
  }, [key, stop])

  // Pausing or leaving the surface releases nothing from the cache: the blob stays for the next press.
  useEffect(() => {
    const el = audioRef.current
    if (!el) return
    el.playbackRate = rate
    if (playing && el.paused) void el.play().catch(() => setPlaying(false))
  }, [rate, playing, url])

  useEffect(() => () => stop(), [stop])

  const load = useCallback(async (): Promise<{ blob: Blob; contentType: string } | null> => {
    const hit = cache.get(key, text)
    if (hit) return { blob: hit.blob, contentType: hit.contentType }
    try {
      const audio = await inflight.run(key, async () => {
        const got = await synthesizeSpeech(text)
        cache.set(key, { text, blob: got.blob, contentType: got.contentType, createdAt: Date.now() })
        return got
      })
      return audio
    } catch (err) {
      if (err instanceof ApiError && speechUnavailable(err.status)) {
        setHidden(true)
        return null
      }
      setError(err instanceof ApiError ? err.message : 'Readback did not answer. Try again.')
      return null
    }
  }, [key, text])

  const toggle = useCallback(async () => {
    const el = audioRef.current
    if (playing && el) {
      el.pause()
      setPlaying(false)
      return
    }
    if (el && el.currentTime > 0 && !el.ended) {
      void el.play().catch(() => setPlaying(false))
      setPlaying(true)
      return
    }
    setLoading(true)
    setError(null)
    const got = await load()
    setLoading(false)
    if (!got) return
    setEntry(got)
    setPlaying(true)
  }, [playing, load])

  if (!caps.speech || hidden || !text) return null

  const cycleRate = () => setRate((r) => nextReadbackRate(r))

  return (
    <span className={cn('inline-flex max-w-full items-center gap-0.5', className)} data-testid="listen-control" data-surface={surface}>
      {url && (
        // eslint-disable-next-line jsx-a11y/media-has-caption
        <audio
          ref={audioRef}
          src={url}
          preload="auto"
          onEnded={() => setPlaying(false)}
          onError={() => {
            setPlaying(false)
            setError('This audio could not be played.')
          }}
        />
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-sm:h-9"
        aria-label={playing ? `Pause ${surface === 'brief' ? 'briefing' : 'decision'} readback` : `Listen to this ${surface === 'brief' ? 'briefing' : 'decision'}`}
        aria-pressed={playing}
        data-testid="listen-toggle"
        data-state={loading ? 'loading' : playing ? 'playing' : 'idle'}
        disabled={loading}
        onClick={() => void toggle()}
      >
        {playing ? <Pause size={12} aria-hidden /> : <Volume2 size={12} aria-hidden />}
        <span>{loading ? 'Loading…' : playing ? 'Pause' : 'Listen'}</span>
      </Button>
      {playing && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="px-1.5 font-mono tabular-nums"
          aria-label="Playback speed"
          title="Playback speed: 1x, 1.25x, 1.5x"
          data-testid="listen-rate"
          onClick={cycleRate}
        >
          <span className="max-sm:hidden">
            {READBACK_RATES.map((r) => (r === rate ? <strong key={r} className="font-semibold text-foreground">{r}x</strong> : null))}
            <span className="sr-only">, next </span>
          </span>
          <span className="sm:hidden">{rate}x</span>
        </Button>
      )}
      {error && (
        <span className="ml-1 truncate text-[11px] text-[var(--color-attn)]" role="status" data-testid="listen-error">
          {error}
        </span>
      )}
    </span>
  )
})
