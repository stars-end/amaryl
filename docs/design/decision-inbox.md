# Design: Decision Inbox

Status: proposed (2026-12-16). Design only; no product code changes here.
Extends [WEB_SPEC.md](../WEB_SPEC.md) §6 and [SPEC.md](../SPEC.md).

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
4. On desktop the inbox is a full left-right split; on ultrawide it lives in
   the **one right rail** beside Sessions, tabbed Inbox | Feed.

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
| Feed rail | `lib/feedDock.ts` (`WIDE_PX = 1800`, `ULTRA_PX = 2200`), `shell/FeedDrawer.tsx`, `shell/feedModel.ts` | Becomes the Feed tab of the one right rail at ultrawide. |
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

EVIDENCE   PR #412 · run log · bd-axk11.9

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

`#/needs` takes the whole main area. List left, card right. Nothing else in
the row; the Feed stays its overlay sheet.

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
│           │ ANSWERED (2)            ▸     │ EVIDENCE  PR #412 · run log · bd-axk11.9  │
│           │                              │───────────────────────────────────────────│
│           │                              │ [Approve and send ▸] [Discuss]            │
│           │                              │ [Not needed] [Defer]                      │
└───────────┴──────────────────────────────┴───────────────────────────────────────────┘
```

- `NeedsView`'s grid stays `grid-cols-[340px_minmax(0,1fr)]`; the list
  replaces the single flat list with the three buckets.
- Keyboard unchanged: `j`/`k` move through Priority then Everything else,
  `1`–`4` pick, `Enter` confirms, `p`/`z` park/defer.

### 5.2 Ultrawide (≥ 2200): one right rail, Inbox | Feed

At ultra the App shell has one docked right rail, `440–480px`, beside the
Sessions canvas. The rail has two tabs. **Inbox is the default tab when open
asks exist; otherwise Feed.** The tab choice is remembered. There is never a
second rail: the Feed does not dock beside the Inbox.

```
┌────────┬────────────────────────────────────────────────┬───────────────────────────────┐
│Sidebar │ Sessions / lead-3           OpenCode|agy|Both   │ [ Inbox (6) ] [ Feed ]   ⋮    │
│        │ ┌─────────────────────┬─────────────────────┐  │ PRIORITY (2)                  │
│ Home   │ │ slot 0  opencode    │ slot 1  agy         │  │ ● Ship the retry patch  PROD  │
│ Needs 6│ │ lead-3              │ lead-3              │  │   behind a flag?       · 6h   │
│ Fleet  │ │                     │                     │  │ ● Cut over the read… blocks 3│
│ Issues │ ├─────────────────────┼─────────────────────┤  │ EVERYTHING ELSE (3)           │
│Session │ │ slot 2  worker:a    │ slot 3  worker:b    │  │   Rename the flag?        2h  │
│        │ │                     │                     │  │   Add a retry to sync?    1h  │
│        │ │                     │                     │  ├───────────────────────────────┤
│        │ └─────────────────────┴─────────────────────┘  │ amaryl · PROD · 6h  Red Zone  │
│        │                                                │ QUESTION                      │
│        │                                                │ Ship the retry patch behind…  │
│        │                                                │ ● Ship behind flag            │
│        │                                                │ ○ Hold   ○ Revert             │
│        │                                                │ EVIDENCE  PR #412 · run log   │
│        │                                                │ [Approve ▸] [Discuss]         │
│        │                                                │ [Not needed] [Defer]          │
└────────┴────────────────────────────────────────────────┴───────────────────────────────┘
```

- **Top list, bottom card.** A vertical `react-resizable-panels` group
  (default 50/50) persisted under `amaryl.inbox.rail.v1`. Separate from
  `amaryl.cockpit.slots.v3`, so `paneSlots.ts` and `usePanes` are untouched.
- The rail width persists in the same key. Sessions keep four slots; the
  canvas shrinks by the rail width, as it does for the docked Feed today.
- The Feed tab is the existing `FeedDrawer` content. On the `needs` route at
  ultra, `isFeedDocked` is replaced by "rail is docked": `feedDock.ts` keeps
  its breakpoints and stored pin/closed choices; the rail's closed state
  reuses `amaryl.feed.closed.v1`.
- Home scopes content cap (`HOME_CONTENT_CAP`) shrinks by the rail width only
  when the rail is open.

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

Display preferences (rail tab, rail width, split) live in localStorage.

## 7. Build split

**PR 1 — The inbox.**
Add `wait_since` to `GET /api/queue`; bucket and order in `NeedsView`; the
short card in `AskView` (preselect `rec_index`, four actions); the
ultrawide Inbox | Feed rail with persisted tab, width and split; phone row.
*Check:* `tests/test_rexapi.py` — a queue with a Red Zone ask, a
`blocking_active` ask and a plain ask lands in Priority / Priority /
Everything else, each bucket sorted by `wait_since`, and an owner comment on
an ask does not change its `wait_since`; `web/tests/feedDock.test.ts` —
at ultra exactly one rail renders and the Inbox tab is selected when
`needsCount > 0`, the Feed tab when it is 0; smoke at `1440×900`,
`2560×1440` and `390×844` shows one rail (or none below ultra), four session
slots at ultra, and zero horizontal overflow on list and detail.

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
| 1 Beads is the only record | Buckets, order and `wait_since` are computed per poll, never stored. Rail tab/width/split are display preferences in localStorage. |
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
