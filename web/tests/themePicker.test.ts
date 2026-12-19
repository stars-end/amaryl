/**
 * Theme picker + per-column scheme overrides: scheme metadata, slot persistence in the
 * layout document, the one-click distinct preset, the column submenu, and the markup wiring.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  DEFAULT_SCHEME,
  DISTINCT_COLUMN_THEMES,
  SCHEME_LABELS,
  SCHEMES,
  TINT_LABELS,
  normalizeScheme,
  parseSchemes,
} from '../src/lib/schemes.ts'
import {
  applyDefaultColumnThemes,
  cleanLayout,
  cleanSlot,
  cleanSlotTheme,
  clearColumnThemes,
  clearDefaultColumnThemes,
  defaultLayout,
  distinctColumnThemesActive,
  emptySlot,
  hasColumnThemeChoice,
  makeSlot,
  setSlotTheme,
  toggleDistinctColumnThemes,
  type PaneSlot,
  type SlotsLayout,
} from '../src/sessions/paneSlots.ts'
import { cleanProfiles, defaultProfiles, serializeProfiles, withProfile } from '../src/sessions/layoutProfiles.ts'
import { initialSlotState, slots } from '../src/sessions/slotReducer.ts'
import { paneMenuItems } from '../src/sessions/paneMenu.ts'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

const four = (themes: Array<string | undefined> = []): SlotsLayout => ({
  ...defaultLayout(),
  visible: 4,
  slots: ['alpha:oc', 'beta:agy', 'gamma:oc', 'delta:agy'].map((name, i) =>
    makeSlot(name, `agy-acp://${name}`, undefined, themes[i] as PaneSlot['theme']),
  ),
})

describe('new stock schemes', () => {
  it('registers Tokyo Night, Nord and Light alongside the existing palettes', () => {
    for (const name of ['tokyo-night', 'nord', 'light'] as const) {
      assert.ok((SCHEMES as readonly string[]).includes(name), `${name} missing from SCHEMES`)
      assert.equal(normalizeScheme(name), name)
      assert.ok(SCHEME_LABELS[name], `${name} missing a label`)
    }
    assert.equal(SCHEME_LABELS['tokyo-night'], 'Tokyo Night')
    assert.equal(SCHEME_LABELS.nord, 'Nord')
    assert.equal(SCHEME_LABELS.light, 'Light')
    assert.equal(DEFAULT_SCHEME, 'catppuccin')
    assert.equal(new Set(DISTINCT_COLUMN_THEMES).size, 4)
    assert.ok(TINT_LABELS.off && TINT_LABELS.subtle && TINT_LABELS.strong)
  })

  it('declares full primitive and surface blocks for every scheme, and Light opts into color-scheme: light', () => {
    const primitives = read('../src/schemes/primitives.css')
    const surfaces = read('../src/schemes/surfaces.css')
    const parsed = parseSchemes(primitives + surfaces)
    for (const name of SCHEMES) {
      assert.ok(parsed[name]?.['--s1'], `${name} missing primitive block`)
      assert.ok(parsed[name]?.['--surface-sidebar'], `${name} missing surface block`)
      assert.match(primitives, new RegExp(`\\[data-scheme='${name}'\\] \\{`))
      assert.match(surfaces, new RegExp(`\\[data-scheme='${name}'\\] \\{`))
    }
    assert.match(primitives, /\[data-scheme='light'\] \{\s*color-scheme: light;/)
    // Every scheme alias is re-declared on scoped scheme elements so a column override never leaks.
    const tokens = read('../src/tokens.css')
    assert.match(tokens, /\[data-scheme\] \{/)
    assert.match(tokens, /\[data-scheme\] \{[\s\S]*?--background: var\(--s1\);/)
    assert.match(tokens, /\[data-scheme\] \{[\s\S]*?--color-composer: var\(--surface-composer\);/)
  })

  it('pre-paint script and Cmd+K commands cover every scheme', () => {
    const html = read('../index.html')
    for (const name of SCHEMES) assert.ok(html.includes(`'${name}'`), `pre-paint list missing ${name}`)
    const app = read('../src/App.tsx')
    assert.match(app, /label: `Theme: \$\{SCHEME_LABELS\[scheme\]\}`/)
    assert.match(app, /for \(const scheme of SCHEMES\)/)
    for (const name of ['tokyo-night', 'nord', 'light']) assert.ok(SCHEME_LABELS[name as keyof typeof SCHEME_LABELS])
  })
})

describe('per-column theme persistence', () => {
  it('cleans and keeps a valid slot theme, drops an unknown one, and keeps the theme on an empty column', () => {
    assert.equal(cleanSlotTheme('Nord'), 'nord')
    assert.equal(cleanSlotTheme('nope'), undefined)
    assert.equal(cleanSlotTheme(undefined), undefined)
    assert.deepEqual(cleanSlot({ targetName: 'alpha:oc', url: '/session/x', theme: 'midnight' }, 0), {
      kind: 'opencode',
      targetName: 'alpha:oc',
      url: '/session/x',
      theme: 'midnight',
    })
    assert.equal('theme' in cleanSlot({ targetName: 'alpha:oc', url: '/session/x', theme: 'bogus' }, 0), false)
    assert.equal(cleanSlot({ targetName: '', theme: 'nord' }, 0).theme, 'nord')
    assert.equal('theme' in cleanSlot({ targetName: '' }, 0), false)
  })

  it('round-trips a theme inside the saved layout profile document', () => {
    const layout = four(['nord', undefined, 'tokyo-night', 'light'])
    const doc = withProfile(defaultProfiles(), 'ultrawide', layout)
    const restored = cleanProfiles(JSON.parse(serializeProfiles(doc)))
    assert.deepEqual(restored.profiles.ultrawide.slots.map((s) => s.theme), ['nord', undefined, 'tokyo-night', 'light'])
    assert.equal(cleanLayout(JSON.parse(serializeProfiles(layout))).slots[0].theme, 'nord')
  })

  it('sets and clears one column without touching the others', () => {
    const base = four()
    const next = setSlotTheme(base, 1, 'nord')
    assert.equal(next.slots[1].theme, 'nord')
    assert.equal(next.slots[0].theme, undefined)
    assert.equal(next.slots[2].theme, undefined)
    assert.equal(setSlotTheme(next, 1, 'nord'), next, 'setting the same theme is a no-op')
    const cleared = setSlotTheme(next, 1, null)
    assert.equal('theme' in cleared.slots[1], false)
  })

  it('toggles the distinct theme per column preset across all four slots', () => {
    const on = toggleDistinctColumnThemes(four())
    assert.deepEqual(on.slots.map((s) => s.theme), [...DISTINCT_COLUMN_THEMES])
    assert.equal(new Set(on.slots.map((s) => s.theme)).size, 4)
    assert.equal(distinctColumnThemesActive(on), true)
    const off = toggleDistinctColumnThemes(on)
    assert.equal(off.slots.every((s) => !s.theme), true)
    assert.equal(distinctColumnThemesActive(off), false)
  })

  it('column theme survives session replacement, back, close and heal-style empty slots in the reducer', () => {
    let st = initialSlotState(four())
    st = slots(st, { type: 'theme', slot: 1, theme: 'nord' })
    assert.equal(st.layout.slots[1].theme, 'nord')
    st = slots(st, { type: 'place', slot: 1, session: { sessionId: 'omega:oc', url: '/session/y' }, now: 1 })
    assert.equal(st.layout.slots[1].theme, 'nord', 'replacing the session keeps the column theme')
    st = slots(st, { type: 'back', slot: 1, now: 2 })
    assert.equal(st.layout.slots[1].theme, 'nord')
    st = slots(st, { type: 'close', slot: 1 })
    assert.equal(st.layout.slots[1].theme, 'nord')
    st = slots(st, { type: 'theme', slot: 1, theme: null })
    assert.equal('theme' in st.layout.slots[1], false)
    st = slots(st, { type: 'theme-distinct' })
    assert.deepEqual(st.layout.slots.map((s) => s.theme), [...DISTINCT_COLUMN_THEMES])
    st = slots(st, { type: 'theme-distinct' })
    assert.equal(st.layout.slots.every((s) => !s.theme), true)
  })

  it('emptySlot carries an optional column theme', () => {
    assert.equal(emptySlot(0, 'nord').theme, 'nord')
    assert.equal('theme' in emptySlot(0), false)
  })
})

describe('default distinct theme per column', () => {
  it('assigns the four preset palettes to an untouched multi-column desktop layout', () => {
    const on = applyDefaultColumnThemes(four(), true)
    assert.deepEqual(on.slots.map((s) => s.theme), [...DISTINCT_COLUMN_THEMES])
    assert.deepEqual([...DISTINCT_COLUMN_THEMES], ['catppuccin', 'tokyo-night', 'nord', 'midnight'])
    assert.equal(on.themeChoice, 'default')
    assert.equal(hasColumnThemeChoice(on), true)
    assert.equal(distinctColumnThemesActive(on), true)
  })

  it('never overrides phone/single-slot layouts or explicit uniform and per-column choices', () => {
    const base = four()
    const single = { ...base, visible: 1 as const }
    assert.equal(applyDefaultColumnThemes(single, true), single)
    assert.equal(applyDefaultColumnThemes(base, false), base)
    const uniform = clearColumnThemes(four())
    assert.equal(uniform.themeChoice, 'uniform')
    assert.equal(uniform.slots.every((s) => !s.theme), true)
    assert.equal(applyDefaultColumnThemes(uniform, true), uniform)
    const custom = setSlotTheme(four(), 1, 'nord')
    assert.equal(custom.themeChoice, 'custom')
    assert.equal(applyDefaultColumnThemes(custom, true), custom)
  })

  it('toggling the preset off from the default persists uniform so the default cannot come back', () => {
    const on = applyDefaultColumnThemes(four(), true)
    const off = toggleDistinctColumnThemes(on)
    assert.equal(off.themeChoice, 'uniform')
    assert.equal(off.slots.every((s) => !s.theme), true)
    assert.equal(applyDefaultColumnThemes(off, true), off)
    const again = toggleDistinctColumnThemes(off)
    assert.equal(again.themeChoice, 'distinct')
    assert.deepEqual(again.slots.map((s) => s.theme), [...DISTINCT_COLUMN_THEMES])
  })

  it('an explicit global scheme clears only default-assigned columns, never explicit column choices', () => {
    const def = applyDefaultColumnThemes(four(), true)
    const cleared = clearDefaultColumnThemes(def)
    assert.equal(cleared.themeChoice, 'uniform')
    assert.equal(cleared.slots.every((s) => !s.theme), true)
    assert.equal(applyDefaultColumnThemes(cleared, true), cleared)

    const custom = setSlotTheme(def, 1, 'nord')
    assert.equal(custom.themeChoice, 'custom')
    assert.deepEqual(custom.themeOverrides, [1])
    const afterPick = clearDefaultColumnThemes(custom)
    assert.deepEqual(afterPick.slots.map((s) => s.theme), [undefined, 'nord', undefined, undefined])
    assert.deepEqual(afterPick.themeOverrides, [1])
    assert.equal(afterPick.themeChoice, 'custom')
    assert.equal(clearDefaultColumnThemes(afterPick), afterPick)

    const explicitDistinct = toggleDistinctColumnThemes(toggleDistinctColumnThemes(def))
    assert.equal(explicitDistinct.themeChoice, 'distinct')
    assert.equal(clearDefaultColumnThemes(explicitDistinct), explicitDistinct)
  })

  it('clears per-column overrides to uniform and round-trips themeChoice through storage', () => {
    const mixed = setSlotTheme(applyDefaultColumnThemes(four(), true), 1, 'light')
    assert.equal(mixed.themeChoice, 'custom')
    const cleared = clearColumnThemes(mixed)
    assert.equal(cleared.themeChoice, 'uniform')
    assert.equal(cleared.slots.every((s) => !s.theme), true)
    assert.equal(cleanLayout(JSON.parse(serializeProfiles(cleared))).themeChoice, 'uniform')
    const def = cleanLayout(JSON.parse(serializeProfiles(applyDefaultColumnThemes(four(), true))))
    assert.equal(def.themeChoice, 'default')
    assert.deepEqual(def.slots.map((s) => s.theme), [...DISTINCT_COLUMN_THEMES])
  })

  it('reducer applies the default preset and clears only default on an explicit global pick', () => {
    let st = initialSlotState(four())
    st = slots(st, { type: 'theme-default', eligible: true })
    assert.equal(st.layout.themeChoice, 'default')
    assert.deepEqual(st.layout.slots.map((s) => s.theme), [...DISTINCT_COLUMN_THEMES])
    let explicit = slots(st, { type: 'theme', slot: 1, theme: 'nord' })
    explicit = slots(explicit, { type: 'theme-clear-default' })
    assert.equal(explicit.layout.themeChoice, 'custom')
    assert.equal(explicit.layout.slots[1].theme, 'nord')
    st = slots(st, { type: 'theme-clear-default' })
    assert.equal(st.layout.slots.every((s) => !s.theme), true)
    assert.equal(st.layout.themeChoice, 'uniform')
    assert.equal(applyDefaultColumnThemes(st.layout, true), st.layout)
    st = slots(st, { type: 'theme-uniform' })
    assert.equal(st.layout.themeChoice, 'uniform')
  })
})

describe('column theme menu and markup wiring', () => {
  it('PaneOverflowMenu offers a Column theme submenu with Match global and every scheme', () => {
    const items = paneMenuItems({ slot: 1, slotCount: 4, onSetTheme: () => {} })
    const item = items.find((i) => i.id === 'column-theme')
    assert.ok(item, 'column-theme row missing')
    assert.equal(item.label, 'Column theme')
    const labels = item.children?.map((c) => c.label) ?? []
    assert.equal(labels[0], 'Match global')
    for (const name of SCHEMES) assert.ok(labels.includes(SCHEME_LABELS[name]), `${name} missing from submenu`)
    assert.equal(item.children?.[0].checked, true)
    const nord = paneMenuItems({ slot: 1, onSetTheme: () => {}, theme: 'nord' }).find((i) => i.id === 'column-theme')
    assert.equal(nord?.children?.find((c) => c.label === 'Nord')?.checked, true)
    assert.equal(nord?.children?.find((c) => c.label === 'Match global')?.checked, false)
  })

  it('wires data-scheme onto every pane frame and mounts the picker in the desktop and phone top bars', () => {
    const canvas = read('../src/sessions/SessionCanvas.tsx')
    assert.match(canvas, /data-scheme=\{columnTheme \|\| undefined\}/)
    assert.match(canvas, /const columnTheme = panes\.slots\[index\]\?\.theme/)
    const toolbars = canvas.match(/<ThemePicker/g) ?? []
    assert.ok(toolbars.length >= 2, 'desktop toolbar and phone bar both render ThemePicker')
    const picker = read('../src/shell/ThemePicker.tsx')
    assert.match(picker, /from 'lucide-react'/)
    assert.match(picker, /Palette/)
    assert.match(picker, /DropdownMenu/)
    assert.match(picker, /data-scheme=\{scheme\}/)
    assert.match(picker, /Distinct theme per column/)
    // The popup opens opaque (no inherited fade-in) and above the docked rail.
    assert.match(picker, /data-\[state=open\]:animate-none/)
    assert.match(picker, /data-\[state=closed\]:animate-none/)
    assert.match(picker, /z-\[100\]/)
    const settings = read('../src/shell/SettingsDialog.tsx')
    assert.match(settings, /SCHEME_LABELS, SCHEMES, TINT_LABELS, TINT_LEVELS/)
    const bits = read('../src/sessions/PaneChromeBits.tsx')
    assert.match(bits, /ThemeSwatch scheme=\{c\.value as SchemeName\}/)
    assert.match(bits, /data-theme=\{c\.value\}/)
  })

  it('omits the Distinct theme per column toggle on phone and when only one slot is visible', () => {
    const canvas = read('../src/sessions/SessionCanvas.tsx')
    const mounts = [...canvas.matchAll(/<ThemePicker[\s\S]*?\/>/g)].map((m) => m[0])
    assert.equal(mounts.length, 2, 'desktop toolbar and phone bar each mount the picker')
    const withToggle = mounts.filter((m) => m.includes('onToggleDistinctThemes'))
    assert.equal(withToggle.length, 1, 'only the desktop picker offers the column preset')
    assert.match(withToggle[0], /!isPhone && panes\.layout\.visible > 1 \? panes\.toggleDistinctColumnThemes : undefined/)
    const app = read('../src/App.tsx')
    const appPicker = /<ThemePicker[\s\S]*?\/>/.exec(app)?.[0] ?? ''
    assert.ok(appPicker, 'App phone bar mounts the picker')
    assert.doesNotMatch(appPicker, /onToggleDistinctThemes/)
    assert.doesNotMatch(appPicker, /distinctThemes=/)
  })
})
