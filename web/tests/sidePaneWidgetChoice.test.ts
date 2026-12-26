/**
 * The side-by-side Artifact pane's choices-widget pick routing
 * (lib/sidePaneWidgetChoice.ts): the message goes to the session the column is
 * displaying (`followedTarget`) and that session's own slot, never to the slot
 * a pointer press just activated, and an OpenCode session never falls back to
 * the agy send path.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveSidePaneWidgetChoice } from '../src/lib/sidePaneWidgetChoice.ts'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf-8')

const AGY_SLOT = { kind: 'agy', targetName: 'repo-one:agy', url: 'agy-acp://repo-one%3Aagy' }
const OC_SLOT = { kind: 'opencode', targetName: 'repo-one:oc', url: '/session/ses_repo_one?pool_host=pool-a' }
const OC_TARGET = {
  target_name: 'repo-one:oc',
  app: 'opencode',
  delivery_mode: 'opencode-pool',
  session_id: 'ses_repo_one',
  session_url: '/session/ses_repo_one',
}
const AGY_TARGET = { target_name: 'repo-one:agy', app: 'agy', delivery_mode: 'agy-acp' }

describe('side-pane widget choice destination', () => {
  it('sends an agy session pick by target name', () => {
    assert.deepEqual(
      resolveSidePaneWidgetChoice({
        followedTarget: 'repo-one:agy',
        slots: [AGY_SLOT, null, null, null],
        activeSlot: 0,
        targets: [AGY_TARGET],
      }),
      { harness: 'agy', targetName: 'repo-one:agy' },
    )
  })

  it('sends an OpenCode pick by the slot URL session id and server, not a stale target id', () => {
    const dest = resolveSidePaneWidgetChoice({
      followedTarget: 'repo-one:oc',
      slots: [OC_SLOT, null, null, null],
      activeSlot: 0,
      targets: [{ ...OC_TARGET, session_id: 'ses_stale_other' }],
    })
    assert.deepEqual(dest, { harness: 'opencode', targetName: 'repo-one:oc', sessionId: 'ses_repo_one', server: 'pool-a' })
  })

  it('binds to followedTarget and its slot even when the active slot moved on', () => {
    // A pointer press moved activeSlot to slot 1 while the column still shows slot 0.
    const dest = resolveSidePaneWidgetChoice({
      followedTarget: 'repo-one:oc',
      slots: [OC_SLOT, AGY_SLOT, null, null],
      activeSlot: 1,
      targets: [OC_TARGET, AGY_TARGET],
    })
    assert.deepEqual(dest, { harness: 'opencode', targetName: 'repo-one:oc', sessionId: 'ses_repo_one', server: 'pool-a' })
  })

  it('reads a worker OpenCode session id from its /session/<id> URL', () => {
    const dest = resolveSidePaneWidgetChoice({
      followedTarget: 'worker:w_1',
      slots: [{ kind: 'opencode', targetName: 'worker:w_1', url: '/session/w_1' }],
      activeSlot: 0,
      targets: [{ target_name: 'worker:w_1', session_id: 'w_1', session_url: '/session/w_1' }],
    })
    assert.deepEqual(dest, { harness: 'opencode', targetName: 'worker:w_1', sessionId: 'w_1', server: '' })
  })

  it('resolves an OpenCode target with no slot URL from the target session id', () => {
    const dest = resolveSidePaneWidgetChoice({
      followedTarget: 'repo-one:oc',
      slots: [{ kind: 'opencode', targetName: 'repo-one:oc', url: null }],
      activeSlot: 0,
      targets: [OC_TARGET],
    })
    assert.deepEqual(dest, { harness: 'opencode', targetName: 'repo-one:oc', sessionId: 'ses_repo_one', server: '' })
  })

  it('returns null instead of falling back to agy when an OpenCode session has no session id', () => {
    const dest = resolveSidePaneWidgetChoice({
      followedTarget: 'repo-one:oc',
      slots: [{ kind: 'opencode', targetName: 'repo-one:oc', url: null }],
      activeSlot: 0,
      targets: [{ target_name: 'repo-one:oc', app: 'opencode', delivery_mode: 'opencode-pool' }],
    })
    assert.equal(dest, null)
  })

  it('returns null without a displayed target', () => {
    assert.equal(resolveSidePaneWidgetChoice({ followedTarget: null, slots: [OC_SLOT], activeSlot: 0, targets: [OC_TARGET] }), null)
  })
})

describe('App side-pane widget choice wiring', () => {
  const app = read('App.tsx')
  const start = app.indexOf('const handleSidePaneWidgetChoice')
  const end = app.indexOf('const runBeadAction', start)
  const handler = app.slice(start, end)

  it('binds to followedTarget and the slot resolver, never focusedTarget', () => {
    assert.ok(start >= 0 && end > start, 'App owns the side-pane widget-choice handler')
    assert.match(handler, /resolveSidePaneWidgetChoice\(\{/)
    assert.match(handler, /followedTarget,/)
    assert.match(handler, /slots: panes\.slots/)
    assert.match(handler, /activeSlot: panes\.activeSlot/)
    assert.doesNotMatch(handler, /focusedTarget/, 'the displayed session is followedTarget, not focusedTarget')
    assert.doesNotMatch(handler, /tailHarness/, 'harness comes from the slot, not a target-tail guess')
  })

  it('sends OpenCode by destination session id + server and returns before the agy path', () => {
    assert.match(handler, /if \(!dest\) return/)
    assert.match(handler, /if \(dest\.harness === 'opencode'\) \{\s+await sendOpenCodePrompt\(dest\.sessionId, text, dest\.server \? \{ server: dest\.server \} : undefined\)/)
    assert.match(handler, /\} else \{\s+await sendAgyPrompt\(dest\.targetName, text\)/)
  })
})
