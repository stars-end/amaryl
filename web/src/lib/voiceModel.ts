/**
 * Voice model: the pure half of hold-to-talk dictation and hands-free readback.
 *
 * Nothing here touches a microphone, a speaker or the network. The composers and
 * the Listen control own the recording and playback; this module owns the
 * decisions that must be the same everywhere:
 *
 *  - how a transcript lands in a draft (inserted at the caret, never sent);
 *  - what a briefing or a decision card says when it is read aloud;
 *  - the key a readback is cached under (a SHA of the exact text, so a briefing
 *    that did not change is synthesised once);
 *  - which controls to show for a given capability answer, and what to say when
 *    transcription is refused or unavailable.
 */

/** What the backend answers on `GET /api/audio/capabilities`. Unusable is false, never an error. */
export interface AudioCapabilities {
  transcription: boolean
  speech: boolean
}

export const AUDIO_CAPABILITIES_UNAVAILABLE: AudioCapabilities = { transcription: false, speech: false }

/** Read anything shaped like a capabilities reply; a malformed one is "unavailable", never a crash. */
export function parseAudioCapabilities(value: unknown): AudioCapabilities {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return AUDIO_CAPABILITIES_UNAVAILABLE
  const record = value as Record<string, unknown>
  return {
    transcription: record.transcription === true,
    speech: record.speech === true,
  }
}

/** The mic shows only when the browser can record and the server says the endpoint exists. */
export function canDictate(caps: AudioCapabilities, mediaSupported: boolean): boolean {
  return caps.transcription && mediaSupported
}

/** MediaRecorder plus one audio input: absent on an insecure origin, an old browser, or a denied-free device. */
export function mediaRecorderSupported(scope: Pick<MediaDevices, 'getUserMedia'> | undefined = globalThis.navigator?.mediaDevices): boolean {
  return typeof scope?.getUserMedia === 'function' && typeof globalThis.MediaRecorder !== 'undefined'
}

/** The one MIME family Amaryl asks the recorder for, best first. The backend allowlist mirrors it. */
export const PREFERRED_AUDIO_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'] as const

/** The recorder's own MIME, or the first the browser says it can record. Empty when none is known. */
export function pickRecordingMime(isTypeSupported?: (type: string) => boolean): string {
  if (!isTypeSupported) return ''
  return PREFERRED_AUDIO_MIMES.find((type) => isTypeSupported(type)) ?? ''
}

/** Longest single hold, in ms. A held button that is forgotten stops by itself; a toggle stops at the same bound. */
export const MAX_RECORDING_MS = 120_000
/** A clip shorter than this is a tap, not a sentence: it is dropped instead of sent for an empty transcript. */
export const MIN_RECORDING_MS = 350

export type TranscriptInsertMode = 'append' | 'caret'

/**
 * Land a transcript in a draft. The transcript is plain text the founder reviews
 * before anything is sent, so it is cleaned (one line, trimmed, sentence case kept)
 * and joined to whatever is already there with a space. An empty transcript leaves
 * the draft untouched so a mis-tap never wipes typed work.
 */
export function insertTranscript(draft: string, transcript: string | null | undefined, mode: TranscriptInsertMode = 'append', caret?: number): string {
  const clean = normalizeTranscript(transcript)
  if (!clean) return draft
  if (mode === 'append') {
    const base = draft.replace(/\s+$/, '')
    return base ? `${base} ${clean}` : clean
  }
  const at = caret === undefined ? draft.length : Math.max(0, Math.min(caret, draft.length))
  const before = draft.slice(0, at)
  const after = draft.slice(at)
  const left = before && !/\s$/.test(before) ? `${before} ` : before
  const right = after && !/^\s/.test(after) ? ` ${after}` : after
  return `${left}${clean}${right}`
}

/** One paragraph: line breaks and repeated spaces collapse, surrounding whitespace is trimmed. A missing value is ''. */
export function normalizeTranscript(transcript: string | null | undefined): string {
  return typeof transcript === 'string' ? transcript.replace(/\s+/g, ' ').trim() : ''
}

export type VoiceErrorKind = 'unavailable' | 'refused' | 'empty' | 'network' | 'permission'

export interface VoiceError {
  kind: VoiceErrorKind
  /** Founder-facing copy, calm and specific. */
  message: string
}

/** The failure a transcription HTTP status means. 503 is the one degradation the feature promises: the control goes away. */
export function transcriptionError(status: number): VoiceError {
  if (status === 503) return { kind: 'unavailable', message: 'Voice is not available on this server right now.' }
  if (status === 413) return { kind: 'refused', message: 'That recording is too long. Try a shorter one.' }
  if (status === 415 || status === 400) return { kind: 'refused', message: 'That recording could not be read. Try again.' }
  if (status === 422) return { kind: 'empty', message: 'Nothing was heard. Try again, closer to the mic.' }
  if (status === 401 || status === 403) return { kind: 'refused', message: 'Voice is not allowed from this device.' }
  return { kind: 'network', message: 'Voice did not answer. Try again.' }
}

export function permissionError(name?: string): VoiceError {
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return { kind: 'permission', message: 'No microphone was found.' }
  if (name === 'NotReadableError' || name === 'TrackStartError') return { kind: 'permission', message: 'The microphone is busy in another app.' }
  return { kind: 'permission', message: 'Microphone access was declined. Allow it in the browser to dictate.' }
}

