/**
 * Voice capability store: one `GET /api/audio/capabilities` per app, shared by
 * every composer mic and every Listen control, so n panes never mean n probes.
 *
 * The answer is "what controls exist", so a failure to learn it is not an error
 * to surface: the store just says nothing is available and the controls hide.
 * A 503-capable probe is retried the way other reads are (the server may be
 * restarting), but never past its budget.
 */
import { useSyncExternalStore } from 'react'
import { getAudioCapabilities, type AudioCapabilities } from '../api'
import { AUDIO_CAPABILITIES_UNAVAILABLE, mediaRecorderSupported } from '../lib/voiceModel'

type Listener = () => void

let state: AudioCapabilities = AUDIO_CAPABILITIES_UNAVAILABLE
let loaded = false
let loading: Promise<void> | null = null
let failed = false
const listeners = new Set<Listener>()

function emit() {
  for (const l of listeners) l()
}

async function load(): Promise<void> {
  if (loading) return loading
  loading = (async () => {
    try {
      state = await getAudioCapabilities()
      failed = false
    } catch {
      state = AUDIO_CAPABILITIES_UNAVAILABLE
      failed = true
    } finally {
      loaded = true
      loading = null
      emit()
    }
  })()
  return loading
}

/** Ask for the capabilities once. Safe to call from every mount; the first call wins. */
export function ensureAudioCapabilities(): Promise<void> {
  if (loaded && !failed) return Promise.resolve()
  return load()
}

/** Forget the answer so the next mount probes again (after a server restart, or in tests). */
export function resetAudioCapabilities(): void {
  loaded = false
  failed = false
  loading = null
  state = AUDIO_CAPABILITIES_UNAVAILABLE
  emit()
}

export function _audioCapabilitiesForTest(): { loaded: boolean; failed: boolean } {
  return { loaded, failed }
}

function subscribe(l: Listener) {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

/**
 * The voice controls to show right now. `transcription` additionally needs a
 * browser that can record (an insecure origin or an old browser has none), so the
 * mic hides there even when the endpoint exists.
 */
export function useAudioCapabilities(): AudioCapabilities & { recordingSupported: boolean } {
  const caps = useSyncExternalStore(subscribe, () => state, () => AUDIO_CAPABILITIES_UNAVAILABLE)
  return {
    transcription: caps.transcription,
    speech: caps.speech,
    recordingSupported: caps.transcription && mediaRecorderSupported(),
  }
}
