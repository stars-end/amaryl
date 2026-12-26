/**
 * Sessions chrome for the auto-follow column: the toolbar carries the Always on
 * toggle while the Artifact pane is closed, the narrow toolbar sheds the layout
 * switcher and needs-you words so its cells never overlap, and singlePane hides
 * the other panel instead of unmounting it.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf-8')

describe('Sessions toolbar follow toggle', () => {
  const canvas = read('sessions/SessionCanvas.tsx')
  const app = read('App.tsx')

  it('carries a persistent toggle while the pane is closed, pressed while following', () => {
    assert.match(canvas, /followToggle\?: \{ on: boolean; onChange: \(on: boolean\) => void \} \| null/)
    const button = canvas.slice(canvas.indexOf('data-testid="session-follow-toggle"') - 600, canvas.indexOf('data-testid="session-follow-toggle"') + 900)
    assert.match(button, /aria-pressed=\{followToggle\.on \? 'true' : 'false'\}/)
    assert.match(button, /onClick=\{\(\) => followToggle\.onChange\(!followToggle\.on\)\}/)
    assert.match(button, /followToggle\.on \? 'Following' : 'Always on'/)
    assert.match(button, /PinOff|Pin/)
  })

  it('App shows it only while the pane is closed beside a desktop session', () => {
    assert.match(app, /const showSessionFollowToggle = sessionFollowToggleVisible\(\{/)
    assert.match(app, /paneOpen: Boolean\(sidePaneContent\)/)
    assert.match(app, /followToggle=\{showSessionFollowToggle \? \{ on: artifactFollow, onChange: setArtifactFollow \} : null\}/)
  })
})

describe('narrow Sessions toolbar layout', () => {
  const canvas = read('sessions/SessionCanvas.tsx')

  it('compacts when singlePane or the canvas is narrow, hiding the layout switcher and needs words', () => {
    assert.match(canvas, /const compactToolbar = single \|\| \(canvasWidth > 0 && canvasWidth < TOOLBAR_COMPACT_PX\)/)
    assert.match(canvas, /\{!compactToolbar && <LayoutSwitcher value=\{layoutChoice\} onChange=\{panes\.setLayoutChoice\} \/>\}/)
    assert.match(canvas, /\{!compactToolbar && <span className="max-lg:hidden">\{needsCount\} needs you<\/span>\}/)
    assert.match(canvas, /className="oc-topbar__right flex min-w-0 items-center justify-end gap-1\.5"/)
  })
})

describe('singlePane keeps live sessions mounted', () => {
  const canvas = read('sessions/SessionCanvas.tsx')

  it('never swaps the panel group for a solo stage; the other panel is hidden in place', () => {
    assert.doesNotMatch(canvas, /oc-phone-stage[^>]*data-solo-stage/, 'no separate solo tree that remounts the focused session')
    assert.match(canvas, /style=\{single \? \(activeIndex === 0 \? \{ flexGrow: 1 \} : \{ display: 'none' \}\) : undefined\}/)
    assert.match(canvas, /style=\{single \? \(activeIndex === 1 \? \{ flexGrow: 1 \} : \{ display: 'none' \}\) : undefined\}/)
    assert.match(canvas, /single && 'hidden'/)
    assert.match(canvas, /style=\{single && i !== activeIndex \? \{ display: 'none' \} : undefined\}/)
    assert.match(canvas, /gridTemplateColumns: single \? 'minmax\(0,1fr\)' : quad\.columns/)
  })
})
