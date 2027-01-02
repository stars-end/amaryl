# Read-only Strategy destination

The Strategy destination is a dedicated projection inside the existing Amaryl
web app. It exposes GET endpoints backed by a configured external strategy
helper and a configured cross-domain decisions index. There is no enrollment,
tracking, new decision engine or storage service. The only writes are the
accepted-outcome actions described below (founder read state and an explicit
opt-in independent-assessment request); both use the existing signed write
challenge and are never triggered automatically.

All three endpoints use the existing caller authentication (`require_caller`).
Every response is JSON and sends `Cache-Control: private, no-store`; the
cross-domain index is re-read on every request so live owners, statuses and
gates are never cached.

## Configuration

New `[strategy]` section in `config.toml` (see `config.example.toml`):

| Key | Default | Meaning |
| --- | --- | --- |
| `helper_cmd` | empty (unconfigured) | Argument list (or shell-quoted string) of the strategy helper executable. |
| `decisions_index` | empty (unconfigured) | Path to the cross-domain decisions markdown file. |
| `timeout_seconds` | `20` | Per-helper-call timeout, clamped to 1..120 seconds. |

Environment overrides: `AMARYL_STRATEGY_HELPER_CMD`,
`AMARYL_STRATEGY_DECISIONS_INDEX`, `AMARYL_STRATEGY_TIMEOUT_SECONDS`.

Empty defaults mean unconfigured: the endpoints return an unavailable payload
instead of guessing a helper executable or index location. No deployment
specific path is committed to the repository.

## Helper invocation allowlist

The helper is always invoked directly as an argument vector (never through a
shell) and only with these read-only subcommands:

- `voices --json`
- `list --json`
- `resume <record-id> --json`
- `resume <record-id> --json --since-revision <N>`
- `participants <topic-id> --json`
- `catchup <topic-id> --json` and `catchup <topic-id> --checkpoint <N> --json`
- `obligations --json` and `obligations <topic-id> --json`
- `collaborator --json` and `collaborator <role> --json`

Record, topic and role ids are validated before invocation. Any other
subcommand, extra positional argument, unsupported `since_revision`,
non-integer or negative checkpoint, or unconfigured helper is rejected. The
helper is never asked to mutate, invite, send, bind or approve anything.
Overview runs `list` and `voices` concurrently and then `resume` for each
discovered home concurrently, plus one `obligations` and one `collaborator`
call per discovered role; each call is bounded by `timeout_seconds`.

## Endpoints

### `GET /api/strategy/overview`

Runs `list --json`, `voices --json` and `resume <home-id> --json` per home.

- `homes`: `id`, `slot`, `title`, `status`, `updated_at`, `description`,
  `current_focus`, `direction` (also `evidence_backed_direction`),
  `open_questions`, `evidence`, `linked_topics` (each topic keeps `id`,
  `title`, `alias` and `status` when present), `related_decisions`, plus
  `available`, `reason`, `stale` and `state`.
- `participants`: runtime participants (never hardcoded) with intended pairing
  (`role`, `display`, `agent`, `slot`, `harness`, `host`, `apps`,
  `counterpart_role`) and observed state (`eligible`, `bound`, `ambiguous`,
  `binding`, `bindings`, `membership`, `state`, `stale`, `latest_capture`,
  `retained_viewpoint`, `last_contribution`, `open_request`, `preference`).
- Binding summaries are whitelisted to `slot`, `revision`, `state`, `alias`,
  `role`, `agent`, `harness`, `host`, `app`, `profile`, `scope`, `is_fork`,
  `at` and `stale`.
- Memberships normalize to `joined`, `paused` or `left` (otherwise `unknown`).
- `state` distinguishes `live`, `unbound`, `ambiguous`, `stale`, `unknown` and
  `unavailable`; it is never inferred as live when no binding is recorded.
- `latest_capture` carries `role`, `model`, `round_key`, `take`,
  `provenance`, `relayed_from` and `created_at`.
- `open_request` carries `rounds`, `invitations`, `pending` and
  `missing_first_takes`.
- `preference` is `recorded` when the helper supports it, otherwise an explicit
  `unknown` or `not_recorded` status.
