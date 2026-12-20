/**
 * Binding behavioural gate for video artifacts: playback, Range serving and
 * paused-frame annotations.
 *
 *   node e2e/artifactsVideo.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * Gates:
 *   1. a WebM artifact opens as a plain `<video controls>` viewer and its
 *      bytes are served with `Accept-Ranges: bytes`, 206 for a byte range,
 *      416 for an unsatisfiable one, and the artifact security headers;
 *   2. Annotate mode shows the video, and after pausing on a frame, "Comment on
 *      frame" captures that paused frame to a real PNG and POSTs it to
 *      `/api/artifacts/<id>/frames` as image/png; the stored name is the
 *      sha256 of the posted PNG + `.png`;
 *   3. the video_frame annotation carries `{timeSec, frameFile}` and Send to
 *      draft queues the exact canonical Markdown draft into the owning
 *      session's composer, with no POST from the draft step;
 *   4. review PNGs at 3440x1440 (dpr 1), 1440x900 (dpr 2) and 390x844 into
 *      SHOTS_DIR (`artifacts-video-*.png`), with no horizontal overflow.
 *
 * Runs against the synthetic fixture backend (e2e/fixture-server.mjs), which
 * serves a made-up 320x180 WebM clip only: no real session, path or host.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { ARTIFACT_VIDEO_FIXTURE_PATH } from './artifactFixture.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const browser = await chromium.launch()
const errors = []

const GALLERY = '[data-testid="artifacts-gallery"]'
const ROW = '[data-testid="gallery-row"]'
const VIEWER = '[data-testid="artifact-viewer"]'
const MODE_ANNOTATE = '[data-testid="artifact-viewer-mode-annotate"]'
const SEND = '[data-testid="annotations-send-draft"]'
const ADD_FRAME = '[data-testid="annotations-add-frame"]'
const VIEWER_VIDEO = '[data-testid="artifact-viewer-video"]'
const ANNOTATE_VIDEO = '[data-testid="artifact-annotate-video"]'
const VIDEO_STAGE = '[data-testid="artifact-annotate-video-stage"]'
const ANNOTATION_ITEM = '[data-testid="annotation-item"]'
const TITLE = 'Annotate clip'
const FRAME_TIME = 0.5
const COMMENT = 'The paused frame is a flat blue rectangle.'
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

async function newPage(viewport, deviceScaleFactor = 1) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  return { ctx, page }
}

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `artifacts-video-${name}.png`) }) : Promise.resolve())

function recordRequests(page) {
  const seen = []
  const onRequest = (req) => seen.push({ method: req.method(), url: req.url() })
  page.on('request', onRequest)
  return { seen, stop: () => page.off('request', onRequest) }
}

/** Reset the fixture store, then ingest the synthetic WebM clip. */
async function resetAndSeed() {
  const reset = await fetch(`${BASE}/__fixture/reset`, { method: 'POST' })
  if (!reset.ok) fail(`fixture: reset answered ${reset.status}`)
  const ingest = await fetch(`${BASE}/api/artifacts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repo: 'lumen-park',
      title: TITLE,
      ownerTarget: 'lumen-park:oc',
      ownerHarness: 'opencode',
      files: [ARTIFACT_VIDEO_FIXTURE_PATH],
    }),
  })
  if (!ingest.ok) {
    fail(`fixture: video ingest answered ${ingest.status} (${await ingest.text()})`)
    return null
  }
  const manifest = await ingest.json()
  if (!manifest?.id || !manifest?.files?.[0]) {
    fail('fixture: the video manifest is missing its id or file')
    return null
  }
  return { manifest, file: manifest.files[0] }
}

async function openGallery(page) {
  await page.goto(`${BASE}/#/artifacts`)
  await page.locator(GALLERY).waitFor({ state: 'visible', timeout: 15000 })
  await page.locator(ROW).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(250)
}

async function openVideo(page) {
  await page.locator(ROW, { hasText: TITLE }).click()
  await page.locator(VIEWER).waitFor({ state: 'visible', timeout: 5000 })
}

async function openAnnotate(page) {
  await page.locator(MODE_ANNOTATE).waitFor({ state: 'visible', timeout: 5000 })
  await page.locator(MODE_ANNOTATE).click()
  await page.locator(VIDEO_STAGE).waitFor({ state: 'visible', timeout: 5000 })
  await page.locator(ANNOTATE_VIDEO).waitFor({ state: 'visible', timeout: 5000 })
  await page
    .waitForFunction(
      () => {
        const v = document.querySelector('[data-testid="artifact-annotate-video"]')
        return Boolean(v && v.readyState >= 2 && v.videoWidth === 320 && v.videoHeight === 180)
      },
      null,
      { timeout: 10000 },
    )
    .catch(() => fail('video: the annotator video never loaded its metadata (320x180)'))
}

async function pauseAt(page, timeSec) {
  await page
    .waitForFunction(
      () => {
        const v = document.querySelector('[data-testid="artifact-annotate-video"]')
        return Boolean(v && v.readyState >= 2 && v.videoWidth > 0)
      },
      null,
      { timeout: 10000 },
    )
    .catch(() => fail('video: the annotator video never became seekable'))
  const actual = await page.evaluate(
    (target) =>
      new Promise((resolve) => {
        const v = document.querySelector('[data-testid="artifact-annotate-video"]')
        if (!v) return resolve(null)
        const settle = () => {
          v.pause()
          resolve(v.currentTime)
        }
        if (Math.abs(v.currentTime - target) < 0.0005 && v.readyState >= 2) {
          settle()
          return
        }
        v.addEventListener('seeked', settle, { once: true })
        v.currentTime = target
        setTimeout(settle, 2000)
      }),
    timeSec,
  )
  if (actual === null || Math.abs(actual - timeSec) > 0.05) {
    fail(`video: could not pause at ${timeSec}s (currentTime=${actual})`)
  }
  return actual
}

const oneLine = (raw) => raw.replace(/\s+/g, ' ').trim()
const displayTime = (value) => `${String(Number(value.toFixed(3)))}s`

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key])
    return out
  }
  return value
}

