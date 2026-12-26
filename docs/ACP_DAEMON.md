# Decoupled Antigravity ACP Daemon (`amaryl-acp.service`)

## Why Decouple

When `amaryl-web` owns the `agy acp --stdio` subprocess directly, every web UI
deploy or restart terminates active Antigravity turns, drops in-memory scheduled
tasks inside active ACP sessions, and interrupts local `review-ping` wakes.

Running `amaryl acp serve` as a separate user systemd unit (`amaryl-acp.service`)
splits those lifecycles cleanly:

- **`amaryl-acp.service`** owns the `agy acp --stdio` child process, persisted
  session mappings (`agy-sessions.json`, mode `0600`), and the local-only `0600`
  Unix domain socket (`~/.config/amaryl/agy-acp.sock`).
- **`amaryl-web.service`** attaches to that socket as a thin client over Unix
  HTTP + SSE (`RemoteAgyAcpClient`). Restarting `amaryl-web.service` closes only
  the web server's client connections; active turns and schedules inside
  `amaryl-acp.service` continue uninterrupted and resume streaming as soon as
  `amaryl-web` comes back up.
- **Local CLI tools** (such as `review-ping`) continue speaking to the exact
  same `0600` Unix socket (`GET /sessions`, `POST /sessions/{target}/prompt`)
  with zero changes.
- **ACP launch environment:** every `agy acp` subprocess starts with
  `AMARYL_AGY_ACP=1` and `AMARYL_AGY_CHAIR_MAP` pointing at the `0600`
  canonical-cwd -> chair map (`<state_dir>/agy-chair-map.json`, or the fully
  resolved `AMARYL_AGY_CHAIR_MAP` override; written at daemon startup and refreshed
  at launch and on session create/load/remove/account switch, so a fresh boot never
  has a missing-map window). The AGY `gh` merge-guard shim is detected in both
  the shim contract path (`~/.local/share/opencode-server/agy-bin/gh`) and
  the server/install app location
  (`~/.local/share/opencode-server/app/agy-bin/gh`, where
  `app=$HOME/.local/share/opencode-server/app`); when either `gh` is installed and
  executable, that directory is prepended to `PATH` so the merge-ownership guard
  knows which chair is running. The contract path is preferred when both exist.
  Worker and lead environments keep the plain `BoardConfig.agent_env()`.

## Modes (`[agy].mode` / `AMARYL_AGY_MODE`)

| Mode | Behavior in `amaryl-web` |
| --- | --- |
| `auto` (default) | Probes `agy-acp.sock` (`GET /health`) at startup. If `amaryl-acp.service` is healthy, attaches over the socket; otherwise falls back to embedded in-process ACP. |
| `daemon` | Strictly connects to `amaryl-acp.service` over `agy-acp.sock`. Never spawns an embedded `agy` subprocess, and automatically reconnects with backoff if `amaryl-acp.service` starts after `amaryl-web` or restarts independently. Recommended for systemd deployments. |
| `embedded` | Always runs `AgyAcpManager` inside `amaryl-web` (legacy single-process dev mode). |

## Systemd Installation

Unit templates live in [`deploy/systemd/`](../deploy/systemd/):

```bash
mkdir -p ~/.config/systemd/user
cp deploy/systemd/amaryl-acp.service ~/.config/systemd/user/
cp deploy/systemd/amaryl-web.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now amaryl-acp.service
systemctl --user enable --now amaryl-web.service
```

Notice `amaryl-web.service` uses `Wants=amaryl-acp.service` and
`After=amaryl-acp.service` (never `PartOf=` or `BindsTo=`), so routine web
deploys via `scripts/deploy.sh` restart only `amaryl-web.service`:

```bash
# Routine web deploy — leaves amaryl-acp.service and active turns untouched:
./scripts/deploy.sh

# Only when ACP daemon code itself changed and no critical turns are active:
AMARYL_RESTART_ACP=1 ./scripts/deploy.sh
```

## Security & Rollback

- The ACP daemon binds **strictly** to a `0600` Unix domain socket (created
  under `umask 0177`, never TCP) and preserves all existing busy-session (`409`),
  cooldown (`429`), and idempotency guards on `/sessions/{target}/prompt`.
- To roll back to embedded mode without touching systemd units, stop
  `amaryl-acp.service` and set `[agy] mode = "embedded"` (or `mode = "auto"`).

## Held Prompts While Background Work Runs

When agy ends a turn while a background task is still running, the session stays
waiting and a prompt sent without `send_now` is **held** (`202`,
`status: "held"`, `held: true`, `queued: true`). At most one prompt is held per
session:

- A second prompt while one is already held is **refused** with `409` and an
  explicit busy reply (`ok: false`, `busy: true`, `status: "busy"`,
  `refused: true`, plus a `detail` naming the held prompt). The first held
  prompt is never overwritten or lost. `review-ping` / `agent-nudge` callers
  see that refusal in the HTTP JSON reply (and `RemoteAgyAcpClient` raises
  `SessionBusyError` with the same detail).
