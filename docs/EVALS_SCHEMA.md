# Amaryl Evals Ledger Schema

**Fleet → Evals** evaluates your Lead and Worker models using **real shipped code outcomes**, not synthetic benchmarks alone. It works with any evaluation runner or CI hook that appends JSON lines to a local ledger file, and optionally merges live routing telemetry from a compatible gateway (such as Magpie).

## Configuration

Add an `[evals]` section to `~/.config/amaryl/config.toml` (or set environment variables):

```toml
[evals]
# Path to your append-only JSONL code-quality ledger (optional)
ledger_path = "~/.local/state/amaryl/evals-ledger.jsonl"

# Optional: directory of daily YYYY-MM-DD.jsonl(.gz) routing telemetry logs
# magpie_routing_dir = "~/.config/magpie/routing"

# Optional effective policy provenance (summary metadata wins when present)
# policy_source_revision = "policy-rev"
# experimental_arm = "treatment"

# Snapshot cache TTL in seconds (clamped to 5..900, default 120)
cache_ttl_seconds = 120
```

Environment overrides:
- `AMARYL_EVALS_LEDGER`
- `AMARYL_MAGPIE_ROUTING_DIR`
- `AMARYL_EVALS_CACHE_TTL_SECONDS`

If neither file nor directory exists, **Fleet → Evals** stays quiet with a clean setup hint.
There is no default routing directory: if both `evals.magpie_routing_dir` and
`AMARYL_MAGPIE_ROUTING_DIR` are unset, no routing telemetry path is read.

## Code-Quality Ledger (`evals-ledger.jsonl`)

Each line is a JSON object describing one completed unit of work (typically one closed Bead / merged PR).

### Minimal Example

```json
{
  "bead_id": "proj-104",
  "repo": "acme-app",
  "closed_at": "2026-04-12T18:45:00Z",
  "served_model": "zhipu/glm-5",
  "lead_model": "anthropic/claude-opus-4-6",
  "merged": true,
  "loc": 148,
  "changed_files": 4,
  "lead_review_rounds": 0,
  "rework_commits": 0,
  "resumes": 0,
  "ci_red_runs": 0,
  "regressions_7d": 0,
  "wall_clock_to_merge_s": 420
}
```

### Supported Fields

| Field | Type | Notes |
| --- | --- | --- |
| `bead_id` | string | Unique task/Bead ID (alias: `bead`). |
| `repo` | string | Repository name for per-repo cohort breakdowns. |
| `closed_at` | ISO-8601 or epoch | Window timestamp (fallbacks: `merged_at`, `pr_merged_at`, `updated_at`, `launch_ts`, `timestamp`, `ts`). |
| `served_model` | string | Model that executed the worker task (fallbacks: `dominant_model`, `attributed_model`, `model`, `served_models[0]`). |
| `lead_model` | string | Optional orchestrator/Lead model that planned and reviewed the task (alias: `owner_lead`). |
| `bucket` | string | Optional filter bucket. Rows with `in_progress`, `unattributed`, or `mixed_failover` are excluded from clean model comparisons. |
| `attribution_mode` | string | `"clean_100"` (or `"clean"`) when 100% single-model, `"dominant_85"` (or `"dominant"`) when >=85% single-model. |
| `model_share_pct` | number | Percentage of calls served by `served_model` (defaults to `100.0` for `clean_100`). |
| `merged` | boolean | Whether the PR merged (alias: `pr_merged`). |
| `loc` | integer | Total changed lines (fallbacks: `diff_loc`, or `additions + deletions`). |
| `changed_files` | integer | Number of files changed in the PR. |
| `is_substantial` | boolean | Optional override. Defaults to `loc >= 100` or `changed_files >= 3`. |
| `lead_review_rounds` | integer | Number of review/fix cycles requested by the Lead. |
| `rework_commits` | integer | Number of follow-up repair commits after initial PR open. |
| `resumes` | integer | Number of worker restarts/resumes required. |
| `ci_red_runs` | integer | Failed CI runs before merge (aliases: `ci_failures`, `ci_failed_runs`). |
| `first_pass_clean` | boolean | Optional override. Defaults to `merged && lead_review_rounds == 0 && rework_commits == 0 && ci_red_runs == 0`. |
| `rework_tax` | number | Optional override. Defaults to `resumes + lead_review_rounds + rework_commits`. |
| `regressions_7d` | integer | Count of follow-up bugfix/revert tasks linked within 7 days of merge. |
| `wall_clock_to_merge_s` | number | Elapsed seconds from start to merge (aliases: `merge_seconds`, `time_to_merge_s`). |
| `ttft_p50_ms` | number | Optional median time-to-first-token in milliseconds. |
| `decode_tps` | number | Optional decode throughput in tokens/sec (alias: `decode_tok_s`). |
| `cache_hit_pct` | number | Optional prompt cache hit percentage `0..100` (or `cache_hit_ratio` `0..1`). |
| `tool_loop_health` | object | Optional object with `premature_stops`, `has_premature_stop`, `has_delimiter_leak`, `leaked_delimiters`, `has_first5_break`, `first5_premature_stops`, `first5_leaked_delimiters`. |

