/**
 * Hold-to-talk mic for a composer. One button, two gestures: hold it on a
 * pointer device (press, speak, release) or tap it on a phone (tap to start,
 * tap again to stop). The transcript is handed to `onTranscript`; it only ever
 * lands in the draft, and the founder still presses Send.
 *
 * Desktop shortcut: Shift+Cmd+M (Shift+Ctrl+M off a Mac) starts a hold and the
 * same chord ends it. Escape cancels a hold and drops the clip.
 *
 * Renders nothing when voice is unavailable, so an OpenCode without the
 * endpoints, an insecure origin or a browser without MediaRecorder costs no
 * space in the toolbar.
 */
import { memo, useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { Mic, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useVoiceRecorder } from '../hooks/useVoiceRecorder'
import { ensureAudioCapabilities, useAudioCapabilities } from '../lib/audioCapabilities'

export const VOICE_SHORTCUT_DISPLAY = '⇧⌘M'

export function isVoiceShortcut(e: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'metaKey' | 'ctrlKey' | 'repeat' | 'isComposing'>): boolean {
  const mod = e.metaKey || e.ctrlKey
  return mod && e.shiftKey && !e.repeat && !e.isComposing && (e.key === 'm' || e.key === 'M')
}

function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

export interface MicButtonProps {
  /** The composer's textarea, focused when a transcript lands. */
  inputRef: React.RefObject<HTMLTextAreaElement | null>
  onTranscript: (text: string, caret: number | undefined) => void
  className?: string
}

export const MicButton = memo(function MicButton({ inputRef, onTranscript, className }: MicButtonProps) {
  const caps = useAudioCapabilities()
  const recorder = useVoiceRecorder()
  const holdRef = useRef<'none' | 'pointer' | 'key' | 'toggle'>('none')
  const caretRef = useRef<number | undefined>(undefined)
  const wrapRef = useRef<HTMLSpanElement>(null)

  // Voice can disappear mid-session (an upstream 503, a lost capability): any hold in flight is dropped.
  useEffect(() => {
    if (recorder.unavailable || !caps.transcription) recorder.cancel()
  }, [recorder.unavailable, caps.transcription, recorder.cancel])

  const begin = useCallback(
    async (mode: 'pointer' | 'key' | 'toggle') => {
      if (holdRef.current !== 'none') return
      holdRef.current = mode
      const el = inputRef.current
      caretRef.current = el ? el.selectionStart ?? undefined : undefined
      // The recorder says whether it started. Reading `recorder.state` here would see the
      // render this closure was built on (still idle), and end a hold that is in fact running.
      const started = await recorder.start()
      if (!started && holdRef.current === mode) holdRef.current = 'none'
    },
    [inputRef, recorder],
  )

  const end = useCallback(async () => {
    if (holdRef.current === 'none') return
    holdRef.current = 'none'
    const text = await recorder.stop()
    if (text) onTranscript(text, caretRef.current)
  }, [recorder, onTranscript])

  useEffect(() => {
    ensureAudioCapabilities()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isVoiceShortcut(e)) return
      const el = document.activeElement
      // The chord belongs to the one composer that has focus (its textarea or a button inside it).
      // Several composers can be mounted at once (one per pane), and each owns a mic: only the
      // mic inside the focused composer answers, or one keypress would start every recording.
      const composer = wrapRef.current?.closest('.agy-composer[data-voice]')
      if (!composer || !(el instanceof Node) || !composer.contains(el)) return
      e.preventDefault()
      if (holdRef.current === 'none') void begin('key')
      else void end()
    }
    const onCancel = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || holdRef.current === 'none') return
      holdRef.current = 'none'
      recorder.cancel()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keydown', onCancel)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keydown', onCancel)
    }
  }, [begin, end, recorder])

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return
    // Touch is a toggle (a held finger on a phone is awkward to keep while reading); a mouse holds.
    if (e.pointerType === 'touch') {
      e.preventDefault()
      if (holdRef.current === 'none') void begin('toggle')
      else void end()
      return
    }
    e.preventDefault()
    void begin('pointer')
  }
  const onPointerUpOrLeave = () => {
    if (holdRef.current === 'pointer') void end()
  }

  if (!caps.recordingSupported || recorder.unavailable) return null

  const recording = recorder.state === 'recording'
  const transcribing = recorder.state === 'transcribing'
  const label = recording ? `Stop recording (${formatElapsed(recorder.elapsedMs)})` : transcribing ? 'Transcribing…' : 'Dictate (hold to talk)'

  return (
    <span ref={wrapRef} className={cn('inline-flex items-center gap-1', className)} data-testid="composer-mic-wrap">
      <Button
        type="button"
        variant={recording ? 'default' : 'ghost'}
        size="icon"
        className={cn('size-7 max-sm:size-9', recording && 'animate-pulse')}
        aria-label={label}
        aria-pressed={recording}
        title={`${label} · ${VOICE_SHORTCUT_DISPLAY}`}
        data-testid="composer-mic"
        data-state={recording ? 'recording' : transcribing ? 'transcribing' : 'idle'}
        disabled={transcribing}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUpOrLeave}
        onPointerLeave={onPointerUpOrLeave}
        onPointerCancel={onPointerUpOrLeave}
        onContextMenu={(e) => e.preventDefault()}
      >
        {recording ? <Square size={12} fill="currentColor" aria-hidden /> : <Mic size={15} strokeWidth={1.75} aria-hidden />}
      </Button>
      {recording && (
        <span className="text-[11px] tabular-nums text-muted-foreground max-sm:hidden" role="status" data-testid="composer-mic-elapsed">
          {formatElapsed(recorder.elapsedMs)}
        </span>
      )}
      {recorder.error && (
        <span
          className="inline-flex items-center gap-1 text-[11px] text-[var(--color-attn)]"
          role="status"
          data-testid="composer-mic-error"
        >
          <span className="max-w-56 truncate">{recorder.error.message}</span>
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-muted-foreground underline hover:opacity-80"
            onClick={() => recorder.dismissError()}
          >
            Dismiss
          </button>
        </span>
      )}
    </span>
  )
})
