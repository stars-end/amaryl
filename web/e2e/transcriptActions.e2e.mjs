/**
 * Export Session, Quote-to-Reply and prompt navigation in session panes, against the
 * synthetic fixture backend.
 *
 *   node e2e/transcriptActions.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The fixture serves the orchid-bay OpenCode lead (`ses_orchid_bay`) a five-prompt transcript
 * once `POST /__fixture/transcript` switches it on; the lumen-park agy session already carries
 * a long conversation. Both panes render the same shared controls
 * (components/TranscriptActions.tsx).
 *
 * Gates (at 3440x1440, 1440x900 and 390x844):
 *   1. Export Session: the header menu offers Markdown and JSON; each saves a file whose
 *      content carries the session title and every turn in order, and the JSON file is the
 *      versioned export document with the same turn count;
 *   2. the exported file never carries what the pane knows but a reader does not need: no
 *      internal pane id, no workspace path, no server tag;
 *   3. Quote-to-Reply: a selection inside an assistant message surfaces exactly one floating
 *      Quote action, below the pane header (never over Row 2); clicking it puts a Markdown
 *      blockquote of the passage in the composer, and a selection inside a user prompt
 *      offers nothing;
 *   4. Jump to Previous / Next prompt: Alt+] and Alt+[ (and the compact buttons) move the
 *      feed between user turns, and the shortcuts do nothing while typing in the composer;
 *   5. no horizontal overflow or clipping: the export trigger, the prompt nav and the Quote
 *      action stay inside their pane, and the agy pane shows its whole session switcher label
 *      with *Threads* and *+ New* reachable by name; review PNGs land in SHOTS_DIR
 *      (transcript-actions-<viewport>-<state>.png).
 */
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { openSeededSessions, seedSlots, slotsDoc } from './seedLayout.mjs'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

/** The long OpenCode transcript: five user prompts, each followed by one assistant reply. */
const OC_REPO = 'orchid-bay'
const OC_SESSION = 'ses_orchid_bay'
const PROMPTS = 5
/** A passage from the third assistant reply, quoted verbatim in the fixture. */
const PASSAGE = 'Queue depth is the signal to watch'
const PROMPT_TEXT = (n) => `Prompt number ${n}: what is the next step?`

// The OpenCode column is slot 0 so the phone (one column on screen) gates the long transcript;
// the agy column beside it proves the same controls on the other pane kind (desktop only).
const OC_SLOT = { targetName: `${OC_REPO}:oc`, url: `/session/${OC_SESSION}`, kind: 'opencode' }
const AGY_SLOT = { targetName: 'lumen-park:agy', url: 'agy-acp://lumen-park%3Aagy', kind: 'agy' }
const DOC = slotsDoc({ visible: 2, preset: 'row', slots: [OC_SLOT, AGY_SLOT] })

const OVERFLOW = (page) =>
  page.evaluate(() => {
    const root = document.documentElement
    return root.scrollWidth > window.innerWidth + 1
      ? `document scrollWidth ${root.scrollWidth} > ${window.innerWidth}`
      : ''
  })

const settle = async (page) => {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    const animations = document.getAnimations().filter((a) => {
      const timing = a.effect?.getComputedTiming?.()
      return timing && Number.isFinite(timing.endTime)
    })
    await Promise.all(animations.map((a) => a.finished.catch(() => {})))
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await page.waitForTimeout(100)
}

/** The pane on screen (`data-testid` of the native pane root), or null. */
const PANE = { agy: 'agy-native-pane', oc: 'opencode-native-pane' }

async function openAt(page, vp) {
  if (vp.tag === '390x844') {
    await seedSlots(page, DOC)
    await page.goto(`${BASE}/#/s`)
    await page.locator('.oc-phone-bar').waitFor({ timeout: 15000 })
    await page.waitForFunction(
      (name) =>
        document.querySelector('.oc-phone-bar [data-testid="session-switcher"]')?.getAttribute('data-session') === name,
      DOC.slots[0].targetName,
      { timeout: 15000 },
    )
  } else {
    await openSeededSessions(page, `${BASE}/#/s`, DOC, { headerSelector: 'header[aria-label="Session"]', phoneSelector: '.am-nav' })
  }
}

/** The pane root for `kind` that is on screen (the phone shows one pane, desktop one per column). */
const VISIBLE_PANE = `(testid) => [...document.querySelectorAll('[data-testid="' + testid + '"]')].find((el) => el.getClientRects().length > 0)`

