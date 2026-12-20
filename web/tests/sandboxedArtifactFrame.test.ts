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
