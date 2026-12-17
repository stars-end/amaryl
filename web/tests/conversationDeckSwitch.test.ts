import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  IDLE_MS,
  advanceReloadTracker,
  createReloadTrackerState,
  getTabReloadKey,
  parseOpenCodeSessionUrl,
  removeTabReloadKey,
} from '../src/components/conversationDeckState.ts'

describe('ConversationDeck native URL parsing and idle TTL', () => {
  it('sets idle TTL to 30 minutes and parses local and remote OpenCode session URLs', () => {
    assert.equal(IDLE_MS, 30 * 60 * 1000)

    assert.deepEqual(parseOpenCodeSessionUrl('http://127.0.0.1:4096/session/ses_demo_a'), {
      sessionId: 'ses_demo_a',
      server: '',
    })
    assert.deepEqual(parseOpenCodeSessionUrl('https://work.example/session/ses_w1?pool_host=pool-w1'), {
      sessionId: 'ses_w1',
      server: 'pool-w1',
    })
    assert.equal(parseOpenCodeSessionUrl('agy-acp://session-a%3Aagy'), null)
    assert.equal(parseOpenCodeSessionUrl('rex-terminal://session-b%3Aagy'), null)
    assert.equal(parseOpenCodeSessionUrl('cf-harness://lumen-park%3Acf'), null)
    assert.equal(parseOpenCodeSessionUrl(null), null)
    assert.equal(parseOpenCodeSessionUrl(''), null)
  })
})

describe('ConversationDeck per-URL reload generation tracker', () => {
  it('bumps only the active URL on reload and preserves all keys across tab switches', () => {
    const urlA = 'https://example.com/session/ses_a'
    const urlB = 'https://example.com/session/ses_b'
    const urlC = 'https://example.com/session/ses_c'

    let state = createReloadTrackerState(0)
    assert.equal(getTabReloadKey(state, urlA), 0)
    assert.equal(getTabReloadKey(state, urlB), 0)

    // Click Reload while on urlA: reloadKey 0 -> 1 bumps ONLY urlA
    state = advanceReloadTracker(state, 1, urlA)
    assert.equal(getTabReloadKey(state, urlA), 1)
    assert.equal(getTabReloadKey(state, urlB), 0)

    // Switch urlA -> urlB -> urlC -> urlA with reloadKey unchanged (1): zero changes!
    const afterSwitchToB = advanceReloadTracker(state, 1, urlB)
    assert.equal(afterSwitchToB, state)
    assert.equal(getTabReloadKey(afterSwitchToB, urlA), 1)
    assert.equal(getTabReloadKey(afterSwitchToB, urlB), 0)

    const afterSwitchToC = advanceReloadTracker(afterSwitchToB, 1, urlC)
    assert.equal(afterSwitchToC, state)

    const afterSwitchBackToA = advanceReloadTracker(afterSwitchToC, 1, urlA)
    assert.equal(afterSwitchBackToA, state)
    assert.equal(getTabReloadKey(afterSwitchBackToA, urlA), 1)
    assert.equal(getTabReloadKey(afterSwitchBackToA, urlB), 0)
    assert.equal(getTabReloadKey(afterSwitchBackToA, urlC), 0)

    // Click Reload while on urlB: reloadKey 1 -> 2 bumps ONLY urlB
    state = advanceReloadTracker(afterSwitchToB, 2, urlB)
    assert.equal(getTabReloadKey(state, urlA), 1)
    assert.equal(getTabReloadKey(state, urlB), 1)

    // Reload click while activeUrl is null (problem or empty state) touches no tab key
    const afterNullReload = advanceReloadTracker(state, 3, null)
    assert.equal(getTabReloadKey(afterNullReload, urlA), 1)
    assert.equal(getTabReloadKey(afterNullReload, urlB), 1)

    // Closing urlA clears only urlA's entry
    const afterCloseA = removeTabReloadKey(afterNullReload, urlA)
    assert.equal(getTabReloadKey(afterCloseA, urlA), 0)
    assert.equal(getTabReloadKey(afterCloseA, urlB), 1)
  })

  it('wires per-URL reload keys in ConversationDeck and retires all iframe mounting', () => {
    const deckSrc = readFileSync(
      fileURLToPath(new URL('../src/components/ConversationDeck.tsx', import.meta.url)),
      'utf-8',
    )
    const canvasSrc = readFileSync(
      fileURLToPath(new URL('../src/sessions/SessionCanvas.tsx', import.meta.url)),
      'utf-8',
    )

    assert.equal(deckSrc.includes('tab.url === url ? reloadKey : 0'), false)
    assert.equal(deckSrc.includes('<iframe'), false)
    assert.equal(deckSrc.includes('iframeUrls'), false)
    assert.equal(deckSrc.includes('onToggleIframe'), false)
    assert.match(deckSrc, /const tabReloadKey = getTabReloadKey\(reloadState, tab\.url\)/)
    assert.match(deckSrc, /reloadKey=\{tabReloadKey\}/)

    assert.equal(canvasSrc.includes('HTMLIFrameElement'), false)
    assert.equal(canvasSrc.includes('iframeUrls'), false)
    assert.equal(canvasSrc.includes('onToggleIframe'), false)
    assert.match(canvasSrc, /<div className="oc-pane__deck" hidden=\{Boolean\(problem\) \|\| !url\}>/)
    assert.match(canvasSrc, /url=\{problem \? null : url\}/)
    assert.match(canvasSrc, /active=\{onThisScreen && !problem && Boolean\(url\)\}/)
  })
})