function annotationLine(annotation) {
  const comment = oneLine(annotation.comment)
  if (annotation.kind === 'video_frame') {
    const { timeSec, frameFile } = annotation.target
    return `- **video_frame** ${displayTime(timeSec)} ${frameFile}: ${comment}`
  }
  if (annotation.kind === 'image_pin') {
    const { x, y } = annotation.target
    return `- **image_pin** (${x}, ${y}): ${comment}`
  }
  return `- **${annotation.kind}**: ${comment}`
}

function expectedDraft(manifest, revision, annotations) {
  const payload = { artifact_id: manifest.id, revision, annotations }
  return [
    `## Annotation feedback · ${manifest.title}`,
    ...annotations.map(annotationLine),
    '```amaryl-annotations',
    JSON.stringify(canonicalize(payload)),
    '```',
  ].join('\n')
}

/** Capture the paused frame, verify the upload, and return the annotation target. */
async function addPausedFrameComment(page, manifest, file, label, timeSec = FRAME_TIME) {
  const at = await pauseAt(page, timeSec)
  const uploadPromise = page.waitForResponse(
    (res) => res.url() === `${BASE}/api/artifacts/${manifest.id}/frames` && res.request().method() === 'POST',
    { timeout: 10000 },
  )
  await page.locator(ADD_FRAME).click()
  const upload = await uploadPromise.catch(() => null)
  if (!upload) {
    fail(`${label}: Comment on frame made no POST to the frame endpoint`)
    return null
  }
  if (upload.status() !== 200) {
    fail(`${label}: frame upload answered ${upload.status()} (${await upload.text().catch(() => '')})`)
    return null
  }
  if (upload.request().headers()['content-type'] !== 'image/png') {
    fail(`${label}: frame upload content-type is ${JSON.stringify(upload.request().headers()['content-type'])}, expected image/png`)
    return null
  }
  const descriptor = await upload.json().catch(() => null)
  if (!descriptor || typeof descriptor.frameFile !== 'string' || typeof descriptor.sha256 !== 'string' || typeof descriptor.bytes !== 'number') {
    fail(`${label}: frame upload returned an invalid descriptor ${JSON.stringify(descriptor)}`)
    return null
  }
  const stored = await (await fetch(`${BASE}/__fixture/frames?artifact=${manifest.id}`)).json()
  const storedFrame = (stored.frames || []).find((entry) => entry.frameFile === descriptor.frameFile)
  const posted = storedFrame ? Buffer.from(storedFrame.base64, 'base64') : null
  if (!posted || !posted.subarray(0, 8).equals(PNG_SIGNATURE)) {
    fail(`${label}: the stored frame is not a PNG (missing signature)`)
    return null
  }
  const sha256 = createHash('sha256').update(posted).digest('hex')
  const frameFile = `${sha256}.png`
  if (descriptor.frameFile !== frameFile || descriptor.sha256 !== sha256 || descriptor.bytes !== posted.length) {
    fail(`${label}: frame descriptor ${JSON.stringify(descriptor)} does not match the stored PNG (${frameFile}, ${posted.length} bytes)`)
    return null
  }
  log(`${label}: paused frame uploaded as image/png (${posted.length} bytes, ${frameFile.slice(0, 12)}…png)`)

  const item = page.locator(`${ANNOTATION_ITEM}[data-kind="video_frame"]`).first()
  await item.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail(`${label}: no video_frame annotation appeared`))
  const summary = await item.locator('[data-testid="annotation-summary"]').textContent().catch(() => '')
  const expectedSummary = `video_frame ${displayTime(at)} ${frameFile}`
  if (summary !== expectedSummary) {
    fail(`${label}: annotation summary is ${JSON.stringify(summary)}, expected ${JSON.stringify(expectedSummary)}`)
  } else {
    log(`${label}: annotation summary is ${JSON.stringify(summary)}`)
  }
  await item.locator('[data-testid="annotation-comment-input"]').fill(COMMENT)
  return { timeSec: at, frameFile }
}