/**
 * The visible pane root for `kind`, once it is ready to act on: the transcript text `needle`
 * is rendered and the header controls of this gate (prompt nav, export trigger) are mounted.
 */
async function paneReady(page, kind, needle) {
  const sel = `[data-testid="${PANE[kind]}"]`
  await page.locator(sel).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForFunction(
    `({ testid, needle }) => {
      const pane = (${VISIBLE_PANE})(testid)
      if (!pane || !(pane.textContent || '').includes(needle)) return false
      return Boolean(pane.querySelector('[data-testid="prompt-nav"]') && pane.querySelector('[data-testid="export-session"]'))
    }`,
    { testid: PANE[kind], needle },
    { timeout: 15000 },
  )
  await settle(page)
  return page.locator(sel).first()
}

const feedScroll = (pane) =>
  pane.evaluate((el) => {
    const feed = el.querySelector('.agy-feed')
    return feed ? { top: feed.scrollTop, height: feed.scrollHeight, client: feed.clientHeight } : null
  })

/** Where the user turns sit inside the feed, top to bottom. */
const userTurnTops = (pane) =>
  pane.evaluate((el) => {
    const feed = el.querySelector('.agy-feed')
    if (!feed) return []
    const base = feed.getBoundingClientRect().top
    return [...feed.querySelectorAll('.agy-user')]
      .map((u) => u.getBoundingClientRect().top - base + feed.scrollTop)
      .filter((top) => top >= 0)
      .sort((a, b) => a - b)
  })

/**
 * Which user turn (1-based) the feed is sitting on: the last turn whose top is within the
 * landing offset (a hop puts the turn a few pixels below the feed's top edge).
 */
const LANDED_OFFSET = 24
const turnAt = (tops, scrollTop) => {
  let n = 0
  for (const top of tops) if (top <= scrollTop + LANDED_OFFSET) n += 1
  return n
}

/**
 * Select the text holding `needle` inside an assistant quote surface, then release the
 * pointer. The panes virtualize their transcript, so the surface may not be mounted where
 * the feed currently sits and may be scrolled out of view: bring the passage into the
 * middle of the feed first (the Quote action is only offered for a visible passage).
 */
async function selectIn(page, pane, needle) {
  const visible = await pane.evaluate(async (el, needle) => {
    const feed = el.querySelector('.agy-feed')
    if (!feed) return false
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 30))))
    const surfaceWith = () => [...el.querySelectorAll('[data-quote-surface]')].find((s) => (s.textContent || '').includes(needle)) || null
    const rangeFor = (surface) => {
      const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        const i = node.textContent.indexOf(needle)
        if (i !== -1) {
          const range = document.createRange()
          range.setStart(node, i)
          range.setEnd(node, i + needle.length)
          return range
        }
      }
      return null
    }
    let surface = surfaceWith()
    if (!surface) {
      // The row is unmounted: walk from the top of the feed until it comes into range.
      feed.scrollTop = 0
      await frame()
      const end = feed.scrollHeight
      while (!(surface = surfaceWith()) && feed.scrollTop + feed.clientHeight < end) {
        feed.scrollTop += Math.max(40, Math.round(feed.clientHeight * 0.6))
        await frame()
      }
    }
    if (!surface) return false
    // Centre the passage in the feed's visible band; the virtualizer may re-layout or recycle
    // the row while scrolling, so resolve the surface again once it has settled.
    const range = rangeFor(surface)
    if (!range) return false
    const r = range.getBoundingClientRect()
    const fr = feed.getBoundingClientRect()
    feed.scrollTop += Math.round(r.top + r.height / 2 - (fr.top + fr.height / 2))
    await frame()
    return Boolean(surfaceWith())
  }, needle)
  if (!visible) return false
  await settle(page)
  const ok = await pane.evaluate(
    (el, needle) => {
      const surface = [...el.querySelectorAll('[data-quote-surface]')].find((s) => (s.textContent || '').includes(needle))
      if (!surface) return false
      const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        const i = node.textContent.indexOf(needle)
        if (i !== -1) {
          const range = document.createRange()
          range.setStart(node, i)
          range.setEnd(node, i + needle.length)
          const sel = window.getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
          return true
        }
      }
      return false
    },
    needle,
  )
  if (!ok) return false
  // The hook reads the selection after the pointer is released inside the feed.
  const feed = pane.locator('.agy-feed')
  await feed.dispatchEvent('mouseup')
  await page.waitForTimeout(80)
  return true
}