/** A bare 503 from the speech route means readback is unavailable, not that this briefing failed. */
export function speechUnavailable(status: number): boolean {
  return status === 503 || status === 404
}

// --- Readback -----------------------------------------------------------------

/** Every field is optional-tolerant: the card's own values are partial on a legacy ask. */
export interface BriefReadbackInput {
  name?: string | null
  headline?: string | null
  tracks?: ReadonlyArray<{ name?: string | null; status?: string | null }> | null
  merged?: number | null
  closed?: number | null
}

/** What a briefing says aloud: its name, headline, each track by name and status, then today's counts. */
export function briefReadbackText(input: BriefReadbackInput): string {
  const parts: string[] = []
  const name = normalizeTranscript(input.name)
  const headline = normalizeTranscript(input.headline)
  if (name) parts.push(`${name} briefing.`)
  if (headline && !/^no brief published/i.test(headline)) parts.push(headline)
  const tracks = (input.tracks || []).filter((t) => normalizeTranscript(t.name))
  if (tracks.length > 0) {
    parts.push(`Tracks: ${tracks.map((t) => `${normalizeTranscript(t.name)}, ${normalizeTranscript(t.status)}`).join('. ')}.`)
  }
  const merged = typeof input.merged === 'number' ? input.merged : 0
  const closed = typeof input.closed === 'number' ? input.closed : 0
  parts.push(`${merged} ${merged === 1 ? 'pull request' : 'pull requests'} merged today, ${closed} closed.`)
  return parts.join(' ')
}

export interface DecisionReadbackInput {
  headline?: string | null
  /** The question itself, when it came from a comment. */
  question?: string | null
  recommended?: string | null
  why?: string | null
  options?: ReadonlyArray<string | null | undefined> | null
}

/** What a Needs Decision card says aloud: the headline, the question, the options, then the recommendation and why. */
export function decisionReadbackText(input: DecisionReadbackInput): string {
  const parts: string[] = []
  const headline = normalizeTranscript(input.headline)
  if (headline) parts.push(headline)
  const question = normalizeTranscript(input.question ?? '')
  if (question && question !== headline) parts.push(question)
  const options = (input.options || []).map((o) => normalizeTranscript(o)).filter(Boolean)
  if (options.length > 0) parts.push(`Options: ${options.join('; ')}.`)
  const recommended = normalizeTranscript(input.recommended ?? '')
  if (recommended) parts.push(`Recommended: ${recommended}.`)
  const why = normalizeTranscript(input.why ?? '')
  if (why) parts.push(why)
  return parts.join(' ')
}

/** The text is the identity: two renderings of one briefing share a cache entry, a changed one never reuses stale speech. */
export function readbackCacheKey(text: string | null | undefined): string {
  return `speech:${readbackSha(text)}`
}

/**
 * A synchronous FNV-1a 64-bit digest of the readback text, as 16 hex characters.
 * It is a cache key, not a signature: it needs to be stable across a page reload
 * (so `crypto.subtle`'s async digest is a poor fit for a render-time key) and to
 * change whenever one word of the briefing changes. Collisions only cost one
 * re-synthesis, never a wrong readback, because the cached entry also stores its text.
 */
export function readbackSha(text: string | null | undefined): string {
  // Two 32-bit lanes stand in for one 64-bit word: JavaScript numbers lose the low bits past 2^53.
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const s = typeof text === 'string' ? text : ''
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i)
    h1 = (h1 ^ c) >>> 0
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 = (h2 ^ ((c + 0x9e3779b9 + i) >>> 0)) >>> 0
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

/** The readback speeds the Listen control offers. */
export const READBACK_RATES = [1, 1.25, 1.5] as const
export type ReadbackRate = (typeof READBACK_RATES)[number]

export function nextReadbackRate(current: number): ReadbackRate {
  const idx = READBACK_RATES.findIndex((r) => Math.abs(r - current) < 1e-9)
  return READBACK_RATES[(idx + 1) % READBACK_RATES.length] ?? 1
}

export interface SpeechCacheEntry {
  text: string
  blob: Blob
  contentType: string
  createdAt: number
}

/** Readback audio is cached per briefing SHA. The newest entries win; the cap keeps a long session bounded. */
const SPEECH_CACHE_MAX = 12

export class SpeechCache {
  private entries = new Map<string, SpeechCacheEntry>()

  get(key: string, text: string): SpeechCacheEntry | null {
    const hit = this.entries.get(key)
    if (!hit) return null
    // The key is a digest, so a collision is theoretically possible: the text is checked too.
    if (hit.text !== text) {
      this.entries.delete(key)
      return null
    }
    this.entries.delete(key)
    this.entries.set(key, hit)
    return hit
  }

  set(key: string, entry: SpeechCacheEntry): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
    while (this.entries.size > SPEECH_CACHE_MAX) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  has(key: string, text: string): boolean {
    return this.get(key, text) !== null
  }

  get size(): number {
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
  }
}

/** One in-flight synthesis per key, so two panes reading one briefing share a single request. */
export class InFlight<K, V> {
  private pending = new Map<K, Promise<V>>()

  run(key: K, start: () => Promise<V>): Promise<V> {
    const existing = this.pending.get(key)
    if (existing) return existing
    const p = start().finally(() => {
      this.pending.delete(key)
    })
    this.pending.set(key, p)
    return p
  }

  get size(): number {
    return this.pending.size
  }
}

export const __voiceTest = { SPEECH_CACHE_MAX }
