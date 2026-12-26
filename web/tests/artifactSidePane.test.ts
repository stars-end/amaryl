/**
 * The side-by-side Artifact pane (components/artifacts/ArtifactSidePane.tsx).
 *
 * Opening a published artifact shows it beside the session that owns it, so a
 * draft queued from it lands in a composer the founder can see. The pane is one
 * column of the workspace at three tiers (lib/feedDock.ts owns the widths):
 *
 *   phone   (< 768px)      the whole screen: a sheet with a Back bar, and no
 *                          session beside it, so a queued draft gets a banner
 *                          with a one-tap `Open session`
 *   laptop  (768-2199px)   about 55% of the workspace, with Full
 *   ultra   (>= 2200px)    about 45%, with a compact 1/3 · 1/2 · Full toggle
 *
 * This gates the chrome and the layout contract. The artifact body itself is
 * the gallery viewer's own `ViewerBody`, never a third renderer: HTML still
 * reaches the page only inside `SandboxedArtifactFrame`.
 *
 * The same column follows the focused session with no artifact open (the
 * auto-follow pin, lib/feedDock.ts): then it shows the session's latest
 * widgets through the inbox's own `WidgetList`, and nothing else.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'
import type { ArtifactManifest } from '../src/lib/artifactsGallery.ts'

const { ArtifactSidePane } = (await loadTsx('src/components/artifacts/ArtifactSidePane.tsx')) as {
  ArtifactSidePane: (p: never) => unknown
}

const hex = (n: number) => n.toString(16).padStart(64, '0')

const htmlArtifact = (over: Partial<ArtifactManifest> = {}): ArtifactManifest => ({
  id: hex(1),
  repo: 'repo-one',
  ownerTarget: 'repo-one:oc',
  ownerHarness: 'opencode',
  title: 'Checkout flow prototype',
  createdAt: '2026-06-01T12:00:00Z',
  status: 'ready',
  files: [{ name: 'index.html', path: 'files/index.html', kind: 'html', mime: 'text/html', bytes: 120, sha256: 'a'.repeat(64) }],
  widgets: [],
  ...over,
})

/** The pane's root: `<aside data-testid="artifact-side-pane" ...>`. */
const rootTag = (html: string): string => {
  const start = html.indexOf('<aside')
  assert.ok(start >= 0, 'the pane renders an <aside>')
  return html.slice(start, html.indexOf('>', start) + 1)
}

/** The opening tag of the button carrying `marker`. */
const buttonTag = (html: string, marker: string): string => {
  const at = html.indexOf(marker)
  assert.ok(at >= 0, `the markup carries ${marker}`)
  const start = html.lastIndexOf('<button', at)
  assert.ok(start >= 0, `${marker} belongs to a button`)
  return html.slice(start, html.indexOf('>', start) + 1)
}

/**
 * Render with every action wired. An action only renders when its handler is
 * passed (Done, the width toggle, Open session), so the default render stands
 * for "the founder can do everything here"; a test passes `null` to remove one.
 */
const render = (props: Record<string, unknown>) =>
  renderToStaticMarkup(
    createElement(ArtifactSidePane as never, {
      content: { kind: 'artifact', manifest: (props.manifest as ArtifactManifest | undefined) ?? htmlArtifact() },
      viewportWidth: 1440,
      choice: 'half',
      onChoice: () => {},
      onClose: () => {},
      onDone: () => {},
      onOpenSession: () => {},
      onArtifactDraft: () => true,
      ...Object.fromEntries(Object.entries(props).filter(([k]) => k !== 'manifest')),
    } as never),
  )