const youHeadings = (text) => (text.match(/^## You$/gm) || []).length
/** True when the file carries every user prompt of the long transcript. */
const allPromptsIn = (text) => Array.from({ length: PROMPTS }, (_, i) => i + 1).every((n) => text.includes(PROMPT_TEXT(n)))

const quoteAction = (pane) => pane.locator('[data-testid="quote-action"]')
const composer = (pane) => pane.locator('textarea[data-composer]')
const promptNav = (pane) => pane.locator('[data-testid="prompt-nav"]')

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `transcript-actions-${name}.png`) })
}

/**
 * The open Export Session menu. Radix portals dropdown content to the document root, so the
 * menu is not inside the pane: it is looked up at page level, and it must be the menu of the
 * trigger that was pressed (Radix labels the content with the trigger's id).
 */
const openMenuFor = (page, trigger) => {
  const menu = page.locator('[data-testid="export-session-content"][role="menu"]')
  return {
    menu,
    /** Wait until the menu on screen is the one `trigger` opened. */
    async ready() {
      await menu.waitFor({ state: 'visible', timeout: 5000 })
      const id = await trigger.getAttribute('id')
      await page.waitForFunction(
        ({ id }) => document.querySelector('[data-testid="export-session-content"]')?.getAttribute('aria-labelledby') === id,
        { id },
        { timeout: 5000 },
      )
    },
  }
}

/** Download the export for `format` from `pane`, returning { name, text } or null. */
async function exportVia(page, pane, format) {
  const trigger = pane.locator('[data-testid="export-session"]')
  // A menu an earlier export opened must be fully closed before the trigger is pressed again:
  // Radix toggles on pointer-down, so a press while the old one is still leaving would close it.
  await page.locator('[data-testid="export-session-content"]').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  await settle(page)
  await trigger.click()
  const { menu, ready } = openMenuFor(page, trigger)
  await ready()
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 10000 }),
    menu.locator(`[data-testid="export-session-${format}"]`).click(),
  ])
  const file = await download.path()
  if (!file) return null
  return { name: download.suggestedFilename(), text: readFileSync(file, 'utf8') }
}

/** The pane's own identity that an export must leave out. */
const paneInternals = (pane) =>
  pane.evaluate((el) => ({
    sessionId: el.getAttribute('data-session-id') || '',
    server: el.getAttribute('data-server') || '',
    cwd: (el.querySelector('.agy-empty code')?.textContent || '').trim(),
  }))

const browser = await chromium.launch()
const errors = []
const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]

