# Read-only Strategy destination

The Strategy destination is a dedicated, read-only projection inside the
existing Amaryl web app. It exposes three GET endpoints backed by a configured
external strategy helper and a configured cross-domain decisions index. There
are no writes, enrollment, sends, tracking, new decision engine or storage
service, and no write routes are registered.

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

Record and topic ids are validated before invocation. Any other subcommand,
extra positional argument, non-integer or negative `since_revision`, or
unconfigured helper is rejected. The helper is never asked to mutate, invite,
send, bind or approve anything. Overview runs `list` and `voices` concurrently
and then `resume` for each discovered home concurrently; each call is bounded
by `timeout_seconds`.

## Endpoints

### `GET /api/strategy/overview`

Runs `list --json`, `voices --json` and `resume <home-id> --json` per home.

- `homes`: `id`, `slot`, `title`, `status`, `updated_at`, `description`,
  `current_focus`, `direction` (also `evidence_backed_direction`),
  `open_questions`, `evidence`, `linked_topics`, `related_decisions`, plus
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

If the helper fails for one home `resume` call, that home is still returned with
`available: false`, a safe `reason` and `state: unavailable`. If `list` or
`voices` fails, the overview itself returns an unavailable payload.

### `GET /api/strategy/topics/{issue_id}?since_revision=N`

Validates `issue_id` (invalid ids return HTTP 400) and `since_revision`
(non-negative integer; invalid values return HTTP 422). Runs
`resume <issue_id> --json --since-revision N` and
`participants <issue_id> --json` concurrently.

Normalized top-level fields:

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

- `id`, stable heading `anchor`, `title`, `status` (`accepted` or `proposal`;
  `unknown` when missing or unrecognized).
- `source` (`label`, `href`, `version`, `reference`) and flattened
  `source_label`, `source_href`, `source_version`, `source_reference`.
- `what_it_decides`, `what_it_proposes`, `evidence`, `status_change_rule`.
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
read-only and projection-only. It never writes, enrolls, sends, tracks, or
caches live owners, statuses or gates.

### Routes

Parsed in `web/src/app/route.ts` and listed in `web/src/routes.manifest.json`:

| URL | Route | View |
| --- | --- | --- |
| `#/strategy` | `{ name: 'strategy' }` | Overview (default) |
| `#/strategy/overview` | `{ name: 'strategy', section: 'overview' }` | Overview |
| `#/strategy/discussions` | `{ name: 'strategy', section: 'discussions' }` | Discussions placeholder |
| `#/strategy/discussions/<topic-id>` | `{ name: 'strategy', section: 'discussions', topicId }` | Discussions placeholder with topic id |
| `#/strategy/decisions` | `{ name: 'strategy', section: 'decisions' }` | Decisions placeholder |
| `#/strategy/research` | `{ name: 'strategy', section: 'research' }` | Research placeholder |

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

`web/src/views/StrategyView.tsx` owns fetch/loading/error/unavailable/empty
state and refetches `/api/strategy/overview` (`cache: 'no-store'`) whenever the
Overview tab is revisited; it clears data when leaving Overview and never
stores live strategy payloads in `localStorage`. The presentational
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
- No write, enroll or send controls exist; every request from the destination
  is a GET.

Discussions, Decisions and Research are honest placeholders: they state that
the section is not available yet and never synthesize records, owners, gates or
preferences. The API client (`web/src/api.ts`) exposes `getStrategyOverview`,
`getStrategyTopic(issueId, sinceRevision?)` and `getStrategyIndex`, all GET with
`cache: 'no-store'`.

### Synthetic fixtures and tests

`web/e2e/fixture-server.mjs` serves generic synthetic strategy fixtures
(`domain-alpha/beta/gamma`, synthetic participants/harnesses/hosts) when
`POST /__fixture/strategy-destination?mode=<mode>` enables them. Modes:
`populated`, `unknown`, `mismatch`, `stale`, `unbound`, `unavailable` and
`empty`; `off=1` disables the fixture and `/__fixture/reset` clears it. In
`populated` mode the payload mixes live, mismatch, stale, unbound, unknown and
ambiguous participants so each state is rendered explicitly.

- Unit tests: `web/tests/strategyRoute.test.ts` (route parsing/serialization and
  manifest) and `web/tests/strategyOverview.test.ts` (pairing states, historical
  authorship, preference normalization and rendered markup).
- Behavioural gate: `web/e2e/strategyDestination.e2e.mjs` (appended to
  `web/e2e/run.mjs`) covers direct routes/back-forward, desktop and phone
  navigation, populated pairing states, every fixture mode, zero write controls,
  zero non-GET requests, zero console errors and review PNGs at 3440x1440,
  1440x900 and 390x844.