/**
 * Mermaid follows the colour scheme: the theme is read from the scheme tokens, and re-initialised
 * with the tokens of the newly active scheme when the root's data-scheme changes.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { installDomGlobals } from './helpers/installDom.ts'

installDomGlobals()

// linkedom has no getComputedStyle: the tests install their own (the loader reads the root's tokens).
Object.defineProperty(globalThis, 'getComputedStyle', {
  configurable: true,
  writable: true,
  value: () => ({ getPropertyValue: () => '' }),
})

const { mermaidThemeVariables, resetMermaidThemeForTest, loadMermaid } = await import(
  '../src/components/chat-blocks/mermaidLoader.ts'
)

describe('mermaid theme follows the scheme', () => {
  it('reads the theme from the root tokens', () => {
    const vars = { '--s2': ' #11111a ', '--t1': '#abcdef', '--t3': '#aabbcc', '--c-accent': '#cba6f7' }
    // The tokens are read through getComputedStyle on the given root.
    const root = {} as HTMLElement
    ;(globalThis as { getComputedStyle: unknown }).getComputedStyle = (el: unknown) => ({
      getPropertyValue: (name: string) => (el === root ? (vars[name as keyof typeof vars] ?? '') : ''),
    })
    const theme = mermaidThemeVariables(root)
    assert.equal(theme.background, '#11111a')
    assert.equal(theme.primaryTextColor, '#abcdef')
    assert.equal(theme.primaryBorderColor, '#cba6f7')
    assert.equal(theme.lineColor, '#aabbcc')
  })
  it('uses the light Mermaid flag for the light scheme and dark for the rest', () => {
    document.documentElement.dataset.scheme = 'light'
    assert.equal(mermaidThemeVariables().darkMode, false)
    for (const scheme of ['catppuccin', 'tokyo-night', 'nord']) {
      document.documentElement.dataset.scheme = scheme
      assert.equal(mermaidThemeVariables().darkMode, true)
    }
    delete document.documentElement.dataset.scheme
    assert.equal(mermaidThemeVariables().darkMode, true)
  })
  it('passes the resolved theme to mermaid.initialize and re-themes when data-scheme changes', async () => {
    const inits: Array<Record<string, unknown>> = []
    let scheme = 'catppuccin'
    const tokens: Record<string, string> = { catppuccin: '#cba6f7', midnight: '#2fc7d6' }
    Object.defineProperty(globalThis, 'getComputedStyle', {
      configurable: true,
      writable: true,
      value: () => ({ getPropertyValue: (name: string) => (name === '--c-accent' ? tokens[scheme] : '#ffffff') }),
    })
    const fake = {
      initialize: (cfg: Record<string, unknown>) => inits.push(cfg),
      render: async () => ({ svg: '<svg/>' }),
    }
    resetMermaidThemeForTest(fake as never)
    await loadMermaid()
    assert.equal(inits.length, 1)
    assert.equal((inits[0].themeVariables as Record<string, string>).primaryBorderColor, '#cba6f7')
    assert.equal(inits[0].htmlLabels, false, 'labels are drawn as SVG text that survives sanitizing')
    assert.deepEqual(inits[0].flowchart, { htmlLabels: false })

    // Nothing changed: no re-initialise.
    await loadMermaid()
    assert.equal(inits.length, 1)

    scheme = 'midnight'
    document.documentElement.dataset.scheme = scheme
    await loadMermaid()
    assert.equal(inits.length, 2, 'a scheme change must re-initialise mermaid')
    assert.equal((inits[1].themeVariables as Record<string, string>).primaryBorderColor, '#2fc7d6')
    assert.equal(inits[1].securityLevel, 'strict', 'the re-init keeps the security settings')
    assert.equal(inits[1].htmlLabels, false, 'the re-init keeps SVG text labels')
  })
})
