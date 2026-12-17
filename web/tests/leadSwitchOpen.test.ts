/**
 * The phone LeadSwitch ("agy" view) routes through the one `open` the sidebar click rules
 * use. It used to pass a side as the first argument; with the single-signature `open`
 * that put the side string into the slot's targetName and the session id into its url,
 * leaving the phone showing an empty OpenCode pane.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { loadTsx } from './helpers/loadTsx.ts'

const { showLeadView } = (await loadTsx('tests/helpers/leadSwitchEntry.ts')) as {
  showLeadView: typeof import('../src/sessions/LeadSwitch.tsx').showLeadView
}

type Panes = import('../src/sessions/usePanes.ts').Panes

function fakePanes() {
  const calls: { open: unknown[]; place: unknown[][]; closeRight: number } = { open: [], place: [], closeRight: 0 }
  const panes = {
    paneCount: 2,
    quad: false,
    open: (...args: unknown[]) => void calls.open.push(args),
    place: (...args: unknown[]) => void calls.place.push(args),
    setLayoutChoice: () => {},
    closeRight: () => void (calls.closeRight += 1),
  } as unknown as Panes
  return { panes, calls }
}

const pair = {
  web: { target_name: 'lead-a:oc' },
  agy: { target_name: 'lead-a:agy' },
} as unknown as Parameters<typeof showLeadView>[1]

describe('LeadSwitch agy view opens the agy session through the click rules', () => {
  it('passes only the session id (never a side) to open()', () => {
    const { panes, calls } = fakePanes()
    showLeadView(panes, pair, 'agy')
    assert.deepEqual(calls.open, [['lead-a:agy']])
    assert.equal(calls.closeRight, 1, 'a split collapses so agy is the one visible slot')
  })

  it('Both places the pair through the reducer (web in slot 0, agy in slot 1)', () => {
    const { panes, calls } = fakePanes()
    showLeadView(panes, pair, 'both')
    assert.deepEqual(calls.place, [[1, 'lead-a:agy'], [0, 'lead-a:oc']])
    assert.deepEqual(calls.open, [])
  })

  it('OpenCode shows the web session alone in slot 0 and closes the right slot', () => {
    const { panes, calls } = fakePanes()
    showLeadView(panes, pair, 'opencode')
    assert.deepEqual(calls.place, [[0, 'lead-a:oc']])
    assert.equal(calls.closeRight, 1)
  })

  it('the source never calls open() with a side string as the first argument', () => {
    const src = readFileSync(new URL('../src/sessions/LeadSwitch.tsx', import.meta.url), 'utf8')
    assert.doesNotMatch(src, /panes\.open\(\s*'(left|right)'/)
  })
})