## Optional Routing Telemetry Logs (`magpie_routing_dir`)

If you use the optional Magpie adapter (or emit compatible daily JSONL files named `YYYY-MM-DD.jsonl` or `YYYY-MM-DD.jsonl.gz`), Amaryl aggregates:
- **Calls, errors, and failover counts** per `(provider, model)` split by role (`lead` vs `worker` inferred from group name).
- **Latency percentiles** (`TTFT p50/p90`, `turn latency p50/p90`) and **decode speed (`tok/s`)**.
- **Prompt cache hit rate (%)** and average output tokens per turn.

Routing telemetry is strictly read-only and never required for core Beads or Ledger evals.

## Versioned Projection (`summary.json` schema v2)

Alongside the legacy v1 `summary.json` (same `windows` layout as above), Amaryl reads a
**versioned projection** (`schema_version: 2`) that carries the multi-repo weekly report,
founder question queue, host-local behavioral findings, paired orchestration efficiency,
and explicit repo coverage. v1 documents keep their historical "absent means 0" defaults;
v2 documents are **null-preserving** — any unknown or pending fact stays `null` and is
excluded from rate denominators instead of being coerced to `0` / `0.0` / `false`.

### Null-preservation rules

| Fact | Legacy v1 behavior | Versioned projection v2 |
| --- | --- | --- |
| `first_pass_clean` (ledger rows) | derived from `merged` + zero review/rework/CI counters | `null` unless review, rework **and** CI evidence are all known (never derived without CI evidence) |
| `lead_review_rounds`, `rework_commits`, `ci_red_runs`, `regressions_7d` (ledger rows) | absent = `0` | absent/`null` = unknown; a `null` always stays `null` |
| `regressions_7d` | absent = `0` | known only when reported or `regressions_7d_finalized: true`; otherwise pending |
| Worker `first_pass_pct`, `ci_fail_rate`, `regressions_7d`, `rework_tax_avg`, latency fields | absent = `0` / derived | `null` when no evidence; pending counts (`first_pass_pending`, `ci_pending`, `regressions_pending`) surface on every worker row |
| Summary `worker_first_pass_pct` | denominator = merged | denominator = merged minus pending outcomes (`first_pass_pending`) |
| Quality metrics (`churn_*`, `lead_defect_escape_rate`, `ic_drift_call_ratio`, `founder_steering_per_10_beads`, hold/escape counts, unknown flags) | absent = `0` / omitted | absent or `null` stays `null`; unfinalized churn rows stay `null` and are surfaced as coverage, never `0` / `0.0` / `false`. Mixed-schema lead merges sum only known integer counts and keep boolean flags `null` when any contributing record omits or nulls them |

Ledger rows opt into the versioned semantics per row via `schema_version: 2` (the shape
`yolo-eval` emits); mixed documents may contain both legacy and versioned rows.

### Optional projection sections (tolerant, all optional)

Each section lives at the top level of a v2 `summary.json` (v1 documents may also carry
them). Missing sections are never silently treated as zero — they appear as coverage
banners.

