import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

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
