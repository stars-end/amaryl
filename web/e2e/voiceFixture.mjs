/**
 * Synthetic audio for the voice e2e gate. Nothing here is a real recording: the
 * WAV is a quiet sine tone written byte by byte in JS, so the Listen control gets
 * a clip a browser can truly decode and play without an encoder on disk.
 */
export const WAV_SAMPLE_RATE = 8000

/** A 16-bit mono PCM WAV of a quiet sine tone. */
export function syntheticWav(seconds = 6, frequency = 220) {
  const frames = Math.round(WAV_SAMPLE_RATE * seconds)
  const data = Buffer.alloc(frames * 2)
  for (let i = 0; i < frames; i += 1) {
    // Well below full scale: a tone to be played at whatever volume the founder set, never a bang.
    const sample = Math.round(Math.sin((2 * Math.PI * frequency * i) / WAV_SAMPLE_RATE) * 2000)
    data.writeInt16LE(sample, i * 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(WAV_SAMPLE_RATE, 24)
  header.writeUInt32LE(WAV_SAMPLE_RATE * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/**
 * A fake microphone and MediaRecorder, installed before any app code runs. The
 * fake recorder is honest about the parts the composer depends on: it reports
 * the one MIME Amaryl asks for, hands over one chunk per stop and fires
 * `onstop`. What it recorded is counted on `window.__voice` so the gate can
 * assert "one hold, one upload, the track released" without a real device.
 */
export const VOICE_RECORDER_MOCK = `(() => {
  class FakeMediaRecorder {
    static isTypeSupported(type) { return type === 'audio/webm;codecs=opus' }
    constructor(stream, init) {
      this.stream = stream
      this.mimeType = (init && init.mimeType) || 'audio/webm'
      this.state = 'inactive'
      this.ondataavailable = null
      this.onstop = null
    }
    start(timeslice) {
      this.state = 'recording'
      window.__voice.recorders += 1
      window.__voice.timeslice = timeslice
    }
    stop() {
      if (this.state === 'inactive') return
      this.state = 'inactive'
      if (this.ondataavailable) this.ondataavailable({ data: new Blob([new Uint8Array(2048)], { type: this.mimeType }) })
      const done = this.onstop
      this.onstop = null
      if (done) done()
    }
  }
  const fakeStream = () => ({ getTracks: () => [{ stop: () => { window.__voice.trackStops += 1 } }] })
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async (constraints) => {
        window.__voice.gum += 1
        window.__voice.constraints = JSON.stringify(constraints)
        if (window.__voice.deny) throw new DOMException('denied', 'NotAllowedError')
        return fakeStream()
      },
    },
  })
  window.MediaRecorder = FakeMediaRecorder
  window.__voice = { recorders: 0, timeslice: 0, gum: 0, constraints: '', trackStops: 0, deny: false }
})()`

/** What the fake microphone and recorder have seen so far. */
export const voiceCounters = (page) => page.evaluate(() => ({ ...window.__voice }))

/**
 * Mock the three audio routes the proxy serves, counting every request so a
 * gate can prove a cache hit (one synthesis for two listens) or a refusal (a
 * 503 that hides the control). `caps` is the capabilities answer; `speechStatus`
 * and `transcribeStatus` are the statuses those routes answer with.
 */
export async function mockAudioRoutes(page, { caps = { transcription: true, speech: true }, speechStatus = 200, transcribeStatus = 200 } = {}) {
  const seen = { capabilities: 0, speech: 0, speechTexts: [], transcribe: 0, uploads: [] }
  await page.route(/\/api\/audio\/capabilities/, (route) => {
    seen.capabilities += 1
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(caps) })
  })
  await page.route(/\/api\/audio\/speech/, (route) => {
    seen.speech += 1
    let text = ''
    try {
      text = String(JSON.parse(route.request().postData() || '{}').text || '')
    } catch {
      text = ''
    }
    seen.speechTexts.push(text)
    if (speechStatus !== 200) {
      return route.fulfill({ status: speechStatus, contentType: 'application/json', body: JSON.stringify({ detail: 'Speech is unavailable.' }) })
    }
    return route.fulfill({ status: 200, contentType: 'audio/wav', body: syntheticWav(6) })
  })
  await page.route(/\/api\/audio\/transcription/, (route) => {
    seen.transcribe += 1
    const body = route.request().postDataBuffer()
    seen.uploads.push({ bytes: body ? body.length : 0, contentType: route.request().headers()['content-type'] || '' })
    if (transcribeStatus !== 200) {
      return route.fulfill({ status: transcribeStatus, contentType: 'application/json', body: JSON.stringify({ detail: 'Transcription is unavailable.' }) })
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, text: 'Ship the release on Friday.' }) })
  })
  return seen
}
