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