- `accepted_outcomes`: accepted-outcome rows with `outcome_key`, `key`,
  `bead`, `title`, `mode`, `acceptor`, `build`, `requested`, `delivered`,
  `evidence`, `implications`, `notify_roles`, `notify_consent`,
  `auto_assess`, `at`, `revision`, `outcome_spec_ref`, `project`, `topic`,
  `lifecycle_state`, `bead_status`, `bead_missing`, `read_states`,
  `reviewed_by`, `review_later_by`, `unread_by`, `priority`, `tier` and
  `red_zone`. Routine PR, merge and worker-completion outcomes carry no
  priority and are filtered out of the inbox rows; every non-founder reader
  keeps an independent `read_states` entry.
- `collaborators`: one permanent collaborator per discovered role with
  `role`, `display`, `slot`, `agent`, `harness`, honest `state`,
  `available`/`reason`, current and replaced `conversation_history`,
  retained `positions`, `open_obligations`, `open_questions`, `evidence`,
  and a capability record. `capability` is one of `board-only`,
  `open original`, `attach existing`, `continue in Amaryl` or
  `unavailable`; `live_chat_enabled` is always `false` until a harness is
  verified for managed hosting, and a failed collaborator projection degrades
  to `unavailable` with native handoff instructions instead of fabricating a
  conversation or link. Raw session ids, root refs, transcripts and locators
  are never forwarded.

If the helper fails for one home `resume` call, that home is still returned with
`available: false`, a safe `reason` and `state: unavailable`. If `list` or
`voices` fails, the overview itself returns an unavailable payload.

### `GET /api/strategy/topics/{issue_id}?since_revision=N`

Validates `issue_id` (invalid ids return HTTP 400) and `since_revision`
(non-negative integer; invalid values return HTTP 422). Runs
`resume <issue_id> --json --since-revision N` and
`participants <issue_id> --json` concurrently.

Normalized top-level fields:

- `title`, `alias`, `domain`, `status` and `dispatch` (nullable boolean from
  `dispatch` or `is_dispatch`; `title`/`alias`/`domain`/`status` sanitize to
  empty string when absent). Closed topics without dispatch are projected as
  closed non-dispatch and are never treated as decisions.
- `synthesis`, `current_synthesis`, `syntheses` and `new_syntheses`.
- `captures`, `deltas`, `uncovered_deltas`, `later_deltas`, `new_captures`.
- `dissent`, `open_questions`, `uncertainties`, `evidence`,
  `version_history`, `history_count`, `revision`, `since_revision`.
- `homes`, `home_slots`.
- `participants` with intended pairing plus `eligible`, `bound`, `ambiguous`,
  `binding`, `bindings`, `membership`, `state`, `revision`, `checkpoint`,
  `comment_revision` and preference state.
- `rounds` with `round_key`, `mode`, `participants`, `evidence`, `question`,
  `summary`, `revision`, `actor`, `model`, `at`, `first_takes`,
  `first_take_roles`, `missing_first_takes`, `relayed` and `complete`.
- `memberships`, `invitations`, `invitation_state`.
- `forum`: the read-only forum projection built from `resume`,
  `catchup`, `obligations` and `participants`. It carries
  `original_question`, `current_synthesis` with `through_revision`,
  `revisions_since_checkpoint`/`captures_since_checkpoint`/
  `syntheses_since_checkpoint` and `post_synthesis_changes`,
  `dissent`/`disagreements`, `calls_for_evidence`,
  `unanswered_obligations` (who still owes a reply), `role_states`,
  `authoritative_decisions`, `linked_outcomes` (including linked
  experiments and implementations), `late_corrections`, cursor/state hash and
  read-only flags. `available: false` with a safe reason keeps the rest of the
  topic intact. Helper-only fields such as session ids, transcripts, root refs
  and locators are dropped, and `live_chat_enabled` is never trusted from the
  helper.
- `approval` is always `null` and `approval_asserted` is always `false`;
  helper approval hints are never forwarded as approval state.

Captures, deltas and syntheses keep direct versus relayed provenance distinct
(`provenance` and `relayed_from`) and first pass versus follow-up takes
distinct (`take`: `first` or `followup`). Legacy entries (`legacy: true`) and
entries with missing attribution (`attribution_missing: true`) are separate
flags and are never collapsed together. An invalid position is reported as
`unknown` with `malformed: true` and is never treated as agreement.

