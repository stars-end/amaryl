/**
 * Voice model: the pure half of hold-to-talk dictation and hands-free readback.
 *
 * A transcript only ever lands in a draft (never sent), a readback is cached
 * under the SHA of its exact text, and every unusable capability answer hides
 * the control instead of raising an error.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  AUDIO_CAPABILITIES_UNAVAILABLE,
  InFlight,
  SpeechCache,
  READBACK_RATES,
  briefReadbackText,
  canDictate,
  decisionReadbackText,
  insertTranscript,
  mediaRecorderSupported,
  nextReadbackRate,
  parseAudioCapabilities,
  permissionError,
  pickRecordingMime,
  readbackCacheKey,
  readbackSha,
  speechUnavailable,
  transcriptionError,
  __voiceTest,
} from '../src/lib/voiceModel.ts'

describe('voice capabilities', () => {
  it('a malformed or partial answer is unavailable, never a crash', () => {
    assert.deepEqual(parseAudioCapabilities(null), AUDIO_CAPABILITIES_UNAVAILABLE)
    assert.deepEqual(parseAudioCapabilities('yes'), AUDIO_CAPABILITIES_UNAVAILABLE)
    assert.deepEqual(parseAudioCapabilities([true]), AUDIO_CAPABILITIES_UNAVAILABLE)
    assert.deepEqual(parseAudioCapabilities({ transcription: 'true', speech: 1 }), AUDIO_CAPABILITIES_UNAVAILABLE)
  })

  it('only a literal true turns a control on', () => {
    assert.deepEqual(parseAudioCapabilities({ transcription: true, speech: true }), { transcription: true, speech: true })
    assert.deepEqual(parseAudioCapabilities({ transcription: true }), { transcription: true, speech: false })
    assert.deepEqual(parseAudioCapabilities({ speech: true }), { transcription: false, speech: true })
  })

  it('the mic needs both the endpoint and a browser that can record', () => {
    assert.equal(canDictate({ transcription: true, speech: false }, true), true)
    assert.equal(canDictate({ transcription: false, speech: true }, true), false)
    assert.equal(canDictate({ transcription: true, speech: true }, false), false)
  })

  it('a browser without MediaRecorder or getUserMedia cannot record', () => {
    assert.equal(mediaRecorderSupported(undefined), false)
    assert.equal(mediaRecorderSupported({ getUserMedia: undefined } as never), false)
  })
})

describe('recording mime', () => {
  it('prefers opus in webm, then plain webm, then ogg, then mp4', () => {
    const all = () => true
    assert.equal(pickRecordingMime(all), 'audio/webm;codecs=opus')
    const safari = (t: string) => t === 'audio/mp4'
    assert.equal(pickRecordingMime(safari), 'audio/mp4')
    const firefox = (t: string) => t === 'audio/ogg;codecs=opus'
    assert.equal(pickRecordingMime(firefox), 'audio/ogg;codecs=opus')
  })

  it('no supported type means an empty string, and the caller does not start a recorder', () => {
    assert.equal(pickRecordingMime(() => false), '')
    assert.equal(pickRecordingMime(undefined), '')
  })
})

describe('insertTranscript', () => {
  it('an empty transcript leaves the draft exactly as it was', () => {
    assert.equal(insertTranscript('ship it', ''), 'ship it')
    assert.equal(insertTranscript('ship it', '   \n  '), 'ship it')
    assert.equal(insertTranscript('', ''), '')
  })

  it('appends with one space and collapses the transcript to one line', () => {
    assert.equal(insertTranscript('Fix the', '  login\n  flow.  '), 'Fix the login flow.')
    assert.equal(insertTranscript('Fix the  ', 'login flow.'), 'Fix the login flow.')
  })

  it('an empty draft takes the transcript alone', () => {
    assert.equal(insertTranscript('', 'Login flow.'), 'Login flow.')
  })

  it('inserts at the caret, adding a space on either side only where one is missing', () => {
    assert.equal(insertTranscript('ship the fix', 'today', 'caret', 9), 'ship the today fix')
    assert.equal(insertTranscript('ship thefix', 'today', 'caret', 8), 'ship the today fix')
    assert.equal(insertTranscript('ship the fix', 'today', 'caret', 0), 'today ship the fix')
    assert.equal(insertTranscript('ship the fix', 'today', 'caret', 13), 'ship the fix today')
  })

  it('a caret outside the draft is clamped, never an exception', () => {
    assert.equal(insertTranscript('abc', 'x', 'caret', 99), 'abc x')
    assert.equal(insertTranscript('abc', 'x', 'caret', -5), 'x abc')
  })

  it('never sends: the result is text for the founder to review, and nothing else is produced', () => {
    const out = insertTranscript('', 'Approve the migration')
    assert.equal(typeof out, 'string')
    assert.equal(out, 'Approve the migration')
  })
})

describe('transcription failures', () => {
  it('503 is the promised degradation: unavailable, and the control hides', () => {
    const err = transcriptionError(503)
    assert.equal(err.kind, 'unavailable')
    assert.match(err.message, /not available/i)
  })

  it('a too-long clip, a wrong type and an empty transcript each say what happened', () => {
    assert.equal(transcriptionError(413).kind, 'refused')
    assert.match(transcriptionError(413).message, /too long/i)
    assert.equal(transcriptionError(415).kind, 'refused')
    assert.equal(transcriptionError(422).kind, 'empty')
    assert.match(transcriptionError(422).message, /nothing was heard/i)
  })

  it('anything else is a network failure with a retry nudge', () => {
    assert.equal(transcriptionError(500).kind, 'network')
    assert.equal(transcriptionError(0).kind, 'network')
  })

  it('microphone permission failures name the cause', () => {
    assert.match(permissionError('NotFoundError').message, /no microphone/i)
    assert.match(permissionError('NotReadableError').message, /another app/i)
    assert.match(permissionError('NotAllowedError').message, /declined/i)
    assert.equal(permissionError(undefined).kind, 'permission')
  })

  it('speech: 503 or a missing route means unavailable; other statuses do not hide the control', () => {
    assert.equal(speechUnavailable(503), true)
    assert.equal(speechUnavailable(404), true)
    assert.equal(speechUnavailable(500), false)
    assert.equal(speechUnavailable(422), false)
  })
})

describe('brief readback', () => {
  const brief = {
    name: 'Lumen Park',
    headline: 'Search ranking shipped; two fixes in review.',
    tracks: [
      { name: 'Search', status: 'On track' },
      { name: 'Billing', status: 'Needs a decision' },
    ],
    merged: 3,
    closed: 5,
  }

  it('reads the name, the headline, every track, then the counts', () => {
    assert.equal(
      briefReadbackText(brief),
      'Lumen Park briefing. Search ranking shipped; two fixes in review. Tracks: Search, On track. Billing, Needs a decision. 3 pull requests merged today, 5 closed.',
    )
  })

  it('an unpublished brief skips the placeholder headline', () => {
    const text = briefReadbackText({ ...brief, headline: 'No brief published yet.' })
    assert.doesNotMatch(text, /no brief published/i)
    assert.match(text, /^Lumen Park briefing\./)
  })

  it('singular counts read as one pull request', () => {
    assert.match(briefReadbackText({ ...brief, merged: 1 }), /1 pull request merged today/)
  })

  it('collapses multi-line text so the synthesiser gets one paragraph', () => {
    assert.match(briefReadbackText({ ...brief, headline: 'A  long\nheadline  here.' }), /A long headline here\./)
  })
})

describe('decision readback', () => {
  it('reads the headline, the question, the options, the recommendation and why', () => {
    assert.equal(
      decisionReadbackText({
        headline: 'Retire the fixture index?',
        question: 'Retire the fixture index?',
        options: ['Retire now', 'Wait', 'Keep it'],
        recommended: 'Wait',
        why: 'The last reader is still running.',
      }),
      'Retire the fixture index? Options: Retire now; Wait; Keep it. Recommended: Wait. The last reader is still running.',
    )
  })

  it('a question that differs from the headline is read; a missing one is skipped', () => {
    const text = decisionReadbackText({ headline: 'Approve the plan', question: 'Can we spend the budget on the plan?', options: ['Yes', 'No'] })
    assert.equal(text, 'Approve the plan Can we spend the budget on the plan? Options: Yes; No.')
    assert.equal(decisionReadbackText({ headline: 'Approve the plan', options: [] }), 'Approve the plan')
  })

  it('never reads an empty Options or Recommended label', () => {
    const text = decisionReadbackText({ headline: 'Decide', options: [' ', ''], recommended: '' })
    assert.equal(text, 'Decide')
  })

  it('a legacy ask with missing fields (no options, no rec, no context) reads its headline and never throws', () => {
    assert.equal(decisionReadbackText({ headline: 'Ship the fix', options: undefined, question: undefined, why: null }), 'Ship the fix')
    assert.equal(decisionReadbackText({ options: ['a'] }), 'Options: a.')
    assert.equal(decisionReadbackText({}), '')
  })
})

describe('brief readback with partial data', () => {
  it('missing tracks and counts read as none and zero, never a crash', () => {
    assert.equal(briefReadbackText({ name: 'Repo', headline: 'Hi', tracks: null }), 'Repo briefing. Hi 0 pull requests merged today, 0 closed.')
    assert.equal(briefReadbackText({}), '0 pull requests merged today, 0 closed.')
  })
})

describe('readback cache key', () => {
  it('is stable across calls and distinct per text', () => {
    assert.equal(readbackSha('a briefing'), readbackSha('a briefing'))
    assert.notEqual(readbackSha('a briefing'), readbackSha('a briefing.'))
    assert.notEqual(readbackSha('ab'), readbackSha('ba'))
  })

  it('is 16 hex characters and changes when one word changes', () => {
    const a = readbackSha('Ship the fix today')
    const b = readbackSha('Ship the fix tomorrow')
    assert.match(a, /^[0-9a-f]{16}$/)
    assert.notEqual(a, b)
  })

  it('an empty text still has a key', () => {
    assert.match(readbackSha(''), /^[0-9a-f]{16}$/)
  })

  it('the cache key names the digest', () => {
    assert.equal(readbackCacheKey('x'), `speech:${readbackSha('x')}`)
  })
})

describe('SpeechCache', () => {
  const entry = (text: string, n: number): never => ({ text, blob: new Blob([String(n)]), contentType: 'audio/mpeg', createdAt: n } as never)

  it('a hit returns the entry and a miss null', () => {
    const cache = new SpeechCache()
    cache.set('k', entry('a briefing', 1))
    assert.equal(cache.get('k', 'a briefing')?.createdAt, 1)
    assert.equal(cache.get('k', 'a changed briefing'), null)
    assert.equal(cache.get('other', 'a briefing'), null)
  })

  it('a digest collision (same key, different text) is a miss and evicts the stale entry', () => {
    const cache = new SpeechCache()
    cache.set('k', entry('a briefing', 1))
    assert.equal(cache.has('k', 'something else entirely'), false)
    assert.equal(cache.size, 0)
  })

  it('is bounded: the least recently used entry leaves first', () => {
    const cache = new SpeechCache()
    for (let i = 0; i < __voiceTest.SPEECH_CACHE_MAX + 3; i += 1) cache.set(`k${i}`, entry(`t${i}`, i))
    assert.equal(cache.size, __voiceTest.SPEECH_CACHE_MAX)
    assert.equal(cache.get('k0', 't0'), null)
    assert.equal(cache.get('k1', 't1'), null)
    assert.equal(cache.get('k2', 't2'), null)
    assert.equal(cache.get('k3', 't3')?.createdAt, 3)
  })

  it('reading an entry keeps it alive past newer ones', () => {
    const cache = new SpeechCache()
    for (let i = 0; i < __voiceTest.SPEECH_CACHE_MAX; i += 1) cache.set(`k${i}`, entry(`t${i}`, i))
    assert.equal(cache.get('k0', 't0')?.createdAt, 0)
    cache.set('new', entry('new', 99))
    assert.equal(cache.get('k0', 't0')?.createdAt, 0)
    assert.equal(cache.get('k1', 't1'), null)
  })

  it('clear empties it', () => {
    const cache = new SpeechCache()
    cache.set('k', entry('a', 1))
    cache.clear()
    assert.equal(cache.size, 0)
  })
})

describe('InFlight', () => {
  it('two callers with one key share a single run', async () => {
    const inflight = new InFlight<string, number>()
    let starts = 0
    const start = () => {
      starts += 1
      return new Promise<number>((resolve) => setTimeout(() => resolve(7), 5))
    }
    const [a, b] = await Promise.all([inflight.run('k', start), inflight.run('k', start)])
    assert.equal(starts, 1)
    assert.deepEqual([a, b], [7, 7])
    assert.equal(inflight.size, 0)
  })

  it('a finished run does not block the next one, and a failure is shared and released', async () => {
    const inflight = new InFlight<string, number>()
    await inflight.run('k', async () => 1)
    assert.equal(await inflight.run('k', async () => 2), 2)
    const fail = () => Promise.reject(new Error('down'))
    await assert.rejects(inflight.run('k', fail), /down/)
    await assert.rejects(inflight.run('k', fail), /down/)
    assert.equal(inflight.size, 0)
  })
})

describe('readback rates', () => {
  it('offers 1x, 1.25x and 1.5x and cycles', () => {
    assert.deepEqual([...READBACK_RATES], [1, 1.25, 1.5])
    assert.equal(nextReadbackRate(1), 1.25)
    assert.equal(nextReadbackRate(1.25), 1.5)
    assert.equal(nextReadbackRate(1.5), 1)
    // An unknown rate (a stale stored preference) resets to normal speed.
    assert.equal(nextReadbackRate(2), 1)
  })
})
