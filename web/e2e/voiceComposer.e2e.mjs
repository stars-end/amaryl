/**
 * Hold-to-talk dictation and hands-free readback gate against the synthetic
 * fixture backend, with the microphone and the three audio proxy routes mocked.
 *
 *   node e2e/voiceComposer.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The fixture backend has no OpenCode, so its own capabilities route says neither
 * endpoint exists (the answer every other spec's screen gets). Here every
 * `/api/audio/*` request is answered by `page.route` instead (`voiceFixture.mjs`):
 * capabilities, speech and transcription, each counted. A fake MediaRecorder and microphone are installed before the app
 * loads, so a hold is a real hold (press, speak, release) without a device.
 *
 * Gates, at 3440x1440, 1440x900 and 390x844:
 *   1. the composer mic: a held button records, release uploads exactly one
 *      clip to the proxy and its transcript lands in the draft at the caret;
 *      nothing is sent to the session (no prompt POST) until the founder presses
 *      Send;
 *   2. the shortcut: Shift+Cmd+M in a focused composer starts a hold and the
 *      same chord ends it; Escape drops the clip without an upload; a tap is
 *      not a sentence and uploads nothing;
 *   3. a declined microphone says so in words next to the mic, and the mic stays;
 *   4. Listen on an Inbox Briefing: play/pause, 1x / 1.25x / 1.5x, one
 *      synthesis per briefing text (a second listen and a re-opened briefing
 *      both replay from the cache);
 *   5. Listen on a Needs Decision card reads the card's own headline, options
 *      and recommendation;
 *   6. the controls hide gracefully: no mic and no Listen when the server says
 *      neither endpoint exists, no mic when the browser cannot record, the
 *      Listen control goes away after a 503, and so does the mic;
 *   7. no horizontal overflow or clipping, and review PNGs land in SHOTS_DIR:
 *      voice-composer-<viewport>.png (the mic held, recording),
 *      voice-brief-<viewport>.png (Listen playing with its speed control) and
 *      voice-decision-<viewport>.png (Listen on a decision card).
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { VOICE_RECORDER_MOCK, mockAudioRoutes, voiceCounters } from './voiceFixture.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]
const ON = { transcription: true, speech: true }
const OFF = { transcription: false, speech: false }
const TRANSCRIPT = 'Ship the release on Friday.'

const OVERFLOW = (page) =>
  page.evaluate(() => {
    const root = document.documentElement
    return root.scrollWidth > window.innerWidth + 1
      ? `document scrollWidth ${root.scrollWidth} > ${window.innerWidth}`
      : ''
  })

const settle = async (page) => {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    const animations = document.getAnimations().filter((a) => {
      const timing = a.effect?.getComputedTiming?.()
      return timing && Number.isFinite(timing.endTime)
    })
    await Promise.all(animations.map((a) => a.finished.catch(() => {})))
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await page.waitForTimeout(250)
}

/** A control is clipped when its box escapes its nearest scroll container or the viewport. */
const clipped = async (locator) => {
  const box = await locator.boundingBox()
  if (!box) return 'not rendered'
  return locator.evaluate((el) => {
    const own = el.getBoundingClientRect()
    let node = el.parentElement
    while (node) {
      const style = getComputedStyle(node)
      if (style.overflowX !== 'visible') {
        const r = node.getBoundingClientRect()
        if (own.left < r.left - 1 || own.right > r.right + 1) return `clipped by ${node.getAttribute('data-testid') || node.className}`
      }
      node = node.parentElement
    }
    if (own.left < -1 || own.right > window.innerWidth + 1) return 'clipped by the viewport'
    return ''
  })
}

/** The composer that owns the first visible mic: its textarea and its mic, as one pair. */
const firstComposer = (page) => {
  const mic = page.locator('[data-testid="composer-mic"]').first()
  const composer = mic.locator('xpath=ancestor::*[contains(@class,"agy-composer")]').first()
  return { mic, composer, textarea: composer.locator('textarea').first() }
}