### `GET /api/strategy/index`

Reads the configured `decisions_index` markdown file fresh per request and
parses heading entries whose id matches `XD-NNN`:

- `id`, stable heading `anchor`, `title`, `status` (`accepted`, `superseded`
  or `proposal`; `unknown` when missing or unrecognized).
- `source` (`label`, `href`, `version`, `reference`) and flattened
  `source_label`, `source_href`, `source_version`, `source_reference`.
- `what_it_decides`, `what_it_proposes`, `evidence`, `unknowns`,
  `status_change_rule`.
- `reference_bead`: a validated record reference id (safe identifier pattern;
  one trailing sentence-punctuation mark is stripped, and `..` or a trailing
  `.` is rejected), or `null` when absent or invalid (invalid references are
  kept out of links and reported in `warnings`).
- `domains` rows with `domain`, `disposition`, `pinned_evidence`, `owner`,
  `owner_reference` and `smallest_independent_test`.

Dispositions normalize to `adopted`, `adapted`, `rejected` or
`not applicable`; unexpected or missing values become `unknown`. Owner
references are recorded durable pointers and are returned as text only, never
resolved or fetched. Malformed rows and headings are tolerated and reported in
`warnings` rather than failing the response.

## Sanitization and whitelisting

Responses are built by explicit whitelists; arbitrary helper keys are never
forwarded. Every emitted string passes sanitization that redacts:

- agent session identifiers (`ses_...`),
- raw binding references and `root_ref` tokens,
- filesystem and home-directory paths, and `file://` targets.

Binding summaries use only the safe keys listed above. Index links keep only
`http://` and `https://` targets; other schemes are dropped, and relative
references remain plain reference text. The server never proxies or fetches
index link targets, never exposes filesystem paths, and never includes
inaccessible content.

## Unavailable semantics

Helper or index failures never produce HTTP 500. Missing, unconfigured,
non-zero, timed-out or invalid-JSON helper calls and missing, unconfigured or
malformed index files return HTTP 200 with:

```json
{"available": false, "reason": "helper_unavailable", "observed_at": "2026-01-01T00:00:00Z"}
```

Reason codes are stable machine-readable tokens such as `helper_unconfigured`,
`helper_not_found`, `helper_failed`, `helper_timeout`, `invalid_json`,
`index_unconfigured`, `index_unavailable` and `index_malformed`. Helper
stderr is never echoed. Successful payloads include `available: true` and
`observed_at`. Invalid topic ids and invalid `since_revision` values remain
request validation errors (400/422) because no helper is called for them.

## Web destination (`#/strategy`)

The web app exposes the Strategy destination as a first-class top-level route,
read-only and projection-only. It never writes, enrolls, sends or tracks, and
never persists live owners, statuses or gates in browser storage; only the
in-memory shared GET cache holds a response while its consumers are mounted,
and idle entries are evicted when their last consumer unmounts.

### Routes

Parsed in `web/src/app/route.ts` and listed in `web/src/routes.manifest.json`:

| URL | Route | View |
| --- | --- | --- |
| `#/strategy` | `{ name: 'strategy' }` | Overview (default) |
| `#/strategy/overview` | `{ name: 'strategy', section: 'overview' }` | Overview |
| `#/strategy/discussions` | `{ name: 'strategy', section: 'discussions' }` | Discussions list (add `?view=compare` for Compare participants) |
| `#/strategy/discussions/<topic-id>` | `{ name: 'strategy', section: 'discussions', topicId }` | Topic reader (add `?since=N` for an in-memory checkpoint) |
| `#/strategy/decisions` | `{ name: 'strategy', section: 'decisions' }` | Decisions (add `?entry=XD-NNN` to focus an entry) |
| `#/strategy/research` | `{ name: 'strategy', section: 'research' }` | Research proposals |
| `#/w/strategy?project=<home>&topic=<topic-id>&outcome=<bead-id>` | `{ name: 'workspace', workspace: 'strategy' }` (query read from the hash) | Restores the project/topic context, opens the companion rail's Decisions tab and focuses the accepted outcome |

