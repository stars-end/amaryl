/**
 * Scheme contrast gate: every scheme x pane-tint level x sample repo hue, measured on the
 * composites the browser paints (src/schemes/pane.css mirrors these formulas).
 *
 *   body and header text >= 4.5:1 on the tinted header and the washed pane body
 *   muted text (title, meta) >= 3:1
 *
 * Also pins the token layer: every scheme defines the full primitive set, and `calm` is the
 * original palette so the default scheme paints what shipped before the scheme layer existed.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { composite, contrast, hexToRgb, mixInOklch, oklchToRgb, rgbToOklch, type Oklch, type Rgb } from '../src/lib/color.ts'
import { SCHEMES, TINT_LEVELS, PANE_TINT_L, PANE_TINT_C, PANE_WASH_RATIO, parseSchemes, REPO_SAMPLE_HUES } from '../src/lib/schemes.ts'

const css = readFileSync(new URL('../src/schemes/primitives.css', import.meta.url), 'utf8')
  + readFileSync(new URL('../src/schemes/surfaces.css', import.meta.url), 'utf8')
const parsed = parseSchemes(css)

const tintOf = (hue: number): Oklch => ({ l: PANE_TINT_L, c: PANE_TINT_C, h: hue })

/** The header strip: the repo tint at the given alpha over the pane body surface (what the browser composites). */
function headerRgb(scheme: Record<string, string>, alpha: number, hue: number): Rgb {
  return composite(oklchToRgb(tintOf(hue)), alpha, hexToRgb(scheme['--s1']))
}

/** The pane body wash: color-mix(in oklch, tint p%, surface) as the browser interpolates it. */
function bodyRgb(scheme: Record<string, string>, level: number, hue: number): Rgb {
  const p = Number(scheme['--tint-strength']) * level * PANE_WASH_RATIO
  const base = rgbToOklch(hexToRgb(scheme['--s1']))
  return mixInOklch(tintOf(hue), p, base)
}

describe('scheme files', () => {
  it('every scheme declares the full primitive set', () => {
    for (const name of SCHEMES) {
      const s = parsed[name]
      assert.ok(s, `scheme ${name} is not declared`)
      for (const v of REQUIRED) assert.ok(s[v], `${name} is missing ${v}`)
    }
  })
  it('the default scheme is calm and every primitive resolves on :root without data-scheme', () => {
    assert.match(css, /:root,\s*\[data-scheme='calm'\] \{/)
    const s = parsed.calm
    // The values the app shipped before the scheme layer (tokens.css literals), to the hex.
    assert.equal(s['--s1'], '#0e0b0f')
    assert.equal(s['--s3'], '#141116')
    assert.equal(s['--t1'], '#f4f2f4')
    assert.equal(s['--t2'], '#aaaaaa')
    assert.equal(s['--t3'], '#96909b')
    assert.equal(s['--c-accent'], '#8835df')
    assert.equal(s['--c-attention'], '#f3bd60')
    assert.equal(s['--c-live'], '#28c840')
    assert.equal(s['--c-danger'], '#f26064')
  })
  it('a scheme primitive never references another variable (so nothing can shadow it)', () => {
    for (const name of SCHEMES) {
      for (const [k, v] of Object.entries(parsed[name])) assert.doesNotMatch(v, /var\(/, `${name} ${k}`)
    }
  })
})

describe('WCAG contrast on tinted panes', () => {
  for (const name of SCHEMES) {
    const s = parsed[name]
    it(`${name}: body text >= 4.5:1 and muted text >= 3:1 on every tinted surface`, () => {
      for (const level of TINT_LEVELS.map((t) => t.level)) {
        for (const hue of REPO_SAMPLE_HUES) {
          const header = headerRgb(s, Number(s['--tint-strength']) * level, hue)
          const body = bodyRgb(s, level, hue)
          for (const [label, fg] of [['--t1', s['--t1']], ['--t2', s['--t2']]] as const) {
            const ch = contrast(hexToRgb(fg), header)
            const cb = contrast(hexToRgb(fg), body)
            assert.ok(ch >= 4.5, `${name} tint=${level} hue=${hue} ${label} on header ${ch.toFixed(2)}:1 < 4.5`)
            assert.ok(cb >= 4.5, `${name} tint=${level} hue=${hue} ${label} on body ${cb.toFixed(2)}:1 < 4.5`)
          }
          const m = contrast(hexToRgb(s['--t3']), header)
          const mb = contrast(hexToRgb(s['--t3']), body)
          assert.ok(m >= 3, `${name} tint=${level} hue=${hue} --t3 on header ${m.toFixed(2)}:1 < 3`)
          assert.ok(mb >= 3, `${name} tint=${level} hue=${hue} --t3 on body ${mb.toFixed(2)}:1 < 3`)
        }
      }
    })
  }
})

const REQUIRED = [
  '--s0', '--s1', '--s2', '--s3', '--s4', '--s5',
  '--t1', '--t2', '--t3', '--t4',
  '--line', '--line-strong',
  '--c-accent', '--c-accent-hover', '--c-attention', '--c-live', '--c-danger',
  '--tint-strength', '--divider-strength', '--divider-w',
  '--line-pane', '--surface-sidebar', '--c-info',
]