- `send_now: true` explicitly interrupts the background task and sends the new
  prompt; if a held prompt was replaced, the reply carries
  `replaced_held: true` and `replaced_held_prompt` so the replacement is not
  silent.
- `POST /sessions/{target}/cancel` while waiting still cancels the background
  task and discards the held prompt (there is no held-prompt queue; only the
  single held prompt is dropped).

## Durable Schedules

Schedules are owned by `amaryl-acp` and stored in the same `0600`
`acp-queue.sqlite` database as ACP idempotency and queued nudges (never inside
an agent session). They survive both `amaryl-web` and `amaryl-acp` restarts, and
user prompts cannot cancel, reset, stall, or duplicate them.

- **Specs**:
  - `cron`: 5-field expression (`minute hour day-of-month month day-of-week`),
    evaluated in `tz` with 1-minute granularity (no external cron dependency).
  - `every`: duration such as `15m` or `1h` (minimum 1 minute).
  - `once`: `in <duration>` or `at <ISO time>` (must be at least 1 minute in
    the future).
  - Optional `max_runs` (`>= 1`) and `expires_at` (future ISO time or epoch);
    cancelled/completed/expired schedules stop firing and get `next_run_at: null`.
- **Firing**: the daemon scheduler sleeps until the earliest `next_run_at` (or
  `expires_at`) and wakes immediately on create/cancel. Each due schedule is
  claimed atomically: `runs_completed` and the next `next_run_at` advance in the
  same transaction that records the firing in `schedule_firings`. Delivery uses
  the existing prompt path with `allow_steer=false`, `queue_if_busy=true`, and
  idempotency key `schedule:<id>:<scheduled_ts>`; schedule firings never issue
  `session/cancel`. Missed ticks while the daemon is down coalesce into at most
  one firing per schedule, then `next_run_at` jumps to the next future tick.
- **Routes** (on the same local `0600` Unix socket):
  - `GET /schedules` (optional `?target=`) → `{"ok": true, "schedules": [...]}`
  - `POST /schedules` with `target`, `prompt`, `kind` (`cron|every|once`),
    `spec`, and optional `name`, `tz`, `max_runs`, `expires_at`, `created_by`
    → `201` with flattened schedule fields plus `schedule`. Validation is strict
    (`400`): target must be registered, prompt at most 16 KB, interval at least
    1 minute, valid timezone/spec, future `expires_at`.
  - `POST /schedules/prune-agy-polls` → cancels active `<2h` `*:agy`
    operational-poll / self-rearm chains and returns `count` + `pruned`.
  - `DELETE /schedules/{id}` → `200` with `cancelled` and the updated schedule
    (`404` if unknown). Cancelling stops future firings only.
- **`*:agy` short-poll guard**: creating a `<2h` operational-poll or
  self-rearming schedule (short `every`/`once` delay or sub-2h cron cadence, or
  a second `<2h` poll/override chain on the same target within the rolling 2h
  window) for a `*:agy` chair is rejected with `400` / non-zero CLI exit. The
  rolling window counts recent active and completed chain links (not cancelled
  ones), so a woken chair cannot bypass it by waiting for the previous one-shot
  to complete. Redirect execution checks to OpenCode `:4096` lead targets
  (`lead-<x>`, `cos`, or a configured lead), `bd gate`, or
  `delivery_reconcile`. `>=2h` readbacks/watchdogs (with `max_runs` where
  bounded), lead targets, and `--allow-short-agy-poll --reason <why> --max-runs 1`
  emergency one-shots remain allowed; overrides are persisted on the schedule,
  cannot contain self-rearming prompts, and stay inside the same rolling window.
  The daemon startup audit and `amaryl schedule prune-agy-polls` retire stale
  chains carrying embedded re-arm prompts; the delivery loop blocks any that were
  seeded outside create, and only validated persisted overrides are exempt.
- **CLI**:
  ```bash
  amaryl schedule create --target repo:agy --name nightly \
    --cron "0 9 * * 1-5" --tz America/New_York --prompt "Review open work"
  amaryl schedule create --target repo:agy --every 2h --max-runs 12 --prompt-file prompt.txt
  amaryl schedule create --target repo:agy --once "in 1h" --prompt "One-off check"
  amaryl schedule create --target lead-<x> --every 15m --prompt "Check PR queue"
  amaryl schedule prune-agy-polls [--json]
  amaryl schedule list [--target repo:agy] [--json]
  amaryl schedule cancel <id> [--json]
  ```
  `--cron`, `--every`, and `--once` are shorthands for `--kind`/`--spec`; JSON
  output includes `daemon_connected`. JSON timestamps are integer epoch seconds;
  human CLI output formats them as UTC ISO times.