describe('Artifact side pane tiers', () => {
  it('is a landmark complementary to the session, named after the artifact', () => {
    const tag = rootTag(render({}))
    assert.match(tag, /data-testid="artifact-side-pane"/)
    assert.match(tag, /aria-label="Checkout flow prototype"/)
    // Beside the session, not over it: a second landmark, never a dialog, on a laptop.
    assert.doesNotMatch(tag, /role="dialog"/)
  })

  it('is about 55% on a 1440 laptop, with a Full option but no 1/3', () => {
    const html = render({ viewportWidth: 1440 })
    const tag = rootTag(html)
    assert.match(tag, /data-tier="laptop"/)
    assert.match(tag, /data-choice="half"/)
    assert.match(tag, /style="width:792px"/)
    assert.match(html, /data-testid="artifact-pane-choice-full"/)
    assert.doesNotMatch(html, /data-testid="artifact-pane-choice-third"/)
  })

  it('is about 45% on a 3440 ultrawide, with the compact 1/3 · 1/2 · Full toggle', () => {
    const html = render({ viewportWidth: 3440 })
    const tag = rootTag(html)
    assert.match(tag, /data-tier="ultra"/)
    assert.match(tag, /style="width:1548px"/)
    assert.match(html, /data-testid="artifact-pane-choice-third"/)
    assert.match(html, /data-testid="artifact-pane-choice-half"/)
    assert.match(html, /data-testid="artifact-pane-choice-full"/)
    // Compact: the choices are fractions, not sentences.
    const group = html.slice(html.indexOf('data-testid="artifact-pane-choices"'), html.indexOf('</div>', html.indexOf('data-testid="artifact-pane-choices"')))
    assert.match(group, /1\/3/)
    assert.match(group, /1\/2/)
    assert.match(group, /Full/)
  })

  it('is 1/3 on an ultrawide when asked, and the whole workspace on Full', () => {
    assert.match(rootTag(render({ viewportWidth: 3440, choice: 'third' })), /style="width:1147px"/)
    assert.match(rootTag(render({ viewportWidth: 1440, choice: 'full' })), /style="width:1440px"/)
  })

  it('is the whole screen on a 390 phone, a sheet with a Back bar, Done and no width toggle', () => {
    const html = render({ viewportWidth: 390 })
    const tag = rootTag(html)
    assert.match(tag, /data-tier="phone"/)
    assert.match(tag, /style="width:390px"/)
    assert.match(html, /data-testid="artifact-pane-back"/)
    assert.doesNotMatch(html, /data-testid="artifact-pane-choices"/)
    // The Back bar is the one way out on a phone: no second X. It is a visible button
    // because a click inside the sandboxed frame makes Escape dead to the host.
    assert.doesNotMatch(html, /data-testid="artifact-pane-close"/)
    assert.match(html, /data-testid="artifact-pane-done"/)
    assert.match(html, /aria-label="Back"/)
    // The phone Back and Done controls are thumb-sized: pinned to 36px, not a rem class
    // that lands at 29px at this app's 13px root.
    assert.match(buttonTag(html, 'aria-label="Back"'), /h-\[36px\]/)
    assert.match(buttonTag(html, 'data-testid="artifact-pane-done"'), /h-\[36px\]/)
  })

  it('renders nothing until the workspace is measured, so a desktop never flashes the phone sheet', () => {
    // Width 0 is "not measured yet" (the first frame after mount). tier(0) would be phone,
    // so guessing there would show a Back bar and a dialog role for a frame on a desktop.
    const html = render({ viewportWidth: 0 })
    assert.equal(html, '')
  })

  it('is a landmark named as a dialog only on a phone, where it is the whole screen', () => {
    assert.match(rootTag(render({ viewportWidth: 390 })), /role="dialog"/)
    assert.match(rootTag(render({ viewportWidth: 390 })), /aria-modal="true"/)
    assert.doesNotMatch(rootTag(render({ viewportWidth: 768 })), /role="dialog"/)
    assert.match(rootTag(render({ viewportWidth: 768 })), /data-tier="laptop"/)
    assert.match(rootTag(render({ viewportWidth: 2200 })), /data-tier="ultra"/)
    assert.match(rootTag(render({ viewportWidth: 2199 })), /data-tier="laptop"/)
  })

  it('shows the owning session by name and a Done action on laptop and ultra', () => {
    for (const viewportWidth of [1440, 3440]) {
      const html = render({ viewportWidth })
      const session = html.slice(html.indexOf('data-testid="artifact-pane-session"'), html.indexOf('</span>', html.indexOf('data-testid="artifact-pane-session"')))
      assert.match(html, /data-testid="artifact-pane-done"/)
      // The session as the Inbox names it (`<repo>:<harness>`), never a host or a path.
      assert.match(session, /repo-one:oc/)
      assert.doesNotMatch(session, /\/|https?:/)
    }
  })

  it('renders no Done and no width toggle when App passes no handler for them', () => {
    // Done is the Inbox's reviewed mark: where there is no Inbox to leave (the Artifacts
    // tab, say), the action is not offered rather than offered and dead.
    const html = render({ onDone: null, onChoice: null })
    assert.doesNotMatch(html, /data-testid="artifact-pane-done"/)
    assert.doesNotMatch(html, /data-testid="artifact-pane-choices"/)
  })
})

