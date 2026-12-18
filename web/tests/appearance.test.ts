/**
 * Appearance preference (colour scheme + pane tint): normalisation, persistence on the device,
 * and the DOM attributes every scheme-scoped rule keys off. Mirrors the transcript-size tests.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE,
  applyAppearanceToDom,
  hasExplicitScheme,
  loadAppearance,
  normalizeAppearance,
  saveAppearance,
} from '../src/hooks/appearance.ts'
import { DEFAULT_SCHEME, SCHEMES, TINT_LEVELS, type PaneTint, type SchemeName } from '../src/lib/schemes.ts'

const memory = () => {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    dump: () => Object.fromEntries(map),
  }
}

const root = () => ({ dataset: {} as Record<string, string> }) as unknown as HTMLElement

describe('appearance preference', () => {
  it('defaults to catppuccin / subtle and falls back on anything unknown', () => {
    assert.deepEqual(DEFAULT_APPEARANCE, { scheme: 'catppuccin', paneTint: 'subtle' })
    assert.deepEqual(normalizeAppearance(undefined), DEFAULT_APPEARANCE)
    assert.deepEqual(normalizeAppearance('vivid'), DEFAULT_APPEARANCE)
    assert.deepEqual(normalizeAppearance({ scheme: 'nope', paneTint: 'loud' }), DEFAULT_APPEARANCE)
    assert.deepEqual(normalizeAppearance({ scheme: ' Catppuccin ', paneTint: 'Strong' }), { scheme: 'catppuccin', paneTint: 'strong' })
    assert.deepEqual(normalizeAppearance({ scheme: 'Midnight', paneTint: 'strong' }), { scheme: 'midnight', paneTint: 'strong' })
    for (const scheme of SCHEMES) assert.equal(normalizeAppearance({ scheme }).scheme, scheme as SchemeName)
    for (const level of TINT_LEVELS) assert.equal(normalizeAppearance({ paneTint: level.id }).paneTint, level.id as PaneTint)
  })

  it('saves and loads per device, and ignores a corrupt stored value', () => {
    const store = memory()
    assert.deepEqual(loadAppearance(store), DEFAULT_APPEARANCE, 'a fresh device starts at the default')
    saveAppearance({ scheme: 'vivid', paneTint: 'off' }, store)
    assert.deepEqual(loadAppearance(store), { scheme: 'vivid', paneTint: 'off' })
    assert.deepEqual(store.dump(), { [APPEARANCE_STORAGE_KEY]: JSON.stringify({ scheme: 'vivid', paneTint: 'off' }) })
    store.setItem(APPEARANCE_STORAGE_KEY, '{not json')
    assert.deepEqual(loadAppearance(store), DEFAULT_APPEARANCE, 'a corrupt value falls back to the default')
    // One device's storage never leaks into another's.
    assert.deepEqual(loadAppearance(memory()), DEFAULT_APPEARANCE)
  })

  it('detects an explicit stored scheme choice, ignoring missing, tint-only, invalid or corrupt values', () => {
    const store = memory()
    assert.equal(hasExplicitScheme(store), false)
    store.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ paneTint: 'strong' }))
    assert.equal(hasExplicitScheme(store), false)
    store.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ scheme: 'nord' }))
    assert.equal(hasExplicitScheme(store), true)
    store.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ scheme: ' Catppuccin ', paneTint: 'off' }))
    assert.equal(hasExplicitScheme(store), true)
    store.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ scheme: 'bogus' }))
    assert.equal(hasExplicitScheme(store), false)
    store.setItem(APPEARANCE_STORAGE_KEY, '{not json')
    assert.equal(hasExplicitScheme(store), false)
    store.setItem(APPEARANCE_STORAGE_KEY, '')
    assert.equal(hasExplicitScheme(store), false)
  })

  it('applies data-scheme and data-pane-tint to the root, normalised', () => {
    const el = root()
    assert.deepEqual(applyAppearanceToDom({ scheme: 'high-contrast', paneTint: 'strong' }, el), { scheme: 'high-contrast', paneTint: 'strong' })
    assert.deepEqual(el.dataset, { scheme: 'high-contrast', paneTint: 'strong' })
    applyAppearanceToDom({ scheme: 'nope' as SchemeName, paneTint: 'x' as PaneTint }, el)
    assert.deepEqual(el.dataset, { scheme: 'catppuccin', paneTint: 'subtle' })
  })

  it('the default scheme is the :root block, and calm is no longer the default', () => {
    for (const file of ['primitives', 'surfaces']) {
      const css = readFileSync(new URL(`../src/schemes/${file}.css`, import.meta.url), 'utf8')
      assert.match(css, new RegExp(`:root,\\n\\[data-scheme='${DEFAULT_SCHEME}'\\] \\{`), `${file}: :root must share the ${DEFAULT_SCHEME} block`)
      // The only :root block is the default scheme's (a second one would paint over the default).
      assert.equal(css.match(/^:root\b/gm)?.length, 1, `${file}: exactly one :root block`)
      assert.doesNotMatch(css, /^:root\s*\{/m, `${file}: the :root block must be shared with [data-scheme]`)
      for (const other of SCHEMES.filter((n) => n !== DEFAULT_SCHEME)) {
        assert.doesNotMatch(css, new RegExp(`^:root\\s*,\\s*\\n\\[data-scheme='${other}'\\]`, 'm'), `${file}: :root must not select ${other}`)
      }
    }
    assert.equal(DEFAULT_SCHEME, 'catppuccin')
  })
  it('every scheme and tint level has a rule on the root, so the attribute never paints nothing', () => {
    const primitives = readFileSync(new URL('../src/schemes/primitives.css', import.meta.url), 'utf8')
    const surfaces = readFileSync(new URL('../src/schemes/surfaces.css', import.meta.url), 'utf8')
    const pane = readFileSync(new URL('../src/schemes/pane.css', import.meta.url), 'utf8')
    for (const scheme of SCHEMES) {
      assert.match(primitives, new RegExp(`\\[data-scheme='${scheme}'\\] \\{`), `${scheme}: no primitives block`)
      assert.match(surfaces, new RegExp(`\\[data-scheme='${scheme}'\\] \\{`), `${scheme}: no surfaces block`)
    }
    for (const level of TINT_LEVELS) assert.match(pane, new RegExp(`\\[data-pane-tint='${level.id}'\\] \\{ --tint-level: [\\d.]+; \\}`))
    assert.match(pane, /:root,\n\[data-pane-tint='subtle'\] \{ --tint-level: 1; \}/, 'subtle must be the root default')
  })
})

/**
 * The inline pre-paint script in index.html applies a stored scheme before the app hydrates,
 * so a device that chose a non-default scheme never sees the default flash first.
 */
