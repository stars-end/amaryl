import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { installDomGlobals } from './helpers/installDom.ts'
import {
  ARTIFACT_ANNOTATE_SHIM,
  ARTIFACT_CSP,
  ARTIFACT_THEME_VAR_NAMES,
  buildArtifactShim,
  buildArtifactSrcDoc,
  type ArtifactThemeVars,
} from '../src/lib/artifactSrcDoc.ts'
import { ARTIFACT_MESSAGE_TYPE, MAX_ARTIFACT_ERROR_TEXT, validateArtifactMessage } from '../src/lib/artifactMessages.ts'

installDomGlobals()

const THEME: ArtifactThemeVars = {
  '--foreground': 'var(--t1)',
  '--muted-foreground': 'var(--t3)',
  '--border': 'var(--line)',
  '--ring': 'var(--accent-line-strong)',
  '--chart-1': 'var(--c-info)',
  '--chart-2': 'var(--c-live)',
  '--chart-3': 'var(--c-attention)',
  '--chart-4': 'var(--t3)',
  '--chart-5': 'var(--t4)',
  '--font-sans': '"Inter Variable", "Inter", sans-serif',
}

function headInner(doc: string): string {
  const match = /<head[^>]*>([\s\S]*?)<\/head>/i.exec(doc)
  assert.ok(match, 'srcDoc must contain a head element')
  return match[1]
}

function openingMeta(doc: string): string {
  const match = /<meta\b[^>]*>/i.exec(headInner(doc))
  assert.ok(match, 'head must contain the CSP meta')
  return match[0]
}

