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
  loadAppearance,
  normalizeAppearance,
  saveAppearance,
} from '../src/hooks/appearance.ts'
import { SCHEMES, TINT_LEVELS, type PaneTint, type SchemeName } from '../src/lib/schemes.ts'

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
  it('defaults to calm / subtle and falls back on anything unknown', () => {
    assert.deepEqual(DEFAULT_APPEARANCE, { scheme: 'calm', paneTint: 'subtle' })
    assert.deepEqual(normalizeAppearance(undefined), DEFAULT_APPEARANCE)
    assert.deepEqual(normalizeAppearance('vivid'), DEFAULT_APPEARANCE)
    assert.deepEqual(normalizeAppearance({ scheme: 'nope', paneTint: 'loud' }), DEFAULT_APPEARANCE)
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

  it('applies data-scheme and data-pane-tint to the root, normalised', () => {
    const el = root()
    assert.deepEqual(applyAppearanceToDom({ scheme: 'high-contrast', paneTint: 'strong' }, el), { scheme: 'high-contrast', paneTint: 'strong' })
    assert.deepEqual(el.dataset, { scheme: 'high-contrast', paneTint: 'strong' })
    applyAppearanceToDom({ scheme: 'nope' as SchemeName, paneTint: 'x' as PaneTint }, el)
    assert.deepEqual(el.dataset, { scheme: 'calm', paneTint: 'subtle' })
  })

  it('every scheme and tint level has a rule on the root, so the attribute never paints nothing', () => {
    const primitives = readFileSync(new URL('../src/schemes/primitives.css', import.meta.url), 'utf8')
    const surfaces = readFileSync(new URL('../src/schemes/surfaces.css', import.meta.url), 'utf8')
    const pane = readFileSync(new URL('../src/schemes/pane.css', import.meta.url), 'utf8')
    for (const scheme of SCHEMES) {
      if (scheme === 'calm') continue // calm is the :root default block
      assert.match(primitives, new RegExp(`\\[data-scheme='${scheme}'\\] \\{`), `${scheme}: no primitives block`)
      assert.match(surfaces, new RegExp(`\\[data-scheme='${scheme}'\\] \\{`), `${scheme}: no surfaces block`)
    }
    for (const level of TINT_LEVELS) assert.match(pane, new RegExp(`\\[data-pane-tint='${level.id}'\\] \\{ --tint-level: [\\d.]+; \\}`))
    assert.match(pane, /:root,\n\[data-pane-tint='subtle'\] \{ --tint-level: 1; \}/, 'subtle must be the root default')
  })
})
