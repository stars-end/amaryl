/**
 * Phone bottom tab bar: the Sessions tab (App.tsx wires `TabBar.onSessions`).
 *
 * The comment above the tab bar promises the sidebar (the Sessions sheet) is always one tap
 * away. On a session that was false: the tab re-navigated to the route it was already on, a
 * no-op. The contract, pinned by source (the behaviour is gated in e2e/phoneLayout.e2e.mjs):
 *
 *   - already on the session route: the tap opens the phone Sessions sheet;
 *   - on any other route (Home, Fleet, Issues): the tab still navigates to the session.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')

/** The `onSessions` handler exactly as App passes it to the tab bar. */
function onSessionsHandler(): string {
  const at = app.indexOf('<TabBar')
  assert.ok(at >= 0, 'App mounts the tab bar')
  const open = app.indexOf('onSessions={() => {', at)
  assert.ok(open >= 0, 'the tab bar receives an onSessions handler')
  let depth = 0
  let i = open + 'onSessions={() => '.length
  const start = i
  for (; i < app.length; i += 1) {
    if (app[i] === '{') depth += 1
    else if (app[i] === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  return app.slice(start, i + 1)
}

describe('phone tab bar: the Sessions tab is never a no-op', () => {
  it('on the session route the tap opens the phone Sessions sheet', () => {
    const body = onSessionsHandler()
    const branch = /if \(route\.name === 'session'\) \{\s*setSheetOpen\(true\)\s*return\s*\}/.exec(body)
    assert.ok(branch, `no "already on a session -> open the sheet" branch in ${JSON.stringify(body)}`)
    assert.ok(body.indexOf("route.name === 'session'") < body.indexOf("navigate({ name: 'session' })"), 'the session-route branch comes first')
  })

  it('on any other route the tab still navigates to the session', () => {
    const body = onSessionsHandler()
    assert.match(body, /navigate\(\{ name: 'session' \}\)/, 'the tab still reaches the session route')
  })

  it('the session route still closes the sheet when the route itself changes (no stale sheet over Home)', () => {
    assert.match(app, /setToast\(null\)\s*setSheetOpen\(false\)\s*\}, \[route\.name\]\)/)
  })

  it('the sheet is the sidebar under the "Sessions" dialog label, one tap from the session route', () => {
    assert.match(app, /className="am-sheet fixed inset-0 z-60[^\n]*"\s*role="dialog"\s*aria-label="Sessions"/)
    assert.match(app, /<Sidebar variant="sheet" onClose=\{\(\) => setSheetOpen\(false\)\} \{\.\.\.sidebarProps\} \/>/)
  })
})