describe('pre-paint script', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  // The first inline block: everything between the bare <script> opener and the closer that
  // ends it (the module tag that boots the app comes after, with its own attributes).
  const open = html.indexOf('<script>')
  const close = html.indexOf('</script>', open)
  const script = open >= 0 && close >= 0 ? html.slice(open + '<script>'.length, close) : ''
  const run = (stored: string | null) => {
    const ds: Record<string, string> = {}
    const get = (el: unknown, name: string) => (el === rootEl && name.startsWith('--') ? '' : '')
    const rootEl = { dataset: ds }
    const store = { getItem: (k: string) => (k === 'amaryl:appearance' && stored !== null ? stored : null) }
    const fn = new Function('document', 'localStorage', 'getComputedStyle', script)
    fn({ documentElement: rootEl }, store, get)
    return ds
  }
  it('sits in <head>, is inline (no src), comes before the module entry and the root div, and has no literal colour', () => {
    assert.ok(script.trim().length > 0, 'index.html has no inline script')
    const head = html.slice(0, html.indexOf('</head>'))
    assert.ok(head.includes(script), 'the script must run from <head>, before the body paints')
    assert.ok(html.indexOf(script) < html.indexOf('id="root"'))
    assert.ok(html.indexOf(script) < html.indexOf('/src/main.tsx'))
    assert.match(script, /amaryl:appearance/)
    assert.doesNotMatch(script, /#[0-9a-fA-F]{3,8}\b|rgba?\(|oklch\(/)
  })
  it('applies a stored choice, and leaves the root untouched when nothing valid is stored', () => {
    assert.deepEqual(run('{"scheme":"vivid","paneTint":"off"}'), { scheme: 'vivid', paneTint: 'off' })
    assert.deepEqual(run('{"scheme":"Catppuccin","paneTint":"strong"}'), { scheme: 'catppuccin', paneTint: 'strong' })
    for (const bad of [null, '', '{not json', '{"scheme":"nope","paneTint":"loud"}', '[]']) {
      assert.deepEqual(run(bad), {}, `stored ${JSON.stringify(bad)} must not set an attribute`)
    }
  })
  it('agrees with the app normaliser on every scheme and tint level', () => {
    for (const scheme of SCHEMES) assert.equal(run(JSON.stringify({ scheme })).scheme, scheme)
    for (const level of TINT_LEVELS) assert.equal(run(JSON.stringify({ paneTint: level.id })).paneTint, level.id)
  })
})
