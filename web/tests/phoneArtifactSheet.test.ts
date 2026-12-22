/**
 * The phone Artifact sheet (the full-screen Artifact pane) closes on navigation,
 * but only when the route actually changes after it opens. An artifact with no
 * live owning session cannot navigate anywhere, so it must stay open on the
 * route the founder opened it from.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { phoneSheetClosesOnRouteChange } from '../src/lib/feedDock.ts'

describe('phone Artifact sheet route changes', () => {
  it('stays open when an unowned artifact opens without navigating', () => {
    assert.equal(phoneSheetClosesOnRouteChange('home', 'home', 'home'), false)
    assert.equal(phoneSheetClosesOnRouteChange('needs', 'needs', 'needs'), false)
  })

  it('stays open for the navigation that opens an owned artifact beside its session', () => {
    assert.equal(phoneSheetClosesOnRouteChange('session', 'home', 'session'), false)
    assert.equal(phoneSheetClosesOnRouteChange('session', 'needs', 'session'), false)
  })

  it('closes when a later navigation changes the route after opening', () => {
    assert.equal(phoneSheetClosesOnRouteChange('home', 'home', 'needs'), true)
    assert.equal(phoneSheetClosesOnRouteChange('home', 'home', 'session'), true)
    assert.equal(phoneSheetClosesOnRouteChange('session', 'session', 'home'), true)
    assert.equal(phoneSheetClosesOnRouteChange('needs', 'needs', 'artifacts'), true)
  })
})
