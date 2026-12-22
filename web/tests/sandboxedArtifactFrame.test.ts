import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'
import { getArtifactFile } from '../src/api.ts'

const { SandboxedArtifactFrame } = (await loadTsx('src/components/artifacts/SandboxedArtifactFrame.tsx')) as Record<
  string,
  (p: never) => unknown
>

function render(props: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(SandboxedArtifactFrame as never, props as never))
}

describe('SandboxedArtifactFrame', () => {
  it('mounts an iframe with sandbox allow-scripts and nothing else in sandbox', () => {
    const html = render({ artifactId: 'a'.repeat(64), fileName: 'prototype.html' })
    const iframe = /<iframe\b[^>]*>/i.exec(html)
    assert.ok(iframe, 'component must render an iframe')
    const tag = iframe[0]
    const sandbox = /sandbox="([^"]*)"/i.exec(tag)
    assert.ok(sandbox, 'iframe must carry an explicit sandbox attribute')
    assert.equal(sandbox[1], 'allow-scripts')
    assert.equal(tag.match(/\bsandbox=/gi)?.length, 1)
    assert.doesNotMatch(
      tag,
      /allow-same-origin|allow-top-navigation|allow-popups|allow-forms|allow-modals|allow-downloads|allow-presentation|allow-pointer-lock/i,
    )
    assert.doesNotMatch(tag, /\bsrc=/i, 'the frame is fed by srcDoc, not a fetchable src')
  })

  it('shields the frame when asked to: out of the tab order, under a click-catcher, sandbox untouched', () => {
    // A surface that owns the keyboard (the carousel: arrows step, Esc closes) asks for this.
    // The host can never hear a keystroke that goes into an opaque frame, so the frame must
    // not be the thing the founder clicks: a transparent button over it is. The sandbox and
    // the srcDoc are exactly what they are without the shield.
    const html = render({ artifactId: 'a'.repeat(64), fileName: 'prototype.html', shieldClicks: true })
    const tag = /<iframe\b[^>]*>/i.exec(html)?.[0] ?? ''
    assert.match(tag, /tabindex="-1"/i)
    assert.equal(/sandbox="([^"]*)"/i.exec(tag)?.[1], 'allow-scripts')
    assert.doesNotMatch(tag, /\bsrc=/i)
    const shield = /<button\b[^>]*data-testid="artifact-frame-shield"[^>]*>/i.exec(html)?.[0] ?? ''
    assert.ok(shield, 'the shield is a button, so it is clickable and named')
    assert.match(shield, /aria-label="Interact with this prototype/)
    assert.ok(html.indexOf('artifact-frame-shield') > html.indexOf('<iframe'), 'the shield sits after (over) the frame')
    assert.doesNotMatch(html, /tabindex="0"|tabindex="1"/i, 'the frame is only ever taken out of the order, never put in it')
  })

  it('the shield is never silent: a visible pill on it says what it is, and is not a second control', () => {
    // A click on the prototype lands on the shield, not the frame. A layer that eats a
    // click and shows nothing is a click the founder cannot account for, so the shield
    // carries its own notice: "Click to interact", and what the keys do meanwhile.
    const html = render({ artifactId: 'a'.repeat(64), fileName: 'prototype.html', shieldClicks: true })
    const open = /<button\b[^>]*data-testid="artifact-frame-shield"[^>]*>/i.exec(html)?.[0]
    assert.ok(open, 'the shield is a button')
    const close = html.indexOf('</button>', html.indexOf('data-testid="artifact-frame-shield"'))
    const inside = html.slice(html.indexOf('data-testid="artifact-frame-shield"'), close)
    const pill = /<span\b[^>]*data-testid="artifact-frame-shield-pill"[^>]*>/i.exec(inside)?.[0]
    assert.ok(pill, 'the pill is inside the shield, so a click on it is the shield\'s click')
    assert.match(pill, /aria-hidden="true"/, 'the button\'s aria-label is the name; the pill is not read twice')
    assert.doesNotMatch(inside, /<button\b/i, 'no button nested in the shield: one control, one click target')
    // Painted, not transparent: a ground, a border and a shadow from the scheme tokens.
    assert.match(pill, /bg-popover/)
    assert.match(pill, /border-\[var\(--line-strong\)\]/)
    assert.match(pill, /shadow-\[var\(--shadow-popover\)\]/)
    // Each phrase is its own text node in the static markup, so the shield's own HTML is
    // asserted as rendered. Nothing here is sanitized or re-parsed: this is a string a
    // test built from a component it just rendered, not a trust boundary.
    assert.ok(inside.includes('Click to interact'))
    assert.ok(inside.includes('←/→ step · Esc close'))
    // Without the shield there is no pill: the gallery viewer's prototype is simply clicked.
    assert.doesNotMatch(render({ artifactId: 'a'.repeat(64), fileName: 'prototype.html' }), /artifact-frame-shield-pill/)
  })

  it('is unchanged by default: no shield, the frame in the document order (the gallery viewer)', () => {
    const html = render({ artifactId: 'a'.repeat(64), fileName: 'prototype.html' })
    assert.doesNotMatch(/<iframe\b[^>]*>/i.exec(html)?.[0] ?? '', /tabindex/i)
    assert.doesNotMatch(html, /artifact-frame-shield/)
  })

  it('keeps the sandbox allow-scripts only when annotate mode is on', () => {
    const html = render({ artifactId: 'a'.repeat(64), fileName: 'prototype.html', annotate: true })
    const tag = /<iframe\b[^>]*>/i.exec(html)?.[0] ?? ''
    assert.equal(/sandbox="([^"]*)"/i.exec(tag)?.[1], 'allow-scripts')
    assert.doesNotMatch(tag, /allow-same-origin|allow-top-navigation|allow-popups|allow-forms/i)
    assert.doesNotMatch(tag, /\bsrc=/i)
  })

  it('accepts picks only from its own frame and validates them strictly before calling onAnnotatePick', () => {
    const component = readFileSync(new URL('../src/components/artifacts/SandboxedArtifactFrame.tsx', import.meta.url), 'utf8')
    const messages = readFileSync(new URL('../src/lib/annotationMessages.ts', import.meta.url), 'utf8')
    assert.match(messages, /source\s*!==\s*frameWindow/)
    assert.match(messages, /validateAnnotatePickMessage\(data\)/)
    assert.match(component, /parseAnnotatePickEvent\(event\.source, event\.data, frame\.contentWindow\)/)
    assert.match(component, /addEventListener\('message'/)
    assert.match(component, /removeEventListener\('message'/)
    assert.match(component, /postMessage\(\s*\{\s*type:\s*ANNOTATE_TOGGLE_TYPE,\s*on:\s*annotate\s*\}/)
    assert.match(component, /ANNOTATE_TOGGLE_TYPE/)
    assert.doesNotMatch(component, /allow-same-origin|allow-top-navigation|allow-popups/i)
    assert.doesNotMatch(component, /dangerouslySetInnerHTML/)
  })

  it('listens for frame errors always (not only in annotate mode), from its own window only, and reports through onArtifactError', () => {
    const component = readFileSync(new URL('../src/components/artifacts/SandboxedArtifactFrame.tsx', import.meta.url), 'utf8')
    const messages = readFileSync(new URL('../src/lib/artifactMessages.ts', import.meta.url), 'utf8')
    // The error listener is not gated on annotate or on a callback being passed.
    const effect = component.slice(component.indexOf('parseArtifactMessageEvent') - 600, component.indexOf('parseArtifactMessageEvent'))
    assert.doesNotMatch(effect, /if \(!annotate/, 'errors are captured whatever mode the frame is in')
    assert.match(component, /parseArtifactMessageEvent\(event\.source, event\.data, frame\.contentWindow, artifactSha\)/)
    assert.match(component, /if \(report\) onArtifactError\(report\)/)
    // The sha the frame must name is hashed from the text that was fetched and built,
    // never read off a listing; and the srcDoc is built with that sha, not without one.
    assert.match(component, /const sha = await sha256Text\(text\)/)
    assert.match(
      component,
      /buildArtifactSrcDoc\(html, themeVars \?\? readArtifactThemeVars\(\), artifactSha\)/,
      'the srcDoc is built with the sha the frame will name',
    )
    // The validator itself only ever accepts the frame's own window.
    assert.match(messages, /source\s*!==\s*frameWindow/)
    assert.match(messages, /message\.sha\s*!==\s*artifactSha/)
    assert.doesNotMatch(component, /dangerouslySetInnerHTML/)
  })

  it('says hello to the frame on load so a report raised before the listener was up is re-posted', () => {
    const component = readFileSync(new URL('../src/components/artifacts/SandboxedArtifactFrame.tsx', import.meta.url), 'utf8')
    const load = component.slice(component.indexOf('const onLoad = () => {'), component.indexOf('return (', component.indexOf('const onLoad = () => {')))
    assert.ok(load.length > 0, 'the frame has a load handler')
    assert.match(load, /postMessage\(\{ type: ARTIFACT_HELLO_TYPE \}, '\*'\)/, 'the load handler tells the frame the parent is listening')
    assert.match(component, /onLoad=\{onLoad\}/)
    // The listener is installed in an effect declared before the JSX, and srcDoc stays
    // empty until the sha it checks against is ready, so the frame cannot report first.
    assert.ok(
      component.indexOf("addEventListener('message'") < component.indexOf('onLoad={onLoad}'),
      'the listener is installed before the frame can load',
    )
  })

  it('loads artifact HTML through the authenticated artifact API and builds the sandboxed srcDoc', () => {
    const component = readFileSync(new URL('../src/components/artifacts/SandboxedArtifactFrame.tsx', import.meta.url), 'utf8')
    assert.match(component, /getArtifactFile\(/)
    assert.match(component, /buildArtifactSrcDoc\(/)
    assert.match(component, /getComputedStyle\(document\.documentElement\)|readArtifactThemeVars\(/)
    assert.match(component, /sandbox="allow-scripts"/)
    assert.doesNotMatch(component, /allow-same-origin|allow-top-navigation|allow-popups/i)
    assert.doesNotMatch(component, /dangerouslySetInnerHTML/)
  })

  it('fetches only that artifact file with same-origin credentials', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ url, init })
      return new Response('<!DOCTYPE html><p>artifact body</p>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }) as typeof fetch
    try {
      const body = await getArtifactFile('b'.repeat(64), 'page one.html')
      assert.equal(body, '<!DOCTYPE html><p>artifact body</p>')
    } finally {
      globalThis.fetch = original
    }
    assert.equal(calls.length, 1)
    const path = new URL(calls[0].url, 'http://localhost').pathname
    assert.equal(path, `/api/artifacts/${'b'.repeat(64)}/files/page%20one.html`)
    assert.equal(calls[0].init?.credentials, 'same-origin')
  })

  it('surfaces a readable failure when the artifact file request fails', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ detail: 'Artifact not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch
    try {
      await assert.rejects(() => getArtifactFile('c'.repeat(64), 'missing.html'), /Artifact not found/)
    } finally {
      globalThis.fetch = original
    }
  })
})
