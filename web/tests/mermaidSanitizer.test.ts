import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { installDomGlobals } from './helpers/installDom.ts'
import { neutralizeSvgCss, sanitizeMermaidSvg } from '../src/components/chat-blocks/mermaidLoader.ts'

installDomGlobals()

const SVG_OPEN = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">'

function hostile(inner: string): string {
  return sanitizeMermaidSvg(`${SVG_OPEN}${inner}</svg>`)
}

describe('sanitizeMermaidSvg hostile inputs', () => {
  it('drops script, foreignObject and inline handlers', () => {
    const out = hostile(`
      <script type="text/javascript">alert(1)</script>
      <rect onload="alert(1)" width="10" height="10"/>
      <rect xlink:onload="alert(1)" width="10" height="10"/>
      <foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></body></foreignObject>
      <image href="data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4="/>
      <image href="data:image/png;base64,iVBORw0KGgo="/>
      <image href=" jAva\nscript:alert(1)"/>
    `)
    assert.doesNotMatch(out, /script/i)
    assert.doesNotMatch(out, /foreignObject/i)
    assert.doesNotMatch(out, /onload|onerror/i)
    assert.match(out, /href="data:image\/png;base64,iVBORw0KGgo="/)
    assert.equal(out.match(/<image[ >]/g)?.length, 3)
    assert.equal(out.match(/href=/g)?.length, 1)
    assert.match(out, /viewBox="0 0 100 100"/)
  })

  it('drops animate, set, animateTransform and animateMotion elements', () => {
    const out = hostile(`
      <a id="link" href="https://example.com/ok"><text>keep</text></a>
      <rect width="10" height="10">
        <animate attributeName="href" values="javascript:alert(1)" dur="1s"/>
        <set attributeName="xlink:href" to="javascript:alert(2)"/>
        <animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1s"/>
        <animateMotion dur="1s"><mpath href="#p"/></animateMotion>
      </rect>
    `)
    assert.doesNotMatch(out, /<animate|<set|animateTransform|animateMotion|javascript:/i)
    assert.match(out, /<rect width="10" height="10">\s*<\/rect>/)
    assert.match(out, /keep/)
  })

  it('neutralizes style elements: external url() and @import go, fragments and theme rules stay', () => {
    const out = hostile(`
      <style>
        @import url("https://evil.example/x.css");
        .edgePath { stroke: #333; fill: none; }
        .node rect { fill: url(https://evil.example/a.svg#g); stroke: url('#grad'); marker: url( "data:image/png;base64,AAAA") }
        .bad { background: url(javascript:alert(1)); }
      </style>
    `)
    assert.doesNotMatch(out, /@import|evil\.example|javascript:/i)
    assert.match(out, /\.edgePath \{ stroke: #333; fill: none; \}/)
    assert.match(out, /stroke: url\(#grad\)/)
    assert.match(out, /fill: none/)
  })

  it('strips unsafe inline style attributes but keeps harmless ones', () => {
    const out = hostile(`
      <rect style="fill:#fff;stroke-width:2" width="1" height="1"/>
      <rect style="fill:url(https://evil.example/x.svg#a)" width="1" height="1"/>
      <rect style="width: expression(alert(1))" width="1" height="1"/>
    `)
    assert.match(out, /style="fill:#fff;stroke-width:2"/)
    assert.match(out, /style="fill:none"/)
    assert.doesNotMatch(out, /expression|evil\.example/)
    const marker = hostile('<path marker-end="url(https://evil.example/m.svg#a)" fill="url( javascript:alert(1) )" stroke="url(#ok)"/>')
    assert.doesNotMatch(marker, /evil\.example|javascript:/)
    assert.match(marker, /marker-end="none" fill="none" stroke="url\(#ok\)"/)
  })

  it('rewrites anchors so they keep text but cannot navigate', () => {
    const out = hostile(`
      <a href="javascript:alert(1)"><text>bad</text></a>
      <a xlink:href="javascript:alert(2)"><text>bad2</text></a>
      <a href="https://evil.example/" target="_blank" rel="opener" download><text>ext</text></a>
      <a href="#node-1"><text>frag</text></a>
    `)
    assert.doesNotMatch(out, /javascript:|evil\.example|target=|download=|opener/i)
    assert.doesNotMatch(out, /<a [^>]*href/)
    assert.match(out, /<a[^>]*>(<text>)?bad(<\/text>)?<\/a>/)
    assert.match(out, /ext/)
    assert.match(out, /frag/)
    // Non-anchor URL attributes must still be scheme-checked.
    const use = hostile('<use href="https://ok.example/i.svg#a"/><use href="http://plain.example/i.svg"/><use href="#local"/>')
    assert.match(use, /href="https:\/\/ok\.example\/i\.svg#a"/)
    assert.doesNotMatch(use, /plain\.example/)
    assert.match(use, /href="#local"/)
  })

  it('rejects markup that does not parse as SVG and blank input', () => {
    assert.equal(sanitizeMermaidSvg(''), '')
    assert.equal(sanitizeMermaidSvg('not xml <'), '')
  })
})

describe('neutralizeSvgCss', () => {
  it('keeps data image urls and same-document fragments', () => {
    assert.equal(neutralizeSvgCss('fill:url(data:image/png;base64,AA)'), 'fill:url(data:image/png;base64,AA)')
    assert.equal(neutralizeSvgCss('fill:URL( #a )'), 'fill:url(#a)')
    assert.equal(neutralizeSvgCss('x:url(data:image/svg+xml,<svg/>)'), 'x:none')
    assert.equal(neutralizeSvgCss('fill:url(//evil.example/a)'), 'fill:none')
  })
})

describe('a real Mermaid diagram survives sanitizing', () => {
  it('keeps flowchart nodes, edges, markers and theme style', async () => {
    const mermaid = (await import('mermaid')).default
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'base' })
    const { svg } = await mermaid.render(
      'sanitizer-flow',
      'flowchart LR\n  A[Start] -->|yes| B{Decide}\n  click A "javascript:alert(1)"',
    )
    const clean = sanitizeMermaidSvg(svg)
    assert.ok(clean.startsWith('<svg'))
    assert.match(clean, /<style>/)
    assert.match(clean, /<marker/)
    assert.match(clean, /id="sanitizer-flow-flowchart-A-0"/)
    assert.match(clean, /id="sanitizer-flow-flowchart-B-1"/)
    assert.match(clean, /marker-end="url\(#sanitizer-flow_flowchart-v2-pointEnd-margin\)"/)
    assert.match(clean, /stroke:\s*#/)
    assert.match(clean, /<linearGradient/)
    assert.doesNotMatch(clean, /javascript:/i)
    // The click target is an anchor wrapper; it must not be able to navigate.
    assert.doesNotMatch(clean, /<a [^>]*href/)
    // Every url() left in the result points at a same-document fragment.
    for (const m of clean.matchAll(/url\(\s*['"]?([^'")]+)/gi)) assert.ok(m[1].startsWith('#'), m[1])
  })

  it("draws node labels as SVG text that survives sanitizing (the loader's own config)", async () => {
    // Through the production loader, not a bare initialize: Mermaid's default labels are
    // <foreignObject> HTML, which the sanitizer must strip, leaving every node an unlabelled box.
    const tokens: Record<string, string> = {
      '--s2': '#11111a', '--s5': '#2a2a3a', '--t1': '#abcdef', '--c-accent': '#cba6f7', '--t3': '#aabbcc',
      '--s4': '#333344', '--s3': '#262636',
    }
    Object.defineProperty(globalThis, 'getComputedStyle', {
      configurable: true,
      writable: true,
      value: () => ({ getPropertyValue: (name: string) => tokens[name] ?? '' }),
    })
    const { loadMermaid } = await import('../src/components/chat-blocks/mermaidLoader.ts')
    const mermaid = await loadMermaid()
    const { svg } = await mermaid.render('sanitizer-labels', 'flowchart LR\n  Cart --> Checkout --> Paid')
    const clean = sanitizeMermaidSvg(svg)
    assert.doesNotMatch(clean, /foreignObject/i)
    const doc = new DOMParser().parseFromString(clean, 'image/svg+xml')
    const labels = [...doc.querySelectorAll('text')]
      .map((el) => (el.textContent ?? '').trim())
      .filter(Boolean)
    for (const word of ['Cart', 'Checkout', 'Paid']) {
      assert.ok(labels.includes(word), `labels are ${JSON.stringify(labels)}, missing ${word}`)
    }
  })

  it('keeps sequence and class diagrams', async () => {
    const mermaid = (await import('mermaid')).default
    for (const [id, code, needle] of [
      ['sanitizer-seq', 'sequenceDiagram\n  Alice->>Bob: Hi\n  Bob-->>Alice: Yo', 'Alice'],
      ['sanitizer-class', 'classDiagram\n  Animal <|-- Duck\n  Animal : +int age', 'Duck'],
    ] as const) {
      const { svg } = await mermaid.render(id, code as string)
      const clean = sanitizeMermaidSvg(svg)
      assert.ok(clean.startsWith('<svg'), id)
      assert.match(clean, /<style>/, id)
      assert.ok(clean.includes(needle as string), id)
      assert.doesNotMatch(clean, /<animate|<set[ >]/, id)
    }
  })
})