| Key | Shape |
| --- | --- |
| `weekly_report` | `fleet-weekly-report/v1` (or `/v2`): six `questions` numbered 1..6 (`evidence_metric_ids`, `answer_ref`, optional `answer`), `metric_rows` (`metric_id`, `product`, `kind: rate\|event`, `n`, `numerator`, `denominator`, `verdict: improved\|regressed\|no_change\|insufficient_n\|unavailable`, optional `missing_cohort`, `missing_count`, `population`, `comparison_mode`), `founder_questions` (max 5, `status: unresolved`), `founder_questions_cap: 5`, `founder_questions_deferred_count`. Unavailable rate rows keep `0/0` with `verdict: "unavailable"` (never `0.0`); questions missing from the payload are exposed as unanswered slots. |
| `behavioral_findings` | `dx-behavioral-scan/1` summary: `complete`, `sources[]` (`kind`, `available`, `scanned`), `warnings`, `validation` (`ok`, `cases`, `mismatches`), `findings[]` (`scanner`, `polarity`, `value`). Amaryl reduces findings to content-free per-scanner counts (negatives flag on `true`, positives flag on absent behavior); transcript refs (`sha256:`), explanations, and raw metadata never leave the owning host. |
| `pairing` | `sessions.{lead,agy,worker}` each with `sessions`, `turns_total`, `duration_s_total`, optional `unknown_event_count`. Turns/time across the paired lead + agy + worker harnesses, never dollars; any unknown count stays `null`. |
| `coverage` | `repos_declared`, `repos_covered`, `pending_unknown`, `repos[]` (`repo`, `pr_count`/`prs`, `covered`, `pending_unknown`, `reason`). Amaryl derives coverage banners from data — repo names are never hard-coded. |
| `sources` / `warnings` | Optional projection-level diagnostics, surfaced verbatim as strings. |
| `quality` | Optional quality rollup block (additive): `schema`, `layers[]`, `window`, `status`, `fleet` (quality metric object), and keyed maps `by_repo`, `by_lead`, `by_lead_model`, `by_worker_model` (each value a quality metric object). Known metric keys are normalized; unknown keys are dropped and explicit nulls are preserved. A window-level `quality` block takes precedence over a top-level one. |

### Quality metrics (additive, null-preserving)

Amaryl passes through upstream yolo-eval quality metrics on existing worker and lead
records without breaking legacy payloads. Every known quality key is always present on
normalized worker rows, worker rollups, and lead rows; when the producer omits a value (or
sends `null`), the field stays `null` and the UI renders `—` instead of `0` / `0.0%`.

Worker fields (`workers[]` and `workers[].by_repo[]`):

| Field | Type | Notes |
| --- | --- | --- |
| `churn_3d_pct`, `churn_3d_fix_pct`, `churn_7d_pct`, `churn_7d_fix_pct` | number or null | Line churn % and fix-induced subset over the 3d/7d window. |
| `churn_3d_finalized_rows`, `churn_7d_finalized_rows` | integer or null | Finalized churn rows backing the percentages; unfinalized coverage is surfaced separately from the value. |
| `lead_defect_escape_rate` | number or null | Rate `0..1` of post-merge defects escaping review. |
| `ic_drift_call_ratio` | number or null | Rate `0..1` of lead calls running inline builds/tests/edits/heavy greps. Lead merges weight by `total_lead_calls` (fallback `overseen_beads`). |
| `founder_steering_per_10_beads` | number or null | Founder steering interventions per 10 merged tasks (kickoffs excluded). |
| `lead_hold_catches_total`, `companion_hold_catches_total` | integer or null | HOLD catch counts by reviewer role. |
| `post_merge_escape_unknown` | boolean or null | True when post-merge escape outcome is unknown. |

Lead fields (`leads[]`): the worker quality fields above plus `total_lead_calls`,
`lead_hold_rate`, `companion_hold_rate`, `lead_review_verdicts_total`,
`companion_review_verdicts_total`, `escaped_beads`, `total_defect_beads`,
`merged_beads`, `steered_beads`, `founder_steering_count`, `founder_kickoff_count`,
and `founder_steering_unknown_merged`. When multiple producer summary records combine
into one lead model, counts are summed (invalid or missing values stay `null` rather than
coercing to `0`), rate/churn metrics are weighted by their relevant denominator
(`ic_drift_call_ratio` weights by `total_lead_calls`, falling back to `overseen_beads`),
and boolean flags are conservative (`true` if any record is `true`, `false` only if
every record explicitly reports `false`, otherwise `null` — a missing field on any
mixed-schema record keeps the merge `null`).

Fleet-level worker churn uses `quality.by_worker_model[model]` when present, while
`workers[].by_repo[]` keeps each raw per-repo producer value. The `quality` block itself is
returned on the snapshot as normalized data (or `null`).

