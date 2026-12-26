/**
 * Seed the persisted slots document for a Sessions page, and wait until that exact layout is
 * the one on screen.
 *
 * The seed is the old flat key (`amaryl.cockpit.slots.v3`), written with no per-tier profiles
 * document: that is the storage a device arriving from the previous build has, so the app boots on
 * a true migration into `amaryl.cockpit.profiles.v1` (one layout per viewport tier, see
 * web/src/sessions/layoutProfiles.ts). Seeding the flat key alone is not enough once the app has
 * saved on that origin: the profiles document then wins on boot, so the seed also removes it.
 *
 * The seed must be written before any app code runs (an init script), never with a `setItem` from
 * the test after `goto` followed by a reload: the app persists its own layout while its sessions
 * load (for example the ultrawide 4x1 fill), and that write lands a few ms after the seed on a
 * loaded runner, so the reload restores the app's layout instead of the seed.
 *
 * Readiness is explicit, never a sleep and never a swallowed timeout: the live document (the
 * profile of the tier the window is in) is the seed, the session model has built, every filled
 * column's header names its session, the panes are mounted, and (4x1) the column widths hold still
 * across two polls. A lost seed throws.
 */
import { PROFILES_KEY, READ_SLOTS_EXPR, waitForSessionModel } from './slotsDocument.mjs'

const KEY = 'amaryl.cockpit.slots.v3'
export const EMPTY_SLOT = { targetName: '', url: null, kind: 'opencode' }


/** The slots document for `slots` (up to four; padded with empty slots). */
export function slotsDoc({ visible, preset = 'row', slots }) {
  return { version: 3, visible, preset, slots: [...slots, EMPTY_SLOT, EMPTY_SLOT, EMPTY_SLOT, EMPTY_SLOT].slice(0, 4) }
}

/**
 * Register the seed on a fresh page: the first document of that context loads with `doc` persisted,
 * and nothing is written on purpose afterwards (later reloads keep whatever the app persisted).
 * Returns the ready waiter, bound to the page and `doc`.
 */
export async function seedSlots(page, doc) {
  await page.addInitScript(
    ({ key, profilesKey, doc, marker }) => {
      if (!window.sessionStorage.getItem(marker)) {
        window.sessionStorage.setItem(marker, '1')
        window.localStorage.removeItem(profilesKey)
        window.localStorage.setItem(key, JSON.stringify(doc))
      }
    },
    { key: KEY, profilesKey: PROFILES_KEY, doc, marker: 'amaryl.e2e.seeded-slots' },
  )
  return (opts) => waitSeededLayout(page, doc, opts)
}

/** Open Sessions at a seeded origin and wait for the seeded layout. */
export async function openSeededSessions(page, url, doc, opts) {
  const wait = await seedSlots(page, doc)
  await page.goto(url)
  await wait(opts)
}

/**
 * Wait until the persisted document, every column header and the mounted panes all show `doc`.
 * `headerSelector` matches the desktop column header (default: `header[aria-label="Session"]`);
 * the phone has no column header and shows one pane only. A gate that then resizes across a tier
 * edge (2200px / 1024px) lands on another profile: wait for `settleTier` before it acts.
 */
export async function waitSeededLayout(page, doc, { headerSelector = 'header[aria-label="Session"]', phoneSelector = 'section[aria-label="Sessions"]' } = {}) {
  const want = doc.slots.map((s) => s.targetName ?? '')
  await page.locator(`${headerSelector}, ${phoneSelector}`).first().waitFor({ timeout: 15000 })
  // The persisted document is the source of truth and must be the seed once the app has loaded its
  // sessions (the app re-saves its layout then; anything else means the seed was lost).
  await page.waitForFunction(
    `(() => {
      const cur = ${READ_SLOTS_EXPR}
      const doc = ${JSON.stringify({ visible: doc.visible, slots: doc.slots.map((s) => s.targetName ?? '') })}
      if (!cur || cur.visible !== doc.visible) return false
      return doc.slots.every((name, i) => (cur.slots[i]?.targetName ?? '') === name)
    })()`,
    null,
    { timeout: 15000 },
  )
  const filled = want.filter(Boolean).length
  await page.waitForFunction((n) => document.querySelectorAll('[data-pane-slot] .oc-pane__deck').length >= n, filled, { timeout: 15000 })
  // The session list must have built the model before a gate acts on it: "Open peer" resolves
  // the pane's peer through that model and does nothing while it is still loading. On desktop
  // the sidebar's Active Workers section is the visible signal (one row: the fixture has a
  // running worker); the phone has no sidebar, so there the column header above is the signal.
  const sideBar = await page.locator('.am-sidebar[data-variant="side"] [data-testid="active-workers"]').evaluate((el) => el.getClientRects().length > 0).catch(() => false)
  if (sideBar) await waitForSessionModel(page)
  // Every seeded lead/agy column shows its session in its header dropdown (the first polls reconcile;
  // this settles). A worker column's header carries no session name (`worker:` keys are not lead
  // sessions), so for those the persisted document and the mounted pane are the readiness signal.
  // Desktop: the column's own trigger. Phone: the one switcher is the top-bar trigger (the desktop
  // pane headers mount none there), naming the active column, which is slot 0 on a one-column layout.
  const phoneBar = await page.locator('.oc-phone-bar').evaluate((el) => el.getClientRects().length > 0).catch(() => false)
  if (phoneBar) {
    await page.waitForFunction(
      (name) => !name || name.startsWith('worker:') || document.querySelector(`.oc-phone-bar [data-testid="session-switcher"]`)?.getAttribute('data-session') === name,
      want[0] ?? '',
      { timeout: 15000 },
    )
  } else {
    await page.waitForFunction(
      (w) => w.every((name, i) => !name || name.startsWith('worker:') || document.querySelector(`[data-pane-slot="${i}"] [data-testid="session-switcher"]`)?.getAttribute('data-session') === name),
      want,
      { timeout: 15000 },
    )
  }
  if (doc.visible === 4) {
    await page.locator(`[data-testid="quad-grid"][data-arrangement="${doc.preset === 'grid' ? 'grid' : 'row'}"]`).waitFor({ timeout: 15000 })
    // Column widths: settled once two polls 100ms apart agree.
    await page.waitForFunction(
      () => {
        const w = [...document.querySelectorAll('[data-testid="quad-grid"] > [data-quad-slot]')].map((c) => c.getBoundingClientRect().width)
        const last = window.__e2eWidths
        window.__e2eWidths = w
        return w.length > 0 && w.every((x) => x > 0) && Boolean(last) && JSON.stringify(last) === JSON.stringify(w)
      },
      null,
      { polling: 100, timeout: 15000 },
    )
  }
  const got = (await page.evaluate(READ_SLOTS_EXPR)).slots.map((s) => s?.targetName ?? '')
  if (JSON.stringify(got.slice(0, 4)) !== JSON.stringify(want.slice(0, 4))) {
    throw new Error(`seeded layout is not on screen: persisted ${JSON.stringify(got)}, seeded ${JSON.stringify(want)}`)
  }
}