Unknown strategy subpaths fall back to Overview rather than guessing a
section. `routeHash` round-trips every path; a bare route stays `#/strategy`
and only an explicit `section: 'overview'` serializes to `#/strategy/overview`.
Section tabs in `web/src/views/StrategyView.tsx` are URL-backed, keyboard
accessible (`role="tablist"`, roving `tabIndex`, arrow/Home/End activation) and
phone-friendly.

### Navigation

- Desktop sidebar `NAV` (`web/src/shell/Sidebar.tsx`): Strategy item in both the
  expanded list and the collapsed icon strip, with `aria-current="page"`.
- Phone `TabBar` (`web/src/shell/TabBar.tsx`): five tabs (Home, Sessions, Fleet,
  Issues, Strategy).
- Command palette: Go-to `Strategy` item.
- Keyboard chord: `G G` (unused before this destination).
- Shortcut help (`web/src/dialogs/ActionDialogs.tsx`) lists the updated chord.

### Overview

`web/src/views/StrategyView.tsx` reads `/api/strategy/overview`
(`cache: 'no-store'`) through the shared in-memory GET cache in
`web/src/components/strategy/strategyReadCache.ts`: consumers of the same key
share one in-flight GET, revisiting a section refreshes it, an idle entry is
evicted when its last consumer unmounts so a later visit fetches fresh data,
and nothing is written to `localStorage` or `sessionStorage`. The presentational
`web/src/components/strategy/StrategyOverview.tsx` renders the pure projection
from `web/src/components/strategy/strategyModel.ts`:

- Three strategy homes with current focus, evidence-backed direction, open
  questions, evidence and linked topics (each topic links to
  `#/strategy/discussions/<topic-id>`). Homes and participants distinguish
  `live`, `mismatch`, `stale`, `unbound`, `unknown`, `ambiguous` and
  `unavailable`; stale/unbound/unknown are never shown as live.
- Six distinct permanent participants, each showing display/role, intended
  pairing (agent, harness, host, apps) versus observed harness, model, version
  and binding state with an explicit per-field state. A missing binding is
  `unbound`/`unknown`, never live; multiple bindings are `ambiguous`; stale and
  unavailable win over a surface-level live flag.
- Retained viewpoint, last contribution and open request use their own
  historical model/actor/role/provenance fields. Model or thread replacement
  never rewrites historical authorship or borrows the current model.
- Preference shows `recorded`, `unknown`, `not_recorded` or `unavailable`
  explicitly, with the caveat that preference is not consent, availability, or
  proof of an active chat.
- Sensitive tokens (session ids, binding aliases, `root_ref` values, paths and
  credential-shaped strings) are redacted before rendering; raw locators are
  never displayed.
- Permanent collaborators render as read-only cards with their current
  conversation, replaceable conversation history, retained positions, open
  questions, unanswered obligations and an honest capability badge
  (`board-only`, `open original`, `attach existing`, `continue in Amaryl` or
  `unavailable`) plus native handoff instructions. Managed live chat is never
  enabled here: cards expose no buttons or anchors, and unavailable
  projections say so instead of faking a deep link or session.
- No write, enroll or send controls exist; every request from the destination
  is a GET.

### Discussions list

`web/src/components/strategy/StrategyDiscussions.tsx` builds one entry per
linked topic from the overview and fetches every linked topic with
`getStrategyTopic` (`cache: 'no-store'`); entries are deduplicated by topic id,
merge every linked home and keep pending, error and unavailable topics with
their honest state. Titles, aliases, domains and statuses prefer loaded topic
metadata, then overview `linked_topics`/existing metadata; an overview status
that is known (for example `closed`) is never downgraded to unknown when a
loaded topic omits it. Search matches aliases and titles; filters narrow by
home domain, runtime participant/role, mode (first pass vs follow-up), open
request and activity, and unmatched filters show an explicit empty state. Round
markers are coordination receipts, not votes; ordinary closed non-dispatch
topics are labelled `Closed · not a decision` and are never rendered as settled
or decided. "Catch up from revision N" pins the current revision for that topic
in React state only (never `localStorage`) and opens the reader; returning to
the list shows the pinned checkpoint until cleared. The list/compare toggle is
URL-backed via `?view=compare` (pushed with `pushState`, preserved across
Back/Forward), and clearing a checkpoint removes the stored entry and strips
`?since` from the hash with `replaceState` while preserving other query
parameters. Direct topic URLs skip the overview fetch until the user returns
to the discussions list.