describe('Artifact side pane draft banner', () => {
  it('is absent until a draft is queued', () => {
    assert.doesNotMatch(render({ viewportWidth: 390 }), /data-testid="artifact-pane-draft-banner"/)
    assert.doesNotMatch(render({ viewportWidth: 1440, draftQueued: true }), /data-testid="artifact-pane-draft-banner"/)
  })

  it('on a phone, a queued draft shows a calm status banner with a one-tap Open session', () => {
    const html = render({ viewportWidth: 390, draftQueued: true })
    const marker = html.indexOf('data-testid="artifact-pane-draft-banner"')
    assert.ok(marker >= 0, 'the banner renders on a phone once a draft is queued')
    // Slice from the banner's opening tag: its role sits before the testid attribute.
    const banner = html.slice(html.lastIndexOf('<div', marker), html.indexOf('</div>', marker))
    // Calm: a status, never an alert, and plain neutral wording with no urgency.
    assert.match(banner, /role="status"/)
    assert.doesNotMatch(banner, /role="alert"/)
    assert.doesNotMatch(banner, /destructive|attn|risk/)
    assert.match(banner, /Nothing has been sent/)
    assert.match(banner, /data-testid="artifact-pane-open-session"/)
    assert.match(banner, /Open session/)
    // Thumb-sized on a phone: pinned to 36px.
    assert.match(buttonTag(html, 'data-testid="artifact-pane-open-session"'), /h-\[36px\]/)
  })

  it('is not shown on a laptop or ultrawide, where the session is already beside it', () => {
    for (const viewportWidth of [1440, 3440]) {
      assert.doesNotMatch(render({ viewportWidth, draftQueued: true }), /data-testid="artifact-pane-draft-banner"/)
    }
  })
})

