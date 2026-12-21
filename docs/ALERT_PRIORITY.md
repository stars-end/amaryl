# Alert priority ranking (System-1 decision model)

Amaryl's Inbox can optionally rank active alerts with a **System-1 decision
model** — a fixed, versioned set of binary Noul questions on the
`/v1/systemone` route. It makes **zero generative LLM calls**, never rewrites
alert text, and never drops an alert. The feature is **off by default**:
nothing configured means zero network calls.

## Configuration

Add a `[alerts.decision_model]` table to `config.toml`:

```toml
[alerts.decision_model]
enabled = true
provider = "typesafe"          # "foundry" or "typesafe"
model = "jev-1.14.0"           # pinned snapshot; moving aliases/unversioned names are rejected
endpoint = "https://decision-model.example.com"
api_key_env = "AMARYL_DECISION_MODEL_API_KEY"  # env var NAME, never the key itself
timeout_seconds = 2
question_set_version = "alert_priority_v1"
```

- `provider` must be `foundry` or `typesafe`. Foundry requests are sent to
  `<endpoint>/providers/microsoft/v1/systemone` (or to `endpoint` directly
  when it already ends with that path) with an `api-key` header and the
  `decision-1.1` deployment name; responses must name
  `microsoft-decision-1.1` (case-insensitive). TypeSafe uses
  `Authorization: Bearer <key>` and requires an exact model match.
- `model` must pin an explicit version. Tokens such as `latest`, `preview`,
  `canary`, `nightly`, `edge`, `alpha`, `beta`, `rc`, `auto`, `current`,
  `head`, or `default`, and names with no digit, are rejected.
- `endpoint` is a base `http(s)` URL with no credentials, query or fragment.
  Leave it unset for TypeSafe to use its default `/v1/systemone` URL.
- `api_key_env` is an uppercase environment variable name. The secret stays in
  the environment.
- `timeout_seconds` defaults to `2` and must be finite and positive.
- `question_set_version` names the fixed question set (`alert_priority_v1`).

Every field also has an `AMARYL_ALERTS_DECISION_*` environment override
(`ENABLED`, `ENDPOINT`, `PROVIDER`, `MODEL`, `API_KEY_ENV`,
`TIMEOUT_SECONDS`, `QUESTION_SET_VERSION`). Demo mode ignores decision-model
configuration.

## Question set and shared state

Each active alert is scored in **one** `/v1/systemone` call carrying all four
binary Noul questions over one shared state document:

| Question id | Meaning |
|---|---|
| `needs_founder_action` | The founder must decide, approve or intervene. |
| `active_p0_p1_blocker` | An active P0/P1 blocker is degrading shipped work or users. |
| `self_healed_or_routine` | The condition is routine, transient or already handled. |
| `lead_can_resolve_alone` | A repo lead can handle it without founder input. |

The state document is canonical sorted-key JSON containing **only**:
`key`, `source`, `repo`, `severity`, `summary`, `action`, `age_minutes`,
`repeat_count`. Before serialization, tokens, API keys, bearer strings,
credentialed URLs, and emails are redacted. Long text fields are
deterministically trimmed so the canonical UTF-8 JSON never exceeds 32 KiB.

## Deterministic combiner

The model's raw Noul probabilities are combined in code (not by a model):

| Signal | Weight |
|---|---:|
| `needs_founder_action` | +0.35 |
| `active_p0_p1_blocker` | +0.30 |
| `self_healed_or_routine` | −0.30 |
| `lead_can_resolve_alone` | −0.15 |

The weighted sum is clamped to `[0, 1]` and rounded to six decimals.
Tiers: `top` ≥ 0.65, `normal` ≥ 0.35, otherwise `low`.

**Layer 1 is authoritative:** an active `error` or `critical` alert is never
below the `normal` tier (its score is floored at 0.35) and never leaves the
Inbox Alerts section, regardless of model output. Open decision gates are
untouched.

## Cache, shadow log and replay

- **Cache:** `alert-priority-cache.json` under Amaryl's state directory, mode
  `0600`, keyed by SHA-256 of the canonical state, pinned model and question
  set version. An unchanged alert costs zero model calls. Failed calls are not
  cached and are retried with a short in-memory cooldown.
- **Shadow log:** `alert-priority-shadow.jsonl` (append-only, mode `0600`)
  records each successful score: raw Noul probabilities, model,
  `question_set_version`, fingerprint, `key`, `error_floor`, timestamp, score
  and tier. It never stores alert summary/action/source/repo text.
- **Offline replay:** `replay_shadow_log(path, weights=...)` re-scores logged
  records with alternate weights and no network access, preserving the
  previous score/tier for comparison.

## Honest fallback and API

When the model is disabled, unconfigured, unreachable, times out, returns a
malformed payload, or returns a probability outside `[0, 1]`, the alert gets
`priority_unavailable: true` — never a fabricated `0.5` score. Ranking then
falls back to severity and recency, and no alert is dropped.

`GET /api/alerts` (and the alerts carried by `GET /api/queue`) attach
`priority_score`, `priority_tier` and `noul_scores` when a score is available,
otherwise `priority_unavailable: true`. Scoring runs as a background task off
the request path, so `/api/alerts` stays fast.

The web Inbox sorts the Alerts section and alert rows in Updates by
`priority_score` descending, tie-breaking by severity
(`critical` > `error` > `warn` > `info`) then recency. When scores are absent,
both sections fall back to severity then recency.
