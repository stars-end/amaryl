/**
 * The video annotator's interactive state: Comment on frame is enabled only
 * when the paused video has a decoded frame (readyState >= 2) and is not
 * seeking, and switching the video resets ready/paused/captureNote.
 *
 * Rendered for real under linkedom with a video element whose media properties
 * are controlled by the test, so no browser or video file is needed.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseHTML } from 'linkedom'
import { loadTsx } from './helpers/loadTsx.ts'

const parsed = parseHTML('<html><body></body></html>')
const win = (parsed.window ?? parsed) as Record<string, any>
const doc = (win.document ?? parsed.document) as any
const globals: Record<string, unknown> = {
  document: doc,
  Element: win.Element,
  HTMLElement: win.HTMLElement,
  SVGElement: win.SVGElement,
  Node: win.Node,
  Text: win.Text,
  NodeList: win.NodeList,
  HTMLCollection: win.HTMLCollection,
  DocumentFragment: win.DocumentFragment,
  Event: win.Event,
  EventTarget: win.EventTarget,
  HTMLButtonElement: win.HTMLButtonElement,
  HTMLTextAreaElement: win.HTMLTextAreaElement,
  HTMLDivElement: win.HTMLDivElement,
  HTMLSpanElement: win.HTMLSpanElement,
  HTMLImageElement: win.HTMLImageElement,
  navigator: win.navigator,
  getComputedStyle: win.getComputedStyle,
  requestAnimationFrame: win.requestAnimationFrame,
  cancelAnimationFrame: win.cancelAnimationFrame,
  MutationObserver: win.MutationObserver,
  NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3, FILTER_REJECT: 2 },
}
for (const [key, value] of Object.entries(globals)) {
  if (value !== undefined) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
}
Object.defineProperty(globalThis, 'location', {
  value: { protocol: 'http:', href: 'http://localhost/', hostname: 'localhost', host: 'localhost', pathname: '/', search: '', hash: '' },
  configurable: true,
  writable: true,
})
Object.defineProperty(globalThis, 'history', {
  value: { pushState() {}, replaceState() {}, back() {}, forward() {}, go() {} },
  configurable: true,
  writable: true,
})
Object.defineProperty(globalThis, 'screen', { value: { width: 1024, height: 768 }, configurable: true, writable: true })
Object.defineProperty(globalThis, 'window', { value: globalThis, configurable: true, writable: true })
if (!('oninput' in doc)) doc.oninput = null
if (!('onchange' in doc)) doc.onchange = null
const g = globalThis as any
if (!g.addEventListener) g.addEventListener = () => {}
if (!g.removeEventListener) g.removeEventListener = () => {}
if (!g.dispatchEvent) g.dispatchEvent = () => true
if (!g.matchMedia) {
  g.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
}
if (!g.getComputedStyle) g.getComputedStyle = () => ({ getPropertyValue: () => '' })
if (!g.requestAnimationFrame) g.requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0)
if (!g.cancelAnimationFrame) g.cancelAnimationFrame = (id: any) => clearTimeout(id)
if (!g.ResizeObserver) {
  g.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}
g.IS_REACT_ACT_ENVIRONMENT = true

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React

const { ArtifactAnnotator } = (await loadTsx('src/components/artifacts/ArtifactAnnotator.tsx')) as {
  ArtifactAnnotator: (p: any) => any
}

const hex = (seed: string) => seed.repeat(64 / seed.length)
const file = (name: string) => ({
  name,
  path: `files/${name}`,
  kind: 'webm',
  mime: 'video/webm',
  bytes: 939,
  sha256: name.padEnd(64, '0'),
})
const manifest = {
  id: hex('ab12'),
  repo: 'lumen-park',
  ownerTarget: 'lumen-park:oc',
  ownerHarness: 'opencode',
  title: 'Walkthrough clip',
  createdAt: '2026-06-01T12:00:00Z',
  status: 'ready',
  files: [file('clip-a.webm'), file('clip-b.webm')],
  widgets: [],
}

const mounted: Array<{ root: { unmount: () => void }; container: any }> = []

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, container } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

interface VideoState {
  readyState: number
  paused: boolean
  seeking: boolean
  videoWidth: number
  videoHeight: number
  currentTime: number
}

async function mount(fileName: string) {
  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const root = createRoot(container)
  mounted.push({ root, container })
  const baseProps = {
    manifest,
    file: manifest.files.find((f) => f.name === fileName),
    text: null,
    textLoading: false,
    textError: null,
    annotations: [],
    onAddAnnotation: () => {},
    onCommentChange: () => {},
    onDeleteAnnotation: () => {},
    onSendDraft: () => {},
    canSend: false,
    sendNote: null,
  }
  const render = async (next: Record<string, unknown> = {}) => {
    await act(async () => {
      root.render(React.createElement(ArtifactAnnotator, { ...baseProps, ...next }))
    })
  }
  await render()
  const video = container.querySelector('[data-testid="artifact-annotate-video"]')
  assert.ok(video, 'the video annotator renders its video element')
  const state: VideoState = { readyState: 0, paused: true, seeking: false, videoWidth: 0, videoHeight: 0, currentTime: 0 }
  for (const key of Object.keys(state) as Array<keyof VideoState>) {
    Object.defineProperty(video, key, {
      configurable: true,
      get: () => state[key],
      set: (value: unknown) => {
        ;(state as Record<string, unknown>)[key] = value
      },
    })
  }
  const fire = async (type: string) => {
    await act(async () => {
      video.dispatchEvent(new win.Event(type, { bubbles: true }))
    })
  }
  const button = () => container.querySelector('[data-testid="annotations-add-frame"]')
  const status = () => container.querySelector('[data-testid="artifact-annotate-video-status"]')?.textContent || ''
  const error = () => container.querySelector('[data-testid="artifact-annotate-video-error"]')?.textContent || ''
  const isDisabled = () => {
    const el = button()
    return Boolean(el && (el.disabled === true || el.hasAttribute('disabled')))
  }
  const click = async () => {
    await act(async () => {
      button()?.dispatchEvent(new win.Event('click', { bubbles: true }))
    })
  }
  return { container, render, state, fire, button, status, error, isDisabled, click, baseProps }
}

describe('video annotator capture readiness', () => {
  it('keeps Comment on frame disabled before data and while seeking or playing', async () => {
    const v = await mount('clip-a.webm')
    assert.equal(v.isDisabled(), true, 'disabled before the video has decoded data')

    v.state.readyState = 1
    await v.fire('canplay')
    assert.equal(v.isDisabled(), true, 'metadata alone (readyState 1) is not enough to capture')

    v.state.readyState = 2
    await v.fire('canplay')
    assert.equal(v.isDisabled(), false, 'readyState >= 2 and paused enables capture')

    v.state.seeking = true
    await v.fire('seeking')
    assert.equal(v.isDisabled(), true, 'seeking disables capture')

    v.state.seeking = false
    await v.fire('seeked')
    assert.equal(v.isDisabled(), false, 'the settled paused frame can be captured again')

    v.state.paused = false
    await v.fire('play')
    assert.equal(v.isDisabled(), true, 'playing disables capture')

    v.state.paused = true
    await v.fire('pause')
    assert.equal(v.isDisabled(), false, 'pausing re-enables capture')
  })

  it('resets ready, paused and captureNote when switching videos', async () => {
    const v = await mount('clip-a.webm')
    v.state.readyState = 2
    v.state.paused = true
    await v.fire('canplay')
    assert.equal(v.isDisabled(), false)

    // A failed capture (no decoded dimensions yet) sets the visible capture note.
    v.state.videoWidth = 0
    v.state.videoHeight = 0
    await v.click()
    assert.match(v.error(), /not ready yet/, 'the capture failure is shown in the stage')

    v.state.paused = false
    await v.fire('play')
    assert.match(v.status(), /Playing/)

    await v.render({ file: manifest.files[1] })
    const video = v.container.querySelector('[data-testid="artifact-annotate-video"]')
    assert.equal(video?.getAttribute('src'), `/api/artifacts/${manifest.id}/files/clip-b.webm`)
    assert.equal(v.error(), '', 'captureNote is cleared on switching videos')
    assert.equal(v.isDisabled(), true, 'ready is reset until the new video decodes data')
    assert.doesNotMatch(v.status(), /Playing/, 'paused is reset on switching videos')

    v.state.readyState = 2
    v.state.paused = true
    v.state.seeking = false
    await v.fire('canplay')
    assert.equal(v.isDisabled(), false, 'the new paused video can be captured once ready')
    assert.match(v.status(), /Paused/)
  })
})