describe('artifact srcDoc builder', () => {
  it('locks the exact Content-Security-Policy directive set', () => {
    assert.equal(
      ARTIFACT_CSP,
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'",
    )
    assert.deepEqual(ARTIFACT_THEME_VAR_NAMES, [
      '--foreground',
      '--muted-foreground',
      '--border',
      '--ring',
      '--chart-1',
      '--chart-2',
      '--chart-3',
      '--chart-4',
      '--chart-5',
      '--font-sans',
    ])
  })

  it('puts the CSP meta as the first element in head, then the theme style, then the artifact', () => {
    const doc = buildArtifactSrcDoc('<p>hello</p>', THEME)
    const head = headInner(doc)

    assert.equal(
      openingMeta(doc),
      `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`,
    )
    assert.ok(
      head.startsWith(`<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`),
      'no tag or whitespace may precede the CSP meta in head',
    )
    assert.ok(head.indexOf('Content-Security-Policy') < head.indexOf('<style>'))
    assert.ok(checkStyle(head))
    assert.ok(doc.indexOf('</style>') < doc.indexOf('<p>hello</p>'))
    assert.match(doc, /<body[^>]*><p>hello<\/p><\/body>/i)
  })

  it('handles an artifact with no head element', () => {
    const doc = buildArtifactSrcDoc('<!DOCTYPE html><section class="card">No head</section>', THEME)
    assert.equal(doc.match(/<head\b/gi)?.length, 1)
    assert.equal(headInner(doc).indexOf('<section'), -1)
    assert.equal(
      openingMeta(doc),
      `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`,
    )
    assert.match(doc, /<body[^>]*><section class="card">No head<\/section><\/body>/i)
  })

  it('preserves an existing head and body content while keeping our CSP first and stripping raw wrapper attributes', () => {
    const input = `<!doctype html>
<html lang="en">
  <head>
    <title>Prototype</title>
    <style>.card { border: 1px solid var(--border); }</style>
  </head>
  <body class="prototype-surface">
    <main class="card">Body copy</main>
  </body>
</html>`
    const doc = buildArtifactSrcDoc(input, THEME)
    const head = headInner(doc)

    assert.ok(head.startsWith(`<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`))
    const styleIndex = head.indexOf('<style>')
    assert.ok(styleIndex > 0)
    assert.ok(styleIndex < head.indexOf('<title>Prototype</title>'))
    assert.match(head, /<title>Prototype<\/title>/)
    assert.match(head, /\.card \{ border: 1px solid var\(--border\); \}/)
    assert.match(doc, /<html>/i)
    assert.doesNotMatch(doc, /<html lang=/i)
    assert.match(doc, /<body>/i)
    assert.doesNotMatch(doc, /prototype-surface/)
    assert.match(doc, /<main class="card">Body copy<\/main>/)
  })

  it('keeps hostile meta and base tags after the CSP, whether they sit before or inside head', () => {
    const hostilePolicy = `<meta http-equiv="Content-Security-Policy" content="default-src *">`
    const hostileBase = `<base href="/stolen/">`
    const cases = [
      `${hostileMetaRefresh()}${hostilePolicy}${hostileBase}<!DOCTYPE html><html><head><title>Early</title></head><body><p>one</p></body></html>`,
      `<head>${hostileBase}${hostilePolicy}${hostileMetaRefresh()}<title>Inside</title></head><body><p>two</p></body>`,
      `<html><head>\n  ${hostileBase}\n  ${hostilePolicy}\n</head><body><p>three</p></body></html>`,
      `${hostileBase.toUpperCase()}${hostileMetaRefresh().toUpperCase()}<div>four</div>`,
    ]

    for (const input of cases) {
      const doc = buildArtifactSrcDoc(input, THEME)
      const head = headInner(doc)
      const cspIndex = head.indexOf(`<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`)
      assert.equal(cspIndex, 0, 'our CSP meta must be the first element in head')
      const firstMeta = openingMeta(doc)
      assert.equal(
        firstMeta,
        `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`,
        'a hostile meta must never become the first meta in head',
      )

      const ourCspAt = doc.indexOf(`content="${ARTIFACT_CSP}"`)
      assert.ok(ourCspAt >= 0)
      for (const hostile of ['<base', '<meta http-equiv="refresh"', '<meta http-equiv="Content-Security-Policy" content="default-src *">']) {
        let at = doc.toLowerCase().indexOf(hostile.toLowerCase())
        while (at !== -1) {
          if (at !== ourCspAt && !(hostile.startsWith('<meta http-equiv="Content-Security-Policy"') && doc.slice(at).startsWith('<meta http-equiv="Content-Security-Policy" content="' + ARTIFACT_CSP + '"'))) {
            assert.ok(at > ourCspAt, `${hostile} must not precede our CSP meta`)
          }
          at = doc.toLowerCase().indexOf(hostile.toLowerCase(), at + 1)
        }
      }
    }
  })

  it('includes every required theme variable and ignores unrelated keys or values', () => {
    const extra = { ...THEME, '--not-allowed': 'leak' } as ArtifactThemeVars
    const doc = buildArtifactSrcDoc('<div>x</div>', extra)
    const head = headInner(doc)
    const style = /<style>([\s\S]*?)<\/style>/i.exec(head)
    assert.ok(style)
    for (const name of ARTIFACT_THEME_VAR_NAMES) {
      assert.ok(style[1].includes(`${name}:`), `${name} must be present in the theme style`)
    }
    assert.equal(style[1].includes('--not-allowed'), false)
    assert.match(style[1], /--font-sans:"Inter Variable", "Inter", sans-serif/)
  })

  it('cannot break out of the theme style through a hostile variable value', () => {
    const hostile = {
      ...THEME,
      '--foreground': 'red;}</style><script>alert(1)</script>',
    }
    const doc = buildArtifactSrcDoc('<p>safe</p>', hostile)
    assert.equal(doc.match(/<\/style>/gi)?.length, 1)
    // The only script tag the builder emits is its own shim, never one from a theme value.
    const scripts = [...doc.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0])
    assert.equal(scripts.length, 1)
    assert.match(scripts[0], /data-amaryl-annotate-shim/)
    assert.equal(doc.includes('</style><script>alert(1)</script>'), false)
    assert.match(doc, /<p>safe<\/p>/)
  })

  it('injects the annotate shim after the CSP and before every artifact tag, theme style or script', () => {
    const input = `<!doctype html>
<html><head><title>Prototype</title><meta name="x" content="y"></head>
<body><p>hello</p><script>window.__artifact = 1</script></body></html>`
    const doc = buildArtifactSrcDoc(input, THEME)
    const head = headInner(doc)
    assert.ok(head.startsWith(`<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`))
    const cspAt = doc.indexOf('Content-Security-Policy')
    const shimAt = doc.indexOf('data-amaryl-annotate-shim')
    assert.ok(shimAt > cspAt, 'the shim follows the CSP meta')
    assert.ok(shimAt < doc.indexOf('<style>'), 'the shim precedes the theme style')
    assert.ok(shimAt < doc.indexOf('<title>Prototype</title>'), 'the shim precedes artifact head markup')
    assert.ok(shimAt < doc.indexOf('<p>hello</p>'), 'the shim precedes artifact body markup')
    assert.ok(shimAt < doc.indexOf('window.__artifact'), 'the shim precedes artifact scripts')
    const scripts = [...doc.matchAll(/<script\b[^>]*>/gi)]
    assert.equal(scripts.length, 2, 'only the shim and the artifact script exist')
    assert.match(scripts[0][0], /data-amaryl-annotate-shim/)
  })

  it('the shim is off by default, listens for the parent toggle and posts a strict pick', () => {
    const doc = buildArtifactSrcDoc('<p>hello</p>', THEME)
    const start = doc.indexOf('<script')
    const end = doc.indexOf('</script>', start)
    assert.ok(start >= 0 && end > start)
    const shim = doc.slice(start, end)
    assert.match(shim, /data-amaryl-annotate-shim/)
    assert.match(shim, /amaryl-annotate/)
    assert.match(shim, /amaryl-annotate-pick/)
    assert.match(shim, /var on = false/)
    assert.match(shim, /event\.source !== window\.parent/)
    assert.match(shim, /postMessage/)
    assert.match(shim, /preventDefault\(\)/)
    assert.match(shim, /getBoundingClientRect/)
    assert.match(shim, /slice\(0, 200\)/)
    assert.doesNotMatch(shim, /allow-same-origin/)
    assert.doesNotMatch(shim, /<\/script/i)
  })

  it('draws the hover outline with a host accent border, a dual light/dark halo, a soft fill and a crosshair cursor', () => {
    assert.match(ARTIFACT_ANNOTATE_SHIM, /overlay\.style\.cssText\s*=/, 'the shim sets the hover overlay style')
    assert.match(ARTIFACT_ANNOTATE_SHIM, /border:2px solid var\(--ring/, 'the outline border uses the host accent ring token')
    const boxShadow = /box-shadow\s*:\s*([^;']+)/i.exec(ARTIFACT_ANNOTATE_SHIM)?.[1] ?? ''
    assert.match(boxShadow, /\bwhite\b/i, 'the halo has a light ring')
    assert.match(boxShadow, /\bblack\b/i, 'the halo has a dark ring')
    assert.match(ARTIFACT_ANNOTATE_SHIM, /background:color-mix\([^;']*transparent\)/i, 'the outline has a subtle translucent fill')
    assert.match(ARTIFACT_ANNOTATE_SHIM, /cursor:\s*crosshair/i, 'the shim paints a crosshair cursor while on')
    assert.match(ARTIFACT_ANNOTATE_SHIM, /!important/)
  })

  it('swallows pointer, mouse, click and submit in the capture phase and blocks focus into inputs', () => {
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'submit']) {
      assert.ok(ARTIFACT_ANNOTATE_SHIM.includes(`'${type}'`), `the shim listens for ${type}`)
    }
    assert.match(ARTIFACT_ANNOTATE_SHIM, /addEventListener\([\s\S]*?,\s*true\s*\)/, 'listeners are capture-phase')
    assert.match(ARTIFACT_ANNOTATE_SHIM, /preventDefault\(\)/)
    assert.match(ARTIFACT_ANNOTATE_SHIM, /stopImmediatePropagation\(\)/)
    assert.match(ARTIFACT_ANNOTATE_SHIM, /focusin/, 'the shim watches focus moves')
    assert.match(ARTIFACT_ANNOTATE_SHIM, /isEditable\(/)
    for (const tag of ['input', 'textarea', 'select']) assert.ok(ARTIFACT_ANNOTATE_SHIM.includes(tag), `inputs include ${tag}`)
    assert.match(ARTIFACT_ANNOTATE_SHIM, /\.blur\(\)/, 'editable focus is blurred away')
  })

  it('trims leading ancestor segments in cssPath so the selector stays within 200 characters', () => {
    assert.match(ARTIFACT_ANNOTATE_SHIM, /parts\.shift\(\)/)
    assert.match(ARTIFACT_ANNOTATE_SHIM, /parts\.join\(' > '\)\.length > 200/)
    assert.match(ARTIFACT_ANNOTATE_SHIM, /path\.length > 200 \? '' : path/)
  })

  it('keeps the shim once, after the CSP, when the artifact has no head element', () => {
    const doc = buildArtifactSrcDoc('<!DOCTYPE html><section class="card">No head</section>', THEME)
    assert.equal((doc.match(/data-amaryl-annotate-shim/g) ?? []).length, 1)
    assert.ok(doc.indexOf('data-amaryl-annotate-shim') < doc.indexOf('<section'))
    assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('data-amaryl-annotate-shim'))
  })
})

describe('the error-reporting half of the shim', () => {
  const SHA = 'c'.repeat(64)

  /** The one script tag the builder injects, sliced out of a built srcDoc. */
  function shimOf(doc: string): string {
    const start = doc.indexOf('<script data-amaryl-annotate-shim>')
    const end = doc.indexOf('</script>', start)
    assert.ok(start >= 0 && end > start, 'the shim script tag is present')
    return doc.slice(start, end)
  }

  it('is the same injected script as the annotate shim: one script, first in head, before artifact scripts', () => {
    const doc = buildArtifactSrcDoc('<p>x</p><script>window.a = 1</script>', THEME, SHA)
    const scripts = [...doc.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0])
    assert.equal(scripts.length, 2, 'only the shim and the artifact script exist')
    assert.equal(scripts[0], '<script data-amaryl-annotate-shim>')
    assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('data-amaryl-annotate-shim'))
    assert.ok(doc.indexOf('data-amaryl-annotate-shim') < doc.indexOf('window.a = 1'))
  })

  it('listens for the four error sources and posts them on the channel envelope', () => {
    const shim = shimOf(buildArtifactSrcDoc('<p>x</p>', THEME, SHA))
    for (const needle of [
      "'error'",
      "'unhandledrejection'",
      "'securitypolicyviolation'",
      'console.error',
      "'amaryl-artifact-message'",
      'window.parent.postMessage',
    ]) {
      assert.ok(shim.includes(needle), `the shim contains ${needle}`)
    }
  })

  it('names the artifact by its sha, and bakes in nothing unless it is the store\'s exact shape', () => {
    assert.equal(shimOf(buildArtifactSrcDoc('<p>x</p>', THEME, SHA)).split(SHA).length, 2, 'the sha appears exactly once in the shim')
    const without = buildArtifactSrcDoc('<p>x</p>', THEME)
    const almost = SHA.slice(0, 32)
    for (const bad of [undefined, '', 'abc', 'c'.repeat(63), 'c'.repeat(65), 'C'.repeat(64), ` ${SHA}`, `${SHA}\n`, `${SHA}'); window.evil = 1;//`, '<script>']) {
      const doc = buildArtifactSrcDoc('<p>x</p>', THEME, bad)
      assert.equal(doc, without, `an invalid sha changes the document: ${JSON.stringify(bad)}`)
      assert.equal(doc.includes(almost), false, `a partial sha reached the document: ${JSON.stringify(bad)}`)
    }
  })

  it('never changes the CSP when a sha is given: still one policy, and connect-src stays none', () => {
    const doc = buildArtifactSrcDoc('<p>x</p>', THEME, SHA)
    assert.ok(headInner(doc).startsWith(`<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`))
    assert.equal(doc.match(/http-equiv="Content-Security-Policy"/gi)?.length, 1, 'the shim adds no second policy')
    assert.match(ARTIFACT_CSP, /connect-src 'none'/)
    assert.doesNotMatch(ARTIFACT_CSP, /unsafe-eval|allow-modals/)
    // The locked boundaries, read off the built document rather than the constant.
    const policy = /http-equiv="Content-Security-Policy" content="([^"]*)"/i.exec(doc)?.[1] ?? ''
    assert.ok(policy.includes("connect-src 'none'"))
    assert.equal(policy.includes('unsafe-eval'), false)
  })

  it('the shim source holds no closing script tag and no literal that could end the script early', () => {
    assert.doesNotMatch(ARTIFACT_ANNOTATE_SHIM, /<\/script/i)
    assert.doesNotMatch(ARTIFACT_ANNOTATE_SHIM, /<!--/, 'an HTML comment opener inside a script can swallow the rest of the head')
  })
})