### Policy economics and provenance

Fleet -> Model Evals reports the effective policy provenance and three policy
economics metrics on every snapshot. They are derived only from values already
served by the ledger, summary projection and routing telemetry; no new storage
or second configuration authority is introduced.

**Policy provenance** (`policy`):

- `source_revision`, `experimental_arm` — effective labels. Summary metadata wins
  when present: top-level `policy_source_revision` / `source_revision` and
  `experimental_arm`, or nested `policy.source_revision` / `policy.revision` and
  `policy.experimental_arm` / `policy.arm`. Otherwise the existing `[evals]`
  config keys `policy_source_revision` / `experimental_arm` are used.
- `source` — `"summary"`, `"config"` or `"unknown"`.
- `available` — `true` only when a revision or arm is known.
- Missing values stay `null` (the UI renders `—`) and an unknown source renders
  `unknown`; nothing is fabricated.

**Policy economics** (`policy_economics`):

| Metric | Formula | Inputs |
| --- | --- | --- |
| `cost_per_accepted_outcome` | `total_cost_usd / accepted_outcomes` | Routing `total_cost_usd` and accepted outcomes |
| `accepted_outcomes_per_worker_hour` | `accepted_outcomes / worker_hours` | Accepted outcomes and worker hours |
| `total_requests_per_outcome` | `total_requests / accepted_outcomes` | Routing `total_calls` and accepted outcomes |

Input rules (all null-preserving — a missing or unfinalized input stays `null`,
never `0`):

- `accepted_outcomes`: summary `windows[window].merged` when the summary is used;
  otherwise the count of merged ledger rows when the ledger is configured; else
  `null`.
- `unfinalized`: summary sets `merged_finalized: false` or
  `unfinalized_outcomes > 0`; or any ledger row with `schema_version: 2` lacks an
  explicit `merged` / `pr_merged` value.
- `lead_attribution_ambiguous`: summary sets `lead_attribution_ambiguous: true`,
  any lead record has an `attribution_mode` other than `clean` / `clean_100`, or
  any worker row has `dominant_85_beads > 0`; or any merged ledger row has an
  `attribution_mode` other than `clean_100` or lacks `lead_model`.
- `worker_hours`: summary `pairing` worker role `duration_s_total / 3600`; else
  summary `windows[window].worker_hours`; else the sum of merged ledger
  `wall_clock_to_merge_s` (aliases `merge_seconds`, `time_to_merge_s`) / 3600
  when every merged row reports a positive value; else `null`.
- `total_cost_usd`, `total_requests`: routing `total_cost_usd` / `total_calls`
  only when routing telemetry is configured and the value is positive; else
  `null`. `worker_cost_usd` is the routing worker-role cost sum when available
  (informational input).
- `blocked_reason`: `unfinalized`, `lead_attribution_ambiguous`,
  `missing_accepted_outcomes` or `no_accepted_outcomes` when a precondition
  fails. In every blocked case all three metrics stay `null` and the UI renders
  `—` with the reason.

### Snapshot additions (`/api/evals`)

Every snapshot includes (null/empty when the producer does not supply them):

- `coverage_banners[]` — `{source, reason, detail}` for unconfigured routing/ledger,
  summary fallbacks, missing projection sections, unavailable behavioral sources,
  uncovered repos, and pending first-pass outcomes.
- `weekly_report` — normalized six-question report (or `null`).
- `founder_questions`, `founder_questions_cap`, `founder_questions_deferred_count`.
- `behavioral_findings` — content-free scanner counts + source coverage (or `null`).
- `pairing` — paired turns/time by harness role (or `null`).
- `coverage` — normalized repo coverage (or `null`); `projection_warnings[]`.
- `quality` — normalized optional quality rollup block (or `null`); additive fields on
  `workers[]`, `workers[].by_repo[]`, and `leads[]` stay `null` when absent.
- `policy` — effective policy provenance `{source_revision, experimental_arm, source, available}`.
- `policy_economics` — derived policy metrics, input snapshot and `blocked_reason`
  (all metric values stay `null` when unavailable or blocked).

The four `sources.ledger` / `sources.summary` / `sources.routing` keys keep their existing
shape; `sources.summary` additionally reports `projection_sections` availability via the
top-level snapshot keys above.