### Topic reader

`web/src/components/strategy/StrategyTopicReader.tsx` renders one topic from
`GET /api/strategy/topics/<topic-id>` plus the decisions index
(`GET /api/strategy/index`). The header shows the sanitized topic title
(falling back to the issue id, never a home title), alias when it differs from
the id, status label and closed non-dispatch note; changing topics remounts the
reader keyed by topic id and clears the previous topic's data/tab. Direct URLs
and `?since=N` checkpoints are supported; the checkpoint is sent as
`since_revision` and the reader reports changed-since-checkpoint contributions
and synthesis versions (or states that nothing changed) without inventing a
delta when no checkpoint is pinned. Capture identity uses the shared
`captureIdentityLabel`: first non-empty display, role or actor, with
`Unattributed` only when attribution is missing or all three are empty.
Summary, Discussion, Evidence, Decisions and History tabs are keyboard
accessible (arrow/Home/End) and phone-friendly. The reader keeps direct vs
relayed provenance and first pass vs informed follow-up takes distinct, shows
synthesis, agreement, objections/amendments/uncertainty, open questions,
evidence, round markers/coordination receipts, memberships, warnings and prior
synthesis versions. Accepted decisions are matched from the index by normalized
domain and shown separately from proposals; missing synthesis is stated
honestly, malformed/ambiguous entries are flagged and never treated as
agreement, unavailable topics render an unavailable state, and sensitive text
reuses the shared `redactSensitiveText` and `capturePositionLabel`
sanitizers.

The reader also renders the forum readback: original question, current forum
synthesis with its through-revision, changes since the checkpoint (including
late corrections and post-synthesis changes), dissent and disagreements, calls
for evidence, who still owes a reply, role states, authority references with
only `http://`/`https://` links, and linked outcomes (decisions, experiments
and implementations). When the forum projection is unavailable the reader
states that honestly and keeps the rest of the topic. Helper alias fields
(`authoritative_decisions`/`decision_references`/`authority_references`,
`calls_for_evidence`/`evidence_calls`,
`unanswered_obligations`/`outstanding_obligations`, and the
`new_history`/`new_captures`/`new_syntheses` deltas) are unioned server-side
without empty-list shadowing, and catchup plus obligations role states merge to
one entry per role with topic fields and obligations preserved. The forum
section stays read-only with no buttons and never renders raw session,
transcript, root-ref or locator values.

### Workspace panels

`web/src/views/WorkspacePanels.tsx` composes configured workspaces and groups
from the declarative workspace config, rendering strategy panels through the
shared `StrategyView` sections (`strategy-overview`, `strategy-discussions`,
`strategy-decisions`, `strategy-research`) and session panels through the
shared `SessionCanvas`. Two strategy panels in one workspace (for example an
Overview and a Discussions panel) share one overview GET through
`strategyReadCache`, so a topic or collaborator referenced from multiple
workspaces is not duplicated into a second renderer or separate state tree.
Switching panels or reloading a workspace never prompts, enrolls, mutates
execution pins or issues non-GET requests.

### Compare participants

`web/src/components/strategy/StrategyCompare.tsx` (reachable from the
Discussions view toggle or `?view=compare`) compares participants `within` one
home domain or `across` domains using the pure `buildStrategyCompare`
projection. Every take is kept separately with its take/provenance labels
(first pass, informed follow-up, direct, guest, relayed); columns are keyed by
topic and participant role, falling back to the capture identity for
role-less captures so actor-only contributors get distinct columns instead of
being merged or dropped. Topic titles in compare links and synthesis changes
use the sanitized topic title, falling back to the issue id or
`Strategy topic`. Disagreement, convergence, missing first takes and synthesis
version changes are listed explicitly with links to the source topic reader;
missing responses show role parentheses only when the role is non-empty and
differs from the display identity. The UI never claims unanimity, consensus or
settlement and never substitutes a single latest opinion per domain. Columns
sit side-by-side on desktop and stack on phones.