describe('running the shim against a fake frame', () => {
  const SHA = 'd'.repeat(64)

  /** A minimal stand-in for the frame's window: listeners by type, a parent that records posts. */
  function fakeWindow(): {
    window: Record<string, unknown>
    posted: Array<{ data: unknown; target: string }>
    emit: (type: string, event: unknown) => void
    receive: (data: unknown) => void
    console: { error: (...args: unknown[]) => void; calls: unknown[][] }
  } {
    const listeners = new Map<string, Array<(event: unknown) => void>>()
    const posted: Array<{ data: unknown; target: string }> = []
    const calls: unknown[][] = []
    const parent = {
      postMessage(data: unknown, target: string) {
        posted.push({ data, target })
      },
    }
    const error = (...args: unknown[]) => {
      calls.push(args)
    }
    const window: Record<string, unknown> = {
      console: { error },
      addEventListener(type: string, listener: (event: unknown) => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), listener])
      },
    }
    window.parent = parent
    const emit = (type: string, event: unknown) => {
      for (const listener of listeners.get(type) ?? []) listener(event)
    }
    const receive = (data: unknown) => emit('message', { source: parent, data })
    return { window, posted, emit, receive, console: { error, calls } }
  }

  function run(artifactSha?: string): ReturnType<typeof fakeWindow> {
    const frame = fakeWindow()
    const source = buildArtifactShim(artifactSha)
    new Function('window', 'document', source)(frame.window, {})
    // Whatever the shim left on the frame's console is what the artifact will call.
    const wrapped = frame.window.console as { error: (...args: unknown[]) => void }
    return {
      ...frame,
      console: {
        error: wrapped.error,
        get calls() {
          return frame.console.calls
        },
      },
    }
  }

  it('reports an uncaught script error, a rejection, a CSP violation and console.error, each once, as the strict message', () => {
    const frame = run(SHA)
    frame.emit('error', { error: new TypeError("Cannot read properties of undefined (reading 'total')") })
    frame.emit('unhandledrejection', { reason: new RangeError('bad range') })
    frame.emit('securitypolicyviolation', { effectiveDirective: 'connect-src', blockedURI: 'https://api.example.test' })
    frame.console.error('Checkout failed', { code: 42 })
    assert.deepEqual(
      frame.posted.map((entry) => entry.data),
      [
        { type: ARTIFACT_MESSAGE_TYPE, sha: SHA, kind: 'runtime', text: "TypeError: Cannot read properties of undefined (reading 'total')" },
        { type: ARTIFACT_MESSAGE_TYPE, sha: SHA, kind: 'rejection', text: 'RangeError: bad range' },
        { type: ARTIFACT_MESSAGE_TYPE, sha: SHA, kind: 'csp', text: 'Blocked by connect-src (to https://api.example.test)' },
        { type: ARTIFACT_MESSAGE_TYPE, sha: SHA, kind: 'console', text: 'Checkout failed [object Object]' },
      ],
    )
    assert.deepEqual([...new Set(frame.posted.map((entry) => entry.target))], ['*'], 'an opaque origin can only be targeted with *')
  })

  it('still passes console.error through to the frame console', () => {
    const frame = run(SHA)
    frame.console.error('still shown in the frame')
    assert.deepEqual(frame.console.calls, [['still shown in the frame']])
  })

  it('drops duplicate reports, empties, and everything past the 20th unique error', () => {
    const frame = run(SHA)
    for (let i = 0; i < 60; i += 1) {
      frame.emit('error', { message: i < 10 ? 'same error' : `error ${i}` })
    }
    frame.emit('error', { message: '   ' })
    assert.equal(frame.posted.length, 20)
    assert.equal(frame.posted[0].data.text, 'same error')
    assert.equal(frame.posted.filter((entry) => (entry.data as { text: string }).text === 'same error').length, 1)
    assert.deepEqual(
      frame.posted.slice(1).map((entry) => (entry.data as { text: string }).text),
      Array.from({ length: 19 }, (_, i) => `error ${i + 10}`),
    )
  })

  it('clips a long message to 2,000 characters and flattens whitespace', () => {
    const frame = run(SHA)
    frame.emit('unhandledrejection', { reason: `line one\nline two\t${'x'.repeat(3000)}` })
    const text = (frame.posted[0].data as { text: string }).text
    assert.equal(text.length, MAX_ARTIFACT_ERROR_TEXT)
    assert.ok(text.startsWith('line one line two x'))
    assert.ok(text.endsWith('…'))
  })

  it('survives values designed to throw while being read, and never posts a malformed message', () => {
    const frame = run(SHA)
    const trap = new Proxy(
      {},
      {
        get() {
          throw new Error('getter trap')
        },
      }
    )
    frame.emit('error', { error: trap })
    frame.emit('unhandledrejection', { reason: { get message() { throw new Error('nope') } } })
    frame.emit('securitypolicyviolation', { get effectiveDirective() { throw new Error('nope') } })
    frame.emit('securitypolicyviolation', { effectiveDirective: 'img-src', blockedURI: 'inline' })
    frame.emit('securitypolicyviolation', {})
    frame.console.error(Symbol('a symbol is not a string'))
    for (const entry of frame.posted) {
      assert.equal(validateArtifactMessage(entry.data) === null, false, JSON.stringify(entry.data))
    }
    assert.ok(frame.posted.length >= 2)
    const texts = frame.posted.map((entry) => (entry.data as { text: string }).text)
    assert.ok(texts.includes('Blocked by img-src (inline)'), texts.join(' | '))
    assert.ok(texts.includes('Blocked by directive (inline)'), texts.join(' | '))
  })

  it('binds the sha only in the store shape, and names no artifact otherwise', () => {
    const bound = run(SHA)
    bound.emit('error', { message: 'x' })
    assert.deepEqual(bound.posted[0].data, { type: ARTIFACT_MESSAGE_TYPE, sha: SHA, kind: 'runtime', text: 'x' })
    const unbound = run()
    unbound.emit('error', { message: 'x' })
    assert.equal((unbound.posted[0].data as { sha: string }).sha, '')
    for (const bad of ['', 'abc', 'D'.repeat(64), `${SHA}'); window.evil = 1;//`]) {
      const frame = run(bad)
      frame.emit('error', { message: 'x' })
      assert.equal((frame.posted[0].data as { sha: string }).sha, '', JSON.stringify(bad))
    }
  })

  it('re-posts what it has reported when the parent says hello, and only to the parent', () => {
    const frame = run(SHA)
    frame.emit('error', { message: 'first' })
    frame.emit('error', { message: 'second' })
    frame.emit('message', { source: {}, data: { type: 'amaryl-artifact-hello' } })
    assert.equal(frame.posted.length, 2, 'a hello from a window that is not the parent is ignored')
    frame.receive({ type: 'amaryl-artifact-hello', extra: true })
    assert.equal(frame.posted.length, 2, 'a hello with extra keys is not a hello')
    frame.receive({ type: 'amaryl-artifact-hello' })
    assert.deepEqual(
      frame.posted.slice(2).map((entry) => (entry.data as { text: string }).text),
      ['first', 'second'],
      'the parent is told everything again, in order'
    )
    frame.emit('error', { message: 'first' })
    assert.equal(frame.posted.length, 4, 'a repeat is still not a new report')
  })
})