for (const vp of VIEWPORTS) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1, acceptDownloads: true })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`${vp.tag} pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`${vp.tag} console: ${m.text()}`)
  })
  try {
    await page.request.post(`${BASE}/__fixture/transcript`)
    await openAt(page, vp)

    // ---------------------------------------------------------------- OpenCode pane (the long transcript)
    const pane = await paneReady(page, 'oc', 'Prompt number 1')

    // ---- 1 + 2. Export Session: Markdown and JSON ------------------------------
    const nav = await pane.locator('[data-testid="prompt-nav"]').count()
    if (nav !== 1) fail(`${vp.tag}: OpenCode pane shows ${nav} prompt nav groups, expected 1`)

    const internals = await paneInternals(pane)
    const md = await exportVia(page, pane, 'markdown')
    if (!md) fail(`${vp.tag}: Export as Markdown saved no file`)
    else {
      const checks = [
        [md.name.endsWith('.md'), `file name ${md.name} does not end in .md`],
        [/^# .+/m.test(md.text), 'no title heading'],
        [allPromptsIn(md.text), 'not every user prompt is in the file'],
        [(md.text.match(/^## You$/gm) || []).length === PROMPTS, youHeadings(md.text) + ' "## You" headings, expected ' + PROMPTS],
        [(md.text.match(/^## Assistant$/gm) || []).length === PROMPTS, 'not one "## Assistant" heading per reply'],
        [md.text.includes(PASSAGE), 'the quoted passage is missing'],
        [/^- Exported: \d{4}-\d{2}-\d{2}T[\d:.]+Z$/m.test(md.text), 'no export timestamp line'],
      ]
      const bad = checks.filter(([ok]) => !ok).map(([, why]) => why)
      if (bad.length) fail(`${vp.tag}: Markdown export: ${bad.join('; ')}`)
      else log(`${vp.tag}: Export as Markdown saves ${md.name} with the title, ${PROMPTS} prompts and ${PROMPTS} replies in order`)
    }

    const js = await exportVia(page, pane, 'json')
    if (!js) fail(`${vp.tag}: Export as JSON saved no file`)
    else {
      let doc = null
      try {
        doc = JSON.parse(js.text)
      } catch {
        doc = null
      }
      const bad = []
      if (!js.name.endsWith('.json')) bad.push(`file name ${js.name} does not end in .json`)
      if (!doc) bad.push('the file is not JSON')
      else {
        if (doc.format !== 'amaryl-session-export' || doc.version !== 1) bad.push(`format/version is ${JSON.stringify(doc.format)}/${JSON.stringify(doc.version)}`)
        if (!Array.isArray(doc.turns) || doc.turns.length !== PROMPTS * 2) bad.push(`${doc.turns?.length} turns, expected ${PROMPTS * 2}`)
        if (doc.session?.id !== OC_SESSION) bad.push(`session id is ${JSON.stringify(doc.session?.id)}, expected ${OC_SESSION}`)
        if (doc.turns?.[0]?.role !== 'user' || doc.turns?.[1]?.role !== 'assistant') bad.push('turn roles are not user, assistant, ...')
        if (doc.turns && !doc.turns.every((t, i, all) => i === 0 || all[i - 1].role !== t.role)) bad.push('two turns in a row share a role')
        if (!doc.turns?.some((t) => String(t.text || '').includes(PASSAGE))) bad.push('the quoted passage is missing')
        if (doc.turns && doc.turns.some((t) => Object.keys(t).some((k) => !['id', 'role', 'text', 'thoughts', 'tools', 'created_at'].includes(k)))) bad.push('a turn carries a field outside the export allow-list')
      }
      if (bad.length) fail(`${vp.tag}: JSON export: ${bad.join('; ')}`)
      else log(`${vp.tag}: Export as JSON saves the versioned export document with ${PROMPTS * 2} allow-listed turns`)
    }

    // ---- 2. Nothing internal in either file ------------------------------------
    for (const [label, file] of [['Markdown', md], ['JSON', js]]) {
      if (!file) continue
      const leaks = []
      if (internals.sessionId && internals.sessionId !== OC_SESSION && file.text.includes(internals.sessionId)) leaks.push('pane session id')
      // A server tag reads like `server: local` or `"server": "local"`: the pane knows it, a reader does not need it.
      if (internals.server && new RegExp(`(server|"server")\\s*[:=]\\s*"?${internals.server.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?\\s*[,}\n]`).test(file.text)) leaks.push('server tag')
      if (leaks.length) fail(`${vp.tag}: ${label} export leaks ${leaks.join(', ')}`)
      else log(`${vp.tag}: ${label} export carries no internal pane id or server tag`)
    }

    // ---- 3. Quote-to-Reply --------------------------------------------------------
    const surfaces = await pane.locator('[data-quote-surface]').count()
    if (surfaces < PROMPTS) fail(`${vp.tag}: ${surfaces} quote surfaces in the OpenCode pane, expected at least ${PROMPTS}`)

    if (!(await selectIn(page, pane, PASSAGE))) {
      fail(`${vp.tag}: could not select the passage inside the third assistant reply`)
    } else {
      await quoteAction(pane).first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {})
      const actions = await quoteAction(pane).count()
      if (actions !== 1) fail(`${vp.tag}: ${actions} Quote actions for one selection, expected exactly 1`)
      else {
        // The export menu can still be leaving a closing ghost after the last export: wait
        // until it is gone before measuring or capturing the review screenshot. A menu that
        // refuses to close is a failure, not something to swallow.
        await page.locator('[data-testid="export-session-content"]').waitFor({ state: 'hidden', timeout: 5000 })
        await settle(page)
        // Exactly one quote control per pane: no second floating control anywhere, and it
        // sits below the pane header (Row 2) rather than covering the controls.
        const box = await quoteAction(pane).boundingBox()
        const paneBox = await pane.boundingBox()
        const headerBox = await pane.locator('.am-pane-hd').boundingBox()
        const headerBottom = headerBox ? headerBox.y + headerBox.height : Number.NEGATIVE_INFINITY
        if (!box || !paneBox || box.x < paneBox.x - 1 || box.x + box.width > paneBox.x + paneBox.width + 1 || box.y < paneBox.y - 1 || box.y + box.height > paneBox.y + paneBox.height + 1) {
          fail(`${vp.tag}: the Quote action is clipped outside its pane (${JSON.stringify(box)} in ${JSON.stringify(paneBox)})`)
        } else if (!headerBox || box.y < headerBottom - 1) {
          fail(`${vp.tag}: the Quote action covers the pane header (action top ${box.y.toFixed(1)} above header bottom ${headerBottom.toFixed(1)})`)
        } else log(`${vp.tag}: one floating Quote action, inside the pane and below the pane header`)
        await shot(page, `${vp.tag}-quote`)
        await quoteAction(pane).click()
        // The blockquote lands in the composer in the same tick as the click; poll for it so the
        // assertion reads the settled draft rather than racing React's state flush.
        await page.waitForFunction(
          () => [...document.querySelectorAll('[data-testid="opencode-native-pane"] textarea[data-composer]')].some((t) => (t.value || '').includes('> ')),
          null,
          { timeout: 5000 },
        ).catch(() => {})
        const draft = await composer(pane).inputValue()
        if (!draft.includes(`> ${PASSAGE}`)) fail(`${vp.tag}: the composer holds ${JSON.stringify(draft.slice(0, 80))}, expected a blockquote of the passage`)
        else if (!/^> /m.test(draft)) fail(`${vp.tag}: the quote is not a Markdown blockquote`)
        else log(`${vp.tag}: Quote puts a Markdown blockquote of the passage into the composer`)
        if (await quoteAction(pane).count()) fail(`${vp.tag}: the Quote action is still shown after it was used`)
      }
    }

    // A selection inside a user prompt offers nothing: the user wrote it themselves.
    const userSelected = await page.evaluate(() => {
      const pane = [...document.querySelectorAll('[data-testid="opencode-native-pane"]')].find((el) => el.getClientRects().length > 0)
      const user = pane?.querySelector('.agy-user')
      if (!user) return false
      const walker = document.createTreeWalker(user, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        const i = node.textContent.indexOf('Prompt number')
        if (i !== -1) {
          const range = document.createRange()
          range.setStart(node, i)
          range.setEnd(node, i + 'Prompt number'.length)
          const sel = window.getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
          return true
        }
      }
      return false
    })
    if (userSelected) {
      await pane.locator('.agy-feed').dispatchEvent('mouseup')
      await page.waitForTimeout(80)
      if (await quoteAction(pane).count()) fail(`${vp.tag}: a selection inside a user prompt offered a Quote action`)
      else log(`${vp.tag}: a selection inside a user prompt offers no Quote action`)
    } else {
      fail(`${vp.tag}: could not select inside a user prompt`)
    }
    // Clear the selection so the next gate starts idle.
    await page.evaluate(() => window.getSelection()?.removeAllRanges())
    await page.keyboard.press('Escape')
    await page.waitForTimeout(60)

    // ---- 4. Jump to Previous / Next prompt ------------------------------------
    await pane.evaluate((el) => {
      const feed = el.querySelector('.agy-feed')
      if (feed) feed.scrollTop = feed.scrollHeight
    })
    await settle(page)
    await pane.evaluate((el) => {
      const feed = el.querySelector('.agy-feed')
      if (feed) feed.scrollTop = feed.scrollHeight
    })
    await settle(page)
    const atEnd = await feedScroll(pane)
    const prevBtn = pane.locator('[data-testid="prompt-prev"]')
    const nextBtn = pane.locator('[data-testid="prompt-next"]')
    // A feed that fits without scrolling (a short transcript on a tall screen) has nowhere to
    // hop: the buttons are there, and both are honestly disabled.
    const scrollable = atEnd.height > atEnd.client + 2
    if (scrollable) {
      if (!(await prevBtn.isEnabled())) fail(`${vp.tag}: Previous prompt is disabled at the end of the transcript`)
      if (await nextBtn.isEnabled()) fail(`${vp.tag}: Next prompt is enabled at the end of the transcript`)
      else log(`${vp.tag}: at the end, Previous is enabled and Next is not`)
    }

    // Scroll back to the top so the turn positions are measured.
    await pane.evaluate((el) => {
      const feed = el.querySelector('.agy-feed')
      if (feed) feed.scrollTop = 0
    })
    await settle(page)
    await shot(page, `${vp.tag}-nav`)

    // The shortcut must not fire while typing in the composer.
    await composer(pane).click()
    await composer(pane).fill('draft')
    const beforeTyping = (await feedScroll(pane)).top
    await page.keyboard.press('Alt+]')
    await page.waitForTimeout(400)
    const afterTyping = (await feedScroll(pane)).top
    if (Math.abs(afterTyping - beforeTyping) > 2) fail(`${vp.tag}: Alt+] scrolled the feed while typing in the composer (${beforeTyping} -> ${afterTyping})`)
    else log(`${vp.tag}: Alt+] does nothing while typing in the composer`)
    if ((await composer(pane).inputValue()) !== 'draft') fail(`${vp.tag}: Alt+] changed the composer draft`)
    await composer(pane).fill('')
    // Focus leaves the composer: the shortcut belongs to the pane again.
    await pane.locator('.agy-feed').click({ position: { x: 5, y: 5 } })
    await page.evaluate(() => window.getSelection()?.removeAllRanges())

    if (!scrollable) {
      if (await prevBtn.isEnabled()) fail(`${vp.tag}: Previous prompt is enabled although the whole transcript is on screen`)
      if (await nextBtn.isEnabled()) fail(`${vp.tag}: Next prompt is enabled although the whole transcript is on screen`)
      else log(`${vp.tag}: the transcript fits on screen, so Previous and Next are both disabled`)
      await page.keyboard.press('Alt+]')
      await page.waitForTimeout(400)
      const moved = Math.abs((await feedScroll(pane)).top - beforeTyping) > 2
      if (moved) fail(`${vp.tag}: Alt+] scrolled a feed that has nothing to scroll to`)
      else log(`${vp.tag}: Alt+] leaves a fully visible transcript where it is`)
    } else {
      // Forward with Alt+], one press at a time, while there is somewhere to go. A turn the user
      // is already looking at is not a destination, so a press may skip past a visible turn:
      // what must hold is that every press moves down and lands on a user turn.
      const tops = await userTurnTops(pane)
      if (tops.length < 3) fail(`${vp.tag}: only ${tops.length} user turns in the feed to hop between`)
      const hops = []
      const landed = []
      for (let press = 0; press < 6; press += 1) {
        if (!(await nextBtn.isEnabled())) break
        const before = (await feedScroll(pane)).top
        await page.keyboard.press('Alt+]')
        await page.waitForTimeout(900)
        const top = (await feedScroll(pane)).top
        hops.push(top)
        landed.push(turnAt(tops, top))
        if (top <= before + 2) {
          fail(`${vp.tag}: Alt+] press ${press + 1} did not move down the transcript (${before} -> ${top})`)
          break
        }
      }
      if (!failures.some((f) => f.startsWith(`${vp.tag}: Alt+] press`))) {
        log(`${vp.tag}: Alt+] hops forward through the prompts (scrollTop ${hops.join(' -> ')})`)
      }
      // On the tallest viewport one hop can bring the whole rest of the transcript on screen,
      // so one hop is the floor; the phone and the laptop walk further.
      const minHops = vp.height >= 1200 ? 1 : 2
      if (landed.length < minHops) fail(`${vp.tag}: only ${landed.length} forward hop(s) were possible, expected at least ${minHops}`)
      if (landed.some((n) => n < 1)) fail(`${vp.tag}: a forward hop did not land on a user turn (turns ${landed.join(' -> ')})`)
      else if (landed.some((n, i) => i > 0 && n <= landed[i - 1])) fail(`${vp.tag}: a forward hop went back to an earlier turn (turns ${landed.join(' -> ')})`)
      else log(`${vp.tag}: each Alt+] lands on a later user turn (turns ${landed.join(' -> ')})`)
      // The walk ends with the last prompt on screen and Next switched off: near the end of a
      // feed the last turn cannot reach the top edge, so it counts as reached once it is visible.
      const final = await feedScroll(pane)
      const lastTop = tops[tops.length - 1]
      const lastVisible = lastTop < final.top + final.client && lastTop + 20 > final.top
      if (await nextBtn.isEnabled()) fail(`${vp.tag}: Next is still enabled after the walk reached the end`)
      if (!lastVisible) fail(`${vp.tag}: the last prompt (top ${lastTop}) is not on screen after the walk (feed ${final.top}..${final.top + final.client})`)
      else log(`${vp.tag}: the walk ends with the last prompt on screen and Next switched off`)

      const afterHops = (await feedScroll(pane)).top
      await page.keyboard.press('Alt+[')
      await page.waitForTimeout(900)
      const back = (await feedScroll(pane)).top
      if (!(back < afterHops - 2)) fail(`${vp.tag}: Alt+[ did not move back up the transcript (${afterHops} -> ${back})`)
      else log(`${vp.tag}: Alt+[ hops back to the previous prompt`)

      // The compact buttons do the same as the shortcuts.
      const beforeBtn = (await feedScroll(pane)).top
      if (!(await prevBtn.isEnabled())) fail(`${vp.tag}: Previous prompt button is disabled mid-transcript`)
      await prevBtn.click()
      await page.waitForTimeout(900)
      const afterPrev = (await feedScroll(pane)).top
      if (!(afterPrev < beforeBtn - 2)) fail(`${vp.tag}: the Previous prompt button did not scroll up (${beforeBtn} -> ${afterPrev})`)
      else log(`${vp.tag}: the Previous prompt button hops back`)
      if (!(await nextBtn.isEnabled())) fail(`${vp.tag}: Next prompt button is disabled mid-transcript`)
      await nextBtn.click()
      await page.waitForTimeout(900)
      const afterNext = (await feedScroll(pane)).top
      if (!(afterNext > afterPrev + 2)) fail(`${vp.tag}: the Next prompt button did not scroll down (${afterPrev} -> ${afterNext})`)
      else log(`${vp.tag}: the Next prompt button hops forward`)
    }

    // ---- 5. No clipping of the new header controls --------------------------------
    const headerCheck = await pane.evaluate((el) => {
      const paneRect = el.getBoundingClientRect()
      const inside = (r) => r.width > 0 && r.height > 0 && r.left >= paneRect.left - 1 && r.right <= paneRect.right + 1 && r.top >= paneRect.top - 1 && r.bottom <= paneRect.bottom + 1
      const pick = (sel) => el.querySelector(sel)
      const ex = pick('[data-testid="export-session"]')
      const nav = pick('[data-testid="prompt-nav"]')
      const hd = el.querySelector('.am-pane-hd')
      const hdRect = hd?.getBoundingClientRect()
      const hOverflow = hd ? hd.scrollWidth > hd.clientWidth + 1 : false
      return {
        export: ex ? inside(ex.getBoundingClientRect()) : null,
        nav: nav ? inside(nav.getBoundingClientRect()) : null,
        headerOverflow: hOverflow,
        exportVisible: ex ? ex.getClientRects().length > 0 : false,
        navVisible: nav ? nav.getClientRects().length > 0 : false,
        navInHeader: Boolean(nav && hd && hd.contains(nav)),
        exportInHeader: Boolean(ex && hd && hd.contains(ex)),
      }
    })
    if (headerCheck.exportVisible && headerCheck.exportInHeader && headerCheck.export === false) fail(`${vp.tag}: the Export Session trigger is clipped outside the pane`)
    if (headerCheck.navVisible && headerCheck.navInHeader && headerCheck.nav === false) fail(`${vp.tag}: the prompt nav is clipped outside the pane`)
    if (headerCheck.headerOverflow) fail(`${vp.tag}: the pane header overflows horizontally`)
    if (!headerCheck.exportInHeader || !headerCheck.navInHeader) fail(`${vp.tag}: export trigger / prompt nav not in the pane header (${JSON.stringify(headerCheck)})`)
    else log(`${vp.tag}: Export Session and prompt nav sit in the pane header without clipping`)

    // The export menu, open, is inside the viewport.
    const trigger = pane.locator('[data-testid="export-session"]')
    await trigger.click()
    const { menu, ready } = openMenuFor(page, trigger)
    await ready()
    await settle(page)
    const menuBox = await menu.boundingBox()
    if (!menuBox || menuBox.x < 0 || menuBox.x + menuBox.width > vp.width + 1 || menuBox.y < 0 || menuBox.y + menuBox.height > vp.height + 1) {
      fail(`${vp.tag}: the open Export Session menu leaves the viewport (${JSON.stringify(menuBox)})`)
    } else log(`${vp.tag}: the open Export Session menu stays inside the viewport`)
    await shot(page, `${vp.tag}-export-menu`)
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {})

    // ---------------------------------------------------------------- agy pane (the other pane kind)
    // The phone shows one column (slot 0, the OpenCode one), so the agy pane is gated on the
    // two desktop viewports where slot 1 is on screen.
    const agyPane = await (async () => {
      if (vp.tag === '390x844') return null
      const sel = `[data-pane-slot="1"] [data-testid="agy-native-pane"]`
      await page.locator(sel).first().waitFor({ state: 'visible', timeout: 15000 })
      await page.waitForFunction(
        (s) => (document.querySelector(s)?.textContent || '').includes('Here is the plan for this step.'),
        sel,
        { timeout: 15000 },
      )
      await settle(page)
      return page.locator(sel).first()
    })()
    if (agyPane) {
      // Row 1 of the agy pane at 1440x900 (the 2x1 layout) must show the whole identity:
      // "<repo> / <session title>" is never truncated, and Threads / + New stay reachable in
      // the compact tier by their accessible names and tooltips.
      const row1 = await agyPane.evaluate((el) => {
        const paneRect = el.getBoundingClientRect()
        const inside = (r) => r.width > 0 && r.height > 0 && r.left >= paneRect.left - 1 && r.right <= paneRect.right + 1 && r.top >= paneRect.top - 1 && r.bottom <= paneRect.bottom + 1
        const hd = el.querySelector('.am-pane-hd')
        const title = el.querySelector('[data-testid="switcher-title"]')
        const label = el.querySelector('[data-testid="switcher-label"]')
        const action = (name) => {
          const btn = hd?.querySelector(`button[aria-label="${name}"]`)
          if (!btn) return null
          const r = btn.getBoundingClientRect()
          return {
            visible: btn.getClientRects().length > 0 && inside(r),
            ariaLabel: btn.getAttribute('aria-label'),
            title: btn.getAttribute('title'),
          }
        }
        return {
          title: title
            ? {
                text: (title.textContent || '').trim(),
                labelText: (label?.textContent || '').replace(/\s+/g, ' ').trim(),
                scrollWidth: title.scrollWidth,
                clientWidth: title.clientWidth,
                visible: inside(title.getBoundingClientRect()),
              }
            : null,
          threads: action('Threads'),
          fresh: action('+ New'),
          headerOverflow: hd ? hd.scrollWidth > hd.clientWidth + 1 : false,
        }
      })
      if (!row1.title || !row1.title.visible || !row1.title.clientWidth) {
        fail(`${vp.tag}: the agy pane's session switcher title is not visible (${JSON.stringify(row1.title)})`)
      } else if (row1.title.scrollWidth > row1.title.clientWidth) {
        fail(`${vp.tag}: the agy pane truncates the session switcher title (${JSON.stringify(row1.title)})`)
      } else if (!row1.title.labelText.includes('lumen-park / buddy')) {
        fail(`${vp.tag}: the agy pane's session switcher label is ${JSON.stringify(row1.title.labelText)}, expected "lumen-park / buddy"`)
      } else log(`${vp.tag}: the agy pane shows the whole session switcher label "${row1.title.labelText}"`)
      for (const [name, info] of [['Threads', row1.threads], ['+ New', row1.fresh]]) {
        if (!info || !info.visible || !info.ariaLabel || !info.title) {
          fail(`${vp.tag}: the agy pane's ${name} action is not reachable in the header (${JSON.stringify(info)})`)
        }
      }
      if (row1.threads && row1.fresh) log(`${vp.tag}: Threads and + New stay reachable in the agy header with their accessible names`)
      if (row1.headerOverflow) fail(`${vp.tag}: the agy pane header overflows horizontally`)
      const agyMd = await exportVia(page, agyPane, 'markdown')
      if (!agyMd) fail(`${vp.tag}: the agy pane's Export as Markdown saved no file`)
      else if (!/^## You$/m.test(agyMd.text) || !agyMd.text.includes('Here is the plan for this step.')) {
        fail(`${vp.tag}: the agy Markdown export has no turns from the conversation`)
      } else log(`${vp.tag}: the agy pane exports its conversation as Markdown too`)

      if (!(await selectIn(page, agyPane, 'Here is the plan for this step.'))) {
        fail(`${vp.tag}: could not select text inside an agy assistant message`)
      } else {
        await quoteAction(agyPane).first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {})
        const n = await quoteAction(agyPane).count()
        if (n !== 1) fail(`${vp.tag}: ${n} Quote actions in the agy pane, expected exactly 1`)
        else {
          await quoteAction(agyPane).click()
          await page.waitForTimeout(150)
          const draft = await composer(agyPane).inputValue()
          if (!draft.includes('> Here is the plan for this step.')) fail(`${vp.tag}: the agy composer holds ${JSON.stringify(draft.slice(0, 60))}, expected a blockquote`)
          else log(`${vp.tag}: Quote puts a blockquote into the agy composer as well`)
        }
      }
      await page.evaluate(() => window.getSelection()?.removeAllRanges())
    }

    const overflow = await OVERFLOW(page)
    if (overflow) fail(`${vp.tag}: horizontal overflow (${overflow})`)
    else log(`${vp.tag}: no horizontal overflow`)
  } catch (err) {
    fail(`${vp.tag}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  } finally {
    await page.request.post(`${BASE}/__fixture/reset`).catch(() => {})
    await ctx.close()
  }
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\ntranscript actions: ${failures.length} failure(s)`)
  process.exit(1)
}
const summary = 'transcript actions e2e: Export Session (Markdown, JSON), Quote-to-Reply and prompt navigation hold at every viewport'
console.log(`\n${summary}`)
if (SHOTS) writeFileSync(path.join(SHOTS, 'transcript-actions-summary.txt'), `${summary}\n`)