### Decisions

`web/src/components/strategy/StrategyDecisions.tsx` renders accepted and
superseded entries from `GET /api/strategy/index` (read fresh on every visit with
`cache: 'no-store'`; no payload, owner, status or gate is cached in
`localStorage`). Proposal entries are never shown as accepted or decided; they
are listed only in Research with an explicit note. Every decision shows:

- the authority caveat that the decision binds only within its source text;
- what it decides, its evidence, its status-change rule and any recorded
  unknowns (unknowns are preserved, never dropped or filled in);
- source label and pinned version/reference, linking only `http://` and
  `https://` targets with `target="_blank"`/`rel="noreferrer noopener"`;
  relative references stay plain text and are never fetched or proxied;
- per-domain adoption rows for every recorded domain with one of the five
  dispositions (`adopted`, `adapted`, `rejected`, `not applicable`, `unknown`),
  pinned evidence, `owner_reference` labelled as a recorded durable pointer (not
  a live assignee) and the smallest independent test;
- the linked decision record (validated `reference_bead`) fetched through the
  existing `getDetail` endpoint, with an explicit unavailable state when the
  record cannot be read; `?entry=<id>` marks the focused entry.

Loading, unavailable (`index_unavailable`, `index_malformed`,
`index_unconfigured`), empty and partial-index states are honest: malformed
entries are kept as recorded with a partial warning, unknown-status entries are
listed separately and never promoted to accepted, and a Refresh button re-reads
the index. The shared presentational pieces live in
`web/src/components/strategy/StrategyIndexShared.tsx`.

### Accepted outcomes and companion rail

`web/src/components/strategy/StrategyCompanionRail.tsx` renders accepted
outcomes at the top of the companion rail's Decisions tab. Urgent outcomes
(Red Zone / invalidated premise) sit above High-priority accepted outcomes;
routine PR, merge and worker-completion outcomes never appear. Each outcome
shows Requested, Delivered, Independent acceptance, Evidence (validated
`http(s)` links), Strategic implications and one independent badge per
non-founder reader, mapped to participant labels when available.

The rail offers **Review later** (founder-local read state) and the explicit
opt-in **Ask for independent assessment**; assessment is never sent
automatically. Both actions use the existing signed write challenge:

- `POST /api/strategy/workspaces/outcomes/{bead_id}/state` with
  `{ outcome_key, state }` updates only the founder's read state and returns
  the merged `read_states` plus `accepted_outcomes`.
- `POST /api/strategy/workspaces/outcomes/{bead_id}/assess` with
  `{ outcome_key, recipients? }` dispatches only to connected recipients and
  reports `invited`, `delivered` and `connected` honestly.

A deep link `#/w/strategy?project=<home>&topic=<topic-id>&outcome=<bead-id>`
selects the named project and topic for display, switches the rail to
Decisions and focuses the matching outcome (`bead` or `outcome_key`).
`GET /api/strategy/workspaces` also exposes the same `accepted_outcomes`
rows with independent per-reader states.

### Research

`web/src/components/strategy/StrategyResearch.tsx` renders only proposal
entries from the same fresh index read. Each proposal states explicitly that it
is not an ADR, authorizes nothing and is not an accepted decision record; it
shows what it proposes, evidence, preserved unknowns, status-change rule, source
with the same link rules, per-domain rows with all five disposition values, and
the reference record when present (with the same explicit unavailable state).
Accepted and superseded entries are excluded from Research and linked to
Decisions instead. Refresh re-reads the index; empty and unavailable states
never fabricate proposals.

### Issues direct entries

`web/src/components/issues/StrategyHomes.tsx` keeps the existing detail-modal
read for topics, homes and related decisions and adds direct anchors into the
same Strategy destination: `#/strategy` for a strategy home,
`#/strategy/discussions/<topic-id>` for a topic (opening the same reader) and
`#/strategy/decisions` for a linked decision. Direct URLs preserve browser
Back/Forward and survive refresh; `onOpenStrategy` threads an SPA navigation
callback from `web/src/App.tsx` through `IssuesView`/`FullIssuesView` while the
anchors remain plain `href` links. The Issues strategy section stays read-only
and still exposes no bind, enroll, send, write or review controls.