const openSession = async (page) => {
  await page.goto(`${BASE}/#/s/lumen-park%3Aoc`)
  await page.locator('[data-testid="composer-mic"]').first().waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForLoadState('networkidle')
}

const micState = (mic) => mic.getAttribute('data-state')

async function holdMic(page, mic, ms = 700) {
  const box = await mic.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(ms)
}

/** Count every prompt the page posted to a session: a transcript must never add one. */
const countPrompts = (page) => {
  let prompts = 0
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/agy\/sessions\/[^/]+\/prompt$/.test(new URL(req.url()).pathname)) prompts += 1
  })
  return () => prompts
}

const openBrief = async (page) => {
  await page.goto(`${BASE}/#/home`)
  const inbox = page.locator('[data-testid="unified-inbox"]').first()
  await inbox.waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForLoadState('networkidle')
  // At the wide sizes the Home board and the rail both draw the inbox; the main one is first.
  const row = page.locator('[data-testid="unified-inbox"]').first().locator('[data-testid="inbox-brief-row"]').first()
  await row.scrollIntoViewIfNeeded()
  await row.locator('button').first().click()
  const pane = page.locator('[data-testid="brief-pane"]').first()
  await pane.waitFor({ state: 'visible', timeout: 5000 })
  await settle(page)
  return pane
}

const openDecision = async (page) => {
  await page.goto(`${BASE}/#/needs/fx-gate-other`)
  await page.locator('[data-testid="inbox-reading-pane"]').first().waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForLoadState('networkidle')
  await settle(page)
  return page.locator('[data-testid="inbox-reading-pane"]').first()
}

const audioState = (scope) =>
  scope.evaluate((el) => {
    const a = el.querySelector('audio')
    return a ? { paused: a.paused, rate: a.playbackRate, ready: a.readyState, error: a.error ? a.error.code : null } : null
  })

const browser = await chromium.launch()