### OpenCode lead targets (no `:agy` wake)

`--target` also accepts a registered **OpenCode lead** name instead of an ACP
`name:agy` target. This keeps a lead from borrowing a high-cost `:agy` companion
chair as a cron alarm: the firing goes straight to the lead's own session. A lead
is addressed by:

- its pin name in `[web].session_pins_file` (`<name>=ses_...`),
- a `lead-<x>` shorthand derived from that pin: `lead-<name>`, plus `lead-<token>`
  for each hyphen-separated word of the name that no other pin shares (a pin
  `nova-radiant-ai` also answers to `lead-nova`; a version suffix such as `-v2`
  is never a token of its own),
- any `[web.leads.<slug>]` name (slug, `lead`, `repo`, `aliases`). These are
  explicit and win over a derived shorthand. A configured lead **without** a pin
  is addressable too: when the schedule fires, its session is found on the
  OpenCode server as the most recently updated root session whose `agent` is the
  configured `lead` (or `slug`); none found is an `error` firing.

Names are case-insensitive. A lead schedule is stored under the lead's canonical
name (the pin name, or the slug for an unpinned lead), so listing by any alias
and the web route `/api/sessions/<canonical>/schedules` all see the same rows.

- A lead-targeted firing is delivered directly to that lead's OpenCode session on
  the local server (`[web].session_server`, `:4096`) with `delivery: "queue"`, so
  it is accepted while the lead is mid-turn and consumed when the turn ends. The
  ACP manager is never called: no `:agy` chair is loaded, prompted, or queued into.
- The lead name is resolved to a session **when the schedule fires**, not when it
  is created, so re-pinning a lead redirects pending schedules. An unregistered
  name is refused at create time (`400`); a lead that no longer resolves, or with
  no reachable OpenCode server, at fire time is recorded as an `error` firing and
  never falls back to ACP.
- Listing, cancellation, durability across `amaryl-acp.service` restarts, and the
  web schedule proxy routes are identical to ACP schedules.

  ```bash
  amaryl schedule create --target <lead> --once "in 1m" --prompt "Check the deploy"
  amaryl schedule list --target <lead>
  ```

### Rescued native schedules

`agy` 1.5.31–1.6.3 keeps its own Run schedule timers inside the agent session
and force-cancels **all** of them the moment a new `session/prompt` arrives, so
asking anything else of the session silently dropped every armed schedule.

The daemon now watches for a live Run schedule tool call and remembers what it
armed. Right before any prompt is sent to that session, each remembered schedule
that has not fired yet is moved into the durable store above, through the same
validation as `POST /schedules`, with `created_by: "acp-rescued"`:

- `DurationSeconds` → `once` at the time the timer would have fired, keeping
  only the time left (never a fresh full duration; raised to the 1-minute
  minimum if less than that was left).
- `CronExpression` → `cron`, with `MaxIterations` as `max_runs`.

A schedule needs a `Prompt` to be rescued: one armed without anything to run is
left to `agy`. A timer that is never interrupted still fires natively and is
never promoted, so nothing fires twice, and a promoted schedule is cleared at
once so nothing is promoted twice. If the agent then cancels the task through
`manage_task`, the rescued durable copy is cancelled with it.

Rescued schedules appear in `GET /schedules` and in the session pane's *Active
schedules* list as soon as they are rescued. Each rescue is reported as a
`schedule_rescued` event on the daemon's global `/events` stream.

Two limits, by design:

- The pending schedules live in the daemon's memory with the session. They are
  only a bridge to the next prompt, because an uninterrupted timer is `agy`'s
  to fire; a daemon restart therefore ends them along with `agy`'s own timers.
- Only an interrupting *prompt* triggers a rescue. Starting a new conversation
  or switching to another saved one in the same target abandons the timers of
  the conversation being left rather than carrying them into a different one.

## Turn Telemetry (`[agy.turn_telemetry]`)

Every ACP turn writes one content-free JSON line recording how it ended: the
`session/prompt` `stopReason`, plan step count and status tally, tool **kinds**
(never titles or arguments) with their statuses, the `usage_update` counters,
duration, queue wait, and whether a cancel conflict was retried. Session ids are
stored as a short hash. Prompt text, replies, tool output and error messages
never reach the file.

- Stored in its own rotating `0600` file (`agy-turn-telemetry.jsonl` beside
  `agy-sessions.json` by default) — **never** in `acp-queue.sqlite`.
- Rotates at `max_bytes` keeping `backups` segments; segments older than
  `ttl_seconds` are pruned.
- Writes are best-effort on a background thread: an unwritable path disables
  telemetry without affecting any turn.
- Set `enabled = false` (or `AMARYL_AGY_TURN_TELEMETRY_ENABLED=0`) to opt out.
