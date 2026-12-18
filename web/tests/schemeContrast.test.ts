/**
 * Scheme contrast gate: every scheme x pane-tint level x sample repo hue, measured on the
 * composites the browser paints (src/schemes/pane.css mirrors these formulas).
 *
 *   body and header text >= 4.5:1 on the tinted header and the washed pane body
 *   muted text (title, meta) >= 3:1
 *   text on a filled accent control (buttons, pills, badges; rest and hover fill) >= 4.5:1
 *   every neighbouring pair of 4x1 headers clears an OKLCH delta
 *
 * Also pins the token layer: every scheme defines the full primitive set, and `calm` is the
 * original palette so the default scheme paints what shipped before the scheme layer existed.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { composite, contrast, hexToRgb, mixInOklch, oklchToRgb, rgbToOklch, type Oklch, type Rgb } from '../src/lib/color.ts'
import { DEFAULT_SCHEME, SCHEMES, TINT_LEVELS, PANE_TINT_L, PANE_TINT_C, PANE_WASH_RATIO, HEADER_DELTA, ELEVATION_SURFACES, parseSchemes, REPO_SAMPLE_HUES } from '../src/lib/schemes.ts'

const css = readFileSync(new URL('../src/schemes/primitives.css', import.meta.url), 'utf8')
  + readFileSync(new URL('../src/schemes/surfaces.css', import.meta.url), 'utf8')
const parsed = parseSchemes(css)

const tokens = readFileSync(new URL('../src/tokens.css', import.meta.url), 'utf8')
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
  it('covers the stock schemes: Catppuccin, Calm, Vivid, Midnight, High-Contrast, Tokyo Night, Nord and Light', () => {
    assert.deepEqual([...SCHEMES], ['catppuccin', 'calm', 'vivid', 'midnight', 'high-contrast', 'tokyo-night', 'nord', 'light'])
  })
  it('every scheme declares the full primitive set', () => {
    for (const name of SCHEMES) {
      const s = parsed[name]
      assert.ok(s, `scheme ${name} is not declared`)
      for (const v of REQUIRED) assert.ok(s[v], `${name} is missing ${v}`)
    }
  })
  it('the default scheme is catppuccin and every primitive resolves on :root without data-scheme', () => {
    assert.match(css, /:root,\s*\[data-scheme='catppuccin'\] \{/)
    assert.doesNotMatch(css, /:root,\s*\[data-scheme='calm'\]/, 'calm is no longer the :root default')
    const cat = parsed[DEFAULT_SCHEME]
    // Catppuccin Mocha, the official palette values.
    assert.equal(cat['--s1'], '#1e1e2e') // base
    assert.equal(cat['--t1'], '#cdd6f4') // text
    assert.equal(cat['--c-accent'], '#cba6f7') // mauve
    assert.equal(DEFAULT_SCHEME, 'catppuccin')
    const s = parsed.calm
    // Calm keeps the values the app shipped before the scheme layer (tokens.css literals), to the hex.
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

describe('filled accent controls are readable', () => {
  it('the foreground of a filled accent control is the scheme on-accent ink, in both shadcn names', () => {
    // Button (default), Badge and Checkbox all paint `bg-primary text-primary-foreground`; the
    // selection highlight and inputs use `selection:bg-primary selection:text-primary-foreground`.
    assert.match(tokens, /--primary-foreground:\s*var\(--c-on-accent\);/)
    assert.match(tokens, /--color-primary-foreground:\s*var\(--primary-foreground\);/)
  })
  for (const name of SCHEMES) {
    const s = parsed[name]
    it(`${name}: on-accent text >= 4.5:1 on the accent fill and on its hover fill`, () => {
      // Without the token, the ink is whatever --primary-foreground paints, so the failure names the ratio.
      const ink = '--c-on-accent' in s ? '--c-on-accent' : /--primary-foreground:\s*var\((--[\w-]+)\)/.exec(tokens)?.[1]
      assert.ok(ink, `${name} declares neither --c-on-accent nor a --primary-foreground ink`)
      const on = hexToRgb(s[ink])
      for (const fill of ['--c-accent', '--c-accent-hover']) {
        const c = contrast(on, hexToRgb(s[fill]))
        assert.ok(c >= 4.5, `${name} ${ink} ${s[ink]} on ${fill} ${s[fill]} ${c.toFixed(2)}:1 < 4.5`)
      }
    })
  }
})

describe('the accent palette is readable as a surface', () => {
  /**
   * Resolve a custom property through the token files (each `--x: var(--y)` edge followed to a
   * scheme literal), the way the browser does for the current scheme.
   */
  const tokenMap = (): Record<string, string> => {
    const out: Record<string, string> = {}
    const source = tokens.replace(/\/\*[\s\S]*?\*\//g, '')
    for (const m of source.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[m[1]] = m[2].trim()
    return out
  }
  const resolve = (name: string, scheme: Record<string, string>, seen = new Set<string>()): string | null => {
    if (seen.has(name)) return null
    const literal = scheme[name] ?? tokenMap()[name]
    if (literal === undefined) return null
    const ref = /^var\((--[\w-]+)\)$/.exec(literal)
    if (!ref) return /^#[0-9a-f]{6}$/i.test(literal) ? literal : null
    return resolve(ref[1], scheme, new Set([...seen, name]))
  }

  it('the Tailwind accent palette is the neutral raised surface, never the saturated fill', () => {
    // `bg-accent` paints hover washes, menu focus and active segments with `text-accent-foreground`
    // or `text-foreground` on top; a saturated fill under that light ink is unreadable in four schemes.
    for (const name of SCHEMES) {
      const s = parsed[name]
      const accent = resolve('--color-accent', s)
      const shadcnAccent = resolve('--accent', s)
      assert.equal(accent, s['--s5'], `${name}: --color-accent should paint the raised surface --s5, got ${accent}`)
      assert.equal(shadcnAccent, s['--s5'], `${name}: --accent should paint the raised surface --s5, got ${shadcnAccent}`)
    }
  })

  for (const name of SCHEMES) {
    const s = parsed[name]
    it(`${name}: text on the accent palette's surface and on the accent fill both clear 4.5:1`, () => {
      const pairs: Array<[string, string]> = [
        ['--color-accent-foreground', '--color-accent'],
        ['--accent-foreground', '--accent'],
        ['--primary-foreground', '--primary'],
        ['--color-accent-fill-foreground', '--color-accent-fill'],
      ]
      for (const [fg, bg] of pairs) {
        const f = resolve(fg, s)
        const b = resolve(bg, s)
        if (!f || !b) {
          // A fill pair only counts where the fill exists; every other pair must resolve.
          assert.ok(bg === '--color-accent-fill' && !b, `${name}: ${fg} / ${bg} do not resolve (${f} / ${b})`)
          continue
        }
        const c = contrast(hexToRgb(f), hexToRgb(b))
        assert.ok(c >= 4.5, `${name} ${fg} ${f} on ${bg} ${b} ${c.toFixed(2)}:1 < 4.5`)
      }
    })
  }
})

