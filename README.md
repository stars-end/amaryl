# Amaryl

**A calm, cross-platform founder board and multi-agent session desk for stock [Beads](https://github.com/steveyegge/beads) (`bd >= 1.3.4`), [OpenCode](https://opencode.ai), and [Antigravity (`agy`)](https://antigravity.google).**

Run it as a **Desktop Web PWA** (macOS Safari "Add to Dock" or any browser) or a **Mobile PWA** (iOS/Android Home Screen with WebAuthn passkeys and push notifications) — backed by one locked writer for human decisions and an opinionated 4-role model stack.

> Amaryl is an independent, unofficial open-source project. It is not affiliated with or endorsed by Beads, OpenCode, Antigravity, or Tailscale.

![Amaryl demo screenshot](docs/demo-board.png)

## Why Amaryl?

When you orchestrate multiple coding agents across repositories, chat windows blur together and real approvals get buried under status chatter. Amaryl separates **decisions**, **work state**, and **live agent sessions**:

- **Cross-platform Web & Mobile PWA:** Answer human gates from your desktop browser or iPhone/Android over Tailscale HTTPS, triage Beads in batch, and track delivery status in real time.
- **Native stock Beads (`bd >= 1.3.4`) as the single source of truth:** Zero duplicate kanban database. `NEEDS YOU` surfaces *only* open native human gates (`bd gate --type human`) and `human`-labelled asks, answered through one first-answer-wins writer.
- **Live OpenCode + Antigravity (`agy`) session desk:** Keep the decision rail beside two native OpenCode conversation panes and peek at the paired `agy` companion without losing unsent drafts or scroll position.
- **Opinionated 4-role model framework (`amaryl init`):** Separate **Lead** (frontier reasoning), **Worker Primary** (high-throughput coding), **Overflow/Compaction** (fast high-context), and **Interactive Companion** (`agy`) — with **zero proxy required** out of the box, plus an optional **Magpie** adapter for multi-provider quota pacing and automatic failover.
- **Zero-config demo, 60-second setup:** Preview with `amaryl --demo` immediately, or run `amaryl up` inside any `bd init` repository.

## 10-Second Demo

Preview the full board against the bundled synthetic demo store (`amaryl/fixtures/demo_store.json`) with zero setup:

```bash
pip install amaryl
amaryl --demo --open
```

Or from a source checkout:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
amaryl --demo --open
```

Amaryl prints the clickable `http://127.0.0.1:8787` URL and opens the board in your browser.

## Install

### One-line installer (macOS & Linux)

Uses `uv tool`, `pipx`, or an isolated virtualenv in `~/.local/share/amaryl/venv`:

```bash
curl -fsSL https://raw.githubusercontent.com/stars-end/amaryl/main/scripts/install.sh | bash
```

### `uv` / `pipx` / `pip`

```bash
uv tool install amaryl
# or: pipx install amaryl
# or: pip install amaryl
```

### Homebrew (macOS & Linux)

```bash
brew install stars-end/tap/amaryl
```

## 60-Second Onboarding (`amaryl up`)

Run one command to initialize `~/.config/amaryl/config.toml` (if missing), verify local tools, and start the board:

```bash
amaryl up --open
```

Or step through onboarding explicitly:

```bash
# 1. Auto-detect bd, opencode (~/.opencode/bin/opencode or PATH), agy, and Tailscale
amaryl init --preset frontier-workhorse

#    Force loopback-only localhost mode (127.0.0.1 + 0600 bearer token):
amaryl init --local-only

#    Force Tailscale allowlist + MagicDNS origin mode:
amaryl init --tailscale

#    Print the matching OpenCode agent config snippet:
amaryl init --preset frontier-workhorse --emit-opencode-snippet

#    Optional: enable the Magpie adapter for multi-provider quota pacing & failover
amaryl init --preset frontier-workhorse --with-magpie

# 2. Check prerequisites & config validity
amaryl doctor
```

Available presets:
- `frontier-workhorse` *(default)* — Frontier Lead (`anthropic/claude-opus-4-6`) + Workhorse Worker (`zhipu/glm-5`) + fast Overflow/Compaction (`deepseek/deepseek-chat`) + `agy` companion.
- `balanced` — Lower-cost daily stack (`anthropic/claude-sonnet-4-6` Lead + `deepseek/deepseek-chat` Worker + `agy`).
- `local-ollama` — Air-gapped / zero-spend local Ollama models (`ollama/qwen3-coder:32b` + `ollama/qwen3:14b`).

Read the full rationale in [docs/MODEL_FRAMEWORK.md](docs/MODEL_FRAMEWORK.md).

## Running Amaryl & Mobile Pairing

### Desktop & Web Server (`amaryl` / `amaryl-web`)

```bash
# One-command onboarding & launch
amaryl up

# Start using your existing ~/.config/amaryl/config.toml
amaryl-web
# or equivalently:
amaryl web serve --config ~/.config/amaryl/config.toml

# Local-only loopback mode (127.0.0.1:8787 + 0600 bearer token)
amaryl web --local-only --open
```

### Mobile PWA & Passkey Pairing (`amaryl pair`)

To open Amaryl from iPhone Safari, Android, or macOS Safari ("Add to Dock") over Tailscale MagicDNS HTTPS with hardware Touch ID / Face ID passkeys:

```bash
# Print pairing URL, `tailscale serve` command, and terminal QR code
amaryl pair

# Open a 5-minute WebAuthn passkey enrollment window
amaryl web enroll
```

### Background Service (`amaryl service install`)

Install a user-level background service on macOS (`~/Library/LaunchAgents/ai.amaryl.web.plist`) or Linux (`~/.config/systemd/user/amaryl-web.service`):

```bash
# Preview the generated LaunchAgent / systemd unit
amaryl service install --dry-run

# Install and enable the background service
amaryl service install
```

What you get in the browser and mobile PWA:
- **Board & Decision Rail:** Resolve open human gates in two clicks/keys; cold-start safe Web Push alerts coalesce bursts into one summary notification instead of spamming.
- **Split-Pane Session Desk:** Run two native OpenCode conversation panes beside the decision rail, preserve tabs/scroll/drafts when switching or zooming, and peek at the paired `agy` terminal peer.
- **Evidence-First Issue Drawer & Batch Triage:** Inspect PR/commit/file evidence, generate 4-mode non-auto-sending continuation drafts into a composer, and Shift-select issues for batch status/priority/assignee triage.
- **Fleet Usage & Evals (Opt-In):** View Antigravity quotas and, when enabled in config, optional **Magpie** routing telemetry and objective code-quality ledgers ([docs/EVALS_SCHEMA.md](docs/EVALS_SCHEMA.md)).

### Connecting to a Shared Dolt Server

```bash
BEADS_DIR=/path/to/.beads BEADS_DOLT_SERVER_HOST=127.0.0.1 amaryl up
```

## Core Architecture & Security

- **What stays native:** [OpenCode](https://opencode.ai) renders conversations and handles sign-in; [Antigravity](https://antigravity.google) runs its native CLI/ACP sessions; [Beads](https://github.com/steveyegge/beads) owns all issue and gate state.
- **Fail-closed remote & local security:**
  - **Tailscale / remote mode (default when Tailscale is connected):** Binds a `0600` Unix socket exposed via `tailscale serve`, enforces `[web].allowed_node_keys` via `tailscale whois --json`, and requires single-use payload-bound WebAuthn passkey confirmation on writes.
  - **Local-only quickstart (`--local-only`):** Binds strictly to `127.0.0.1` (never `0.0.0.0` or remote hosts) and requires a `0600` local bearer token (`~/.config/amaryl/local-token`) or `HttpOnly; SameSite=Strict` session cookie.
- **One locked answer writer:** Answering an ask (Resolve in Web, or `amaryl --answer`) re-reads under a state lock so the first answer wins and duplicate submissions are rejected cleanly.
- **Detached delivery hook:** After a new answer, Amaryl optionally runs `[delivery] command <bead>` detached in its own session (`<state_dir>/delivery/<bead>.log`). Amaryl itself does not push prompts into sessions without confirmation.
- **Board credential isolation:** When `[board] credential_file` (`~/.config/amaryl/board-token`) exists, the interactive board passes it in `BDX_BOARD_TOKEN` *only* on human write actions — never on reads, JSON CLI calls, or delivery hooks. See [SECURITY.md](SECURITY.md).

## Beads Commands Used (Stock `bd >= 1.3.4`)

| Panel / Action | Stock `bd` Command | Optional Config Enhancement |
| --- | --- | --- |
| **NEEDS YOU** | `bd --readonly gate list --json` + `bd --readonly human list --json` | `[beads].needs_label` adds an extra custom label |
| **FOCUS / IN PROGRESS** | `bd --readonly list --flat --json --limit 0 --status in_progress` | `[beads].focus_label` filters to a curated focus tag |
| **ASSIGNEES / LEADS** | Groups `in_progress` by `assignee` | `[plugins].roster_path` + `lead_status_cmd` add team rollups |
| **TRIAGE** | Unassigned, stale (`>= 1d`), and `bd --readonly blocked --json` | `[beads].parked_labels` excludes custom hold tags |
| **SHIPPED 24H** | `bd --readonly list --flat --json --limit 0 --status closed --closed-after <24h>` | Automatically excludes ephemeral/test issues |
| **Resolve / Answer** | `bd gate resolve <id> --reason <choice>` · `bd human respond <id> --response <text>` | Moves `needs_label` -> `answered_label` under lock |
| **Park / Defer** | `bd set-state <id> <park_state>` · `bd defer <id> --reason ...` | Also available via `--park` / `--defer` JSON CLI |

## JSON Actions for Scripts & Agents

`--queue-json`, `--answer`, `--draft`, `--leads-json`, `--park`, `--defer`, and `--snapshot` each print one JSON object so scripts never invent ad-hoc `bd` mutations.

## Web PWA Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Cmd+K` / `Ctrl+K` | Quick Search (`Tab` cycles scope: Sessions / Needs / Views / Actions) |
| `Cmd+I` or `d` | Toggle Right Feedbar |
| `G H` / `G S` / `G F` / `G I` | Go to Home, Sessions, Fleet, Issues |
| `j` / `k` · `1`–`4` | Next/previous ask · pick an answer option (Needs you) |
| `p` / `z` · `i` · `r` | Park / Defer ask · New intent · Sync now |
| `Cmd+.` / `Cmd+\` / `Cmd+Shift+M` | Toggle paired `agy` · Split/unsplit sessions · Maximize pane |
| `Cmd+B` | Collapse or expand sidebar |
| `?` | Open shortcuts & screen info dialog |

## Configuration Reference (All Optional)

Copy `config.example.toml` or run `amaryl init`. Every field can also be overridden with an `AMARYL_*` environment variable:

| Config Key | Env Override | Default |
| --- | --- | --- |
| `beads.bd_bin` | `AMARYL_BD_BIN` | `bd` |
| `beads.beads_dir` | `AMARYL_BEADS_DIR` | *(from `BEADS_DIR` or cwd)* |
| `beads.beads_host` | `AMARYL_BEADS_HOST` | *(from `BEADS_DOLT_SERVER_HOST`)* |
| `beads.needs_label` / `answered_label` | `AMARYL_NEEDS_LABEL` / `AMARYL_ANSWERED_LABEL` | `""` / `"answered"` |
| `beads.focus_label` | `AMARYL_FOCUS_LABEL` | `""` *(fallback: `in_progress` by priority)* |
| `board.owner_name` | `AMARYL_OWNER_NAME` | `"Human"` |
| `board.credential_file` | `AMARYL_CREDENTIAL_FILE` | `~/.config/amaryl/board-token` |
| `web.local_only` | `AMARYL_WEB_LOCAL_ONLY` | `false` |
| `web.local_token_file` | `AMARYL_WEB_LOCAL_TOKEN_FILE` | `~/.config/amaryl/local-token` |
| `web.allowed_node_keys` | `AMARYL_WEB_ALLOWED_NODE_KEYS` | `[]` |
| `delivery.command` | `AMARYL_DELIVERY_COMMAND` | `"answer-deliver"` *(empty disables)* |
| `usage.gateway_enabled` / `gateway_dir` | `AMARYL_USAGE_GATEWAY_DIR` | `false` *(opt-in Magpie adapter)* |
| `evals.ledger_path` / `magpie_routing_dir` | `AMARYL_EVALS_LEDGER` / `AMARYL_MAGPIE_ROUTING_DIR` | *(unset; see [docs/EVALS_SCHEMA.md](docs/EVALS_SCHEMA.md))* |
| `rex.state_dir` | `AMARYL_STATE_DIR` | `~/.local/state/amaryl` |

## Documentation

- [Model Framework & Presets](docs/MODEL_FRAMEWORK.md)
- [Evals Ledger & Optional Magpie Schema](docs/EVALS_SCHEMA.md)
- [Web PWA Spec](docs/WEB_SPEC.md)
- [Board Architecture Spec](docs/SPEC.md)
- [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md)

## Development & Tests

```bash
pytest
cd web && npm ci && npm test && npm run build
python3 scripts/audit_public_tree.py
```

## License

[MIT](LICENSE)