for (const vp of VIEWPORTS) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
  await ctx.addInitScript(VOICE_RECORDER_MOCK)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    // The mocked 503 / 404 answers below are logged by the browser as failed resources; they are the point.
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`)
  })
  const seen = await mockAudioRoutes(page)
  const prompts = countPrompts(page)
  try {
    // --- 1. Hold to talk: one hold, one upload, the transcript in the draft, nothing sent. ---
    await openSession(page)
    let { mic, textarea } = firstComposer(page)
    const micClipping = await clipped(mic)
    if (micClipping) fail(`${vp.tag} mic: ${micClipping}`)
    else log(`${vp.tag}: the composer mic is on screen and not clipped`)

    await textarea.click()
    await page.keyboard.type('Draft: ')
    await holdMic(page, mic, 1300)
    if ((await micState(mic)) !== 'recording') fail(`${vp.tag} hold: the mic did not record while held (state ${await micState(mic)})`)
    else log(`${vp.tag}: holding the mic records`)
    // The label names the hold in whole seconds (so a sub-second hold honestly reads 0:00) and
    // advances as it is held: hold past the first second and wait for the label to say so.
    // The label is "Stop recording (m:ss)", the elapsed time in parentheses (MicButton's formatElapsed).
    const ELAPSED = /^Stop recording \((\d+):(\d\d)\)$/
    const label = (await mic.getAttribute('aria-label')) || ''
    if (!ELAPSED.test(label)) fail(`${vp.tag} hold: label is ${JSON.stringify(label)}`)
    const advanced = await page
      .waitForFunction((re) => {
        const m = re.exec(document.querySelector('[data-testid="composer-mic"]')?.getAttribute('aria-label') || '')
        return !!m && !(m[1] === '0' && m[2] === '00')
      }, ELAPSED, { timeout: 3000 })
      .then(() => true, () => false)
    const later = (await mic.getAttribute('aria-label')) || ''
    const laterMatch = ELAPSED.exec(later)
    // Passed the first second: the label still names a hold (matched ELAPSED) and is no longer 0:00.
    if (!advanced || !laterMatch || (laterMatch[1] === '0' && laterMatch[2] === '00')) fail(`${vp.tag} hold: the label did not advance past 0:00 while held (${JSON.stringify(label)} -> ${JSON.stringify(later)})`)
    else log(`${vp.tag}: the recording label advances while held (${later})`)
    const during = await voiceCounters(page)
    if (during.recorders !== 1 || during.gum !== 1) fail(`${vp.tag} hold: expected one recorder and one microphone, saw ${JSON.stringify(during)}`)
    if (!/"audio":true/.test(during.constraints)) fail(`${vp.tag} hold: getUserMedia asked for ${during.constraints}`)
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, `voice-composer-${vp.tag}.png`) })
    }
    await page.mouse.up()
    await page.waitForFunction(() => document.querySelector('[data-testid="composer-mic"]').getAttribute('data-state') === 'idle', null, { timeout: 8000 })
    const value = await textarea.inputValue()
    if (value !== `Draft: ${TRANSCRIPT}`) fail(`${vp.tag} hold: the draft is ${JSON.stringify(value)}`)
    else log(`${vp.tag}: the transcript lands in the draft after what was typed`)
    if (seen.transcribe !== 1) fail(`${vp.tag} hold: ${seen.transcribe} uploads for one hold`)
    if (seen.uploads[0] && !/^audio\/(webm|ogg|mp4)/.test(seen.uploads[0].contentType)) fail(`${vp.tag} hold: uploaded as ${seen.uploads[0].contentType}`)
    const after = await voiceCounters(page)
    if (after.trackStops < 1) fail(`${vp.tag} hold: the microphone track was not released`)
    const focused = await textarea.evaluate((el) => document.activeElement === el)
    if (!focused) fail(`${vp.tag} hold: the composer did not take focus back`)
    if (prompts() !== 0) fail(`${vp.tag} hold: a transcript sent ${prompts()} prompt(s) without Send`)
    else log(`${vp.tag}: one hold uploaded one clip and sent nothing`)
    if ((await mic.getAttribute('aria-pressed')) !== 'false') fail(`${vp.tag} hold: the mic stayed pressed after release`)

    // A hold that starts at the caret inserts there rather than at the end.
    await textarea.fill('alpha omega')
    await textarea.evaluate((el) => el.setSelectionRange(6, 6))
    await holdMic(page, mic, 450)
    await page.mouse.up()
    await page.waitForFunction(() => document.querySelector('[data-testid="composer-mic"]').getAttribute('data-state') === 'idle', null, { timeout: 8000 })
    const atCaret = await textarea.inputValue()
    if (atCaret !== `alpha ${TRANSCRIPT} omega`) fail(`${vp.tag} caret: the draft is ${JSON.stringify(atCaret)}`)
    else log(`${vp.tag}: a transcript lands at the caret`)
    if (seen.transcribe !== 2) fail(`${vp.tag} caret: ${seen.transcribe} uploads after two holds`)

    // --- 2. The shortcut, Escape and a tap. ---
    await textarea.fill('')
    await textarea.click()
    await page.keyboard.press('Meta+Shift+KeyM')
    await page.waitForTimeout(150)
    if ((await micState(mic)) !== 'recording') fail(`${vp.tag} shortcut: Shift+Cmd+M did not start a hold`)
    await page.waitForTimeout(500)
    await page.keyboard.press('Meta+Shift+KeyM')
    await page.waitForFunction(() => document.querySelector('[data-testid="composer-mic"]').getAttribute('data-state') === 'idle', null, { timeout: 8000 })
    const byChord = await textarea.inputValue()
    if (byChord !== TRANSCRIPT) fail(`${vp.tag} shortcut: the draft is ${JSON.stringify(byChord)}`)
    else log(`${vp.tag}: Shift+Cmd+M starts and ends a hold`)
    if (seen.transcribe !== 3) fail(`${vp.tag} shortcut: ${seen.transcribe} uploads after the chord hold`)

    await textarea.fill('')
    await textarea.click()
    await page.keyboard.press('Meta+Shift+KeyM')
    await page.waitForTimeout(500)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    if ((await micState(mic)) !== 'idle') fail(`${vp.tag} escape: a cancelled hold is still ${await micState(mic)}`)
    if ((await textarea.inputValue()) !== '') fail(`${vp.tag} escape: a cancelled hold left a transcript`)
    if (seen.transcribe !== 3) fail(`${vp.tag} escape: a cancelled hold uploaded a clip (${seen.transcribe})`)
    else log(`${vp.tag}: Escape drops the clip without an upload`)

    const box = await mic.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.up()
    await page.waitForTimeout(400)
    if (seen.transcribe !== 3) fail(`${vp.tag} tap: a tap uploaded a clip (${seen.transcribe})`)
    if ((await textarea.inputValue()) !== '') fail(`${vp.tag} tap: a tap left a transcript`)
    else log(`${vp.tag}: a tap is not a sentence and uploads nothing`)

    // --- 3. A declined microphone is said in words; the mic stays. ---
    await page.evaluate(() => {
      window.__voice.deny = true
    })
    await holdMic(page, mic, 120)
    await page.mouse.up()
    await page.waitForTimeout(300)
    await page.evaluate(() => {
      window.__voice.deny = false
    })
    const error = page.locator('[data-testid="composer-mic-error"]').first()
    if ((await error.count()) === 0 || !/declined/i.test(await error.innerText())) fail(`${vp.tag} deny: no declined-mic message`)
    else log(`${vp.tag}: a declined microphone says so`)
    if ((await page.locator('[data-testid="composer-mic"]').count()) === 0) fail(`${vp.tag} deny: the mic disappeared on a declined prompt`)
    await error.locator('button').click()
    if ((await page.locator('[data-testid="composer-mic-error"]').count()) !== 0) fail(`${vp.tag} deny: Dismiss left the message`)

    // --- 4. Listen on an Inbox Briefing. ---
    const pane = await openBrief(page)
    const listen = pane.locator('[data-testid="listen-control"][data-surface="brief"]')
    const toggle = listen.locator('[data-testid="listen-toggle"]')
    if ((await toggle.count()) !== 1) fail(`${vp.tag} brief: ${await toggle.count()} Listen controls on a briefing`)
    await toggle.click()
    await page.waitForFunction(() => document.querySelector('[data-testid="brief-pane"] audio')?.paused === false, null, { timeout: 8000 })
    if ((await toggle.getAttribute('data-state')) !== 'playing') fail(`${vp.tag} brief: state is ${await toggle.getAttribute('data-state')} while playing`)
    else log(`${vp.tag}: Listen plays a briefing`)
    if (seen.speech !== 1) fail(`${vp.tag} brief: ${seen.speech} syntheses for one listen`)
    const rate = listen.locator('[data-testid="listen-rate"]')
    if ((await rate.count()) !== 1) fail(`${vp.tag} brief: no speed control while playing`)
    const speeds = []
    for (let i = 0; i < 4; i += 1) {
      speeds.push((await audioState(pane)).rate)
      await rate.click()
      await page.waitForTimeout(80)
    }
    if (speeds.slice(0, 3).join(',') !== '1,1.25,1.5' || speeds[3] !== 1) fail(`${vp.tag} brief: speeds were ${speeds.join(',')}`)
    else log(`${vp.tag}: the speed cycles 1x, 1.25x, 1.5x and back to 1x`)
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, `voice-brief-${vp.tag}.png`) })
    }
    await toggle.click()
    await page.waitForTimeout(150)
    if ((await audioState(pane)).paused !== true) fail(`${vp.tag} brief: the readback did not pause`)
    if ((await toggle.innerText()).trim() !== 'Listen') fail(`${vp.tag} brief: the toggle did not return to Listen`)
    else log(`${vp.tag}: Listen pauses`)
    await toggle.click()
    await page.waitForFunction(() => document.querySelector('[data-testid="brief-pane"] audio')?.paused === false, null, { timeout: 8000 })
    if (seen.speech !== 1) fail(`${vp.tag} brief: resuming synthesised again (${seen.speech})`)
    // Leave the briefing and come back: the same text replays from the cache.
    await openDecision(page)
    const paneAgain = await openBrief(page)
    await paneAgain.locator('[data-testid="listen-toggle"]').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="brief-pane"] audio')?.paused === false, null, { timeout: 8000 })
    if (seen.speech !== 1) fail(`${vp.tag} brief cache: an unchanged briefing was synthesised again (${seen.speech})`)
    else log(`${vp.tag}: an unchanged briefing replays from the cache`)
    const readText = seen.speechTexts[0] || ''
    if (!/briefing/i.test(readText) || !/pull requests? merged/i.test(readText)) fail(`${vp.tag} brief: readback is ${JSON.stringify(readText.slice(0, 80))}`)

    // --- 5. Listen on a Needs Decision card. ---
    await page.goto(`${BASE}/#/needs/fx-gate-other`)
    const card = page.locator('[data-testid="inbox-reading-pane"]').first()
    await card.waitFor({ state: 'visible', timeout: 10000 })
    await settle(page)
    const decision = card.locator('[data-testid="listen-control"][data-surface="decision"]')
    const decisionToggle = decision.locator('[data-testid="listen-toggle"]')
    if ((await decisionToggle.count()) !== 1) fail(`${vp.tag} decision: ${await decisionToggle.count()} Listen controls on the card`)
    const decisionClipping = await clipped(decisionToggle)
    if (decisionClipping) fail(`${vp.tag} decision Listen: ${decisionClipping}`)
    await decisionToggle.click()
    await page.waitForFunction(() => document.querySelector('[data-testid="inbox-reading-pane"] audio')?.paused === false, null, { timeout: 8000 })
    if (seen.speech !== 2) fail(`${vp.tag} decision: ${seen.speech} syntheses after the decision listen`)
    const said = seen.speechTexts[1] || ''
    const headline = (await card.locator('h1').first().innerText()).replace(/\s+/g, ' ').trim()
    if (!headline || said.indexOf(headline) !== 0) fail(`${vp.tag} decision: the readback does not start with the card's headline ${JSON.stringify(headline)} (${JSON.stringify(said.slice(0, 60))})`)
    if (!/ Options: .+; .+\./.test(said)) fail(`${vp.tag} decision: the readback lists no options (${JSON.stringify(said.slice(0, 120))})`)
    else log(`${vp.tag}: a decision card reads its own headline and options`)
    if (SHOTS) {
      await settle(page)
      await page.screenshot({ path: path.join(SHOTS, `voice-decision-${vp.tag}.png`) })
    }
    const overflow = await OVERFLOW(page)
    if (overflow) fail(`${vp.tag}: horizontal overflow (${overflow})`)

    await ctx.close()
  } catch (err) {
    fail(`${vp.tag}: ${err && err.message ? err.message.split('\n')[0] : err}`)
    await ctx.close().catch(() => {})
  }

  // --- 6. Graceful hiding: no endpoint, no control. The app asks for capabilities once per
  // load, so this is a fresh context whose answer is "neither endpoint exists". ---
  const offCtx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
  await offCtx.addInitScript(VOICE_RECORDER_MOCK)
  const off = await offCtx.newPage()
  const offErrors = []
  off.on('pageerror', (e) => offErrors.push(`pageerror: ${e.message}`))
  await mockAudioRoutes(off, { caps: OFF })
  try {
    await off.goto(`${BASE}/#/s/lumen-park%3Aoc`)
    await off.waitForLoadState('networkidle')
    await off.waitForTimeout(500)
    if ((await off.locator('[data-testid="composer-mic"]').count()) !== 0) fail(`${vp.tag} off: a mic is drawn without the endpoint`)
    await off.goto(`${BASE}/#/needs/fx-gate-other`)
    await off.locator('[data-testid="inbox-reading-pane"]').first().waitFor({ state: 'visible', timeout: 10000 })
    await off.waitForTimeout(400)
    if ((await off.locator('[data-testid="listen-control"]').count()) !== 0) fail(`${vp.tag} off: a Listen control is drawn without the endpoint`)
    else log(`${vp.tag}: no mic and no Listen when the server has neither endpoint`)
    for (const e of offErrors) fail(`${vp.tag} off: ${e}`)
  } catch (err) {
    fail(`${vp.tag} off: ${err && err.message ? err.message.split('\n')[0] : err}`)
  } finally {
    await offCtx.close()
  }
}

