# Juice Design Direction Handoff — Amaryl UI Redesign

This directory contains the verbatim Juice design direction (`amaryl-juice-direction.html`) and its rendered `1440x900` reference screenshot (`amaryl-juice-desktop-1440.png`) for the Amaryl frontend redesign.

## 1. Core Principle: Preserve Juice's Taste 1:1

Treat `amaryl-juice-direction.html` as a finished designer handoff:
- **Read the CSS tokens and component styles directly from `amaryl-juice-direction.html`** (lines 11–1259) before editing any stylesheet. Do not guess colors, radii, borders, or typography from memory.
- **Port the visual system faithfully** across all existing Amaryl screens (`Home`, `Needs you`, `Work`, `Triage`, `All issues`, and `Sessions`). Every secondary screen, empty state, modal, and badge must inherit strictly from this system—no extra fonts, rogue teal/blue accents, gradients, or drop shadows.
- **Wire real behavior without changing how Juice looks.** Keep all existing Amaryl functionality, routing, passkey sessions, SSE live updates, and keyboard shortcuts intact.

## 2. Exact Design System (from `amaryl-juice-direction.html`)

- **Typography:** `Inter` (`13px` base, `14px` brand/headings, `11–12px` metadata) + monospace (`--font-mono`) for code, diffs, paths, and token meters.
- **Grounds (warm obsidian-plum ramp):**
  - Page / Window: `#09080b` / `#0e0b0f`
  - Topbar / Sidebar / Tree input: `#111015` / `#161318` / `#141317`
  - Left pane (OpenCode) / Right pane (ACP): `#121015` / `#141015`
  - Card / Code block: `#141116` / `#0c090e`
  - Reply bubble / Composer / Chips / Active / Send: `#242026` / `#252028` / `#29232d` / `#222026` / `#302935`
- **Hairline borders (`1px`):** Window `#29252d`, Sidebar `#252127`, Rule `#28242c`, Pane `#2b262e`, Card `#29242b` (hover `#39333e`).
- **Ink:** Primary `#f4f2f4`, Body `#aaaaaa`, Muted `#96909b`, Dim `#68626d`.
- **Amaryl Amethyst (`agy` / Neon / primary send CTA):** `#8835df`, border `#9839e8`, eyebrow `#a571e4`, tag `#9b77b4`, inline code `#9264c5`.
- **Semantic:** Amber `#f3bd60` (`Needs you` badge & top decisions pill), Green `#28c840` (live status dot, diff `+`, approved verdict), Red `#f26064` (diff `-`, errors).
- **Radii:** Cards `8px`, buttons `6px`, chips/inputs `4px`.

## 3. Component Mapping (Current Codebase → Juice Reference)

Current `main` already ships the working native Antigravity CLI ACP backend (`/api/agy/sessions/*` REST + SSE) and MVP frontend components:
- `web/src/components/AgySessionPane.tsx` + `web/src/components/agy-pane.css`
- `web/src/components/NewAgyTaskDialog.tsx`
- `web/src/components/ConversationDeck.tsx` (`AGY_ACP_PREFIX = 'agy-acp://'`)
- `web/src/sessions/SessionCanvas.tsx`, `web/src/sessions/LeadSwitch.tsx`, `web/src/sessions/model.ts`
- `web/src/shell/Sidebar.tsx`, `web/src/shell/shell.css`, `web/src/components/cockpit.css`

Port these Juice sections directly from `amaryl-juice-direction.html`:
1. **Sidebar (`L112–455`):** Obsidian-plum rail, `Quick Search` (`⌘K`), nav badges (`Needs you` amber pill), Leads tree with indented `agy` companion + subtle `Neon` tag, full-width amethyst-outlined `+ New Neon sub-task` button in the `Antigravity` section, and quiet `Live` + version footer.
2. **Sessions Top Bar (`L465–564`):** Breadcrumb (`Sessions / <lead>`), segmented `OpenCode | agy | Both` switch (`LeadSwitch`), and the clickable amber `N decisions need you` pill (routes to `Needs you` when `needsCount > 0`).
3. **Native ACP Pane (`L605–1247`):**
   - Pane header with amethyst Sparkles emblem, `ACP` label, and subtle right-aligned inline context usage bar (`14k / 1M`).
   - Compact control bar: `Model` selector (`Gemini 4 Neon`), `Thinking` selector (`High`), `Threads`, and `+ New`.
   - `review-ping` / user bubble styling (`L917–950`).
   - Collapsible `Thinking` & `Tool call` disclosures with `+N -M` line counts and crisp line-numbered diff viewer (`L951–1064`).
   - Structured Markdown verdict/reply typography and dark `#0c090e` code blocks (`L1065–1132`).
   - Bottom composer (`L1133–1247`) with image-attachment icon button, auto-growing input (`16px` font on `<768px` to prevent iOS Safari zoom), `Stop` button when working, and amethyst `Send ↑` button (mid-turn steer when working).

## 4. Intentional Deviations (Do NOT Copy Blindly from Juice)

These four items are deliberate product corrections—keep everything else faithful to Juice:
1. **No photorealistic human avatars:** Remove the portrait `<img>` avatars Juice placed on `OpenCode` and `agy` messages. Use Amaryl's crisp monogram / Sparkles glyphs instead.
2. **No `Beta` pill:** Omit the `Beta` badge next to the Amaryl wordmark.
3. **Real OpenCode iframe on the left:** The left pane in `Sessions` hosts the live OpenCode web app iframe (do not replace it with static mock chat messages). Apply Juice's shell, header bar, borders, and split divider cleanly around it.
4. **Keep Amaryl's proven iPhone (`390px`) responsive shell:** Juice's raw HTML was briefed for desktop `1440px` and stacks the sidebar awkwardly on `390px` with a crowded top bar. Keep Amaryl's existing mobile architecture (bottom `TabBar`, slide-over `Sidebar` sheet, single-pane `OpenCode | agy` toggle, safe-area composer padding) and restyle it strictly with Juice's `:root` tokens.

## 5. Verification & Delivery Rules

- **Visual parity check (required):** Capture Playwright screenshots at `1440x900`, `1024x768`, and `390x844` in `--demo --unsafe-demo-auth` mode and inspect every screen side-by-side against `amaryl-juice-desktop-1440.png` before handing back.
- **Checks:** `npm run build` (`tsc -b && vite build`), `npm run smoke`, and `python3 scripts/audit_public_tree.py` (must report `0 findings`).
- **Git hygiene:** Commit only `web/src/**` and rebuilt `amaryl/web_dist/**` on a feature branch with `Amaryl contributors <contributors@example.com>` as both author and committer. Do not push directly to `main` or restart live services—hand back the branch/SHA to the backend/deploy owner.
