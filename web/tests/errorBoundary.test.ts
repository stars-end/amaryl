import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement, type ReactNode } from 'react'
import { fileURLToPath } from 'node:url'

describe('ViewErrorBoundary keeps one view failure from blanking the app', () => {
  it('wraps the Shipping Speed view locally and renders a contained alert with retry', async () => {
    const fleetSrc = readFileSync(fileURLToPath(new URL('../src/views/FleetView.tsx', import.meta.url)), 'utf-8')
    assert.match(fleetSrc, /<ViewErrorBoundary[^>]*title="Shipping Speed">\s*<FleetSpeedView/)
    const { loadTsx } = await import('./helpers/loadTsx.ts')
    const { ViewErrorBoundary } = (await loadTsx('src/components/ViewErrorBoundary.tsx')) as {
      ViewErrorBoundary: new (props: { title: string; children: ReactNode }) => { state: { error: Error | null }; render: () => ReactNode }
    }
    const { installDomGlobals } = await import('./helpers/installDom.ts')
    installDomGlobals()
    const { createRoot } = await import('react-dom/client')
    const React = await import('react')
    function Bomb(): ReactNode {
      throw new Error('boom')
    }
    const host = (globalThis as { document: Document }).document.createElement('div')
    const root = createRoot(host)
    const originalError = console.error
    console.error = () => {}
    try {
      await React.act(async () => {
        root.render(createElement(ViewErrorBoundary, { title: 'Shipping Speed' }, createElement(Bomb)))
      })
    } finally {
      console.error = originalError
    }
    const alert = host.querySelector('[role="alert"]')
    assert.ok(alert, 'the view error boundary renders a contained alert')
    assert.match(host.textContent ?? '', /Could not display Shipping Speed: boom/)
    assert.match(host.textContent ?? '', /rest of Amaryl is still available/)
    assert.match(host.textContent ?? '', /Try again/)
    await React.act(async () => root.unmount())
  })
})

describe('Top-level ErrorBoundary in main.tsx', () => {
  it('wraps <App /> with ErrorBoundary and exposes error message, copyable stack toggle, and Reload', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/main.tsx', import.meta.url)), 'utf-8')

    assert.match(src, /class ErrorBoundary extends Component/)
    assert.match(src, /static getDerivedStateFromError\(/)
    assert.match(src, /componentDidCatch\(/)
    assert.match(src, /<ErrorBoundary>\s*<App \/>\s*<\/ErrorBoundary>/)
    assert.match(src, /role="alert"/)
    assert.match(src, /window\.location\.reload\(\)/)
    assert.match(src, /Show stack/)
    assert.match(src, /Hide stack/)
    assert.match(src, /Copy stack/)
    assert.match(src, /aria-expanded=\{showStack\}/)
    // Tokens rule: no raw hex colors in components
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(src), false)
  })
})
