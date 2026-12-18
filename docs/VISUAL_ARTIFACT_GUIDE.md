# Amaryl — Visual Artifact Guide

> **Product:** `amaryl` · **Engine:** `val@1.0.0` · **Owner:** Amaryl contributors

This document defines the repo-local material world for Amaryl, a quiet executive personal instrument. Machine-checkable values are mirrored into `assets/visual-library/manifest.json` and enforced in CI via `node tools/val/val.bundle.mjs check`.

---

## 1. Physical Material World & Craft Anchor

- **Physical craft anchor:** A carved architectural travertine plinth fitted with brushed titanium hardware and matte stoneware counterweights — a monolithic desktop instrument, not a decorated dashboard.
- **Audience trust signal:** Restraint and composed density. The interface should feel like a precision object that has been machined down to what is necessary, with light falling softly across stone and anodized metal.
- **Core material tenets:**
  1. **Carved, not decorated.** Every form is a single monolithic mass with recessed counters, chamfers, and quiet reveals; ornament is removed rather than added.
  2. **Material honesty.** Travertine grain, brushed titanium striations, anodized graphite body, and unglazed stoneware umber are shown as surfaces with weight and edge finish.
  3. **Diffuse architectural light.** 6000K overcast skylight wraps the form evenly; shadows are soft, specular hotspots are forbidden.

---

## 2. Palette & Ground Rationale

| Role | Token | Hex | Rationale |
| --- | --- | --- | --- |
| Primary light ground | `ground.paper` | `#E6E1D8` | Warm travertine paper; diffuse daylight stone surface with a calm mid-high luminance target. |
| Primary dark ground | `ground.dark` | `#2A2A28` | Warm graphite with zero blue cast; anodized architectural metal in low light. |
| Relief shadow ink | `ground.ink` | `#1F1F1D` | Deeper warm shadow ink for Tier-3 relief-alpha extraction; never blue-shifted. |
| Primary accent | `accents.primary` | `#8E9290` | Brushed titanium; cool neutral hardware accent that stays quiet against travertine. |
| Secondary accent | `accents.secondary` | `#9C7A5B` | Stoneware umber; matte clay heat and weight for editorial plates and watermarks. |

- **Corner calibration budget:** `ground.corner_deltaE_max = 2.0` (CIEDE2000).

---

## 3. Lighting Specification

- **Key light:** 6000K overcast architectural skylight from a broad overhead source, angled slightly off the top edge with even wraparound.
- **Fill / falloff:** Large diffuse sky fill, soft contact shadows, gentle edge reveals; zero specular hotspots, zero hard rim light, zero directional spotlight cones.
- **Forbidden lighting:** Warm tungstens, studio strobes with point highlights, colored gels, dramatic chiaroscuro, neon glow, lens flare, and glossy reflections.

Machine-readable lighting note: `assets/visual-library/specs/lighting.md`.

---

## 4. Tier-1 Optical Mark Rules (Hand-Authored SVG Only)

- **Canonical master:** `assets/visual-library/master.svg` (96-unit grid, one closed monolithic path with an even-odd counter, zero strokes, zero ornament).
- **Optical variants:**
  - `micro` (`<=20px`): `assets/visual-library/masters/mark-micro.svg` — simplified chamfer, minimum 2px counter at 16px.
  - `ui` (`21-47px`): `assets/visual-library/masters/mark-ui.svg` — aligned to a 32-unit grid, counter at least 4px.
  - `display` (`>=48px`): canonical `master.svg` — full chamfered monolith geometry.
- **Hard rule:** Never generate or modify Tier-1 marks with an image model. No strokes, gradients, shadows, or decorative details in the mark.
- **Dark-theme rendering:** Dark-theme UI must tint or inline the Tier-1 mark via `currentColor`; the raw master fill `#2A2A28` is invisible on `ground.dark`, so never render the untinted raw mark directly on the dark ground.

---

## 5. Tier-2 / Tier-3 / Tier-4 Subject Vocabulary

- **Allowed physical subjects:** monolithic stone plinths, travertine blocks, machined titanium brackets, anodized graphite slabs, matte stoneware weights, carved architectural reveals, recessed instrument apertures.
- **Allowed surface finishes:** honed travertine, brushed titanium, anodized graphite, unglazed stoneware umber, chiseled chamfers, blind-deboss recesses.
- **Negative space & safe-zone rules:** Tier-3 deboss plates use relief-alpha RGBA with a 2px border ring mean alpha below 0.004; editorial plates keep the subject carved into generous travertine negative space; Tier-4 plates reserve a low-variance text-safe zone for deterministic type composition.

---

## 6. Anti-Patterns & Sibling Bleed Firewall (`anti_lexicon`)

- **Never look like:** decorative finance engraving, ornate official stamps, metallic luxury ornament, seasonal craft stationery, soft pastel office productivity illustrations, or wellness-retreat imagery.
- **Enforced `anti_lexicon` terms** (mirrored in `assets/visual-library/manifest.json`):
  - `ledger`, `seal`, `gold`, `guilloche`, `coin`, `letterpress`, `botanical`, `pastel productivity blobs`, `spa wellness`

---

## 7. Local Verification Commands

Run the hermetic gate (with `sharp` available on `NODE_PATH`, as CI does):

```bash
node tools/val/val.bundle.mjs check
```

Rebuild the paper/dark 1×/3× contact sheet after changing any master or output:

```bash
node tools/val/val.bundle.mjs sheet --out assets/visual-library/qa/contact-sheet.png
```

---

## 8. Changelog

- `2026-12-18` — Initial material world specification: travertine/graphite ground, brushed titanium and stoneware umber accents, 6000K overcast lighting, monolithic Tier-1 mark, anti-lexicon firewall, and calibrated Tier-3 seed assets.
- `2026-12-18` — Refined Tier-3 seed masters: rectilinear titanium registration watermark, symmetric overhead travertine relief without text-like lines, matte graphite recessed seam with a flush contact shadow; documented dark-theme `currentColor` rendering and local val commands.