describe('adjacent 4x1 headers are distinguishable', () => {
  const oklchDelta = (A: Oklch, B: Oklch) => {
    const dh = ((((A.h - B.h) % 360) + 540) % 360) - 180
    return Math.hypot(A.l - B.l, A.c - B.c, 2 * A.c * B.c * Math.sin((dh * Math.PI) / 360))
  }
  /**
   * The header as painted: the pane body is the repo hue washed over the column's surface
   * (color-mix in OKLCH), and the header is the tint at the scheme's alpha composited over that
   * body. Same arithmetic as pane.css; the Playwright gate (e2e/schemes.e2e.mjs) measures the pixels.
   */
  const headerAt = (s: Record<string, string>, hue: number, column: number) => {
    const strength = Number(s['--tint-strength'])
    const body = mixInOklch(tintOf(hue), strength * PANE_WASH_RATIO, rgbToOklch(hexToRgb(s[ELEVATION_SURFACES[column % 2]])))
    return rgbToOklch(composite(oklchToRgb(tintOf(hue)), strength, body))
  }

  it('every neighbouring pair of columns clears the delta, whatever repos sit side by side', () => {
    for (const name of SCHEMES) {
      const s = parsed[name]
      for (const hA of REPO_SAMPLE_HUES) {
        for (const hB of REPO_SAMPLE_HUES) {
          // A left column (even) next to a right column (odd), and the other way round.
          for (const [a, b] of [[0, 1], [1, 0]]) {
            const d = oklchDelta(headerAt(s, hA, a), headerAt(s, hB, b))
            assert.ok(d >= HEADER_DELTA, `${name}: hue ${hA} (column ${a}) next to hue ${hB} (column ${b}) delta ${d.toFixed(4)} < ${HEADER_DELTA}`)
          }
        }
      }
    }
  })
  it('two panes of the same repo side by side still differ: the column alternates elevation', () => {
    for (const name of SCHEMES) {
      const s = parsed[name]
      for (const hue of REPO_SAMPLE_HUES) {
        const d = oklchDelta(headerAt(s, hue, 0), headerAt(s, hue, 1))
        assert.ok(d >= HEADER_DELTA, `${name}: same repo hue ${hue} across two columns delta ${d.toFixed(4)} < ${HEADER_DELTA}`)
      }
    }
  })
  it('hue alone cannot carry it: without the elevation step the tint leaves neighbours under the delta', () => {
    // Documents why the elevation alternation exists; if a scheme ever makes hue alone enough,
    // this will fail and the alternation can be reconsidered.
    const s = parsed.calm
    const strength = Number(s['--tint-strength'])
    const flat = REPO_SAMPLE_HUES.slice(0, 2).map((h) => {
      const body = mixInOklch(tintOf(h), strength * PANE_WASH_RATIO, rgbToOklch(hexToRgb(s['--s1'])))
      return rgbToOklch(composite(oklchToRgb(tintOf(h)), strength, body))
    })
    assert.ok(oklchDelta(flat[0], flat[1]) < HEADER_DELTA)
  })
})

const REQUIRED = [
  '--s0', '--s1', '--s2', '--s3', '--s4', '--s5',
  '--t1', '--t2', '--t3', '--t4',
  '--line', '--line-strong',
  '--c-accent', '--c-accent-hover', '--c-on-accent', '--c-attention', '--c-live', '--c-danger', '--c-info',
  '--tint-strength', '--divider-strength', '--divider-w',
  '--line-pane', '--surface-sidebar',
]
