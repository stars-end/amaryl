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
    ['HTML (out of scope)', 'page.html', 'html', false],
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
    assert.equal(attr(/<img\b[^>]*data-testid="artifact-viewer-image"[^>]*>/.exec(html)?.[0] || '', 'src'), `/api/artifacts/${item.id}/files/shot.png`)
    assert.match(html, /data-testid="annotations-empty"/)
    const send = tag(html, 'annotations-send-draft')
    assert.match(send, /\sdisabled=""/, 'Send to draft is disabled while there is nothing to draft')
    assert.equal(attr(send, 'type'), 'button')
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
})