// A browser that cannot record shows no mic, even when the endpoint exists. One desktop size is enough.
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await ctx.newPage()
  await mockAudioRoutes(page)
  try {
    await page.goto(`${BASE}/#/s/lumen-park%3Aoc`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(500)
    // Headless Chromium does have MediaRecorder; remove it to stand in for a browser without one.
    if ((await page.locator('[data-testid="composer-mic"]').count()) === 0) {
      log('1440x900: no mic in a browser that cannot record')
    } else {
      await ctx.addInitScript(`delete window.MediaRecorder; Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })`)
      await page.reload()
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(500)
      if ((await page.locator('[data-testid="composer-mic"]').count()) !== 0) fail('1440x900: a mic is drawn in a browser that cannot record')
      else log('1440x900: no mic in a browser that cannot record')
    }
  } catch (err) {
    fail(`no-recorder: ${err && err.message ? err.message.split('\n')[0] : err}`)
  } finally {
    await ctx.close()
  }
}

// A 503 from either route takes its control away instead of leaving a broken button. One desktop size is enough.
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  await ctx.addInitScript(VOICE_RECORDER_MOCK)
  const page = await ctx.newPage()
  const seen = await mockAudioRoutes(page, { speechStatus: 503, transcribeStatus: 503 })
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  try {
    const pane = await openBrief(page)
    const toggle = pane.locator('[data-testid="listen-toggle"]')
    if ((await toggle.count()) !== 1) fail(`503: no Listen control before the refusal`)
    await toggle.click()
    await page.waitForFunction(() => document.querySelector('[data-testid="brief-pane"] [data-testid="listen-control"]') === null, null, { timeout: 5000 })
    if (seen.speech !== 1) fail(`503: ${seen.speech} speech requests`)
    else log('1440x900: a 503 takes the Listen control away')

    await openSession(page)
    const { mic } = firstComposer(page)
    if ((await mic.count()) === 0) fail(`503: no mic before the refusal`)
    // Name the composer this mic lives in now, while it exists, by the attribute the composer owns.
    // (A locator derived from the mic re-targets the other composer's mic once this one unmounts,
    // and so can never observe the detach.)
    const kind = await mic.evaluate((el) => el.closest('.agy-composer[data-voice]')?.getAttribute('data-voice') || '')
    if (!kind) fail('503: the first mic is not inside a composer')
    const refused = page.locator(`.agy-composer[data-voice="${kind}"] [data-testid="composer-mic"]`)
    await holdMic(page, mic, 500)
    await page.mouse.up()
    // The composer that was refused loses its mic for the session; it is the only one that asked.
    const gone = await refused.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false)
    if (!gone) fail(`503: the refused composer (${kind}) kept its mic`)
    // The sibling composer never asked, so its own mic stays: a refusal is per composer, not global.
    const kept = await page.locator('[data-testid="composer-mic"]').count()
    if (kept !== 1) fail(`503: ${kept} mic(s) left on screen; the composer that never asked should keep exactly one`)
    if (seen.transcribe !== 1) fail(`503: ${seen.transcribe} transcription requests`)
    else log('1440x900: a 503 takes the mic away')
    for (const e of errors) fail(`503: ${e}`)
  } catch (err) {
    fail(`503: ${err && err.message ? err.message.split('\n')[0] : err}`)
  } finally {
    await ctx.close()
  }
}

await browser.close()
if (failures.length) {
  console.error(`voice-composer: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('voice-composer: hold-to-talk and Listen hold at every viewport, and hide when voice is unavailable')