async function screenshotAt(size, dpr, name, manifest, file) {
  const { ctx, page } = await newPage(size, dpr)
  await openGallery(page)
  await openVideo(page)
  await openAnnotate(page)
  const target = await addPausedFrameComment(page, manifest, file, `shot-${name}`, FRAME_TIME)
  if (!target) {
    await ctx.close()
    return
  }
  await page.waitForTimeout(300)
  if (!(await noHorizontalOverflow(page))) fail(`shot-${name}: horizontal overflow at ${size.width}x${size.height}`)
  else log(`shot-${name}: no horizontal overflow at ${size.width}x${size.height}`)
  await shot(page, name)
  await ctx.close()
}

const seeded = await resetAndSeed()
if (!seeded) {
  await browser.close()
  process.exit(1)
}
const { manifest, file } = seeded

// ---- 1–3. Desktop 1440x900 (dpr 2): playback, Range, paused-frame draft ---------------
const { ctx, page } = await newPage({ width: 1440, height: 900 }, 2)
await openGallery(page)
await openVideo(page)

const viewerFacts = await page.evaluate(() => {
  const v = document.querySelector('[data-testid="artifact-viewer-video"]')
  if (!v) return null
  return { controls: v.controls, src: v.getAttribute('src'), preload: v.getAttribute('preload'), playsInline: v.playsInline }
})
if (!viewerFacts) {
  fail('video-1440: the viewer did not render <video controls> for the WebM artifact')
} else {
  if (!viewerFacts.controls) fail('video-1440: the viewer video has no native controls')
  if (viewerFacts.src !== `/api/artifacts/${manifest.id}/files/${encodeURIComponent(file.name)}`) {
    fail(`video-1440: viewer video src is ${JSON.stringify(viewerFacts.src)}`)
  }
  if (viewerFacts.preload !== 'metadata') fail(`video-1440: viewer video preload is ${JSON.stringify(viewerFacts.preload)}`)
  log('video-1440: the viewer renders a plain <video controls preload="metadata">')
}

await page
  .waitForFunction(
    () => {
      const v = document.querySelector('[data-testid="artifact-viewer-video"]')
      return Boolean(v && v.readyState >= 1 && v.videoWidth === 320 && v.videoHeight === 180)
    },
    null,
    { timeout: 10000 },
  )
  .then(() => log('video-1440: Chromium decoded the 320x180 WebM metadata'))
  .catch(() => fail('video-1440: Chromium could not load the WebM metadata'))

const range = await page.evaluate(async (src) => {
  const first = await fetch(src, { headers: { Range: 'bytes=0-15' } })
  const bytes = [...new Uint8Array(await first.arrayBuffer())]
  const bad = await fetch(src, { headers: { Range: 'bytes=999999-' } })
  const full = await fetch(src)
  return {
    status: first.status,
    contentRange: first.headers.get('content-range'),
    acceptRanges: first.headers.get('accept-ranges'),
    contentType: first.headers.get('content-type'),
    bytes,
    badStatus: bad.status,
    badRange: bad.headers.get('content-range'),
    fullStatus: full.status,
    fullBytes: (await full.arrayBuffer()).byteLength,
  }
}, `/api/artifacts/${manifest.id}/files/${encodeURIComponent(file.name)}`)
if (range.status !== 206) fail(`video-1440: ranged fetch answered ${range.status}, expected 206`)
if (range.contentRange !== `bytes 0-15/${file.bytes}`) fail(`video-1440: Content-Range is ${JSON.stringify(range.contentRange)}`)
if (range.acceptRanges !== 'bytes') fail(`video-1440: Accept-Ranges is ${JSON.stringify(range.acceptRanges)}`)
if (range.contentType !== 'video/webm') fail(`video-1440: Content-Type is ${JSON.stringify(range.contentType)}`)
if (range.bytes.length !== 16 || range.bytes[0] !== 0x1a || range.bytes[1] !== 0x45 || range.bytes[2] !== 0xdf || range.bytes[3] !== 0xa3) {
  fail(`video-1440: ranged bytes are not the WebM EBML header (${range.bytes.slice(0, 4)})`)
}
if (range.badStatus !== 416 || range.badRange !== `bytes */${file.bytes}`) {
  fail(`video-1440: unsatisfiable range answered ${range.badStatus} (${JSON.stringify(range.badRange)})`)
}
if (range.fullStatus !== 200 || range.fullBytes !== file.bytes) {
  fail(`video-1440: full fetch answered ${range.fullStatus} with ${range.fullBytes} bytes`)
}
if (failures.length === 0) log(`video-1440: Range serving returns 206/416 and the full ${file.bytes}-byte clip`)

