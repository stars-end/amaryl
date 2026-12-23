/**
 * Hold-to-talk recorder: owns the MediaRecorder, the microphone and the
 * single upload, so the composers only ever see `start`, `stop` and a
 * transcript. A transcript is returned to the caller; nothing here sends it.
 *
 * Hold on desktop, toggle on a phone: both call start, then stop. A stop that
 * comes before MIN_RECORDING_MS is a tap and is dropped. A hold that passes
 * MAX_RECORDING_MS stops itself. Every exit releases the microphone track.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { transcribeAudio } from '../api'
import { ApiError } from '../api'
import {
  MIN_RECORDING_MS,
  MAX_RECORDING_MS,
  pickRecordingMime,
  permissionError,
  transcriptionError,
  type VoiceError,
} from '../lib/voiceModel'

export type RecordingState = 'idle' | 'recording' | 'transcribing'

export interface VoiceRecorder {
  state: RecordingState
  /** Milliseconds held so far, for the live "Recording… 0:12" label. */
  elapsedMs: number
  error: VoiceError | null
  /** True when the last failure was a 503: the caller hides the mic for this session. */
  unavailable: boolean
  /** Resolves true only when a recorder is now running; false (with `error` set) when it never started. */
  start: () => Promise<boolean>
  stop: () => Promise<string | null>
  /** Drop the clip without uploading it (a cancelled hold, an unmount). */
  cancel: () => void
  dismissError: () => void
}

/** Pick a recorder MIME the browser supports; `isTypeSupported` is absent on very old builds. */
function supportedMime(): string {
  const ctor = globalThis.MediaRecorder as unknown as
    | { isTypeSupported?: (type: string) => boolean }
    | undefined
  return pickRecordingMime(ctor?.isTypeSupported?.bind(ctor))
}

export function useVoiceRecorder(): VoiceRecorder {
  const [state, setState] = useState<RecordingState>('idle')
  const [elapsedMs, setElapsedMs] = useState(0)
  const [error, setError] = useState<VoiceError | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const startedAtRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const capRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mimeRef = useRef('')

  const release = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current)
    timerRef.current = null
    if (capRef.current) clearTimeout(capRef.current)
    capRef.current = null
    for (const track of streamRef.current?.getTracks() ?? []) track.stop()
    streamRef.current = null
    recorderRef.current = null
    chunksRef.current = []
  }, [])

  const stopTimer = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current)
    timerRef.current = null
    if (capRef.current) clearTimeout(capRef.current)
    capRef.current = null
  }, [])

  // An unmount mid-hold drops the clip and frees the microphone.
  useEffect(() => release, [release])

  const finish = useCallback(async (): Promise<string | null> => {
    const recorder = recorderRef.current
    const mime = mimeRef.current
    const held = Date.now() - startedAtRef.current
    if (!recorder || recorder.state === 'inactive') {
      release()
      setState('idle')
      setElapsedMs(0)
      return null
    }
    stopTimer()
    const clip: Blob = await new Promise<Blob>((resolve) => {
      recorder.onstop = () => resolve(new Blob(chunksRef.current, { type: mime || chunksRef.current[0]?.type || 'audio/webm' }))
      recorder.stop()
    })
    const size = clip.size
    release()
    setElapsedMs(0)
    // A tap is not a sentence: nothing is uploaded, nothing is said.
    if (held < MIN_RECORDING_MS || size === 0) {
      setState('idle')
      return null
    }
    setState('transcribing')
    try {
      const text = await transcribeAudio(clip)
      setState('idle')
      return text
    } catch (err) {
      const voiceError =
        err instanceof ApiError ? transcriptionError(err.status) : ({ kind: 'network', message: 'Voice did not answer. Try again.' } satisfies VoiceError)
      if (voiceError.kind === 'unavailable') setUnavailable(true)
      setError(voiceError)
      setState('idle')
      return null
    }
  }, [release, stopTimer])

  const start = useCallback(async (): Promise<boolean> => {
    if (recorderRef.current) return false
    setError(null)
    const devices = navigator.mediaDevices
    if (!devices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError({ kind: 'permission', message: 'This browser cannot record audio.' })
      return false
    }
    let stream: MediaStream
    try {
      stream = await devices.getUserMedia({ audio: true })
    } catch (err) {
      setError(permissionError(err instanceof DOMException ? err.name : undefined))
      return false
    }
    const mime = supportedMime()
    let recorder: MediaRecorder
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
    } catch {
      // The advertised type was refused at construction (Safari is picky about codecs=): let the browser choose.
      try {
        recorder = new MediaRecorder(stream)
      } catch (err) {
        for (const track of stream.getTracks()) track.stop()
        setError(permissionError(err instanceof DOMException ? err.name : undefined))
        return false
      }
    }
    mimeRef.current = recorder.mimeType || mime || 'audio/webm'
    chunksRef.current = []
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data)
    }
    recorder.start(250)
    recorderRef.current = recorder
    streamRef.current = stream
    startedAtRef.current = Date.now()
    setElapsedMs(0)
    setState('recording')
    timerRef.current = setInterval(() => setElapsedMs(Date.now() - startedAtRef.current), 200)
    capRef.current = setTimeout(() => void finish(), MAX_RECORDING_MS)
    return true
  }, [finish])

  const stop = useCallback(async (): Promise<string | null> => {
    if (!recorderRef.current) return null
    return finish()
  }, [finish])

  const cancel = useCallback(() => {
    const recorder = recorderRef.current
    stopTimer()
    if (recorder && recorder.state !== 'inactive') {
      recorder.onstop = null
      try {
        recorder.stop()
      } catch {
        /* already stopped */
      }
    }
    release()
    setElapsedMs(0)
    setState('idle')
  }, [release, stopTimer])

  const dismissError = useCallback(() => setError(null), [])

  return { state, elapsedMs, error, unavailable, start, stop, cancel, dismissError }
}
