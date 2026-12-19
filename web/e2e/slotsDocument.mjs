/**
 * Shared browser-side reader for the persisted pane layout, used by the e2e
 * specs and the smoke suite to assert on what the app actually saved.
 *
 * The app keeps one layout per viewport tier in `amaryl.cockpit.profiles.v1`
 * (see web/src/sessions/layoutProfiles.ts). The older single flat key
 * `amaryl.cockpit.slots.v3` is still what the specs *seed* when they want to
 * boot on a known layout: that is the migration path, and it must keep working.
 * But the app no longer writes the flat key, so reading it back to assert
 * state would see a stale document.
 *
 * `readSlots` returns the live document the same way the app boots on one:
 * the profile of the tier the window is currently in, when a profiles document
 * exists; otherwise the flat key. Tiers follow the same 1024 / 2200 edges.
 *
 * Usage inside `page.evaluate`:
 *
 *   const doc = await page.evaluate(readSlots)            // normalised document
 *   await page.waitForFunction(hasSlot, [index, 'name'])  // wait for slot content
 */
export const PROFILES_KEY = 'amaryl.cockpit.profiles.v1'
export const FLAT_KEY = 'amaryl.cockpit.slots.v3'

/**
 * A browser-side expression (a string) that evaluates to the live document.
 * `page.evaluate` evaluates a string as an expression in the page, so the helper's
 * own source travels with it: nothing needs to be imported in the browser.
 */
export const READ_SLOTS_EXPR = `(${readSlots.toString()})()`

/**
 * Boot on a given layout the way a device arriving from the previous build does:
 * the old flat key holds the layout and no per-tier profiles document exists yet.
 *
 * Seeding the flat key alone is not enough once the app has saved once: the
 * profiles document then wins on boot (it is the newer format), and the flat
 * key would be ignored. Removing it here makes the seed a true migration.
 * Returns a browser-side expression string for `page.evaluate`.
 *
 * `doc` is the flat slots document; `preset`/`visible` may be folded in.
 */
export function seedFlatExpr(doc) {
  return `(() => {
    window.localStorage.removeItem('${PROFILES_KEY}')
    window.localStorage.setItem('${FLAT_KEY}', ${JSON.stringify(JSON.stringify(doc))})
  })()`
}

/** The tier a window width belongs to. Mirrors the app's tierForWidth. */
export function tierOf(width) {
  if (width >= 2200) return 'ultrawide'
  if (width >= 1024) return 'laptop'
  return 'phone'
}

/**
 * The live slots document. Runs in the browser: `self.innerWidth` picks the tier.
 * Returns a plain object with `visible`, `preset`, `slots` and `sizes`.
 */
export function readSlots() {
  const parse = (k) => {
    try {
      return JSON.parse(window.localStorage.getItem(k) || 'null')
    } catch {
      return null
    }
  }
  const profiles = parse('amaryl.cockpit.profiles.v1')
  if (profiles && profiles.profiles) {
    const w = window.innerWidth
    const tier = w >= 2200 ? 'ultrawide' : w >= 1024 ? 'laptop' : 'phone'
    const p = profiles.profiles[tier]
    if (p) return { ...p, _tier: tier }
  }
  return { ...(parse('amaryl.cockpit.slots.v3') || {}), _tier: null }
}

/** Wait predicate: slot `index` (0-based) holds `name` in the live document. */
export function hasSlot([index, name]) {
  const read = (k) => {
    try {
      return JSON.parse(window.localStorage.getItem(k) || 'null')
    } catch {
      return null
    }
  }
  const profiles = read('amaryl.cockpit.profiles.v1')
  let doc = null
  if (profiles && profiles.profiles) {
    const w = window.innerWidth
    const tier = w >= 2200 ? 'ultrawide' : w >= 1024 ? 'laptop' : 'phone'
    doc = profiles.profiles[tier]
  }
  if (!doc) doc = read('amaryl.cockpit.slots.v3')
  return doc?.slots?.[index]?.targetName === name
}

/** Wait until the fixture session list has built the session model (worker rows are rendered). */
export async function waitForSessionModel(page, timeout = 15000) {
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="active-workers"] [data-worker-row]').length > 0,
    null,
    { timeout },
  )
}

/**
 * Unfold the sidebar's worker summary so every running worker has its row. The rail is
 * exception-first (e2e/sidebarSimplify.e2e.mjs gates the default); specs that read or click a
 * healthy worker's row expand it first. A no-op where the summary is not rendered (the phone).
 */
export async function expandWorkers(page, root = '.am-sidebar[data-variant="side"]') {
  const summary = page.locator(`${root} [data-testid="worker-summary"][aria-expanded="false"]`)
  if ((await summary.count()) === 0) return
  await summary.first().click()
  await page.locator(`${root} [data-testid="worker-summary"][aria-expanded="true"]`).waitFor({ timeout: 3000 })
}

/** Wait until the live per-tier slots document lists exactly `names` (index-aligned). */
export async function waitForLiveSlots(page, names, timeout = 5000) {
  const want = JSON.stringify(names)
  await page.waitForFunction(
    `(() => {
      const doc = ${READ_SLOTS_EXPR}
      return JSON.stringify((doc.slots ?? []).map((s) => s?.targetName ?? '')) === ${JSON.stringify(want)}
    })()`,
    null,
    { timeout },
  )
}