describe('Artifact side pane body', () => {
  it('renders the artifact HTML only through the sandboxed frame', () => {
    const html = render({})
    const start = html.indexOf('<iframe')
    assert.ok(start >= 0, 'an HTML artifact renders a frame')
    // React spells the attribute `srcDoc` on the server; the browser property is srcdoc.
    const iframe = html.slice(start, html.indexOf('>', start))
    // Opaque and offline: scripts only (no same-origin), and the document travels as
    // srcDoc rather than a URL to any host.
    assert.match(iframe, /sandbox="allow-scripts"/)
    assert.match(iframe, /srcDoc="/)
    assert.doesNotMatch(iframe, /\ssrc=/)
    assert.doesNotMatch(iframe, /allow-same-origin/)
  })

  it('says so, without a frame, when the artifact has nothing the viewer can show', () => {
    const html = render({ manifest: htmlArtifact({ files: [] }) })
    assert.match(html, /data-testid="artifact-side-pane-nothing"/)
    assert.doesNotMatch(html, /<iframe/)
  })

  it('never renders the title as raw HTML', () => {
    const html = render({ manifest: htmlArtifact({ title: '<img src=x onerror=alert(1)>' }) })
    assert.doesNotMatch(html, /<img src=x/)
    assert.match(html, /&lt;img src=x/)
  })
})

describe('Artifact side pane auto-follow', () => {
  const CHOICES = { kind: 'choices', title: 'Cut over?', prompt: 'Pick one', options: [{ label: 'Ship' }, { label: 'Hold' }] }
  const widgetsContent = { kind: 'widgets', title: 'repo-one', sessionLabel: 'repo-one:oc', widgets: [{ index: 0, widget: CHOICES }] }

  it('offers the pin in the header only where the pane can follow a session', () => {
    assert.doesNotMatch(render({}), /data-testid="artifact-pane-follow"/, 'an artifact opened by hand, no session to follow: no toggle')
    const html = render({ follow: true, onFollow: () => {} })
    assert.match(html, /data-testid="artifact-pane-follow"/)
    assert.match(html, /aria-pressed="true"/)
    assert.match(html, />Following</)
    assert.equal(rootTag(html).match(/data-follow="(\w+)"/)?.[1], 'on')
    const off = render({ follow: false, onFollow: () => {} })
    assert.match(off, /aria-pressed="false"/)
    assert.match(off, />Always on</)
    assert.equal(rootTag(off).match(/data-follow="(\w+)"/)?.[1], 'off')
  })

  it('has no pin on the phone sheet: the whole-screen pane is never a follow target', () => {
    assert.doesNotMatch(render({ viewportWidth: 390, follow: true, onFollow: () => {} }), /data-testid="artifact-pane-follow"/)
  })

  it('with no artifact, shows the session widgets by the inbox renderer and nothing of an artifact', () => {
    const html = render({ content: widgetsContent, follow: true, onFollow: () => {}, onDone: null })
    assert.match(html, /data-content="widgets"/)
    assert.match(html, /data-testid="artifact-side-pane-widgets"/)
    assert.match(html, /data-testid="widget-list"/)
    assert.match(html, /data-testid="widget-choices"/)
    assert.match(html, /data-testid="artifact-pane-title"[^>]*>repo-one</)
    assert.match(html, /data-testid="artifact-pane-session"[^>]*>repo-one:oc</)
    // No artifact chrome (no frame, no file viewer, no Done, no artifact id), but the
    // column keeps its width toggle: wide tables and long widget lists benefit from Full.
    assert.doesNotMatch(html, /sandboxed-artifact-frame/)
    assert.doesNotMatch(html, /data-testid="artifact-pane-done"/)
    assert.doesNotMatch(html, /data-artifact-id=/)
    assert.match(html, /data-testid="artifact-pane-choices"/)
    assert.match(html, /data-testid="artifact-pane-choice-half"/)
    assert.match(html, /data-testid="artifact-pane-choice-full"/)
    assert.doesNotMatch(html, /data-testid="artifact-pane-choice-third"/)
  })

  it('is still the same column, at the same tiers, when it shows widgets', () => {
    assert.match(rootTag(render({ content: widgetsContent, viewportWidth: 1440 })), /data-tier="laptop"/)
    assert.match(rootTag(render({ content: widgetsContent, viewportWidth: 1440 })), /style="width:792px"/)
    assert.match(rootTag(render({ content: widgetsContent, viewportWidth: 3440, choice: 'third' })), /style="width:1147px"/)
    const ultra = render({ content: widgetsContent, viewportWidth: 3440 })
    assert.match(ultra, /data-testid="artifact-pane-choice-third"/)
    assert.match(ultra, /data-testid="artifact-pane-choice-half"/)
    assert.match(ultra, /data-testid="artifact-pane-choice-full"/)
  })

  it('names the widgets column for assistive tech as the session and its widgets', () => {
    assert.match(rootTag(render({ content: widgetsContent })), /aria-label="repo-one · widgets"/)
  })
})