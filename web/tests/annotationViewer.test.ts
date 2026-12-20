/**
 * The viewer's Annotate mode: where the toggle appears, what the annotator
 * renders, and the source guarantees that Send to draft only queues (never
 * fetches or sends) and that the payload is validated before it leaves the view.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'

const hex = (seed: string) => seed.repeat(64 / seed.length)
const file = (name: string, kind: string, mime: string) =>
  ({ name, path: `files/${name}`, kind, mime, bytes: 4096, sha256: `${name}-sha` })
const manifest = (over: Record<string, unknown> = {}) => ({
  id: hex('ab12'),
  repo: 'lumen-park',
  ownerTarget: 'lumen-park:oc',
  ownerHarness: 'opencode',
  title: 'Annotation fixture',
  createdAt: '2026-06-01T12:00:00Z',
  status: 'ready',
  files: [file('shot.png', 'png', 'image/png')],
  widgets: [],
  ...over,
})

const { ArtifactsView } = (await loadTsx('src/views/ArtifactsView.tsx')) as Record<string, (p: never) => unknown>
const { ArtifactAnnotator } = (await loadTsx('src/components/artifacts/ArtifactAnnotator.tsx')) as Record<
  string,
  (p: never) => unknown
>

const renderView = (props: Record<string, unknown>) =>
  String(renderToStaticMarkup(createElement(ArtifactsView as never, props as never)))
const renderAnnotator = (props: Record<string, unknown>) =>
  String(renderToStaticMarkup(createElement(ArtifactAnnotator as never, props as never)))

const noop = () => {}
const baseView = { artifacts: [], repo: null, selectedId: null, onRepoChange: noop, onSelect: noop, onClose: noop }
const tag = (html: string, testid: string) =>
  new RegExp(`<button\\b[^>]*data-testid="${testid}"[^>]*>`).exec(html)?.[0] || ''
const attr = (element: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(element)?.[1]

describe('ArtifactsView: the Interact | Annotate toggle', () => {
  const cases: Array<[string, string, string, boolean]> = [
    ['PNG', 'shot.png', 'png', true],
    ['JPEG', 'shot.jpg', 'jpeg', true],
    ['WebP', 'shot.webp', 'webp', true],
    ['Markdown', 'spec.md', 'md', true],
    ['text', 'notes.txt', 'txt', true],
    ['HTML', 'page.html', 'html', true],
    ['MP4 video', 'clip.mp4', 'mp4', true],
    ['WebM video', 'clip.webm', 'webm', true],
    ['MOV video', 'clip.mov', 'mov', true],
    ['GIF (out of scope)', 'anim.gif', 'gif', false],
  ]
  for (const [label, name, kind, shown] of cases) {
    it(`${shown ? 'offers' : 'hides'} Annotate for a ${label} artifact`, () => {
      const item = manifest({ id: hex('cd34'), files: [file(name, kind, 'application/octet-stream')] })
      const html = renderView({ ...baseView, artifacts: [item], selectedId: item.id })
      if (!shown) {
        assert.doesNotMatch(html, /data-testid="artifact-viewer-mode-annotate"/)
        assert.doesNotMatch(html, /data-testid="artifact-viewer-mode-interact"/)
        return
      }
      const interact = tag(html, 'artifact-viewer-mode-interact')
      const annotate = tag(html, 'artifact-viewer-mode-annotate')
      assert.ok(interact && annotate, 'both halves of the toggle are buttons')
      assert.equal(attr(interact, 'aria-pressed'), 'true', 'Interact is the default view')
      assert.equal(attr(annotate, 'aria-pressed'), 'false')
      assert.match(html, /role="group"[^>]*aria-label="View mode"/)
      assert.doesNotMatch(interact, /transition-colors/, 'the active pill paints immediately, never mid-fade')
      assert.doesNotMatch(annotate, /transition-colors/, 'the active pill paints immediately, never mid-fade')
      // The default view still renders the ordinary viewer body, not the annotator.
      assert.doesNotMatch(html, /data-testid="artifact-annotator"/)
    })
  }

  it('shows no toggle when nothing is selected', () => {
    const html = renderView({ ...baseView, artifacts: [manifest()] })
    assert.doesNotMatch(html, /artifact-viewer-mode-/)
  })
})

describe('ArtifactAnnotator (static render)', () => {
  const baseProps = {
    annotations: [],
    onAddAnnotation: noop,
    onCommentChange: noop,
    onDeleteAnnotation: noop,
    onSendDraft: noop,
    canSend: false,
    sendNote: null,
  }

  it('renders an image annotation surface and a disabled Send to draft with no annotations', () => {
    const item = manifest()
    const html = renderAnnotator({
      ...baseProps,
      manifest: item,
      file: item.files[0],
      text: null,
      textLoading: false,
      textError: null,
    })
    assert.match(html, /data-testid="artifact-annotate-image-stage"/)
    const frame = /<div\b[^>]*data-testid="artifact-annotate-image-frame"[^>]*>/.exec(html)?.[0] || ''
    assert.ok(frame, 'the image and overlay live in one tight frame')
    assert.match(html, /data-testid="artifact-annotate-image-frame"[\s\S]*<img\b[^>]*data-testid="artifact-viewer-image"/)
    assert.equal(attr(/<img\b[^>]*data-testid="artifact-viewer-image"[^>]*>/.exec(html)?.[0] || '', 'src'), `/api/artifacts/${item.id}/files/shot.png`)
    assert.match(html, /data-testid="annotations-empty"/)
    const send = tag(html, 'annotations-send-draft')
    assert.match(send, /\sdisabled=""/, 'Send to draft is disabled while there is nothing to draft')
    assert.equal(attr(send, 'type'), 'button')
  })

  it('renders an HTML annotation surface inside the sandboxed frame, never raw HTML', () => {
    const item = manifest({ files: [file('page.html', 'html', 'text/html')] })
    const html = renderAnnotator({
      ...baseProps,
      manifest: item,
      file: item.files[0],
      text: null,
      textLoading: false,
      textError: null,
    })
    assert.match(html, /data-testid="artifact-annotate-html-stage"/)
    assert.match(html, /data-testid="sandboxed-artifact-frame"/)
    assert.match(html, /<iframe\b[^>]*sandbox="allow-scripts"/)
    assert.doesNotMatch(html, /allow-same-origin/)
    assert.match(html, /data-testid="annotations-empty"/)
    const status = /<p\b[^>]*data-testid="artifact-annotate-html-status"[^>]*>([\s\S]*?)<\/p>/.exec(html)
    assert.ok(status, 'the HTML annotation surface carries a status strip')
    assert.equal(status[1].trim(), 'Annotate mode · prototype clicks are paused — click any element to anchor a note')
    assert.ok(html.indexOf('artifact-annotate-html-status') < html.indexOf('sandboxed-artifact-frame'), 'the status strip sits above the frame')
  })

  it('lists an html_element annotation with its summary, comment field, delete control and Send state', () => {
    const item = manifest({ files: [file('page.html', 'html', 'text/html')] })
    const html = renderAnnotator({
      ...baseProps,
      manifest: item,
      file: item.files[0],
      text: null,
      textLoading: false,
      textError: null,
      canSend: true,
      annotations: [
        {
          id: 'ann-1',
          kind: 'html_element',
          target: { selector: '#pay', outerText: 'Pay', box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } },
          comment: 'Make this primary',
          createdAt: '2026-12-20T10:00:00Z',
        },
      ],
    })
    assert.match(html, /data-testid="annotation-item"[^>]*data-kind="html_element"/)
    assert.match(html, /data-testid="annotation-summary"[^>]*>html_element #pay</)
    assert.match(html, /data-testid="annotation-comment-input"[^>]*>Make this primary<\/textarea>/)
    assert.doesNotMatch(tag(html, 'annotations-send-draft'), /\sdisabled=""/)
  })

  it('renders text as text with a highlight-by-selection control, never as markup', () => {
    const item = manifest({ files: [file('spec.md', 'md', 'text/markdown')] })
    const source = '# Spec\n\n- One price per product.\n<script>alert(1)</script>'
    const html = renderAnnotator({
      ...baseProps,
      manifest: item,
      file: item.files[0],
      text: source,
      textLoading: false,
      textError: null,
    })
    assert.match(html, /data-testid="artifact-annotate-text-stage"/)
    assert.match(html, /data-testid="artifact-viewer-text"/)
    assert.doesNotMatch(html, /<script>alert/)
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.match(html, /data-testid="annotations-highlight-selection"/)
  })

  it('lists an annotation with its summary, comment field, delete control and Send state', () => {
    const item = manifest()
    const html = renderAnnotator({
      ...baseProps,
      manifest: item,
      file: item.files[0],
      text: null,
      textLoading: false,
      textError: null,
      canSend: true,
      annotations: [
        {
          id: 'ann-1',
          kind: 'image_pin',
          target: { x: 0.25, y: 0.5 },
          comment: 'Move the CTA up',
          createdAt: '2026-12-20T10:00:00Z',
        },
      ],
    })
    assert.match(html, /data-testid="annotation-item"[^>]*data-kind="image_pin"/)
    assert.match(html, /data-testid="annotation-summary"[^>]*>image_pin \(0\.25, 0\.5\)</)
    assert.match(html, /data-testid="annotation-comment-input"[^>]*>Move the CTA up<\/textarea>/)
    assert.equal(attr(tag(html, 'annotation-delete'), 'aria-label'), 'Delete annotation 1')
    assert.doesNotMatch(tag(html, 'annotations-send-draft'), /\sdisabled=""/, 'Send is enabled once every annotation has a comment')
  })
})

describe('Annotate mode source: no send and no store write', () => {
  const viewSource = readFileSync(new URL('../src/views/ArtifactsView.tsx', import.meta.url), 'utf8')
  const annotatorSource = readFileSync(new URL('../src/components/artifacts/ArtifactAnnotator.tsx', import.meta.url), 'utf8')

  it('validates the payload and hands it to onSendAnnotations only', () => {
    assert.match(viewSource, /import \{ validateAnnotationsPayload, type Annotation, type AnnotationPayload \} from '@\/lib\/annotations'/)
    assert.match(viewSource, /valid = validateAnnotationsPayload\(payload\)/)
    assert.match(viewSource, /drafted = onSendAnnotations\(selected\.manifest, valid\)/)
    assert.doesNotMatch(viewSource, /fetch\(/, 'the viewer does not POST annotations itself')
  })

  it('never fetches or sends from the annotator component', () => {
    assert.doesNotMatch(annotatorSource, /\bfetch\s*\(/)
    assert.doesNotMatch(annotatorSource, /XMLHttpRequest|sendBeacon/)
    assert.doesNotMatch(annotatorSource, /method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)['"]/i)
    assert.doesNotMatch(annotatorSource, /dangerouslySetInnerHTML/)
  })

  it('measures the image rect relative to the tight image frame, not the outer stage', () => {
    const frameAt = annotatorSource.indexOf('data-testid="artifact-annotate-image-frame"')
    const imgAt = annotatorSource.indexOf('data-testid="artifact-viewer-image"', frameAt)
    const overlayAt = annotatorSource.indexOf('data-testid="artifact-annotate-overlay"', imgAt)
    assert.ok(frameAt >= 0 && imgAt > frameAt && overlayAt > imgAt, 'the overlay is nested inside the frame with the img')
    assert.match(annotatorSource, /const frame = frameRef\.current/)
    assert.match(annotatorSource, /const frameRect = frame\.getBoundingClientRect\(\)/)
    assert.doesNotMatch(annotatorSource, /stageRect/, 'the overlay must not be positioned from the centering stage')
  })

  it('keeps a text selection through the Highlight selection click and uses readable pin/box badges', () => {
    assert.match(annotatorSource, /data-testid="annotations-highlight-selection"[\s\S]{0,300}onMouseDown=\{\(event\) => event\.preventDefault\(\)\}/)
    assert.match(
      annotatorSource,
      /data-testid="annotation-pin"[\s\S]{0,500}size-5 -translate-x-1\/2 -translate-y-1\/2[^"]*text-\[10px\]/,
    )
    assert.match(annotatorSource, /-top-5 left-0 inline-flex size-5[^"]*text-\[10px\]/)
  })

  it('anchors an HTML pick through the sandboxed frame and turns it into an html_element annotation', () => {
    assert.match(annotatorSource, /<SandboxedArtifactFrame[\s\S]{0,400}\bannotate\b/)
    assert.match(annotatorSource, /onAnnotatePick=/)
    assert.match(annotatorSource, /kind:\s*'html_element'/)
    assert.match(annotatorSource, /data-testid="artifact-annotate-html-stage"/)
    assert.doesNotMatch(annotatorSource, /allow-same-origin/)
  })

  it('keeps the phone stage/panel split stable and paints the HTML overlay on the frame wrapper', () => {
    const asideAt = annotatorSource.indexOf('<aside')
    const panelAt = annotatorSource.indexOf('data-testid="artifact-annotations-panel"')
    assert.ok(asideAt >= 0 && panelAt > asideAt, 'the annotation panel is an aside')
    const aside = annotatorSource.slice(asideAt, panelAt)
    assert.match(aside, /\bh-\[45%\]/, 'the phone panel has a fixed share of the annotator height')
    assert.match(aside, /\bmd:h-auto\b/, 'the desktop sidebar keeps its natural height')
    assert.doesNotMatch(aside, /max-h-\[45%\]/, 'the phone panel cannot grow and shrink the iframe')

    const statusAt = annotatorSource.indexOf('data-testid="artifact-annotate-html-status"')
    const frameAt = annotatorSource.indexOf('<SandboxedArtifactFrame', statusAt)
    const overlayAt = annotatorSource.indexOf('data-testid="artifact-annotate-html-overlay"', frameAt)
    assert.ok(statusAt >= 0 && frameAt > statusAt, 'the HTML status strip precedes the frame')
    assert.ok(overlayAt > frameAt, 'the HTML box overlay follows the frame inside its wrapper')
    assert.match(annotatorSource.slice(statusAt, frameAt), /artifact-annotate-html-frame/, 'the overlay wrapper wraps the frame')
  })
})

describe('Video artifacts in the viewer and annotator', () => {
  const videoItem = manifest({
    id: hex('ef56'),
    title: 'Walkthrough clip',
    files: [file('walkthrough.webm', 'webm', 'video/webm')],
  })

  it('renders a plain <video controls> in the viewer for video kinds', () => {
    const html = renderView({ ...baseView, artifacts: [videoItem], selectedId: videoItem.id })
    const video = /<video\b[^>]*data-testid="artifact-viewer-video"[^>]*>/.exec(html)?.[0] || ''
    assert.ok(video, 'the viewer renders a video element')
    assert.match(video, /\scontrols=""/)
    assert.equal(attr(video, 'src'), `/api/artifacts/${videoItem.id}/files/walkthrough.webm`)
    assert.match(video, /\spreload="metadata"/)
    assert.doesNotMatch(html, /data-testid="artifact-viewer-text"/, 'a video is never read as text')
  })

  it('offers Interact | Annotate for a video and renders the video annotator surface', () => {
    const html = renderView({ ...baseView, artifacts: [videoItem], selectedId: videoItem.id })
    assert.match(html, /data-testid="artifact-viewer-mode-annotate"/)
    const annotatorHtml = renderAnnotator({
      manifest: videoItem,
      file: videoItem.files[0],
      text: null,
      textLoading: false,
      textError: null,
      annotations: [],
      onAddAnnotation: noop,
      onCommentChange: noop,
      onDeleteAnnotation: noop,
      onSendDraft: noop,
      canSend: false,
      sendNote: null,
    })
    assert.match(annotatorHtml, /data-testid="artifact-annotate-video-stage"/)
    const video = /<video\b[^>]*data-testid="artifact-annotate-video"[^>]*>/.exec(annotatorHtml)?.[0] || ''
    assert.ok(video, 'the annotator shows the video it captures frames from')
    assert.match(video, /\scontrols=""/)
    assert.equal(attr(video, 'src'), `/api/artifacts/${videoItem.id}/files/walkthrough.webm`)
    assert.match(annotatorHtml, /data-testid="annotations-add-frame"/)
    assert.match(annotatorHtml, /Pause the video to comment on a frame/)
  })

  it('lists a video_frame annotation with a thumbnail, a time label and the full frame file', () => {
    const frameFile = `${'c'.repeat(64)}.png`
    const html = renderAnnotator({
      manifest: videoItem,
      file: videoItem.files[0],
      text: null,
      textLoading: false,
      textError: null,
      annotations: [
        {
          id: 'ann-1',
          kind: 'video_frame',
          target: { timeSec: 0.5, frameFile },
          comment: 'Button overlaps the caption',
          createdAt: '2026-12-20T10:00:00Z',
        },
      ],
      onAddAnnotation: noop,
      onCommentChange: noop,
      onDeleteAnnotation: noop,
      onSendDraft: noop,
      canSend: true,
      sendNote: null,
    })
    assert.match(html, /data-testid="annotation-item"[^>]*data-kind="video_frame"/)
    assert.match(html, /data-testid="annotation-item"[^>]*data-frame-file="[0-9a-f]{64}\.png"/)
    const thumb = /<img\b[^>]*data-testid="annotation-frame-thumbnail"[^>]*>/.exec(html)?.[0] || ''
    assert.ok(thumb, 'the video_frame card shows a thumbnail of the captured frame')
    assert.equal(attr(thumb, 'src'), `/api/artifacts/${videoItem.id}/frames/${frameFile}`)
    assert.equal(attr(thumb, 'title'), frameFile)
    assert.equal(attr(thumb, 'data-frame-file'), frameFile)
    assert.match(html, /data-testid="annotation-frame-time"[^>]*>Frame at 0\.5s</)
    assert.match(html, /data-testid="annotation-comment-input"[^>]*>Button overlaps the caption<\/textarea>/)
  })

  it('places Comment on frame in the video stage bar beside the status, not in the annotations header', () => {
    const annotatorHtml = renderAnnotator({
      manifest: videoItem,
      file: videoItem.files[0],
      text: null,
      textLoading: false,
      textError: null,
      annotations: [],
      onAddAnnotation: noop,
      onCommentChange: noop,
      onDeleteAnnotation: noop,
      onSendDraft: noop,
      canSend: false,
      sendNote: null,
    })
    const barAt = annotatorHtml.indexOf('data-testid="artifact-annotate-video-bar"')
    const statusAt = annotatorHtml.indexOf('data-testid="artifact-annotate-video-status"', barAt)
    const buttonAt = annotatorHtml.indexOf('data-testid="annotations-add-frame"', barAt)
    const videoAt = annotatorHtml.indexOf('data-testid="artifact-annotate-video"', barAt)
    const panelAt = annotatorHtml.indexOf('data-testid="artifact-annotations-panel"')
    assert.ok(barAt >= 0 && statusAt > barAt && buttonAt > statusAt && videoAt > buttonAt, 'status and Comment on frame share the stage bar above the video')
    assert.ok(panelAt > videoAt, 'the annotations panel follows the stage')
    assert.doesNotMatch(annotatorHtml.slice(panelAt), /annotations-add-frame/, 'the panel header carries no Comment on frame button')
    const panel = annotatorHtml.slice(panelAt)
    assert.match(panel, /data-testid="annotations-count"/)
    assert.match(panel, /data-testid="annotations-send-draft"/)
    const headerEnd = panel.indexOf('data-testid="annotations-empty"')
    assert.ok(headerEnd > 0 && panel.indexOf('annotations-send-draft') < headerEnd, 'the panel header is only Annotations N and Send to draft')
  })

  it('captures the paused frame through a canvas and uploads it through the api helper only', () => {
    const annotatorSource = readFileSync(new URL('../src/components/artifacts/ArtifactAnnotator.tsx', import.meta.url), 'utf8')
    const apiSource = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8')
    assert.match(annotatorSource, /uploadArtifactFrame/)
    assert.match(annotatorSource, /drawImage\(/)
    assert.match(annotatorSource, /toBlob\(/)
    assert.match(annotatorSource, /'image\/png'/)
    assert.match(annotatorSource, /kind:\s*'video_frame'/)
    assert.match(annotatorSource, /timeSec/)
    assert.match(annotatorSource, /frameFile/)
    // The endpoint contract lives in api.ts: POST /api/artifacts/<id>/frames with image/png.
    assert.match(apiSource, /\/api\/artifacts\/\$\{encodeURIComponent\(artifactId\)\}\/frames/)
    assert.match(apiSource, /'image\/png'/)
    assert.match(apiSource, /method:\s*'POST'/)
  })

  it('tracks a captured frame preview with an object URL and revokes it', () => {
    const annotatorSource = readFileSync(new URL('../src/components/artifacts/ArtifactAnnotator.tsx', import.meta.url), 'utf8')
    assert.match(annotatorSource, /URL\.createObjectURL\(/)
    assert.match(annotatorSource, /URL\.revokeObjectURL\(/)
    assert.match(annotatorSource, /useEffect\([\s\S]{0,600}\[src\]/, 'video state resets in a useEffect on src')
  })
})
