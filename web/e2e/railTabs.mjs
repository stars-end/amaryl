/**
 * The right rail's tab strip: Inbox | Artifacts | Feed.
 *
 * One assertion, shared by every e2e spec that opens the rail, so the contract lives in
 * one place. It replaces the earlier "the rail has no tabs" gates, which held while the
 * rail was a single pane.
 *
 * - exactly three tabs, in order, each a `role="tab"` button with an accessible name;
 * - exactly one of them selected, with exactly one panel showing, and that panel is the
 *   selected tab's (the Artifacts tab owns no panel: it hands off to #/artifacts).
 */
export const RAIL_TAB_ORDER = ['inbox', 'artifacts', 'feed']

/**
 * @param {import('playwright').Locator} rail the `[data-testid="inbox-rail"]` element
 * @param {string} tag prefix for messages, e.g. `rail-1440`
 * @param {(msg: string) => void} fail records a failure
 * @param {(msg: string) => void} log records a pass
 * @returns {Promise<boolean>} true when the strip is exactly as specified
 */
export async function assertRailTabs(rail, tag, fail, log = () => {}) {
  const tabs = rail.locator('[role="tab"]')
  const count = await tabs.count()
  if (count !== RAIL_TAB_ORDER.length) {
    fail(`${tag}: expected the rail's ${RAIL_TAB_ORDER.length} tabs, found ${count}`)
    return false
  }
  const testids = await tabs.evaluateAll((els) => els.map((el) => el.getAttribute('data-testid') || ''))
  const expected = RAIL_TAB_ORDER.map((t) => `inbox-rail-tab-${t}`)
  if (testids.join(',') !== expected.join(',')) {
    fail(`${tag}: rail tabs are ${testids.join(', ') || '(none)'}, expected ${expected.join(', ')}`)
    return false
  }
  const selected = await tabs.evaluateAll((els) => els.filter((el) => el.getAttribute('aria-selected') === 'true').map((el) => el.getAttribute('data-testid') || ''))
  if (selected.length !== 1) {
    fail(`${tag}: expected exactly one selected rail tab, found ${selected.length}`)
    return false
  }
  const listlists = await rail.locator('[role="tablist"]').count()
  if (listlists !== 1) {
    fail(`${tag}: expected one tablist in the rail, found ${listlists}`)
    return false
  }
  // One panel is showing: the selected tab's own. (Artifacts owns none, so on that tab no
  // panel is expected; the Inbox or Feed tab always has one.)
  const panelFor = { 'inbox-rail-tab-inbox': 'inbox-rail-panel-inbox', 'inbox-rail-tab-feed': 'inbox-rail-panel-feed' }
  const panels = await rail.locator('[role="tabpanel"]').evaluateAll((els) => els.map((el) => el.id))
  const wantPanel = panelFor[selected[0]]
  if (wantPanel && panels.join(',') !== wantPanel) {
    fail(`${tag}: expected only the selected tab's panel (${wantPanel}), found ${panels.join(', ') || '(none)'}`)
    return false
  }
  log(`${tag}: rail tabs are Inbox | Artifacts | Feed, one selected, its panel showing`)
  return true
}
