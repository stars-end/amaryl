/**
 * Pane chrome: 28px container-query headers, the overflow menu, Open peer placement, the
 * slimmed desktop toolbar, and the Cmd+K / Cmd+J wiring. Pure helpers are exercised
 * directly; the markup is pinned by source assertions so a regression cannot slip in
 * through a refactor of the components.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { applyOpenPeer, initialSlotState, isVisible, peerSlotFor, planOpenPeer, slotOfSession, type OpenedSession } from '../src/sessions/slotReducer.ts'
import { defaultLayout, makeSlot, type SlotsLayout } from '../src/sessions/paneSlots.ts'
import { paneMenuItems } from '../src/sessions/paneMenu.ts'
import { attentionStops, buildRepoGroups, nextAttentionStop, REPO_HUE_PALETTE, type RepoGroup } from '../src/shell/sidebarRepoModel.ts'
import { paneIdentity } from '../src/sessions/paneIdentity.ts'
import type { LeadRow, ReviewTarget, WorkerSession } from '../src/types.ts'
import { hexToRgb, rgbToOklch } from '../src/lib/color.ts'
import { parseSchemes } from '../src/lib/schemes.ts'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

const S = (sessionId: string): OpenedSession => ({ sessionId, url: `agy-acp://${sessionId}` })

function layout(slots: string[], visible: 1 | 2 | 4): SlotsLayout {
  const padded = [...slots, '', '', ''].slice(0, 4).map((n) => (n ? makeSlot(n, `agy-acp://${n}`) : makeSlot('', null)))
  return { ...defaultLayout(), slots: padded, visible }
}

describe('repo contrast: pane and sidebar share one chroma, below amber', () => {
  const css = read('../src/shell/shell.css') + read('../src/schemes/pane.css')
  const chroma = (sel: string) => {
    const m = new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} {[^}]*--repo-c: ([\\d.]+);`).exec(css)
    assert.ok(m, `${sel} should set --repo-c`)
    return Number(m[1])
  }
  it('pins the repo chroma to 0.12-0.14 in both the pane frame and the sidebar', () => {
    const pane = chroma(':root') // the frame's --repo-c is declared once, at :root in pane.css, and inherited
    const side = chroma('.sb-row')
    for (const c of [pane, side]) assert.ok(c >= 0.12 && c <= 0.14, `repo chroma ${c} outside 0.12-0.14`)
    assert.equal(pane, side, 'sidebar and panes must use the same repo chroma')
  })
  it('the repo chroma is below the needs-you amber, which stays the most saturated colour', () => {
    const amberC = rgbToOklch(hexToRgb('#f3bd60')).c
    assert.ok(amberC > 0.12 && amberC < 0.14, `amber chroma sanity (${amberC.toFixed(4)})`)
    assert.ok(chroma(':root') < amberC, 'repo chroma must stay under amber')
    // No pane rule may use the amber token: amber belongs to needs-you only.
    const paneBlock = css.slice(css.indexOf('/* Role/product pane header'), css.indexOf('/* Pane headers'))
    assert.doesNotMatch(paneBlock, /--color-attn|--attn-bg|--attn-border|--c-attention/)
  })
  it('every pane carries a 3px repo-hue top bar and a 12-16% tinted header strip, both from pane tokens', () => {
    const before = css.match(/\.am-pane-frame::before \{[^}]*\}/)?.[0] ?? ''
    assert.match(before, /height: 3px;/)
    assert.match(before, /background: var\(--pane-tint\);/)
    const strip = css.match(/\.am-pane-frame \.am-pane-hd \{[^}]*\}/)?.[0] ?? ''
    assert.match(strip, /background: var\(--pane-header-bg\);/)
    // The strip's alpha comes from the scheme primitive, inside the 12-16% band for every scheme.
    const schemes = parseSchemes(read('../src/schemes/primitives.css'))
    for (const [name, s] of Object.entries(schemes)) {
      const a = Number(s['--tint-strength'])
      assert.ok(a >= 0.12 && a <= 0.16, `${name} header strip tint ${a} outside 12-16%`)
    }
  })
  it('the active pane gets a 2px bright ring overlay (clipped or covered otherwise) and full-strength header text; inactive headers are dimmed', () => {
    // An overlay inside the frame: the quad cells clip an outward ring, and the pane body paints
    // over an inset box-shadow, so neither of those ever showed.
    const active = css.match(/\.am-pane-frame\[data-active='true'\]::after \{[^}]*\}/)?.[0] ?? ''
    assert.match(active, /border: var\(--pane-active-ring-w\) solid var\(--pane-active-ring\);/)
    assert.match(active, /pointer-events: none;/)
    assert.match(css, /\.am-pane-frame \.am-pane-hd__title,[\s\S]*?\{ color: var\(--pane-title-ink\); \}/)
    assert.match(css, /\.am-pane-frame\[data-active='true'\] \.am-pane-hd__title,[\s\S]*?\{ color: var\(--pane-title-ink-active\); \}/)
    assert.match(css, /\.am-pane-frame \.am-role-badge \{ opacity: 0\.\d+; \}/)
    assert.match(css, /\.am-pane-frame\[data-active='true'\] \.am-role-badge \{ opacity: 1; \}/)
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.am-pane-frame \{ transition: none; \}/)
    // shell.css paints only with pane tokens: no literal colour function survives there.
    assert.doesNotMatch(read('../src/shell/shell.css'), /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\boklch\(/)
  })
  it('the pane frame is bound to the same repo hue as its sidebar group', () => {
    const canvas = read('../src/sessions/SessionCanvas.tsx')
    assert.match(canvas, /'--repo-h': Math\.round\(d\.identity\.repoHue\) \} as CSSProperties/)
    assert.doesNotMatch(canvas, /data-repo-h=/)
    const groups = buildRepoGroups({
      web: [
        { target_name: 'alpha:oc', repo: 'greenfield', directory: '/x/greenfield' },
        { target_name: 'beta:oc', repo: 'harborview', directory: '/x/harborview' },
      ] as unknown as ReviewTarget[],
      loneAgy: [],
      cfHarness: [],
      remotePoolGroups: [],
      agyPeer: () => undefined,
      leadRow: (n: string) => ({ repo: n.split(':')[0] === 'alpha' ? 'greenfield' : 'harborview' }),
      config: { repos: ['harborview', 'greenfield'] },
    })
    const repoHues = Object.fromEntries(groups.map((g) => [g.repo, g.hue]))
    assert.equal(repoHues.harborview, REPO_HUE_PALETTE[0], 'first configured repo takes the first palette hue')
    assert.equal(repoHues.greenfield, REPO_HUE_PALETTE[1])
    const id = paneIdentity({ targetName: 'alpha:oc', lead: { repo: 'greenfield' }, repoHues })
    assert.equal(id.repo, 'greenfield')
    assert.equal(id.repoHue, REPO_HUE_PALETTE[1], 'the pane wears its sidebar group hue')
    const cf = paneIdentity({ targetName: 'greenfield-cf', url: 'cf-harness://x', repoHues })
    assert.equal(cf.repo, 'greenfield', 'CF companions share their repo hue')
    assert.equal(cf.repoHue, id.repoHue)
    const over = buildRepoGroups({
      web: [{ target_name: 'alpha:oc', directory: '/x/greenfield' }] as unknown as ReviewTarget[],
      loneAgy: [], cfHarness: [], remotePoolGroups: [], agyPeer: () => undefined, leadRow: () => undefined,
      config: { repos: { greenfield: { color: 'red' } } },
    })
    assert.equal(over[0].hue, 25, 'config colour override flows through the group to the pane')
    const overHues = Object.fromEntries(over.map((g) => [g.repo, g.hue]))
    const t = { target_name: 'alpha:oc', directory: '/x/greenfield', delivery_mode: 'web', app: 'opencode' } as unknown as ReviewTarget
    assert.equal(paneIdentity({ targetName: 'alpha:oc', target: t, repoHues: overHues }).repoHue, 25)
    assert.equal(paneIdentity({ targetName: 'nope', repoHues: {} }).repoHue, REPO_HUE_PALETTE[0], 'a repo in no group takes the first palette hue')
  })
})

describe('pane header layout', () => {
  it('is two rows tall (60px, 64px in the four-column row), and the pane frame is the size container', () => {
    const css = read('../src/shell/shell.css')
    assert.match(css, /\.am-pane-frame \{ container-type: inline-size; container-name: am-pane; \}/)
    assert.match(css, /\.am-pane-hd \{ height: var\(--pane-header-h\); min-height: var\(--pane-header-h\);/)
    assert.match(read('../src/schemes/pane.css'), /--pane-header-h: 60px;/)
    // The ultrawide row: 64px through the token, and every other column one surface step higher.
    const paneCss = read('../src/schemes/pane.css')
    const wide = /\.am-quad-grid\[data-arrangement='row'\] \.am-pane-frame \{ --pane-header-h: (\d+)px; \}/.exec(paneCss)
    assert.ok(wide, 'the four-column row should raise the header through the token')
    assert.ok(Number(wide[1]) >= 60 && Number(wide[1]) <= 72, `row header ${wide[1]}px outside 60-72`)
    assert.match(paneCss, /\.am-quad-grid\[data-arrangement='row'\] \.am-quad-cell:nth-child\(even\) \.am-pane-frame \{ --pane-base: var\(--s2\); \}/)
  })
  it('has @container breakpoints at 540px, 400px (Row 2 info badges gone, controls kept) and 280px (badge dot only); the Row 1 title is never hidden', () => {
    const css = read('../src/shell/shell.css')
    // Every Row 2 tier, widest first, as [max-width, body]: the tiers are cumulative (a narrower pane
    // matches every wider tier too), which is what lets the low-value words give way in stages.
    // A tier body holds rules, so it is read by brace matching, not by a regex that stops at the first `}`.
    const tierAt = (from: number): [number, string, number] | null => {
      const open = css.indexOf('@container am-pane (max-width: ', from)
      if (open < 0) return null
      const width = Number(/max-width: (\d+)px/.exec(css.slice(open, open + 40))?.[1])
      const lbrace = css.indexOf('{', open)
      let depth = 0
      for (let i = lbrace; i < css.length; i += 1) {
        if (css[i] === '{') depth += 1
        else if (css[i] === '}' && (depth -= 1) === 0) return [width, css.slice(lbrace + 1, i), i + 1]
      }
      return null
    }
    const tiers: Array<readonly [number, string]> = []
    for (let t = tierAt(0); t; t = tierAt(t[2])) tiers.push([t[0], t[1]])
    const widths = tiers.map(([w]) => w)
    // The 480px tier is the Agy Row 1 compact tier (between the 400px and 280px Row 2 tiers in source order).
    assert.deepEqual(widths, [540, 400, 480, 280], 'Row 2 sheds at 540px, 400px and 280px, with the 480px Agy compact tier')
    // What a pane of a given width sheds: its own tier plus every wider one.
    const shedsAt = (pane: number) => tiers.filter(([w]) => pane <= w).map(([, body]) => body).join('\n')
    const wide = shedsAt(400)
    const narrow = shedsAt(280)
    assert.match(wide, /\.am-pane-hd__r2 \.am-pane-hd__info \{ display: none; \}/)
    // The info badges are gone by 400px and stay gone below it (the 540px tier is what hides them).
    assert.doesNotMatch(shedsAt(541), /\.am-pane-hd__info \{ display: none; \}/, 'a 541px pane still shows its model badge')
    // Row 2 sheds words and badges only: no tier hides a control whole.
    for (const [, body] of tiers) assert.doesNotMatch(body, /\.am-pane-hd__r2 \.am-pane-hd__meta \{ display: none; \}/)
    for (const [, body] of tiers) assert.doesNotMatch(body, /\.am-pane-hd__(view|media|control) \{ display: none; \}/, 'a tier hid a control')
    // Both header toggles keep a word somewhere: the Media word and the X-Ray word show at the wide tier.
    assert.doesNotMatch(shedsAt(541), /am-pane-hd__(medialabel|xraylabel) \{ display: none; \}/, 'a wide pane names both toggles')
    // ...and shed in priority order as the column narrows: Media's word first (with View's), X-Ray's last.
    assert.match(tiers[0][1], /\.am-pane-hd__medialabel \{ display: none; \}/)
    assert.match(tiers[0][1], /\.am-pane-hd__viewlabel \{ display: none; \}/)
    assert.doesNotMatch(tiers[0][1], /am-pane-hd__(xraylabel|meter) \{ display: none; \}/, 'X-Ray keeps its word down to the 400px tier')
    assert.match(tiers[1][1], /\.am-pane-hd__xraylabel \{ display: none; \}/)
    assert.match(tiers[1][1], /\.am-pane-hd__meter \{ display: none; \}/)
    // Every toggle that drops its word still names itself for assistive tech and hover.
    const oc = read('../src/components/OpenCodeSessionPane.tsx')
    const media = oc.slice(oc.indexOf('data-testid="session-media-toggle"'), oc.indexOf('data-testid="session-media-toggle"') + 500)
    assert.match(media, /aria-label="Toggle session media"/)
    assert.match(media, /title="/)
    // ...and the X-Ray button names itself in words (aria-label) wherever its word is hidden.
    assert.match(oc, /aria-label="Context X-Ray"/)
    const agy = read('../src/components/AgySessionPane.tsx')
    assert.match(agy, /am-pane-hd__xraylabel[^"]*">X-Ray<\/span>/)
    // The title is Row 1's whole point: no tier may hide it (it was `display: none` at <=280px and <=520px).
    assert.doesNotMatch(css, /\.am-pane-hd__title \{ display: none; \}/)
    // The trigger always spells out `<repo> / <title>` and its harness, even in the narrow tier;
    // only the Row 2 info and the badge label give way.
    assert.doesNotMatch(css, /\.am-switcher__repo[^}]*display: none/)
    assert.doesNotMatch(css, /\.am-switcher__pill[^}]*display: none/)
    assert.match(narrow, /\.am-role-badge__label \{ display: none; \}/)
  })
  it('every pane surface uses the two-row header class (common header, OpenCode, agy, CF)', () => {
    for (const f of ['../src/sessions/SessionCanvas.tsx', '../src/components/OpenCodeSessionPane.tsx', '../src/components/AgySessionPane.tsx', '../src/components/CfHarnessPane.tsx']) {
      const src = read(f)
      assert.match(src, /className="[^"]*\bam-pane-hd\b[^"]*\bam-pane-hd--rows\b[^"]*shrink-0/, f)
      assert.doesNotMatch(src, /className="[^"]*\bam-pane-hd\b[^"]*\bh-7\b/, `${f}: the single-row 28px header is back`)
      assert.doesNotMatch(src, /min-h-10 shrink-0/, `${f}: old 40px header`)
    }
  })
})

describe('removed controls', () => {
  it('desktop toolbar is 36px and holds only the layout switcher, Cmd+K search and the Inbox toggle', () => {
    const src = read('../src/sessions/SessionCanvas.tsx')
    assert.match(src, /className="am-toolbar grid h-9 shrink-0/)
    assert.match(read('../src/shell/shell.css'), /\.am-toolbar \{ height: var\(--toolbar-h\); \}/)
    assert.match(read('../src/schemes/pane.css'), /--toolbar-h: 36px;/)
    const header = src.slice(src.indexOf('<header'), src.indexOf('</header>'))
    assert.doesNotMatch(header, /Sessions<\/span>/, 'no "Sessions" title')
    assert.doesNotMatch(header, /<LeadSwitch/, 'no OpenCode|agy|Both switch')
    assert.doesNotMatch(header, /aria-label="Toggle split"/)
    // The left cell holds only the Back button: no slot 0 session title, no Bead badge, no separator.
    assert.doesNotMatch(header, /am-toolbar__lead/, 'no session title in the toolbar')
    assert.doesNotMatch(header, /leadRow\(|workerLead\(/, 'no slot 0 lead or worker title in the toolbar')
    const left = header.slice(header.indexOf('data-testid="session-toolbar-left"'), header.indexOf('data-testid="session-toolbar-left"') + 800)
    assert.doesNotMatch(left.split('</div>')[0], /aria-hidden/, 'no "/" separator in the toolbar left cell')
    assert.match(header, /data-testid="session-back-breadcrumb"/)
    assert.doesNotMatch(header, /data-testid="quad-open"/)
    assert.match(header, /<LayoutSwitcher value=\{layoutChoice\} onChange=\{panes\.setLayoutChoice\} \/>/)
    assert.match(header, /data-testid="toolbar-search"/)
    assert.match(header, /onToggleFeed/)
  })
  it('no per-slot dropdown remains; pane actions come from the overflow menu', () => {
    for (const f of ['../src/sessions/SessionCanvas.tsx', '../src/components/OpenCodeSessionPane.tsx', '../src/components/AgySessionPane.tsx', '../src/components/CfHarnessPane.tsx']) {
      assert.doesNotMatch(read(f), /PaneSlotControls|slot-switcher|slotControls/, f)
    }
    assert.doesNotMatch(read('../src/sessions/PaneChromeBits.tsx'), /export function PaneSlotControls/)
  })
  it('the OpenCode|agy|Both switch is gone; the per-column dropdown is the one desktop switcher', () => {
    const src = read('../src/sessions/SessionCanvas.tsx')
    assert.doesNotMatch(src, /<LeadSwitch/, 'no OpenCode|agy|Both switch anywhere')
    assert.match(src, /<PaneSessionSwitcher slot=\{index\} \/>/, 'every column header leads with the dropdown')
    // The phone has no column headers: its title opens the sessions sheet instead (gated in e2e).
    const phoneBar = src.slice(src.indexOf('aria-label="Session controls"'), src.indexOf('aria-label="Session controls"') + 1600)
    assert.match(phoneBar, /<PhoneRepoSheetTrigger onOpen=/, 'the phone header title opens the sessions sheet')
    assert.doesNotMatch(phoneBar, /<PaneSessionSwitcher/, 'the phone bar mounts no column dropdown')
    for (const f of ['../src/components/OpenCodeSessionPane.tsx', '../src/components/AgySessionPane.tsx', '../src/components/CfHarnessPane.tsx']) {
      assert.match(read(f), /<PaneSessionSwitcher slot=\{chrome\?\.menu\?\.slot \?\? 0\} \/>/, f)
    }
  })
  it('the dead agy-only path is gone while agy_only_leads still parses', () => {
    const rail = read('../src/shell/sidebarRailModel.ts')
    assert.doesNotMatch(rail, /configuredAgyOnly|agyOnly\b|isConfiguredAgyOnlyLead|agyOnlyOpenCodeFallbacks/)
    assert.match(rail, /agy_only_leads: cleanList\(raw\?\.agy_only_leads\)/)
    assert.match(read('../src/types.ts'), /agy_only_leads: string\[\]/)
  })
})

describe('Open peer placement', () => {
  it('lands in the first empty visible slot, never the active slot', () => {
    const st = initialSlotState(layout(['alpha:oc', '', '', ''], 4))
    const plan = planOpenPeer(st, 0, [S('alpha:agy')])
    assert.deepEqual(plan, { kind: 'open', slot: 1, session: S('alpha:agy') })
    assert.equal(peerSlotFor(st, 0), 1)
    // Active is slot 3 (filled, last): an empty slot to its left wins, but never slot 3 itself.
    const st2 = initialSlotState(layout(['', '', '', 'x'], 4))
    assert.equal(peerSlotFor({ ...st2, active: 3 }, 3), 0)
  })
  it('with one slot on screen (desktop) the pair becomes a split: the lead stays, the peer takes slot 2', () => {
    // The reducer alone has no second slot to offer, so the canvas grows the layout first.
    const canvas = read('../src/sessions/SessionCanvas.tsx')
    assert.match(canvas, /const single = panes\.layout\.visible === 1 && !isPhone/)
    assert.match(canvas, /panes\.setLayoutChoice\('2x1'\)\n\s+panes\.place\(1, plan\.session\.sessionId, plan\.session\.url\)/)
    // Once grown, slot 2 is empty and adjacent: the peer lands there and the lead keeps slot 1.
    const grown = initialSlotState(layout(['alpha:oc', '', '', ''], 2))
    assert.deepEqual(planOpenPeer(grown, 0, [S('alpha:agy')]), { kind: 'open', slot: 1, session: S('alpha:agy') })
    const after = applyOpenPeer(grown, planOpenPeer(grown, 0, [S('alpha:agy')]), 1)
    assert.equal(after.layout.slots[0].targetName, 'alpha:oc')
    assert.equal(after.layout.slots[1].targetName, 'alpha:agy')
    assert.equal(after.active, 1)
  })
  it('falls back to the adjacent right slot when nothing is empty', () => {
    const st = initialSlotState(layout(['a', 'b', '', ''], 2))
    assert.equal(peerSlotFor(st, 0), 1)
    assert.equal(peerSlotFor(st, 1), 0, 'wraps past the right edge, still never the active slot')
    const four = initialSlotState(layout(['a', 'b', 'c', 'd'], 4))
    assert.equal(peerSlotFor(four, 1), 2)
    assert.equal(peerSlotFor(four, 3), 0)
  })
  it('never names a hidden slot', () => {
    const st = initialSlotState(layout(['a', '', 'hidden', 'hidden'], 2))
    assert.equal(peerSlotFor(st, 0), 1)
    assert.equal(peerSlotFor(st, 1), 0)
    const maxed = { ...initialSlotState(layout(['a', 'b', 'c', 'd'], 4)), maximized: 2 }
    assert.equal(peerSlotFor(maxed, 2), 2, 'maximized: nothing else is visible, the pane keeps its slot')
  })
  it('a peer already visible is a focus, and applying the plan keeps every invariant', () => {
    const st = initialSlotState(layout(['alpha:oc', 'alpha:agy', '', ''], 2))
    const plan = planOpenPeer(st, 0, [S('alpha:agy')])
    assert.equal(plan.kind, 'focus')
    if (plan.kind === 'focus') assert.equal(applyOpenPeer(st, plan, 10).active, 1)
  })
  it('opening into an empty slot adds no back entry; a replace in the adjacent slot does', () => {
    const empty = initialSlotState(layout(['a', '', '', ''], 4))
    const p1 = planOpenPeer(empty, 0, [S('b')])
    if (p1.kind !== 'open') throw new Error('expected open')
    const afterEmpty = applyOpenPeer(empty, p1, 1)
    assert.equal(slotOfSession(afterEmpty.layout, 'b'), 1)
    assert.equal(afterEmpty.back[1].length, 0)
    assert.equal(afterEmpty.undo, null)
    const full = initialSlotState(layout(['a', 'old'], 2))
    const p2 = planOpenPeer(full, 0, [S('b')])
    if (p2.kind !== 'open') throw new Error('expected open')
    const afterReplace = applyOpenPeer(full, p2, 1)
    assert.equal(slotOfSession(afterReplace.layout, 'old'), -1)
    assert.equal(afterReplace.back[1].at(-1)?.sessionId, 'old')
    assert.equal(afterReplace.active, 1)
    assert.ok(isVisible(afterReplace, afterReplace.active))
  })
  it('more than one peer yields a picker that names the destination slot; none yields nothing', () => {
    const st = initialSlotState(layout(['a', '', '', ''], 2))
    const plan = planOpenPeer(st, 0, [S('p1'), S('p2')])
    assert.deepEqual(plan, { kind: 'picker', slot: 1, sessions: [S('p1'), S('p2')] })
    assert.deepEqual(planOpenPeer(st, 0, []), { kind: 'none' })
    assert.equal(applyOpenPeer(st, { kind: 'none' }), st)
  })
})

describe('overflow menu', () => {
  it('lists the pane actions in order and omits the ones a pane cannot do', () => {
    const all = paneMenuItems({ onOpenPeer: () => {}, onHandoff: () => {}, onDiscuss: () => {}, onMoveTo: () => {}, onCopyId: () => {}, onToggleMaximize: () => {}, onClose: () => {}, slotCount: 4, slot: 1 })
    assert.deepEqual(all.map((i) => i.label), ['Open peer', 'Handoff', 'Discuss with agy', 'Move to slot', 'Copy session ID', 'Maximize pane', 'Close'])
    assert.equal(paneMenuItems({ onToggleMaximize: () => {}, maximized: true, slotCount: 2, slot: 0 }).at(-1)?.label, 'Restore split')
    assert.deepEqual(paneMenuItems({ onToggleMaximize: () => {}, slotCount: 1, slot: 0 }), [], 'a single-pane layout has nothing to maximize')
    const move = all.find((i) => i.id === 'move')
    assert.equal(move?.children?.length, 4)
    assert.equal(move?.children?.[1].disabled, true, 'the current slot is disabled')
    assert.deepEqual(paneMenuItems({ onCopyId: () => {}, slot: 0 }).map((i) => i.label), ['Copy session ID'])
    assert.deepEqual(paneMenuItems(null), [])
  })
})

describe('Cmd+K lists the moved actions', () => {
  it('the palette exposes the six pane actions for the active slot', () => {
    const src = read('../src/App.tsx')
    for (const label of ['Open peer', 'Handoff', 'Discuss with agy', 'Move to slot', 'Copy session ID', 'Close']) {
      assert.match(src, new RegExp(`id: 'pane:[a-z-]+',\\s*group: 'Actions',\\s*label: '${label}'`), label)
    }
    assert.match(src, /const activeSlot = panes\.slots\[panes\.activeSlot\]/)
    assert.match(src, /if \(mod && !e\.shiftKey && key === 'j'\) \{\n[\s\S]*?jumpNextAttention\(\)/)
  })
})

describe('Cmd+J attention navigation', () => {
  const oc = (name: string, extra: Partial<ReviewTarget> = {}): ReviewTarget => ({ target_name: `${name}:oc`, window_label: name, block_id: `oc-${name}`, app: 'opencode', state: 'idle', delivery_mode: 'opencode-http', ...extra })
  const agy = (name: string, extra: Partial<ReviewTarget> = {}): ReviewTarget => ({ target_name: `${name}:agy`, window_label: name, block_id: `agy-${name}`, app: 'antigravity', state: 'idle', delivery_mode: 'agy-acp', ...extra })
  const worker = (id: string, extra: Partial<WorkerSession> = {}): WorkerSession => ({ session_id: id, bead: 'bd-x', title: id, active: false, session_url: `https://board.example/session/${id}`, ...extra })

  function groups(targets: { web: ReviewTarget[]; agy: ReviewTarget[]; unread: string[] }): RepoGroup[] {
    const peers = new Map(targets.agy.map((a) => [a.window_label, a]))
    return buildRepoGroups({
      web: targets.web,
      loneAgy: [],
      cfHarness: [],
      remotePoolGroups: [],
      agyPeer: (name) => peers.get(name.split(':')[0]),
      leadRow: (name) => ({ slug: name, lead: name, repo: name.split(':')[0], state: 'idle', receipt_age: '1m', active_workers_estimate: false, stale_workers: 0, is_stale: false, current: null }) as unknown as LeadRow,
      unreadTargets: new Set(targets.unread),
    })
  }

  it('orders needs-you before unread and keeps sidebar order within a tier', () => {
    const g = groups({
      web: [oc('a', { needs_attention: 'question' }), oc('b'), oc('c', { workers: [worker('w1', { needs_attention: 'permission' })] })],
      agy: [agy('a'), agy('b')],
      unread: ['b:agy', 'b:oc'],
    })
    const stops = attentionStops(g)
    assert.deepEqual(stops.map((s) => [s.targetName, s.attention]), [
      ['a:oc', 'needs-you'],
      ['worker:w1', 'needs-you'],
      ['b:agy', 'unread'],
      ['b:oc', 'unread'],
    ])
  })
  it('advances to the next stop and wraps; starts at the first needs-you when the current pane is not a stop', () => {
    const g = groups({ web: [oc('a', { needs_attention: 'question' }), oc('b')], agy: [agy('a'), agy('b', { state: 'idle' })], unread: ['b:agy'] })
    assert.equal(nextAttentionStop(g, null)?.targetName, 'a:oc')
    assert.equal(nextAttentionStop(g, 'a:oc')?.targetName, 'b:agy')
    assert.equal(nextAttentionStop(g, 'b:agy')?.targetName, 'a:oc', 'wraps')
    assert.equal(nextAttentionStop(g, 'elsewhere')?.targetName, 'a:oc')
    assert.equal(nextAttentionStop(groups({ web: [oc('a')], agy: [], unread: [] }), 'a:oc'), null)
  })
  it('is bound to mod+J while the live inbox owns bare j, and reuses the sidebar repo groups', () => {
    const src = read('../src/App.tsx')
    const inbox = read('../src/inbox/UnifiedInboxView.tsx')
    const mod = src.indexOf("if (mod && !e.shiftKey && key === 'j')")
    assert.ok(mod > 0, 'the shell keydown binds mod+J')
    assert.match(src, /if \(mod && !e\.shiftKey && key === 'j'\) \{\n[\s\S]*?jumpNextAttention\(\)/)
    assert.ok(
      !src.includes("e.key === 'j' || e.key === 'ArrowDown'"),
      'the shell keydown no longer steps the Needs list itself',
    )
    // The live Needs Decision list owns bare j/k; it yields to mod/ctrl/alt so mod+J stays attention nav.
    assert.match(inbox, /event\.defaultPrevented \|\| event\.metaKey \|\| event\.ctrlKey \|\| event\.altKey/)
    assert.ok(
      inbox.indexOf("key === 'j' || key === 'arrowdown' || key === ']'") > 0,
      'the live inbox binds bare j as skip/next',
    )
    assert.match(src, /const stop = nextAttentionStop\(repoGroups, current\)/)
    assert.match(src, /buildRepoGroups\(\{\s*web: model\.web,[\s\S]*?unreadTargets: notifications\.unreadTargets,/)
  })
})
