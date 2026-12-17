/**
 * Colour math for the scheme layer: sRGB <-> OKLCH, WCAG contrast, and the exact
 * pane-tint composites the browser paints (the CSS mirrors these formulas; see
 * src/schemes/semantics.css). Pure functions, no DOM: tests/schemeContrast.test.ts
 * runs every scheme x tint x repo hue through them.
 */

export type Rgb = { r: number; g: number; b: number }
export type Oklch = { l: number; c: number; h: number }

export function hexToRgb(hex: string): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) throw new Error(`not a 6-digit hex colour: ${hex}`)
  const n = Number.parseInt(m[1], 16)
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 }
}

export function rgbToHex({ r, g, b }: Rgb): string {
  const q = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')
  return `#${q(r)}${q(g)}${q(b)}`
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

export function srgbToLinear(v: number): number {
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}
export function linearToSrgb(v: number): number {
  return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055
}

export function rgbToOklch({ r, g, b }: Rgb): Oklch {
  const R = srgbToLinear(r / 255)
  const G = srgbToLinear(g / 255)
  const B = srgbToLinear(b / 255)
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B)
  const m = Math.cbrt(0.2119034982 * R + 0.6806995453 * G + 0.1073969566 * B)
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B)
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  const c = Math.hypot(a, bb)
  let h = (Math.atan2(bb, a) * 180) / Math.PI
  if (h < 0) h += 360
  return { l: L, c, h }
}

export function oklchToRgb({ l, c, h }: Oklch): Rgb {
  const hr = (h * Math.PI) / 180
  const a = c * Math.cos(hr)
  const bb = c * Math.sin(hr)
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * bb) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * bb) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * bb) ** 3
  const R = 4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_
  const G = -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_
  const B = -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_
  const out = (v: number) => clamp01(linearToSrgb(v)) * 255
  // Out-of-gamut OKLCH is clipped per channel by the browser; mirror that.
  return { r: out(R), g: out(G), b: out(B) }
}

/** WCAG 2.x relative luminance (0-1). */
export function luminance({ r, g, b }: Rgb): number {
  return 0.2126 * srgbToLinear(r / 255) + 0.7152 * srgbToLinear(g / 255) + 0.0722 * srgbToLinear(b / 255)
}

/** WCAG 2.x contrast ratio (>= 1). */
export function contrast(fg: Rgb, bg: Rgb): number {
  const l1 = luminance(fg)
  const l2 = luminance(bg)
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1]
  return (hi + 0.05) / (lo + 0.05)
}

/** Alpha-composite `top` over `bottom` (both sRGB, alpha 0-1). */
export function composite(top: Rgb, alpha: number, bottom: Rgb): Rgb {
  return {
    r: top.r * alpha + bottom.r * (1 - alpha),
    g: top.g * alpha + bottom.g * (1 - alpha),
    b: top.b * alpha + bottom.b * (1 - alpha),
  }
}

/**
 * `color-mix(in oklch, <tint> p%, <base>)` as the browser paints it: interpolate L, C and
 * hue (shortest arc) in OKLCH, then convert back. This is what the pane header does with the
 * repo hue and the scheme's card surface, so the test measures the pixels users see.
 */
export function mixInOklch(tint: Oklch, p: number, base: Oklch): Rgb {
  const q = clamp01(p)
  let dh = tint.h - base.h
  if (dh > 180) dh -= 360
  if (dh < -180) dh += 360
  return oklchToRgb({ l: base.l + (tint.l - base.l) * q, c: base.c + (tint.c - base.c) * q, h: base.h + dh * q })
}