await openAnnotate(page)
const target = await addPausedFrameComment(page, manifest, file, 'video-1440')
if (target) {
  await page.waitForTimeout(300)
  if (!(await noHorizontalOverflow(page))) fail('shot-1440: horizontal overflow')
  else log('shot-1440: no horizontal overflow at 1440x900')
  await shot(page, '1440x900@2x')

  if (await page.locator(SEND).isDisabled()) {
    fail('video-1440: Send to draft should be enabled after the comment is filled')
  }
  const revision = file.sha256
  const annotation = {
    id: await page.locator(ANNOTATION_ITEM).first().getAttribute('data-annotation-id'),
    kind: 'video_frame',
    target: { timeSec: target.timeSec, frameFile: target.frameFile },
    comment: COMMENT,
    createdAt: await page.locator(ANNOTATION_ITEM).first().getAttribute('data-created-at'),
  }
  const expected = expectedDraft(manifest, revision, [annotation])
  const requests = recordRequests(page)
  await page.locator(SEND).click()
  await page.locator('[data-route="session"]').waitFor({ state: 'attached', timeout: 5000 }).catch(() => fail('video-1440: Send to draft did not open the owning session'))
  const composer = page.locator('textarea').first()
  await composer.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('video-1440: no composer on screen after Send to draft'))
  await page
    .waitForFunction((el) => el.value.trim() !== '', await composer.elementHandle(), { timeout: 5000 })
    .catch(() => fail('video-1440: the composer stayed empty after Send to draft'))
  const draft = await composer.inputValue().catch(() => '')
  await page.waitForTimeout(700)
  requests.stop()
  const writes = requests.seen.filter((r) => r.method !== 'GET')
  if (writes.length) {
    fail(`video-1440: Send to draft made ${writes.length} non-GET request(s): ${writes.map((r) => `${r.method} ${r.url}`).join(', ')}`)
  } else {
    log('video-1440: Send to draft made no POST — everything stayed a draft')
  }
  if (draft !== expected) {
    fail(`video-1440: composer draft differs from the exact expected Markdown\n--- expected ---\n${expected}\n--- actual ---\n${draft}`)
  } else {
    log('video-1440: the composer holds the exact canonical video_frame draft')
  }
  const parsed = (() => {
    try {
      const match = /```amaryl-annotations\n([^\n]+)\n```/.exec(draft)
      return match ? JSON.parse(match[1]) : null
    } catch {
      return null
    }
  })()
  if (!parsed || parsed.annotations?.[0]?.kind !== 'video_frame' || parsed.annotations[0].target?.frameFile !== target.frameFile || parsed.annotations[0].target?.timeSec !== target.timeSec) {
    fail(`video-1440: the drafted JSON does not carry the paused-frame target (${JSON.stringify(parsed?.annotations?.[0]?.target)})`)
  } else {
    log('video-1440: the drafted JSON target is exactly {timeSec, frameFile}')
  }
  if ((await page.locator('[data-session="lumen-park:oc"]').count()) === 0) {
    fail('video-1440: the draft did not open the owning session lumen-park:oc')
  } else {
    log('video-1440: the draft went to the owning session (lumen-park:oc)')
  }
}
await ctx.close()

// ---- 4. Remaining review sizes -------------------------------------------------------
await screenshotAt({ width: 3440, height: 1440 }, 1, '3440x1440@1x', manifest, file)
await screenshotAt({ width: 390, height: 844 }, 1, '390x844', manifest, file)

await browser.close()

// Leave the shared fixture server as the other gallery specs expect it.
await fetch(`${BASE}/__fixture/reset`, { method: 'POST' }).catch(() => {})

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nartifacts video e2e: all gates passed')
