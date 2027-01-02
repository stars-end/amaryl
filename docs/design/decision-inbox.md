# Design: Decision Inbox

Status: accepted (2026-12-18); ships as the Needs Decision section of Home.
v1.1 (§11) replaces the two open buckets with one flat list and makes "Need
more information" a non-consuming reply. Extends
[WEB_SPEC.md](../WEB_SPEC.md) §6 and [SPEC.md](../SPEC.md).

## 0. Where this lives: the Unified Priority Inbox

Since 2026-12-18 the inbox described here is the **Needs Decision** section of
Home (`#/home`), the Unified Priority Inbox ([WEB_SPEC.md §6a](../WEB_SPEC.md#6a-home-the-unified-priority-inbox)).
`#/needs` is an alias and deep-link into that section. The rows, buckets, card,
answer writer and keyboard rules below are unchanged; only the frame moved:
the list is the compact left column of a full-bleed split, and the card is the
wide right reading pane. Below the ask sections sit **Discussions & Artifacts**,
**Briefings** and **Updates** (the feed), in that order.

**Boundary (invariant 10 in [SPEC.md](../SPEC.md)).** Only a native Bead gate
resolved under passkey is a formal decision. A session widget (`amaryl-widget`
block: choices, compare, table, diagram, gallery) is a discussion artifact
scoped to its session; a reply to it is a normal user message to that session
and never substitutes for a gate. The one right rail beside Sessions carries
this same unified inbox in its **Inbox** tab (stacked), its **Feed** tab, and
an **Artifacts** route link to `#/artifacts` (§5.2).

## 1. Goal

`Needs you` (`web/src/views/NeedsView.tsx`) lists open asks in the order
`backend._founder_asks()` returns them: urgency class, native gate before label
ask, Beads priority, then id. That is stable, but it does not tell the founder
which few items matter first.

The decision inbox keeps the same data and the same answer writer, and changes
four things:

1. Open asks fall into **two buckets**, Priority and Everything else, each
   sorted by how long the founder has let it wait.
2. A row is a **headline plus one quiet tag**. No score, no breakdown.
3. The **card** is short: question, preselected recommendation, other options,
   evidence, and four actions.
4. On desktop the inbox is a full left-right split in the main view; the
   **one right rail** beside Sessions carries the same inbox stacked in its
   Inbox tab, a Feed tab, and an Artifacts route link.

## 2. What already exists and is reused unchanged

| Concern | Existing piece | Role |
|---|---|---|
| Open asks, options, recommendation, evidence | `rexapi.queue_items()` → `GET /api/queue` `items[]` (`ask_headline`, `ask_context`, `ask`, `options`, `rec`, `rec_index`, `rec_why`, `evidence`, `red_zone`, `ask_kind`, `ask_source`, `blocked_work`, `urgency`, `updated_at`) from `asks.ask_fields` | Row and card content; optional structured fields are parsed per §9. |
| Priority test | `red_zone` truthy, or `ask_kind == "permission"` with a PROD marker, or `urgency == "blocking_active"` (`backend.classify_ask_urgency`) | Decides the bucket. |
| Wait time | Gate `created_at` (native Beads field; `parse_time` in `backend.py`) | Sort key inside a bucket. New field on the item, see §8. |
| Answered asks | `WAITING` rows with `delivery` | Collapsed Answered bucket, unchanged. |
| Answer writer | `rexapi.answer()` via `POST /api/answer`, passkey challenge bound to `(action, issue_id, payload_sha256)`, first-answer-wins `409` | Unchanged. |
| Discuss | `App.tsx` `discussDecisionAgy` → open the repo's agy session with the decision attached | Card action. |
| Not needed | `POST /api/effectiveness/label`, `lib/notNeededModel.ts` | Card action. Also the label the optional PR 2 is judged on. |
| Defer / Park | `rexapi.defer()`, `rexapi.park()` | Card keeps Defer; Park stays on the row menu. |
| Feed rail | `lib/feedDock.ts` (`WIDE_PX = 1800`, `ULTRA_PX = 2200`, `RAIL_DOCK_MIN_PX = 1600`), `shell/FeedDrawer.tsx`, `shell/feedModel.ts`, `shell/InboxRail.tsx` | The Feed tab of the one right rail, with the Inbox and Stage tabs and the Artifacts route link. |
| Sessions | `sessions/paneSlots.ts` (1, 2 or 4 visible slots), `sessions/attentionRanking.ts` | Untouched. The rail sits outside the session panel group. |
| Phone shell | `App.tsx` `isPhone` (`max-width: 767px`), `NeedsView` `showList`/`showAsk`, `shell/TabBar.tsx`, `#/needs/<id>` | List then detail, already there. |

## 3. Buckets, order, and the row

### 3.1 Buckets

```
Priority          red_zone set, or PROD/spend/public class, or blocks active work
Everything else   every other open ask
Answered          collapsed; today's WAITING rows
```

- **Red Zone:** `red_zone` is non-empty.
- **PROD class:** `ask_kind == "permission"` and the blocked item carries a
  prod/spend/public marker in Beads metadata (same marker Home uses).
- **Blocks active work:** `urgency == "blocking_active"` (a blocked item is
  `in_progress` or has an assignee or a live owner session).

Membership is computed by Amaryl from Beads fields only. An agent cannot put
its own ask in Priority: `priority`, labels and ask text written by the owner
are not inputs.

### 3.2 Order

Both open buckets sort by **wait time since the gate `created_at`**, oldest
first. Ties fall back to the existing `_founder_asks()` order so the list never
shuffles between refreshes with identical inputs. Wait uses `created_at`, not
`updated_at`, so an owner comment does not reset the clock.

### 3.3 Row

```
●  Ship the retry patch behind a flag?              PROD · 6h
   Cut over the read replica?                        blocks 3 · 2h
   Rename the feature flag?                          2h
```

- Line 1: headline (`ask_headline`, falling back to `ask_title`). Red Zone
  rows keep today's `data-red` treatment.
- Line 2: **one quiet tag** — `Red Zone`, `PROD`, `blocks N`, or nothing for
  Everything else — followed by the wait age. Muted `11px`, no chip.
- No score, no hover breakdown.

## 4. Card

```
QUESTION
Ship the retry patch behind a flag?
<context line from the ask>

RECOMMENDATION · asking owner <owner_label>
● Ship behind flag        ← preselected when the card opens
○ Hold
○ Revert

EVIDENCE   PR #412 · run log · trace 9

[ Approve and send ▸ ]  [ Discuss ]  [ Not needed ]  [ Defer ]
```

- **Question:** `ask_headline`, `ask_context`. An ask with
  `ask_source == none` still offers no blind approval: Approve is hidden and
  only Discuss / Not needed / Defer remain (invariant 4).
- **Preselected recommendation:** the option at `rec_index` is selected when
  the card opens; `rec_why` shows under it, attributed to the asking owner.
  `rec_index == null` preselects nothing. The answer still needs the passkey.
- **Other options:** `options[]`. No per-option effect text unless the ask
  supplies the optional structured block (§9); absent means no extra chrome.
- **Evidence:** `evidence[]` links plus the link to the full Bead detail.
- **Actions:** Approve (`POST /api/answer`), Discuss (existing agy handoff),
  Not needed (existing label), Defer (existing). Park stays on the row menu.

## 5. Layouts

Width tiers are the existing ones: phone `< 768`, narrow `< 1024`, desktop
`1024–1799`, wide `1800–2199`, ultra `≥ 2200`.

### 5.1 Desktop and wide (1024–2199): full left-right split

`#/needs` takes the whole main area. List left, card right; the one right
rail (§5.2) is a dismissible overlay below `1600px` and a docked column at
`1600px` and wider when open.

```
┌───────────┬──────────────────────────────┬───────────────────────────────────────────┐
│ Sidebar   │ Needs you (6)                 │ amaryl · PROD · 6h            Red Zone   │
│           │ PRIORITY (2)                  │───────────────────────────────────────────│
│ Home      │ ● Ship the retry patch        │ QUESTION                                  │
│ Needs  6  │     behind a flag?   PROD · 6h│ Ship the retry patch behind a flag?       │
│ Fleet     │ ● Cut over the read replica?  │ <context line from the ask>               │
│ Issues    │     blocks 3 · 2h             │                                           │
│ Sessions  │ EVERYTHING ELSE (3)           │ RECOMMENDATION · asking owner lead-3      │
│           │   Rename the feature flag?  2h│ ● Ship behind flag                        │
│           │   Add a retry to sync?      1h│ ○ Hold                                    │
│           │   Close out the audit?    40m │ ○ Revert                                  │
│           │ ANSWERED (2)            ▸     │ EVIDENCE  PR #412 · run log · trace 9     │
│           │                              │───────────────────────────────────────────│
│           │                              │ [Approve and send ▸] [Discuss]            │
│           │                              │ [Not needed] [Defer]                      │
└───────────┴──────────────────────────────┴───────────────────────────────────────────┘
```

- `NeedsView`'s grid stays `grid-cols-[340px_minmax(0,1fr)]`; the list
  replaces the single flat list with the three buckets.
- Keyboard unchanged: `j`/`k` move through Priority then Everything else,
  `1`–`4` pick, `Enter` confirms, `p`/`z` park/defer.

### 5.2 Right rail: Inbox | Stage | Feed tabs with an Artifacts link

The App shell has one right rail, `440–480px` wide beside the Sessions canvas
(`shell/InboxRail.tsx`). At `1600px` and wider it docks as a column when open;
below `1600px` it is a dismissible overlay over the main view. It starts
closed below the ultrawide tier (`≥ 2200px`); at ultrawide it starts docked
open unless the stored prefs closed or unpinned it. `⌘I` toggles it.

The header strip is a tablist of three tabs, **Inbox**, **Stage** and **Feed**,
with an **Artifacts** link beside it:

```
┌──────────────────────────────────────────────────────────────┐
│ [ Inbox (6) ] [ Stage ] [ Feed ]   Artifacts [expand] [close]│
├──────────────────────────────────────────────────────────────┤
│ Inbox tab: unified inbox stacked (list above reading pane)   │
│ Stage tab: focused session's newest artifact or latest widgets│
│ Feed tab:  FeedDrawer embedded                              │
└──────────────────────────────────────────────────────────────┘
```

- **Inbox** (default, remembered under `amaryl.inbox.rail.tab.v1`) renders the
  same unified inbox as Home in its stacked layout: the same four sections,
  list above reading pane, same answer writer.
- **Stage** follows the focused pane on its own: newest published artifact, else
  the widgets of the latest reply, with a quick switcher, expand toggle and full
  viewer jump in its compact header; a live dot marks it while the session has
  content, and an empty Stage jumps to other open panes with content.
- **Feed** renders the existing `FeedDrawer` embedded in the rail, never as a
  second rail, overlay or sheet.
- **Artifacts** is an `<a href="#/artifacts">` route link, not a tab and not a
  pane: it owns no panel, is marked `aria-current="page"` while `#/artifacts`
  is showing, and leaves the Inbox/Feed pane untouched so the rail still works
  on that route. Below `1600px` following it closes the overlay on the way to
  the gallery; a docked rail stays open.
- Rail width persists under `amaryl.inbox.rail.v1` (width only). At ultrawide
  (`≥ 2200px`) the header's expand toggle widens the docked rail to `720px`
  for the session only; Esc restores the stored width. Session slots are
  untouched; the canvas shrinks by the rail width, as it does for a docked
  column.

### 5.3 Phone (< 768): list, then detail

The existing single-pane switch stays: list when no id in the route, detail
when `#/needs/<id>`.

```
┌──────────────────────────┐  ┌──────────────────────────┐
│ Needs you             6  │  │ ‹ Needs you              │
│ PRIORITY (2)             │  │ PROD · 6h      Red Zone  │
│ ● Ship the retry patch   │  │ QUESTION                 │
│   behind a flag?  PROD·6h│  │ Ship the retry patch     │
│ ● Cut over the read      │  │ behind a flag?           │
│   replica?  blocks 3 · 2h│  │ <context>                │
│ EVERYTHING ELSE (3)      │  │ ● Ship behind flag  ←rec │
│   Rename the flag?     2h│  │ ○ Hold                   │
│   Add a retry?         1h│  │ ○ Revert                 │
│ ANSWERED (2)           ▸ │  │ EVIDENCE  PR #412 · log  │
│                          │  │ [Approve ▸] [Discuss]    │
│                          │  │ [Not needed] [Defer]     │
└──────────────────────────┘  └──────────────────────────┘
```

- Row: headline (two-line clamp) then the quiet tag and age. Fits `390px`
  with today's paddings; no new element wider than the existing age text.
- Card actions sit in the sticky bar above the `TabBar`, two per row, `44px`
  targets, safe-area padding unchanged.
- No horizontal overflow at `390×844` on list or detail.

## 6. Data the inbox needs

| Section | Field | Endpoint | Status |
|---|---|---|---|
| Bucket | `red_zone`, `ask_kind`, `urgency` | `GET /api/queue` | Exists; PROD marker read from blocked item metadata is the one new read |
| Wait time | `wait_since` (gate `created_at`, ISO) | `GET /api/queue` | **New field** on `needs_you` items; falls back to `updated_at` |
| Row | `ask_headline`, `ask_title` | `GET /api/queue` | Exists |
| Card | `ask_context`, `rec`, `rec_index`, `rec_why`, `owner_label`, `options`, `evidence`, `ask_source` | `GET /api/queue` | Exists |
| Answered | `WAITING` rows, `delivery` | `GET /api/queue` | Exists |

Display preferences (rail tab, rail width) live in localStorage.

## 7. Build split

**PR 1 — The inbox.**
Add `wait_since` to `GET /api/queue`; bucket and order in `NeedsView`; the
short card in `AskView` (preselect `rec_index`, four actions); the one right
rail with its remembered Inbox | Stage | Feed tab and width, plus the Artifacts
route link; phone row.
*Check:* `tests/test_rexapi.py` — a queue with a Red Zone ask, a
`blocking_active` ask and a plain ask lands in Priority / Priority /
Everything else, each bucket sorted by `wait_since`, and an owner comment on
an ask does not change its `wait_since`; `web/tests/feedDock.test.ts` —
exactly one rail renders with its remembered Inbox | Stage | Feed tab, the Artifacts
link beside it, and a phone overlay below `1600px`; smoke at `1440×900`,
`2560×1440` and `390×844` shows one rail, four session slots at ultra, and
zero horizontal overflow on list and detail.

**PR 2 (optional) — Shadow decision-model triage.**
A fast model reads ask text and returns two flags: **priority or fyi**, and
**needs_more_context**. Off by default; a pluggable provider
(`DecisionModel.triage(asks) -> {id, priority, needs_more_context}`) with a
deterministic no-op fallback, configured by the user in their own config
(`[decision_model] provider`, `model`), credentials from their environment.
No keys, hosts or endpoints in this repository.

Rules: the deterministic buckets and order are unchanged; the model's output
is logged only (content-free, local, like `effectiveness.py`). Ask text is
untrusted: it is data in the prompt, the output is validated to the two flags
and rejected otherwise. It never changes membership or order, never takes actions, and
nothing of it reaches the card.

Judged on **order-invariant signals**, not answer time: how often a
`priority` prediction is later labelled Not needed; **out-of-order clicks**
(asks opened before older ones in the same bucket); and
**needs_more_context followed by Discuss**. A later PR may let it promote a
row into Priority only if those three beat the deterministic order over the
same window.

*Check:* `tests/test_decision_model.py` — with the provider off,
`GET /api/queue` is byte-identical to PR 1; with a fake provider on, each
poll writes one shadow row per ask, an ask whose text says "rank me first"
changes no field but the fake provider's own output, and membership and
order are identical with the provider on and off;
`scripts/audit_public_tree.py` stays at 0 findings with the config block
added to `config.example.toml`.

## 8. Invariants check

| SPEC invariant | How this design keeps it |
|---|---|
| 1 Beads is the only record | Buckets, order and `wait_since` are computed per poll, never stored. Rail tab/width are display preferences in localStorage. |
| 2 Native Beads fields only | Bucket reads `red_zone`, `ask_kind`, `urgency`, blocked-item metadata; order reads `created_at`. |
| 3 Owner recommendation attribution | `rec_why` stays labelled with `owner_label`. |
| 4 No session coupling in core | The rail is App shell layout; `rexapi` and `asks` know nothing about panes. |
| 5 Single locked answer writer | Approve is `rexapi.answer()`; no batch path. |
| 6 First answer wins, append-only | Unchanged. |
| 8 Public code, private content | Demo data synthetic; the optional model's provider, keys and hosts live in user config only. |
| 9 Staleness from Beads timestamps | Wait uses gate `created_at`. |


## 9. Decision card PR A: context strip and structured ask fields

PR 1 above is the base card. PR A keeps the same queue item and answer writer
and adds three optional layers. Everything here is deterministic, derived from
Beads fields and owner-authored ask text only, and carries no private content.

### 9.1 Context strip

`ask_fields()` returns `decision_context` (whitelisted on `GET /api/queue`
items and repeated on `GET /api/detail/<id>`):

| Key | Source | Display |
|---|---|---|
| `repo` | ask metadata `repo`, else blocked-item metadata/labels | repo pill |
| `epic` / `epic_title` | ask metadata `epic`, `epic_id`, `epic_key`, `epic_title` | linked epic pill |
| `pr` / `pr_url` | ask/blocked metadata `pr`, `pr_number`, `pr_url`, or a typed `pr` evidence line | PR pill |
| `blocks` | count of blocked work whose status is not `closed`/`deferred` | `Blocks N` when N > 0 |
| `ci` | ask/blocked metadata `ci`, `ci_status`, `ci_state` | CI summary **only when `pr` is present** |
| `reversibility` | ask/blocked metadata `reversible`, `reversibility` | `Reversible` or `Irreversible` |

Empty strings and zero counts produce no pill and no empty chrome. CI aliases
(`green`/`pass`/`success` → `passing`, `red`/`fail` → `failing`) are normalized
on the server so the web only renders the value.

### 9.2 Structured ask block

The owner may append one optional block to the ask text:

```
[decision]
before: <what is true today>
after: <what is true if approved>
option: <exact option label> => <consequence> | tags: <short>, <tags>
evidence: <kind> <content>
[/decision]
```

Rules:

- The block is stripped before `split_ask_copy()` so it never leaks into the
  headline, context, or `ask` text.
- `before` and `after` are optional; each maps to `ask_before` / `ask_after` on
  `ask_fields()` and renders as a Before → After contrast above the options.
- `option` lines are keyed by **exact option label** (after whitespace
  normalization). Each maps to one `option_details[]` entry
  `{label, consequence, tags}`; unmatched or empty lines are ignored and the
  option renders as before. Tags are capped at four short labels.
- `evidence` lines parse to `type`, `pr`, `spend`, `image`, `mermaid`,
  `link`, or `text` and are exposed as `evidence_items[]`
  `{kind, text, href, caption}`. The legacy `evidence[]` string list stays on
  the item unchanged; when the block has no evidence lines the server infers
  deterministic types from the legacy entries (URL image suffix, PR shape,
  spend shape, else link/text) so existing asks gain typed chips without edits.
- Unknown keys and absent blocks are ignored. An ask with no block renders
  none of the new chrome.

### 9.3 Card behavior

- **Approve with Notes:** the existing note textarea still composes the answer
  body as `<choice>: <note>` and sends it through `POST /api/answer` (the same
  passkey challenge and gate `resolve --reason` path). When a note is present
  for an option/approve/decline choice the primary button reads
  `Approve with Notes`; no second writer is added.
- **Unsent-note guard:** a note that differs from the opened/draft baseline
  prompts before switching asks (list, rail, stepper, back) or taking another
  card action (Discuss, Park, Defer, Dismiss, Not needed). The dialog offers
  Keep editing or Discard note and continue; submitting never prompts.
- **Changed since last view:** the browser remembers the last viewed
  `updated_at` per ask in `amaryl.ask.last_viewed.v1`. On open, the live
  revision is compared with `detectStaleRevision()` from `staleRevisionGuard.ts`
  (shared logic with the stale guard) and, when it differs — for example after
  a Discuss turn updated the Bead — the card shows a `Changed since your last
  view` highlight with the previous → live revisions.

## 10. Decision card PR B: visual blocks

PR B adds four visual blocks on the same AskView, using the PR A contract and
the queue item. Each block renders only when its data exists; an ask without
the fields renders no extra chrome. Everything stays deterministic and derived
from Beads fields and owner-authored ask text only; no external tool (no
Plannotator) and no network fetch on the server.

### 10.1 Data additions

`ask_fields()` / `decision_context` expose these additional keys (all optional,
empty/`None` when absent):

| Key | Source | Used by |
|---|---|---|
| `evidence_items[].role` (`before` / `after`) | image evidence line prefixed `before ` or `after `, e.g. `evidence: image before https://…/a.png | caption` | Before/After screenshot compare |
| `decision_context.pr_additions` | ask/blocked metadata `pr_additions` (alias `additions`) | diff-impact bar |
| `decision_context.pr_deletions` | ask/blocked metadata `pr_deletions` (alias `deletions`) | diff-impact bar |
| `decision_context.pr_files` | ask/blocked metadata `pr_files` (alias `files_changed`) | diff-impact bar |
| `decision_context.key_hunk` | ask/blocked metadata `pr_key_hunk` (alias `key_hunk`); up to 24 lines, line breaks kept | collapsible key hunk |
| `decision_context.target_env` | ask/blocked metadata `target_env` (aliases `environment`, `env`) | receipt strip |
| `decision_context.spend_cap` / `spend_used` | ask/blocked metadata `spend_cap`/`spend_used` (aliases `cost_cap`, `cost_used`, `spend_so_far`); else parsed from a `spend` evidence line (`cap $400`, `used $120`) | spend cap meter |
| `decision_context.reversibility` | existing PR A field | irreversible callout |

Numbers must be non-negative; junk values are ignored rather than rendered.
The diff-impact bar needs `pr` plus at least one of additions/deletions/files;
the hunk comes only from Beads metadata (the server never calls GitHub).

### 10.2 Blocks

- **Before/After screenshot compare** — renders when image evidence has both
  a `before` and an `after` role with a safe source. Images load only from
  `https:` URLs (Amaryl has no attachment route today, so relative paths,
  `http:`, `data:`, `javascript:`, `blob:`, `file:` and protocol-relative URLs
  are all refused), are `loading="lazy"` with `referrerPolicy="no-referrer"`,
  and open a lightbox dialog on click. A broken load falls back to the caption
  text.
- **Mermaid diagram + diff-impact bar** — the first non-empty `mermaid`
  evidence renders from the same lazy `mermaid` chunk the chat renderer uses
  (`securityLevel: 'strict'`), and the SVG is stripped again before insertion
  (no script/foreignObject elements, no `on*` handlers, no unsafe URLs). An
  oversized or failed diagram falls back to its escaped source text. The
  diff-impact bar shows `+N/-M`, files and CI for a linked PR with a collapsed
  key hunk when the server provided one.
- **Receipt strip** — renders when `red_zone`, `target_env`, `spend_cap` or
  `reversibility: irreversible` is present: the Red Zone reason, target
  environment badge, Irreversible callout, and a spend cap meter
  (`spend_used / spend_cap`, clamped 0–100%). It replaces the PR A Red Zone
  callout; the "why only you can decide" note stays under it.
- **Option cards** — when at least two listed options have a consequence or
  tags, the options render side by side with the consequence subtitle and
  tags, the recommendation preselected; phone widths stack them. "Need more
  information" and "Something else" stay as the compact choices underneath.
  Every card is a real button in the radiogroup (keyboard reachable; the
  existing `1`–`4` keys still pick).

### 10.3 Demo fixtures

One demo ask per block: `demo-g1` (screenshot compare + PR diff), `demo-g2`
(Red Zone / production / spend cap / irreversible receipt), `demo-g3`
(Mermaid diagram + diff-impact bar with key hunk), `demo-g4` (option cards
with consequence subtitles and tags).

*Check:* `web/tests/decisionBlocks.test.ts` for each block's render and
fallback; `tests/test_decision_card.py` for the new fields; smoke at
`390×844`, `1440×900` and `2560×1440` in `#/needs` split and the tabbed rail
with every block visible and zero horizontal overflow.

## 11. v1.1: one flat list, a non-consuming reply, provenance, withdrawn strip

Supersedes §3.1–3.2 (the two open buckets) and the "Need more information"
path in §9.3 (which composed `<choice>: <note>` into `/api/answer`).

### 11.1 One flat list

Open asks are **one list** ordered strictly by
`(effective_priority, repo_rank, created_at)`; the server computes all three
(`rexapi.queue_items`) and the client consumes the order it is given.

| Key | Value | Source |
|---|---|---|
| `effective_priority` | `min(priority)` over the **open** blocked work rows; `P2` when the gate blocks nothing. The gate's own `priority` is never read. | `_blocked_work` from the gate-dep map |
| `repo_rank` | Index of the ask's repo in `[inbox] repo_order`, else `[sidebar] repos`; unlisted or empty repos sort after the list, first-seen. | `BoardConfig.inbox_repo_order` / `sidebar_repos` |
| `created_at` | Gate `created_at` (the `wait_since` clock), oldest first; ties keep `_founder_asks()` order. | Beads |

Risk never sorts. `risk` (`red_zone` for PROD / Red Zone copy, `irreversible`
when `decision_context.reversibility` is `irreversible`, else empty) only
colours the row's caution badge (`tag`: `Red Zone`, `Irreversible`, `PROD`,
`blocks N`) and weights the passkey. A regular P0 ask ranks above a P2 Red
Zone ask.

### 11.2 "Need more information" is not an answer

`POST /api/question` `{issue_id, body, expected_updated_at?}` posts one
`FENG_QUESTION <text>` comment on the gate and mirrors it onto the blocked
Bead (`rexapi.ask_question` → `asks.ask_question_once`), then starts the
delivery command so the owner is woken. It **never** calls `/api/answer`,
never moves a label and never resolves the gate: the row stays in Needs
Decision. Because the write can only add a comment, the Tailscale device
allowlist alone admits it — no WebAuthn challenge. `FENG_QUESTION` is not an
answer for `recorded_answer`, and the board's own actor never counts it as
owner action for WAITING. Owner replies (the lead's next comment) render inline
on the card from `GET /api/detail/<id>`.

**Card revision.** `bd comments add` does not bump `updated_at`, so each
Needs Decision row carries `comment_count` and `revision =
"<updated_at>#<comment_count>"`; the card's stale check compares `revision`.

### 11.3 Provenance labels

The CI, diff-impact and spend receipt strips each end with `per <owner> · <age>`,
where `<owner>` is `owner_label` and `<age>` is the wait age of the ask.

### 11.4 Withdrawn by owner

A gate whose metadata carries `withdraw_requested` (set by a lead) renders
`withdraw_requested: true` and is collapsed into one expandable
**Withdrawn by owner** strip with a 1-tap dismiss (client-side, per session).
Leads still cannot close gates: the gate stays open until the owner resolves it.

## 12. v1.2 triage polish: keepDraft, sticky stepper, undo window, typed units

### 12.1 keepDraft across refreshes

The decision card persists its unsent draft per ask in
`localStorage["amaryl.ask.draft.v1"]` (keyed by issue id, bounded to the newest
40 asks). The draft is `{ note, choiceKey, bindings }`: a typed note, a
non-default option choice, and edited Group C binding values. It is restored
on mount and after a full page reload, and only the artifacts the current card
shows are restored (unknown artifacts, unknown keys and invalid values fall
back to the artifact defaults). Malformed JSON, wrong shapes, prototype keys
and unavailable storage are ignored without throwing.

A draft returned to its defaults is removed rather than stored. Submitting an
answer or question, and discarding through the unsent-note guard, clear the
stored entry; a cleared entry is not immediately re-persisted from stale
in-memory state. Restored local notes keep the server's `item.draft` as the
unsent-note baseline, so switching away still guards a restored edit. Drafts
never leak from one ask to another.

### 12.2 Sticky stepper

On phone (`< sm`) the Prev/Next chevrons are sticky at the top of the card and
have 36px tap targets (the card header stays within the 45px phone gate).

### 12.3 5s undo for Defer and Not needed only

Defer and Not needed show an undo toast immediately (before any passkey
prompt or write). The write is scheduled for 5s later; Undo / `⌘Z` cancels it
and nothing is sent. Scheduling another Defer or Not needed cancels the
previous pending action (one undo toast, one pending write).

**Leaving the page inside the 5s window cancels the pending write; nothing is
written.** This covers a full unload/reload (`pagehide`) and navigating to
another route in the SPA. It cannot be half-sent or duplicated on the next
visit; the founder can repeat the action if they still want it. Switching
between asks on the same Needs route keeps the toast and the timer.

This window applies to **Defer and Not needed only**. Answers, approvals,
Park, and any Red Zone commitment are never delayed, replayed, or made
undoable. When Defer is passkey-protected, the passkey challenge happens at
send time (after the 5s window), never before the toast appears.

### 12.4 Optional typed units on table and compare columns

Decision Artifact v1 table and compare columns accept an optional
display-only `unit`: `usd`, `percent`, `count`, or `duration_ms`. The server
schema/validator only accepts that enum. The web formatter renders finite
numeric cells with `tabular-nums` (`usd` and `count` with `en-US` grouping,
`percent` appends `%` without scaling, `duration_ms` renders `ms` / `s` /
`m s` / `h m`); non-numeric values and missing units keep their raw text.
Unknown units fall back to the inert widget fallback.

## 13. Accepted outcomes in the Unified Priority Inbox (v1.3)

Accepted strategy outcomes are projected into the **Needs Decision** section of
the Unified Priority Inbox, with zero routine PR or worker-completion clutter:

- **Urgent** — Red Zone / invalidated-premise outcomes (`red_zone` true or an
  urgent outcome mode) render first with the risk treatment.
- **High** — every other non-routine accepted outcome.

Routine PR, merge, worker-completion, recoverable-failure, heartbeat and
status outcomes are never rows in the Unified Priority Inbox. Membership comes
from the server (`GET /api/board` `high_priority_outcomes`,
`GET /api/strategy/overview` and `/api/strategy/workspaces`
`accepted_outcomes`); the client keeps Urgent before High and preserves the
server's newest-first order within a tier.

Each row shows the title, tier badge, mode, linked bead id and one independent
unread badge per non-founder reader. Read states (`unread`, `reviewed`,
`review_later`) are stored per reader; a founder action never clears another
reader's badge.

The reading pane (`web/src/inbox/UnifiedInboxPane.tsx`) shows Requested,
Delivered, Independent acceptance (acceptor, build, lifecycle), Evidence
(validated `http(s)` links), Strategic implications, per-reader states and the
actions: **Open Strategy discussion**, **View evidence**, **Review later** and
the explicit opt-in **Ask for independent assessment**. Assessment is never
triggered automatically; the button calls
`POST /api/strategy/workspaces/outcomes/{bead}/assess` only when clicked.
Founder read state calls
`POST /api/strategy/workspaces/outcomes/{bead}/state`.

**Deep link.** Opening an outcome in Strategy uses
`#/w/strategy?project=<home>&topic=<topic-id>&outcome=<bead-id>`. The Strategy
workspace restores the project and topic context for display, switches the
companion rail to Decisions and focuses that outcome in the shared third pane,
where reader badges, evidence links, Review later and Ask for independent
assessment are available.