/** Wait until a resize has settled into `tier` (the app switches only after a 250ms hold). */
export const settleTier = (page, tier) =>
  page.waitForFunction((t) => document.querySelector('.oc-session')?.getAttribute('data-tier') === t, tier, { timeout: 5000 })

/**
 * Compare column and pane-frame boxes across a layout step that may legitimately open or
 * close the Artifact follow column beside the grid. On an ultrawide the column follows the
 * focused session: when that session comes to own a published artifact (or widgets), or
 * stops doing so, the column opens or closes and the whole grid narrows or widens by the
 * column's width. That is one uniform change, not a reflow: relative to the grid, every box
 * keeps its place. Returns a failure message, or null when the boxes agree.
 *
 * `before` / `after`: `{ containers, frames }` as rect lists (x, y, width, height).
 */
export function followColumnDrift(before, after) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  if (same(before.containers, after.containers) && same(before.frames, after.frames)) return null
  if (before.containers.length === 0 || before.containers.length !== after.containers.length || before.frames.length !== after.frames.length) {
    return `boxes changed shape (${before.containers.length}/${before.frames.length} -> ${after.containers.length}/${after.frames.length})`
  }
  // The grid spans the first container's left edge to the last container's right edge.
  const span = (boxes) => boxes[boxes.length - 1].x + boxes[boxes.length - 1].width - boxes[0].x
  const w0 = span(before.containers)
  const w1 = span(after.containers)
  if (!(w0 > 0) || !(w1 > 0)) return 'grid width not measurable'
  // Relative to the grid: a box's x offset and width as fractions of the grid span.
  const rel = (boxes, w, x0) => boxes.map((b) => ({ x: (b.x - x0) / w, y: b.y, w: b.width / w, h: b.height }))
  const eps = 0.002
  const close = (a, b) => Math.abs(a.x - b.x) < eps && Math.abs(a.w - b.w) < eps && a.y === b.y && a.h === b.h
  for (const key of ['containers', 'frames']) {
    const r0 = rel(before[key], w0, before.containers[0].x)
    const r1 = rel(after[key], w1, after.containers[0].x)
    for (let i = 0; i < r0.length; i += 1) {
      if (!close(r0[i], r1[i])) return `${key === 'containers' ? 'column' : 'pane-frame'} ${i + 1} moved relative to the grid`
    }
  }
  return null
}

/**
 * The Artifact follow column's width on screen, or 0 when it is not there.
 */
export async function followColumnWidth(page) {
  const pane = page.locator('[data-testid="artifact-side-pane"]')
  if (!(await pane.count())) return 0
  return (await pane.boundingBox())?.width ?? 0
}

/**
 * True when any column's share of the grid moved between two width readings: the Artifact
 * follow column opening or closing narrows or widens every track alike (no drift), while a
 * track moving against the others is a reflow bug.
 */
export function gridShareDrift(before, after) {
  if (before.length === 0 || before.length !== after.length) return true
  const sum = (xs) => xs.reduce((a, b) => a + b, 0)
  const s0 = sum(before)
  const s1 = sum(after)
  if (!(s0 > 0) || !(s1 > 0)) return true
  return before.some((w, i) => Math.abs(w / s0 - after[i] / s1) > 0.002)
}
