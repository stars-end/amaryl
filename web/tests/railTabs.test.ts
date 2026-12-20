/**
 * The right rail's tab strip: Inbox | Artifacts | Feed.
 *
 * - Inbox is the unified inbox already stacked in the rail (unchanged).
 * - Artifacts is a route, not a third pane in a 440-480px rail: the tab goes to
 *   `#/artifacts`, where the gallery has room for a list and a viewer.
 * - Feed re-mounts the existing `FeedDrawer` embedded in the rail, as before the
 *   rail was collapsed to a single pane.
 *
 * These pins replace the earlier "the rail has no tabs" gate.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const rail = readFileSync(new URL('../src/shell/InboxRail.tsx', import.meta.url), 'utf8')

const TABS = ['inbox', 'artifacts', 'feed'] as const

const tagOf = (tab: string): string => {
  const m = new RegExp(`<button\\b[^>]*data-testid="inbox-rail-tab-${tab}"[^>]*>`).exec(rail)
  assert.ok(m, `the rail renders the ${tab} tab as a button`)
  return m[0]
}

describe('right rail tabs', () => {
  it('is one tablist of exactly Inbox, Artifacts, Feed, in that order', () => {
    assert.equal((rail.match(/role="tablist"/g) || []).length, 1, 'exactly one tablist')
    const order = [...rail.matchAll(/data-testid="inbox-rail-tab-([a-z]+)"/g)].map((m) => m[1])
    assert.deepEqual(order, TABS)
    assert.equal((rail.match(/role="tab"/g) || []).length, TABS.length)
    assert.match(rail, /role="tablist" aria-label="Right rail"/)
  })

  it('gives every tab a name, a role and a selected state', () => {
    for (const tab of TABS) {
      const tag = tagOf(tab)
      assert.match(tag, /type="button"/)
      assert.match(tag, /role="tab"/)
      assert.match(tag, new RegExp(`aria-label="${tab === 'inbox' ? 'Inbox' : tab === 'artifacts' ? 'Artifacts' : 'Feed'}"`))
      assert.match(tag, new RegExp(`aria-selected=\\{tab === '${tab}'\\}`))
    }
  })

  it('keeps the Inbox tab as the stacked unified inbox', () => {
    assert.match(rail, /<UnifiedInboxView[\s\S]*?layout="stacked"/)
  })

  it('renders a Feed panel, labelled by its tab, that shows the feed only while that tab is selected', () => {
    // `App` builds the FeedDrawer element and hands it to the rail as one node, so every
    // Feed prop stays wired in one place; the rail only owns which tab is showing. The body
    // is Inbox's panel or Feed's, never both and never neither.
    assert.match(rail, /role="tabpanel" id="inbox-rail-panel-feed" aria-labelledby="inbox-rail-tab-feed"/)
    const body = /\{tab === 'inbox' \? \([\s\S]*?\) : \([\s\S]*?\{feed\}[\s\S]*?\)\}/.exec(rail)
    assert.ok(body, "the rail's body switches on the tab between the Inbox and Feed panels")
  })

  it('mounts the existing FeedDrawer embedded, never as its own overlay or sheet', () => {
    assert.match(app, /<FeedDrawer\b/)
    assert.match(app, /\bembedded\b/)
    // The pre-rail standalone mount is gone for good: the feed lives in the rail.
    assert.doesNotMatch(app, /\{feedDocked && feedNode\(true\)\}/)
    assert.doesNotMatch(app, /feedNode\(false\)/)
    assert.equal((app.match(/<InboxRail\b/g) || []).length, 1)
  })

  it('makes the Artifacts tab a hand-off to #/artifacts, not a pane inside the rail', () => {
    // The gallery needs room for a list and a viewer; a 440-480px rail has neither, so the
    // tab navigates and the rail body never mounts the gallery itself.
    assert.doesNotMatch(rail, /ArtifactsView/)
    assert.match(rail, /onOpenArtifacts/)
    assert.match(app, /onOpenArtifacts=\{\(\) => navigate\(\{ name: 'artifacts' \}\)\}/)
  })

  it('remembers the chosen tab', () => {
    const dock = readFileSync(new URL('../src/lib/feedDock.ts', import.meta.url), 'utf8')
    assert.match(dock, /export type RailTab = 'inbox' \| 'artifacts' \| 'feed'/)
    assert.match(dock, /export function loadRailTab\(/)
    assert.match(dock, /export function saveRailTab\(/)
  })
})
