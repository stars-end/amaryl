/**
 * The right rail's header: the Inbox | Stage | Feed tab strip, with an Artifacts link
 * beside it.
 *
 * - Inbox is the unified inbox already stacked in the rail (unchanged).
 * - Stage is the focused session's newest published artifact, or its latest widget turn,
 *   following the focused pane on its own; a live dot marks it while there is content.
 * - Feed re-mounts the existing `FeedDrawer` embedded in the rail.
 * - Artifacts is a route, not a third pane in a 440-480px rail: it is a LINK to
 *   `#/artifacts`, where the gallery has room for a list and a viewer. A link, not a tab:
 *   a tab that owns no panel cannot be selected or left, and "selecting" it is what once
 *   rendered the rail blank on that route.
 * - A pane shows on every route. The route is marked on the link alone and is never a
 *   value of the tab state, so the panes cannot be pinned away by it.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const rail = readFileSync(new URL('../src/shell/InboxRail.tsx', import.meta.url), 'utf8')
const dock = readFileSync(new URL('../src/lib/feedDock.ts', import.meta.url), 'utf8')

const TABS = ['inbox', 'stage', 'feed'] as const
const LABEL = { inbox: 'Inbox', stage: 'Stage', feed: 'Feed' } as const

const tagOf = (tab: string): string => {
  const m = new RegExp(`<button\\b[^>]*data-testid="inbox-rail-tab-${tab}"[^>]*>`).exec(rail)
  assert.ok(m, `the rail renders the ${tab} tab as a button`)
  return m[0]
}

describe('right rail tabs', () => {
  it('is one tablist of exactly Inbox, Stage, Feed, in that order', () => {
    assert.equal((rail.match(/role="tablist"/g) || []).length, 1, 'exactly one tablist')
    const order = [...rail.matchAll(/data-testid="inbox-rail-tab-([a-z]+)"/g)].map((m) => m[1])
    assert.deepEqual(order, TABS)
    assert.equal((rail.match(/role="tab"/g) || []).length, TABS.length, 'a tab for each pane, and no tab that owns no pane')
    assert.match(rail, /role="tablist" aria-label="Right rail"/)
  })

  it('gives every tab a name, a role, a stable id and a selected state', () => {
    for (const tab of TABS) {
      const tag = tagOf(tab)
      assert.match(tag, /type="button"/)
      assert.match(tag, /role="tab"/)
      assert.match(tag, new RegExp(`aria-label="${LABEL[tab]}"`))
      assert.match(tag, new RegExp(`id="inbox-rail-tab-${tab}"`), 'the panel is labelled by this id, so it must exist')
      assert.match(tag, new RegExp(`aria-controls="inbox-rail-panel-${tab}"`))
      assert.match(tag, new RegExp(`aria-selected=\\{tab === '${tab}'\\}`))
    }
  })

  it('names each panel by its own tab, so aria-labelledby resolves', () => {
    for (const tab of TABS) {
      assert.match(rail, new RegExp(`role="tabpanel" id="inbox-rail-panel-${tab}" aria-labelledby="inbox-rail-tab-${tab}"`))
    }
    // Every aria-labelledby in the rail points at an id the rail renders.
    for (const [, ref] of rail.matchAll(/aria-labelledby="([^"]+)"/g)) {
      assert.match(rail, new RegExp(`id="${ref}"`), `aria-labelledby="${ref}" has no matching id`)
    }
  })

  it('keeps the Inbox tab as the stacked unified inbox', () => {
    assert.match(rail, /<UnifiedInboxView[\s\S]*?layout="stacked"/)
  })

  it('renders Stage and Feed panels, labelled by their tabs, showing one panel at a time', () => {
    // `App` builds the Stage and FeedDrawer elements and hands them to the rail as nodes,
    // so every prop stays wired in one place; the rail only owns which tab is showing. The
    // body is Inbox's panel, Stage's, or Feed's, never two and never none.
    const body = /\{tab === 'inbox' \? \([\s\S]*?\) : tab === 'stage' \? \([\s\S]*?\{stage\}[\s\S]*?\) : \([\s\S]*?\{feed\}[\s\S]*?\)\}/.exec(rail)
    assert.ok(body, "the rail's body switches on the tab between the Inbox, Stage and Feed panels")
  })

  it('marks the Stage tab with a subtle live dot while the focused session has content', () => {
    const stageTab = tagOf('stage')
    assert.match(stageTab, /id="inbox-rail-tab-stage"/)
    const stageButton = rail.slice(rail.indexOf('data-testid="inbox-rail-tab-stage"') - 300, rail.indexOf('data-testid="inbox-rail-tab-stage"') + 900)
    assert.match(stageButton, /\{stageLive && \(/)
    assert.match(stageButton, /data-testid="inbox-rail-stage-live"/)
    assert.match(stageButton, /bg-\[var\(--color-live\)\]/)
    assert.match(stageButton, /aria-hidden/)
  })

  it('mounts the existing FeedDrawer embedded, never as its own overlay or sheet', () => {
    assert.match(app, /<FeedDrawer\b/)
    assert.match(app, /\bembedded\b/)
    // The pre-rail standalone mount is gone for good: the feed lives in the rail.
    assert.doesNotMatch(app, /\{feedDocked && feedNode\(true\)\}/)
    assert.doesNotMatch(app, /feedNode\(false\)/)
    assert.equal((app.match(/<InboxRail\b/g) || []).length, 1)
  })

  it('makes Artifacts a link to #/artifacts, not a tab and not a pane inside the rail', () => {
    // The gallery needs room for a list and a viewer; a 440-480px rail has neither, so the
    // link navigates and the rail body never mounts the gallery itself.
    assert.doesNotMatch(rail, /ArtifactsView/)
    const link = /<a\b[^>]*data-testid="inbox-rail-artifacts"[^>]*>/.exec(rail)
    assert.ok(link, 'the rail renders the Artifacts link as an <a>')
    assert.match(link[0], /href="#\/artifacts"/, 'a real href: it is a route, and may be opened in a new tab or copied')
    assert.match(link[0], /aria-label="Artifacts"/)
    assert.match(link[0], /aria-current=\{artifactsCurrent \? 'page' : undefined\}/, 'marked current while #/artifacts is showing, as the sidebar marks the active view')
    assert.doesNotMatch(link[0], /role="tab"/, 'it owns no panel, so it is not a tab')
    assert.doesNotMatch(link[0], /aria-selected/, 'a link has no selected state')
    assert.match(app, /onOpenArtifacts=\{\(\) => navigate\(\{ name: 'artifacts' \}\)\}/)
    assert.match(app, /artifactsCurrent=\{onArtifactsRoute\}/)
    // Nothing else in the rail is the Artifacts entry: exactly one, and it is the link.
    assert.equal((rail.match(/data-testid="inbox-rail-artifacts"/g) || []).length, 1)
    assert.doesNotMatch(rail, /inbox-rail-tab-artifacts/)
  })

  it('keeps the link out of the tablist, so it is not read as another tab', () => {
    // The rail is tabbed Inbox | Stage | Feed. Artifacts is a sibling beside that list:
    // inside it, a link would be announced as one of its tabs.
    const header = /<header\b[^>]*>([\s\S]*?)<\/header>/.exec(rail)
    assert.ok(header, 'the rail has a header')
    const list = /<div role="tablist"[^>]*>([\s\S]*?)<\/div>/.exec(rail)
    assert.ok(list, 'the rail has a tablist')
    assert.doesNotMatch(list[1], /inbox-rail-artifacts/, 'the Artifacts link is not inside the tablist')
    assert.equal((list[1].match(/role="tab"/g) || []).length, TABS.length)
    // It is in the header, after the list, and it is the only other strip entry.
    assert.match(header[1], /<\/div>\s*\{\/\*[\s\S]*?<a\b[^>]*data-testid="inbox-rail-artifacts"/)
    assert.equal((rail.match(/data-testid="inbox-rail-artifacts"/g) || []).length, 1)
    // The list keeps its own box: nothing depends on a boxless tablist to place the link.
    assert.match(rail, /role="tablist" aria-label="Right rail" className="flex min-w-0 flex-1 items-center gap-0\.5"/)
    assert.doesNotMatch(rail, /className="contents"/)
  })

  it('closes an overlay rail on the way to the gallery, and leaves a docked one open', () => {
    // Below 1600px the rail covers the main view; the gallery needs that whole width.
    const handler = /const onArtifactsClick = [\s\S]*?\n  }\n/.exec(rail)
    assert.ok(handler, 'the link has its own click handler')
    assert.match(handler[0], /onOpenArtifacts\(\)/)
    assert.match(handler[0], /if \(overlay\) onClose\(\)/)
    assert.match(handler[0], /e\.preventDefault\(\)/, 'the in-app route is taken, not a document reload')
    // A modified click is left to the browser and the href.
    assert.match(handler[0], /e\.metaKey \|\| e\.ctrlKey \|\| e\.shiftKey \|\| e\.altKey\) return/)
    assert.match(rail, /onClick=\{onArtifactsClick\}/)
  })

  it('remembers the chosen pane, and only a pane', () => {
    assert.match(dock, /export type RailTab = 'inbox' \| 'stage' \| 'feed'/)
    assert.doesNotMatch(dock, /'artifacts'/, 'a route is never a value of the pane state')
    assert.match(dock, /export function loadRailTab\(/)
    assert.match(dock, /export function saveRailTab\(/)
    assert.match(dock, /const RAIL_TABS: readonly RailTab\[\] = \['inbox', 'stage', 'feed'\]/)
  })

  it('never pins the pane to the route, so the rail is never blank on #/artifacts', () => {
    // The regression this pins: `railTab = route.name === 'artifacts' ? 'artifacts' : railPane`
    // made the body fall through to Feed with no feed to show, and every tab click was
    // overridden by the route. The pane is the pane, whatever the route.
    assert.doesNotMatch(app, /route\.name === 'artifacts' \? /)
    assert.match(app, /tab=\{railPane\}/)
    assert.match(app, /const tabShowsFeed = railOpen && railPane === 'feed'/)
    // The type cannot express the bug either: nothing assigns a route to the pane.
    assert.doesNotMatch(app, /setRailPane\('artifacts'\)/)
  })
})