The API client (`web/src/api.ts`) exposes `getStrategyOverview`,
`getStrategyTopic(issueId, sinceRevision?)`, `getStrategyIndex` and the existing
`getDetail`, all GET with `cache: 'no-store'`, plus the accepted-outcome
actions `setStrategyOutcomeState` and `assessStrategyOutcome` through the
existing signed write challenge.

### Synthetic fixtures and tests

`web/e2e/fixture-server.mjs` serves generic synthetic strategy fixtures
(`domain-alpha/beta/gamma`, synthetic participants/harnesses/hosts) when
`POST /__fixture/strategy-destination?mode=<mode>` enables them. Modes:
`populated`, `unknown`, `mismatch`, `stale`, `unbound`, `unavailable` and
`empty`; `off=1` disables the fixture and `/__fixture/reset` clears it. In
`populated` mode the payload mixes live, mismatch, stale, unbound, unknown and
ambiguous participants so each state is rendered explicitly. Topic and index
fixtures back `GET /api/strategy/topics/<topic-id>` and
`GET /api/strategy/index`. In `index_mode=populated` the synthetic index holds
`XD-101` (accepted, all five dispositions, unknowns and a linked record),
`XD-103` (superseded, relative source kept as plain text) and `XD-102` (proposal
listed only in Research); `index_mode=partial` adds `XD-105` (missing domain
rows and an unavailable linked record), `XD-106` (relative source), `XD-107`
(unknown status) and a malformed entry, while `index_mode=empty|malformed|unavailable|unconfigured`
exercise honest empty and unavailable states. `topic_mode=populated|nosynthesis|ambiguous|unavailable`
and `delta=1` exercise the topic reader states and the revision-4 delta; topic
aliases map Issues topic entries to the same reader fixtures. The same fixtures
serve `forum` readback, permanent `collaborators` (board-only and unavailable
capability states) and `POST /__fixture/workspaces?action=configure` for
config-driven workspace panels.

- Unit tests: `web/tests/strategyRoute.test.ts` (route parsing/serialization and
  manifest), `web/tests/strategyOverview.test.ts` (pairing states, historical
  authorship, preference normalization and rendered markup),
  `web/tests/strategyDiscussions.test.ts` (discussions aggregation/search/filter/
  checkpoint projection, topic reader/decision matching, compare takes,
  disagreement/convergence/missing, closed non-dispatch wording, hash query,
  forum and collaborator readback projections and the shared GET cache)
  and `web/tests/strategyDecisions.test.ts` (index normalization, accepted vs
  superseded vs proposal separation, all five dispositions, unknown/relative
  source handling, linked-record states and entry focus). Backend parsing is
  covered by `tests/test_strategy_api.py` (including superseded, unknowns and
  validated `reference_bead`).
- Behavioural gates: `web/e2e/strategyDestination.e2e.mjs` (appended to
  `web/e2e/run.mjs`) covers direct routes/back-forward, desktop and phone
  navigation, populated pairing states, collaborator capability badges/native
  handoff/history with zero controls, discussions list/search/filters/
  checkpoint catch-up, topic reader direct URLs/refresh delta/tabs/keyboard,
  forum readback and honest states, compare within/across domains and phone
  stacking, Decisions and Research (fresh index read, dispositions, unknowns,
  linked records, empty/partial/malformed/unavailable recovery, keyboard tabs
  and Issues direct entries to the same reader), config-driven workspace
  panels sharing one overview GET, every fixture mode, zero write controls,
  zero non-GET requests, zero console errors and review PNGs at 3440x1440,
  1440x900 and 390x844 (`strategy-destination`, `strategy-discussions`,
  `strategy-topic`, `strategy-compare`, `strategy-decisions` and
  `strategy-research`). `web/e2e/strategyHomes.e2e.mjs` keeps the Issues
  discovery/detail checks and audits the direct Strategy links.
- Verification: `python3 -m pytest tests/test_strategy_api.py
  tests/test_public_hygiene.py -q`, `npm --prefix web test`,
  `npm --prefix web run build`, `python3 scripts/audit_public_tree.py`, and the
  two e2e gates against `web/e2e/fixture-server.mjs` with a fresh `SHOTS_DIR`.