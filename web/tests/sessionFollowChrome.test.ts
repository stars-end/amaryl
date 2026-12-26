/**
 * Sessions chrome after the auto-follow pivot: the Always on follow toggle is gone from
 * the toolbar (the Right Rail Stage follows the focused pane on its own), the narrow
 * toolbar still compacts whenever singlePane is on, and singlePane hides the other panel
 * instead of unmounting it.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf-8')

describe('Sessions toolbar has no auto-follow toggle', () => {
  const canvas = read('sessions/SessionCanvas.tsx')
  const app = read('App.tsx')

  it('never carries the old Always on toggle or follow state', () => {
    assert.doesNotMatch(canvas, /session-follow-toggle/)
    assert.doesNotMatch(canvas, /followToggle/)
    assert.doesNotMatch(canvas, /Always on/)
    assert.doesNotMatch(app, /showSessionFollowToggle/)
    assert.doesNotMatch(app, /artifactFollow/)
    assert.doesNotMatch(app, /setArtifactFollow/)
  })

  it('threads widget chip presentation and the Stage opener instead of a side-pane message id', () => {
    assert.match(app, /const stageChipMode = railOpen && !isPhone/)
    assert.match(app, /widgetsPresentation=\{stageChipMode \? 'chip' : 'inline'\}/)
    assert.match(app, /onOpenStageWidgets=\{openStageWidgets\}/)
    assert.doesNotMatch(app, /widgetsShownAsideId/)
    assert.doesNotMatch(canvas, /widgetsShownAsideId/)
  })
})

describe('narrow Sessions toolbar layout', () => {
  const canvas = read('sessions/SessionCanvas.tsx')

  it('compacts whenever singlePane is on, hiding the layout switcher and needs words', () => {
    assert.match(canvas, /const compactToolbar = single\n/)
    assert.doesNotMatch(canvas, /TOOLBAR_COMPACT_PX/)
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
