/**
 * The right rail's header: the Inbox | Stage | Feed tab strip and the Artifacts link beside it.
 *
 * One assertion, shared by every e2e spec that opens the rail, so the contract lives in
 * one place.
 *
 * - one tablist of three tabs, Inbox then Stage then Feed, each a `role="tab"` button with
 *   an accessible name, exactly one of them selected, and exactly one panel showing: the
 *   selected tab's own, named by that tab;
 * - after it, the Artifacts link. It is a route, not a pane: a 440-480px rail has no room for
 *   a gallery and its viewer, so it goes to #/artifacts and owns no panel. It is marked
 *   current while that route is showing.
 *
 * The strip is the same on every route, #/artifacts included: the rail there still shows
 * its Inbox, Stage or Feed pane, and every tab still switches (the gallery's spec gates that).
 */
export const RAIL_TAB_ORDER = ['inbox', 'stage', 'feed']

/**
 * @param {import('playwright').Locator} rail the `[data-testid="inbox-rail"]` element
 * @param {string} tag prefix for messages, e.g. `rail-1440`
 * @param {(msg: string) => void} fail records a failure
 * @param {(msg: string) => void} log records a pass
 * @returns {Promise<boolean>} true when the strip is exactly as specified
 */
export async function assertRailTabs(rail, tag, fail, log = () => {}) {
  const tablist = rail.locator('[role="tablist"]')
  if ((await tablist.count()) !== 1) {
    fail(`${tag}: expected one tablist in the rail, found ${await tablist.count()}`)
    return false
  }
  const tabs = tablist.locator('[role="tab"]')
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
  // One panel is showing: the selected tab's own, and its tab is the one naming it.
  const panelFor = {
    'inbox-rail-tab-inbox': 'inbox-rail-panel-inbox',
    'inbox-rail-tab-stage': 'inbox-rail-panel-stage',
    'inbox-rail-tab-feed': 'inbox-rail-panel-feed',
  }
  const panels = await rail.locator('[role="tabpanel"]').evaluateAll((els) => els.map((el) => el.id))
  const wantPanel = panelFor[selected[0]]
  if (panels.join(',') !== wantPanel) {
    fail(`${tag}: expected only the selected tab's panel (${wantPanel}), found ${panels.join(', ') || '(none)'}`)
    return false
  }
  const labelledBy = await rail.locator(`#${wantPanel}`).getAttribute('aria-labelledby')
  const tabIds = await tabs.evaluateAll((els) => els.map((el) => el.id))
  if (labelledBy !== selected[0] || tabIds.join(',') !== testids.join(',')) {
    fail(`${tag}: the ${wantPanel} panel is labelled by "${labelledBy}", and the tabs have ids ${tabIds.join(', ') || '(none)'}; each tab's id should be its testid`)
    return false
  }
  log(`${tag}: rail tabs are Inbox | Stage | Feed, one selected, its panel showing and labelled by it`)
  return true
}

/**
 * The Artifacts link after the tab strip. `current` is whether #/artifacts is showing,
 * which decides the only thing that may differ: the link's `aria-current="page"`.
 *
 * @param {import('playwright').Locator} rail
 * @param {string} tag
 * @param {boolean} current
 * @param {(msg: string) => void} fail
 * @param {(msg: string) => void} log
 * @returns {Promise<boolean>}
 */
export async function assertRailArtifactsLink(rail, tag, current, fail, log = () => {}) {
  const links = rail.locator('[data-testid="inbox-rail-artifacts"]')
  const n = await links.count()
  if (n !== 1) {
    fail(`${tag}: expected one Artifacts link in the rail, found ${n}`)
    return false
  }
  const link = links.first()
  const info = await link.evaluate((el) => ({
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute('role'),
    current: el.getAttribute('aria-current'),
    selected: el.getAttribute('aria-selected'),
    inTablist: Boolean(el.closest('[role="tablist"]')),
    name: el.getAttribute('aria-label') || el.textContent.trim(),
    tabIndex: el.tabIndex,
  }))
  const problems = []
  if (info.tag !== 'a') problems.push(`it is a <${info.tag}>`)
  if (info.role === 'tab' || info.inTablist) problems.push('it is a tab; it owns no panel')
  if (info.selected !== null) problems.push('it carries aria-selected; a link has no selected state')
  if (info.name !== 'Artifacts') problems.push(`its name is "${info.name}"`)
  if (info.tabIndex < 0) problems.push('it is not focusable')
  const wantCurrent = current ? 'page' : null
  if (info.current !== wantCurrent) problems.push(`aria-current is ${JSON.stringify(info.current)}, expected ${JSON.stringify(wantCurrent)}`)
  if (problems.length) {
    fail(`${tag}: the rail's Artifacts link is wrong: ${problems.join('; ')}`)
    return false
  }
  log(`${tag}: Artifacts is a link${current ? ', marked current on #/artifacts' : ' to #/artifacts'}, not a tab`)
  return true
}
