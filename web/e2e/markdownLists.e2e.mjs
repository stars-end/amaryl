/**
 * Ordered-list numbering in session panes, against the synthetic fixture.
 *
 *   node e2e/markdownLists.e2e.mjs     (env: FIXTURE_URL, SHOTS_DIR)
 *
 * The fixture serves a synthetic three-message agy conversation for the
 * seeded session: a multi-line numbered user prompt, an assistant list
 * interrupted by a paragraph with a fenced code block between items, and a
 * list starting at 4 with a continuation line, nested bullets and fenced code.
 *
 * Gates (at 3440x1440, 1440x900 and 390x844):
 *   1. the multi-line numbered user prompt renders one ordered list with
 *      three items, preserving 1., 2., 3. and the continuation line;
 *   2. the interrupted assistant list renders <ol start="1"> for items 1-2
 *      and <ol start="3"> for items 3-4, with the CSS counter offset to match
 *      (counter-reset: agy-ol 2) and the fenced code inside the current item;
 *   3. a list starting at 4 renders <ol start="4"> with counter-reset: agy-ol 3,
 *      continuation text, nested bullets and fenced code inside its first item;
 *   4. no horizontal overflow, and review PNGs land in SHOTS_DIR:
 *      markdown-lists-3440x1440.png, markdown-lists-1440x900.png and
 *      markdown-lists-390x844.png (the markdown-lists-shots artifact).
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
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

const TARGET = 'sable-ridge:agy'
const AGY_SLOT = { targetName: TARGET, url: 'agy-acp://sable-ridge%3Aagy', kind: 'agy' }
const DOC = slotsDoc({ visible: 1, preset: 'row', slots: [AGY_SLOT] })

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

const readLists = (page) =>
  page.evaluate(() => {
    const panes = [...document.querySelectorAll('[data-testid="agy-native-pane"]')]
    const paneEl = panes.find((el) => el.getClientRects().length > 0) || panes[0]
    if (!paneEl) return null
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
    return {
      paragraph: (paneEl.textContent || '').includes('Interrupting paragraph between steps.'),
      lists: [...paneEl.querySelectorAll('.agy-md ol')].map((ol) => {
        const lis = [...ol.children].filter((child) => child.tagName === 'LI')
        return {
          start: ol.getAttribute('start'),
          counterReset: ol.style.counterReset || getComputedStyle(ol).counterReset,
          markers: lis.map((li) => getComputedStyle(li, '::before').content),
          items: lis.map((li) => norm(li.textContent)),
          text: norm(ol.textContent),
          inUser: Boolean(ol.closest('.agy-user')),
          bullets: [...ol.querySelectorAll('ul > li')].map((li) => norm(li.textContent)),
          codes: [...ol.querySelectorAll('pre code')].map((c) => (c.textContent || '').trim()),
        }
      }),
    }
  })

const browser = await chromium.launch()
const errors = []
const VIEWPORTS = [
  { tag: '3440x1440', width: 3440, height: 1440 },
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '390x844', width: 390, height: 844 },
]

for (const vp of VIEWPORTS) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`${vp.tag} pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`${vp.tag} console: ${m.text()}`)
  })
  try {
    if (vp.tag === '390x844') {
      await seedSlots(page, DOC)
      await page.goto(`${BASE}/#/s`)
      await page.locator('.oc-phone-bar').waitFor({ timeout: 15000 })
      await page.waitForFunction(
        (name) =>
          document.querySelector('.oc-phone-bar [data-testid="session-switcher"]')?.getAttribute('data-session') === name,
        TARGET,
        { timeout: 15000 },
      )
    } else {
      await openSeededSessions(page, `${BASE}/#/s`, DOC, { headerSelector: 'header[aria-label="Session"]', phoneSelector: '.am-nav' })
    }

    const pane = page.locator('[data-testid="agy-native-pane"]:visible').first()
    await pane.waitFor({ state: 'visible', timeout: 15000 })
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="agy-native-pane"]')?.textContent || '').includes(
          'Interrupting paragraph between steps.',
        ),
      null,
      { timeout: 15000 },
    )
    await settle(page)

    const facts = await readLists(page)
    if (!facts) {
      fail(`${vp.tag}: the agy transcript pane did not render`)
    } else {
      const { lists } = facts

      const userList = lists.find((l) => l.inUser && l.text.includes('foo'))
      if (!userList) {
        fail(`${vp.tag}: the multi-line numbered user prompt did not render as an ordered list`)
      } else {
        if (userList.start !== '1') fail(`${vp.tag}: user prompt ol start=${JSON.stringify(userList.start)}, expected "1"`)
        else if (userList.items.length !== 3) fail(`${vp.tag}: user prompt has ${userList.items.length} items, expected 3`)
        else if (
          !userList.items[0].includes('foo') ||
          !userList.items[1].includes('Alerts') ||
          !userList.items[1].includes('line2') ||
          !userList.items[2].includes('bar')
        ) {
          fail(`${vp.tag}: user prompt items are ${JSON.stringify(userList.items)}, expected foo / Alerts + line2 / bar`)
        } else {
          log(`${vp.tag}: multi-line numbered user prompt renders one 3-item <ol start="1"> with line2 in item 2`)
        }
      }

      const firstList = lists.find((l) => !l.inUser && l.text.includes('First step'))
      if (!firstList) {
        fail(`${vp.tag}: the assistant list starting at 1 did not render as an ordered list`)
      } else if (
        firstList.start !== '1' ||
        firstList.items.length !== 2 ||
        !firstList.items[0].includes('First step') ||
        !firstList.items[1].includes('Second step')
      ) {
        fail(`${vp.tag}: first assistant list is ${JSON.stringify({ start: firstList.start, items: firstList.items })}`)
      } else {
        log(`${vp.tag}: assistant items 1-2 render as <ol start="1"> with counter-reset ${JSON.stringify(firstList.counterReset)}`)
      }

      const thirdList = lists.find((l) => !l.inUser && l.text.includes('Third step'))
      if (!thirdList) {
        fail(`${vp.tag}: the interrupted list continuation (Third step) did not render`)
      } else {
        if (thirdList.start !== '3') fail(`${vp.tag}: continuation ol start=${JSON.stringify(thirdList.start)}, expected "3"`)
        if (!thirdList.counterReset.includes('agy-ol 2')) {
          fail(`${vp.tag}: continuation ol counter-reset=${JSON.stringify(thirdList.counterReset)}, expected "agy-ol 2" so markers show 3., 4.`)
        }
        if (thirdList.items.length !== 2 || !thirdList.items[0].includes('Third step') || !thirdList.items[1].includes('Fourth step')) {
          fail(`${vp.tag}: continuation list items are ${JSON.stringify(thirdList.items)}`)
        }
        if (!thirdList.codes.some((code) => code.includes('const answer = 42'))) {
          fail(`${vp.tag}: the fenced code block between items 3 and 4 is not inside the continuation item`)
        }
        if (facts.paragraph) {
          log(`${vp.tag}: paragraph interruption keeps <ol start="3"> (counter-reset agy-ol 2) and the fence stays in item 3`)
        } else {
          fail(`${vp.tag}: the interrupting paragraph did not render between the two ordered lists`)
        }
      }

      const fourList = lists.find((l) => !l.inUser && l.text.includes('Starts at four'))
      if (!fourList) {
        fail(`${vp.tag}: the list starting at 4 did not render`)
      } else {
        if (fourList.start !== '4') fail(`${vp.tag}: start-4 ol start=${JSON.stringify(fourList.start)}, expected "4"`)
        if (!fourList.counterReset.includes('agy-ol 3')) {
          fail(`${vp.tag}: start-4 ol counter-reset=${JSON.stringify(fourList.counterReset)}, expected "agy-ol 3" so markers show 4., 5.`)
        }
        if (
          fourList.items.length !== 2 ||
          !fourList.items[0].includes('Starts at four') ||
          !fourList.items[0].includes('continuation detail') ||
          !fourList.items[1].includes('Continues at five')
        ) {
          fail(`${vp.tag}: start-4 list items are ${JSON.stringify(fourList.items)}`)
        }
        if (
          fourList.bullets.length !== 2 ||
          !fourList.bullets[0].includes('nested bullet') ||
          !fourList.bullets[1].includes('second bullet')
        ) {
          fail(`${vp.tag}: start-4 nested bullets are ${JSON.stringify(fourList.bullets)}`)
        }
        if (!fourList.codes.some((code) => code.includes('npm test'))) {
          fail(`${vp.tag}: start-4 fenced code is missing from its first item`)
        }
        log(`${vp.tag}: list starting at 4 renders <ol start="4"> (counter-reset agy-ol 3) with continuation, bullets and code inside item 4`)
      }

      const order = [
        lists.indexOf(firstList),
        lists.indexOf(thirdList),
        lists.indexOf(fourList),
      ]
      if (!(order[0] >= 0 && order[1] > order[0] && order[2] > order[1])) {
        fail(`${vp.tag}: ordered lists are out of document order (${JSON.stringify(order)})`)
      }
    }

    const overflow = await OVERFLOW(page)
    if (overflow) fail(`${vp.tag}: horizontal overflow (${overflow})`)
    else log(`${vp.tag}: no horizontal overflow`)

    await page.evaluate(() => {
      const feed = document.querySelector('.agy-feed')
      if (feed) feed.scrollTop = 0
    })
    await settle(page)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `markdown-lists-${vp.tag}.png`) })
  } finally {
    await ctx.close()
  }
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\nmarkdown lists: ${failures.length} failure(s)`)
  process.exit(1)
}
const summary = 'markdown lists e2e: ordered list numbering preserved at every viewport'
console.log(`\n${summary}`)
if (SHOTS) writeFileSync(path.join(SHOTS, 'markdown-lists-summary.txt'), `${summary}\n`)