describe('artifact srcDoc parsed head structure', () => {
  function parseDoc(input: string) {
    return new DOMParser().parseFromString(buildArtifactSrcDoc(input, THEME), 'text/html')
  }

  function assertCspFirst(input: string) {
    const parsed = parseDoc(input)
    const head = parsed.querySelector('head')
    assert.ok(head, 'parsed document must have a head element')
    const first = head.firstElementChild
    assert.ok(first, 'head must have a first element child')
    assert.equal(first.tagName.toLowerCase(), 'meta')
    assert.equal(first.getAttribute('http-equiv'), 'Content-Security-Policy')
    assert.equal(first.getAttribute('content'), ARTIFACT_CSP)
  }

  const hostileInputs: Array<[string, string]> = [
    ['unbalanced quote in html attributes', `<html a="><body>x</body></html>`],
    ['unbalanced quote in body attributes', `<html><body a="><base href="/stolen/"><p>x</p></body></html>`],
    [
      'html tag opening a meta tag',
      `<html <meta http-equiv="Content-Security-Policy" content="default-src *">><head><title>t</title></head><body>x</body></html>`,
    ],
    [
      'comment before html',
      `<!-- <html a="> --><html><head><title>t</title></head><body>x</body></html>`,
    ],
    [
      'second head element',
      `<head><title>one</title></head><head><base href="/stolen/"><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>x</body>`,
    ],
    [
      'comment before html plus second head',
      `<!-- <html a="> --><html b='><head></head><head><meta http-equiv="refresh" content="0;url=/elsewhere"></head><body>x</body></html>`,
    ],
  ]

  for (const [name, input] of hostileInputs) {
    it(`keeps the exact CSP meta as the first element child of head: ${name}`, () => {
      assertCspFirst(input)
    })
  }

  it('never emits raw html or body attributes', () => {
    const parsed = parseDoc(
      `<html lang="en" a="><body class="proto" a="><base href="/stolen/"><p>x</p></body></html>`,
    )
    assert.equal(parsed.documentElement.hasAttribute('a'), false)
    assert.equal(parsed.documentElement.hasAttribute('lang'), false)
    assert.equal(parsed.body?.hasAttribute('a'), false)
    assert.equal(parsed.body?.hasAttribute('class'), false)
    assertCspFirst(`<html lang="en" a="><body class="proto" a="><base href="/stolen/"><p>x</p></body></html>`)
  })
})

function checkStyle(head: string): boolean {
  const match = /<style>([\s\S]*?)<\/style>/i.exec(head)
  if (!match) return false
  return ARTIFACT_THEME_VAR_NAMES.every((name) => match[1].includes(`${name}:`))
}

function hostileMetaRefresh(): string {
  return `<meta http-equiv="refresh" content="0;url=/elsewhere">`
}
