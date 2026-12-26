/**
 * Session view stability (bd-v8glc.1.6).
 *
 * The multi-column canvas must not move under the founder:
 *   - streaming or auto-scrolling in one pane never changes which slot is active;
 *   - quad cells are keyed by the session they show, so a swap re-parents a pane
 *     instead of remounting it;
 *   - four equal tracks, never a per-harness minimum width;
 *   - repo colour comes from a fixed palette by configured order, not a name hash;
 *   - every sidebar open is one reducer `open` (no legacy pair planner).
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { REPO_HUE_PALETTE, buildRepoGroups, resolveRepoHue } from '../src/shell/sidebarRepoModel.ts'
import { planQuad } from '../src/sessions/quadLayout.ts'
import type { ReviewTarget } from '../src/types.ts'

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8')
const canvas = read('sessions/SessionCanvas.tsx')
const hook = read('sessions/usePanes.ts')
const reducer = read('sessions/slotReducer.ts')
const app = read('App.tsx')
const activeWorkers = read('shell/ActiveWorkers.tsx')
const sidebar = read('shell/Sidebar.tsx')
const shellCss = read('shell/shell.css')

describe('SessionCanvas: active slot only changes on pointer/focus/shortcut', () => {
  it('has no scroll-capture handler that sets the active slot', () => {
    assert.equal(canvas.includes('onScrollCapture'), false)
  })
  it('sets the active slot on the click and on focus inside a pane, never mid-press', () => {
    // A press can move the focus into a pane, and the active pane changes the workspace around
    // it (the Artifact pane follows the focused session). That must not happen between the
    // pointer going down and coming up, or the click lands wherever the control moved to: the
    // click that ends the gesture activates, and so does a focus with no pointer held.
    assert.equal(canvas.includes('onPointerDownCapture={() => panes.setActiveIndex(index)}'), false)
    assert.match(canvas, /onClickCapture=\{\(\) => panes\.setActiveIndex\(index\)\}/)
    const focus = canvas.indexOf('onFocusCapture={() => {')
    assert.ok(focus >= 0, 'no focus capture handler on a pane')
    const body = canvas.slice(focus, canvas.indexOf('}}', focus))
    assert.match(body, /if \(!pointerHeldRef\.current\) panes\.setActiveIndex\(index\)/)
    // The pointer-held flag tracks the whole press, window-wide, and is released on every way
    // a press can end (up, cancel, the window losing focus).
    for (const event of ['pointerdown', 'pointerup', 'pointercancel']) {
      assert.ok(canvas.includes(`window.addEventListener('${event}',`), `no window ${event} listener`)
    }
    assert.ok(canvas.includes("window.addEventListener('blur', release)"), 'the held flag is not released on blur')
  })
  it('App maps Cmd+1..4 on the session route to setActiveIndex (no Shift: Shift+digits place)', () => {
    const i = app.indexOf("if (mod && !e.shiftKey && !e.altKey && /^Digit[1-4]$/.test(e.code) && route.name === 'session')")
    assert.ok(i >= 0, 'no Cmd+1..4 branch')
    const body = app.slice(i, app.indexOf('return', i))
    assert.ok(body.includes('panes.setActiveIndex(slot)'), 'branch focuses the slot')
    assert.equal(body.includes('panes.place('), false, 'focus is not a place')
  })
})

describe('SessionCanvas: quad cells keyed by stable slot index, equal tracks', () => {
  it('keys each quad cell by its slot index, never the session it shows', () => {
    assert.equal(canvas.includes('key={panes.slots[i]?.targetName'), false)
    assert.ok(canvas.includes('key={`slot-${i}`}'))
    assert.match(canvas, /<div\s+key=\{`slot-\$\{i\}`\}\s+className="am-quad-cell/)
  })
  it('renders slot undo and notice as floating overlay toasts, never in-flow banners', () => {
    assert.match(canvas, /className="pointer-events-none absolute[^"]*"[\s\S]*?data-testid="slot-toast-layer"/)
    assert.match(canvas, /data-testid="slot-undo-toast"[^>]*aria-live="polite"/)
    assert.match(canvas, /data-testid="slot-notice-toast"[^>]*aria-live="polite"/)
    // The in-flow banner styling (border-b + px-4 py-1.5 inside the canvas column) is gone.
    assert.equal(/border-b border-border bg-muted px-4 py-1\.5/.test(canvas), false)
  })
  it('plans the quad without per-harness minimum widths', () => {
    assert.equal(canvas.includes('slotMinPx'), false)
    assert.match(canvas, /planQuad\(\{ preset: panes\.preset \}\)/)
    assert.equal(hook.includes('auto-swap'), false)
    assert.equal(reducer.includes("'auto-swap'"), false)
    assert.equal(hook.includes('decideSwaps'), false)
  })
})

describe('quadLayout: four equal tracks', () => {
  it('4x1 and 2x1 share the same equal tracks; 2x2 is two equal tracks', () => {
    assert.equal(planQuad({ preset: 'row' }).columns, 'repeat(4, minmax(0, 1fr))')
    assert.equal(planQuad({ preset: 'grid' }).columns, 'repeat(2, minmax(0, 1fr))')
    assert.deepEqual(planQuad({ preset: 'row' }).visible, [0, 1, 2, 3])
  })
  it('exports no per-harness minimum', () => {
    const src = read('sessions/quadLayout.ts')
    assert.equal(/AGY_MIN_PX|OPENCODE_MIN_PX|slotMinPx/.test(src), false)
  })
})

describe('sidebarRepoModel: fixed palette by configured order', () => {
  const oc = (slug: string): ReviewTarget =>
    ({ target_name: `${slug}:oc`, window_label: slug, block_id: slug, app: 'opencode', state: 'idle', delivery_mode: 'opencode', directory: `/srv/${slug}` }) as ReviewTarget
  const agy = (slug: string): ReviewTarget =>
    ({ target_name: `${slug}:agy`, window_label: slug, block_id: slug, app: 'agy', state: 'idle', delivery_mode: 'agy' }) as ReviewTarget

  it('palette hues are at least 60° apart', () => {
    const hs = REPO_HUE_PALETTE
    assert.ok(hs.length >= 5)
    for (let i = 0; i < hs.length; i += 1) {
      for (let j = i + 1; j < hs.length; j += 1) {
        const d = Math.abs(hs[i] - hs[j])
        assert.ok(Math.min(d, 360 - d) >= 60, `${hs[i]} vs ${hs[j]}`)
      }
    }
  })
  it('assigns hues by configured repo order, independent of names', () => {
    const g = buildRepoGroups({
      web: [oc('alpha'), oc('bravo'), oc('charlie')],
      loneAgy: [],
      cfHarness: [],
      remotePoolGroups: [],
      agyPeer: (n) => agy(n.replace(/:oc$/, '')),
      leadRow: (n) => ({ repo: n.replace(/:oc$/, '') } as never),
      config: { repos: ['charlie', 'alpha', 'bravo'] } as never,
    })
    const order = g.map((x) => [x.repo, x.hue])
    assert.deepEqual(order, [
      ['charlie', REPO_HUE_PALETTE[0]],
      ['alpha', REPO_HUE_PALETTE[1]],
      ['bravo', REPO_HUE_PALETTE[2]],
    ])
    // Same set of repos, different order -> colours follow the position, not the name.
    const g2 = buildRepoGroups({
      web: [oc('alpha'), oc('bravo'), oc('charlie')],
      loneAgy: [],
      cfHarness: [],
      remotePoolGroups: [],
      agyPeer: (n) => agy(n.replace(/:oc$/, '')),
      leadRow: (n) => ({ repo: n.replace(/:oc$/, '') } as never),
      config: { repos: ['alpha', 'bravo', 'charlie'] } as never,
    })
    assert.equal(g2[0].hue, REPO_HUE_PALETTE[0])
    assert.equal(g2[0].repo, 'alpha')
  })
  it('a config colour override still wins; the palette index comes from the group order', () => {
    assert.equal(resolveRepoHue(0, 'alpha', { alpha: '#00ff00' }), 120)
    assert.equal(resolveRepoHue(2, 'x'), REPO_HUE_PALETTE[2])
    assert.equal(resolveRepoHue(5 + 1, 'x'), REPO_HUE_PALETTE[1], 'the palette wraps')
  })
  it('Active Workers rows and the Sidebar rail set --repo-h inline and drop data-repo-h', () => {
    assert.equal(activeWorkers.includes('data-repo-h'), false)
    assert.equal(sidebar.includes('data-repo-h'), false)
    assert.match(activeWorkers, /style=\{\{ '--repo-h': Math\.round\(row\.repoHue\) \} as CSSProperties\}/)
    assert.equal(shellCss.includes('.sb-repo,\n.sb-row { --repo-h: 260; }'), false)
  })
})

describe('every sidebar open is one reducer open', () => {
  it('usePanes has no legacy pair planner', () => {
    assert.equal(hook.includes('openWorkspace'), false)
    assert.equal(hook.includes('planWorkspace'), false)
    assert.equal(hook.includes('previewWorkspace'), false)
  })
  it('Active Workers rows and the Sidebar rail open with no pair/force options; only an explicit right places into slot 1', () => {
    assert.match(activeWorkers, /onOpenSession: \(name: string, side: PaneSide, label\?: string, url\?: string \| null\) => void/)
    assert.equal(/preferWeb|forceAgy/.test(activeWorkers + sidebar + app), false)
    assert.equal(/e\.shiftKey \? 'right' : 'left'/.test(activeWorkers), true)
    assert.equal(/previewWorkspace/.test(activeWorkers + sidebar), false)
    // The sidebar lead-click rules are gone: no Shift+click placement in the Sidebar itself, no hover ghost.
    assert.equal(/shiftKey/.test(sidebar), false, 'Sidebar: Shift+click no longer places into a column')
    assert.equal(/slot-preview|previewOpen|previewText|hoverKey/.test(sidebar), false, 'no hover ghost')
    assert.doesNotMatch(shellCss, /\.sb-ghost/)
  })
  it('the per-column dropdown is the one explicit switcher, through the switch reducer action', () => {
    assert.equal(hook.includes('openWorkspace'), false)
    assert.match(hook, /switchIn: \(index: number, targetName: string/)
    assert.match(reducer, /case 'switch': \{/)
    assert.equal(/LeadSwitch/.test(canvas + app), false, 'the OpenCode|agy|Both switch is gone')
    assert.match(canvas, /<PaneSessionSwitcher slot=\{index\} \/>/, 'every column header carries the dropdown')
    assert.match(canvas, /<PhoneRepoSheetTrigger onOpen=/, 'the phone title switches through the sessions sheet, the same switchIn action')
  })
  it('App.openSession is reducer-only', () => {
    assert.equal(app.includes('openWorkspace'), false)
  })
})
