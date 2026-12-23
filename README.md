# Amaryl

A calm founder board that shows what needs your decision and lets you steer multiple coding agents from one place.

![Amaryl demo screenshot](docs/demo-board.png)

> **Prerequisites**
> - **Python 3.11+**. Installing a release wheel needs no Node; a source checkout additionally needs **Node.js >= 22.12** (`npm`) to build the web UI.
> - **`git`** for the source install.
> - **[Beads](https://github.com/steveyegge/beads) (`bd >= 1.3.4`)** for real use with your own repository. The demo does not need `bd`.
> - OpenCode, Antigravity (`agy`), and Tailscale are optional and only needed for the always-on host setup below.

## Quickstart

1. Install from PyPI. **No Node.js needed**: the published wheel bundles the built web UI.

   ```bash
   uv tool install amaryl
   # or: pipx install amaryl
   # or: pip install amaryl
   ```

   Alternatively, install a release wheel attached to a [GitHub release](https://github.com/stars-end/amaryl/releases) (same wheel, straight from this repo):

   ```bash
   uv tool install "amaryl @ https://github.com/stars-end/amaryl/releases/download/v<version>/amaryl-<version>-py3-none-any.whl"
   ```

   **From source (needs Node.js >= 22.12 and `npm`)** — the web UI is built during install and is never committed to the repo:

   ```bash
   git clone https://github.com/stars-end/amaryl.git
   cd amaryl
   python3 scripts/build_web.py        # npm ci && npm run build -> amaryl/web_dist
   python3 -m venv .venv
   source .venv/bin/activate
   pip install -e .
   ```

   `amaryl/web_dist/` is generated and gitignored. `pip install -e .` of a source checkout **without** building the UI still works for CLI/API use, and opening the board then shows a page telling you to run `cd web && npm ci && npm run build`. Building a wheel or sdist from a checkout without the UI fails on purpose (no UI-less wheel is ever produced).

2. Open the demo. It uses bundled sample data and needs no repository, `bd`, Tailscale, or account. Pick any free port; `--open` opens your browser:

   ```bash
   amaryl --demo --port 8787 --open
   ```

   If the browser does not open, visit `http://127.0.0.1:8787`. Press `Ctrl+C` to stop.

3. Use it with your own repository in local-only mode:

   ```bash
   cd /path/to/your/repo
   amaryl init --local-only --init-beads
   amaryl up --local-only --port 8787 --open
   ```

   Local-only mode creates a `0600` bearer token at `~/.config/amaryl/local-token`. `--open` uses it automatically; if you open the URL yourself, include the token:

   ```bash
   echo "http://127.0.0.1:8787/?token=$(cat ~/.config/amaryl/local-token)"
   ```

### Which command when

| Command | Use it when |
| --- | --- |
| `amaryl --demo` | Try the board immediately against bundled sample data; no repository, `bd`, Tailscale, or account needed. |
| `amaryl init` | Create or update config for a repository and choose presets/integrations (`--local-only`, `--tailscale`, `--init-beads`). |
| `amaryl doctor` | Check Python, `bd`, config, auth, OpenCode, `agy`, and Tailscale before starting. |
| `amaryl up` | Launch the board; initializes config first if needed. |
| `amaryl artifact` | `publish` local prototypes, screenshots, specs, or reviews from configured artifact roots into the immutable store; `list` reads them back (`--json` for both). |

## What Amaryl Does

The canonical setup runs **Amaryl + Beads + OpenCode + Antigravity on one always-on host** (Linux box or Mac mini) behind **Tailscale HTTPS**, and opens as a **Mac Dock app** or **iOS/Android Home Screen PWA** with WebAuthn passkeys and push alerts.

> Amaryl is an independent, unofficial open-source project. It is not affiliated with or endorsed by Beads, OpenCode, Antigravity, or Tailscale.

**Who it's for:** Solo founders and tech leads running multiple coding agents across repositories who want one calm cockpit to review diffs/decisions, steer OpenCode + Antigravity sessions side-by-side, and approve blocked work from their laptop or phone without drowning in terminal chatter.

**What is Beads (`bd`)?** [Beads](https://github.com/steveyegge/beads) is a lightweight, git-native issue and dependency tracker (`bd`) stored right inside your repo's `.beads/` folder. **Amaryl treats Beads as its single source of truth**—your backlog, dependencies, and `bd gate --type human` approvals live in `bd`, never in a duplicate Kanban database. (`scripts/install.sh` installs `bd >= 1.3.4` automatically alongside `amaryl`, and `amaryl init --init-beads` initializes `.beads/` in one step.)

- **Always-On Host -> Any Client PWA:** Run agents where your repos and GPUs/CPUs live; approve gates and check progress from macOS Safari ("Add to Dock"), iPhone, or Android over Tailscale HTTPS.
- **Decision-First `NEEDS YOU` Rail:** Surfaces *only* open native human gates (`bd gate --type human`) and `human`-labelled asks, answered through one first-answer-wins locked writer.
- **Live OpenCode + Antigravity (`agy`) Session Desk:** Keep the decision rail beside two native OpenCode conversation panes and peek at the paired `agy` companion without losing unsent drafts or scroll position.
- **Opinionated 4-Role Model Stack (`amaryl init`):** Separates **Lead** (frontier reasoning), **Worker Primary** (high-throughput coding), **Overflow/Compaction** (fast high-context), and **Interactive Companion** (`agy`) with **zero proxy required**, plus an optional **Magpie** adapter for multi-provider quota pacing and failover.

## Host Install

Every [`v*` tag](https://github.com/stars-end/amaryl/releases) publishes the prebuilt wheel to PyPI and attaches it to the GitHub release in this repository. The wheel carries the complete web UI, so installing it needs **no Node.js**. CI proves this on every PR by installing the freshly built wheel into a venv with Node removed from `PATH` and fetching `index.html`, a hashed JS chunk, a CSS file and `sw.js`, and the release workflow only publishes after those checks pass.

Install only the Python package (make sure [`bd`](https://github.com/steveyegge/beads) `>= 1.3.4` is also on your `PATH`):

```bash
uv tool install amaryl
# or: pipx install amaryl
# or: pip install amaryl
```

Or straight from a release wheel attached to a [GitHub release](https://github.com/stars-end/amaryl/releases):

```bash
uv tool install "amaryl @ https://github.com/stars-end/amaryl/releases/download/v<version>/amaryl-<version>-py3-none-any.whl"
```

The one-line installer installs `amaryl` (via `uv tool`, `pipx`, or an isolated venv in `~/.local/share/amaryl/venv`) **plus** SHA256-verified stock `bd >= 1.3.4` into `~/.local/bin` (pass `--skip-bd` if you already manage `bd` separately; `--from SPEC` installs a different package spec, wheel or local directory):

```bash
curl -fsSL https://raw.githubusercontent.com/stars-end/amaryl/main/scripts/install.sh | bash
```

Building a wheel yourself from a checkout: `python scripts/build_web.py && uv build` (or `python -m build`).

Routine redeploy on an always-on host: `./scripts/deploy.sh` builds the web UI, backs up the previous install environment and web bundle under `~/.local/share/amaryl/backups/` (newest 2 kept, prints the rollback command), and installs using the pinned deploy constraints in `constraints/deploy.txt`. After changing dependency ranges in `pyproject.toml`, regenerate the constraints with:

```bash
uv pip compile pyproject.toml -o constraints/deploy.txt
```

## Canonical Happy Path: Always-On Host + Tailscale + Mac/Phone PWA

For daily use, run Amaryl on the **host** where your git checkouts and coding agents live, then open it on your Mac or phone.

### Host Prerequisites

- **Python >= 3.11** and **`bd >= 1.3.4`** (`scripts/install.sh` installs `bd` automatically if missing)
- **[OpenCode](https://opencode.ai)** (`opencode`) for headless/web lead & worker sessions (`opencode serve` on `127.0.0.1:4096`)
- **[Tailscale](https://tailscale.com)** connected on both your host and your Mac/phone (`tailscale up` + HTTPS/MagicDNS enabled in your tailnet)
- **[Antigravity (`agy`)](https://antigravity.google)** *(optional)* for paired interactive steering & companion second opinions

### Opening a Link on Your Own Device (`board.browser`)

An agent on the host sometimes needs to open a `localhost` URL that only makes sense
where you are: an OAuth sign-in callback, a worker's dev-preview server. Set
`[board] browser = "rex-open"` (or `AMARYL_BROWSER=rex-open`) when the host also runs
the Rex terminal server you are paired with. Every agent and
worker Amaryl starts then gets `BROWSER=rex-open`, so a link is forwarded with its
port and opens on your Mac, phone or other paired device instead of on a machine with
no display. Amaryl only sets it when `rex-open` is on `PATH`, so a host without Rex
keeps its own `BROWSER`; the option is off by default and Amaryl never forwards a
port itself.

### Step 1 — Initialize Beads, OpenCode+`agy` Config, and Background Service

Run inside your primary git repository:

```bash
# Auto-detect Tailscale, opencode, agy, bd, and initialize .beads/ if missing
amaryl init --tailscale --init-beads --preset frontier-workhorse

# Verify tools, Tailscale allowlist, and .beads store
amaryl doctor

# Start the board now (and/or install as a persistent systemd / LaunchAgent service)
amaryl service install
```

### Step 2 — Allow Your Mac/Phone & Open the Client PWA

Authorize your laptop/phone Tailscale device, expose Amaryl's private `0600` Unix socket via `tailscale serve`, enroll a hardware passkey, and scan or open the URL:

```bash
# List Tailnet peers or authorize your Mac/phone in [web].allowed_node_keys
amaryl pair --list-peers
amaryl pair --allow my-macbook --allow my-iphone

# On the host, run the printed `tailscale serve --bg ...` command, then start a 5-min passkey window:
amaryl web enroll
```

Open the printed MagicDNS HTTPS URL (for example `https://<host>.example.com:8443`) on your client:
- **macOS Safari:** File -> **Add to Dock** (gives you a native desktop window + notifications)
- **iOS Safari / Android Chrome:** Share -> **Add to Home Screen** (installs the mobile PWA with Touch ID / Face ID passkeys and Web Push alerts)

## CLI Reference & Onboarding Options

```bash
# Step through presets & integrations
amaryl init --preset frontier-workhorse        # Lead + Worker + Overflow + agy companion (zero proxy)
amaryl init --preset balanced                  # Lower-cost Sonnet Lead + DeepSeek Worker + agy
amaryl init --preset local-ollama              # Zero-spend local Ollama setup
amaryl init --emit-opencode-snippet            # Print matching OpenCode agent model JSON
amaryl init --with-magpie                      # Opt in to the Magpie multi-provider quota/failover adapter

# Preview or install user background service (LaunchAgent on macOS, systemd --user on Linux)
amaryl service install --dry-run
amaryl service install

# Publish files from configured artifact roots into the immutable artifact store and read them back
amaryl artifact publish --repo my-app --title "Checkout prototype" \
  --owner-target my-app:oc --owner-harness opencode <worktree>/.amaryl-artifacts/checkout.html
amaryl artifact publish --repo my-app --title "Release notes" --json <worktree>/.amaryl-artifacts/notes.md
amaryl artifact list --repo my-app --json

# Run directly from CLI or check existing config
amaryl up
amaryl-web
amaryl web --local-only --open
```

Read the full model-role rationale in [docs/MODEL_FRAMEWORK.md](docs/MODEL_FRAMEWORK.md).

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
| `Esc` (rail expanded) | Restore the right rail's docked width. On an ultrawide screen (≥2200px) the rail header's expand toggle widens it to ~720px for the session; a note being typed in the rail is kept as is (no prompt), at either width |
| `G H` / `G S` / `G F` / `G I` | Go to Home, Sessions, Fleet, Issues |
| `j` / `k` · `1`–`4` | Next/previous ask · pick an answer option (Needs you) |
| `p` / `z` · `i` · `r` | Park / Defer ask · New intent · Sync now |
| `Cmd+.` / `Cmd+Shift+M` | Toggle paired `agy` · Maximize pane |
| `Cmd+\` | Collapse or expand the sidebar (a 48px strip of repo dots, remembered per device) |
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
| `board.browser` | `AMARYL_BROWSER` | `""` *(empty: the host's own `BROWSER`; see below)* |
| `board.credential_file` | `AMARYL_CREDENTIAL_FILE` | `~/.config/amaryl/board-token` |
| `web.local_only` | `AMARYL_WEB_LOCAL_ONLY` | `false` |
| `web.local_token_file` | `AMARYL_WEB_LOCAL_TOKEN_FILE` | `~/.config/amaryl/local-token` |
| `web.allowed_node_keys` | `AMARYL_WEB_ALLOWED_NODE_KEYS` | `[]` |
| `delivery.command` | `AMARYL_DELIVERY_COMMAND` | `"answer-deliver"` *(empty disables)* |
| `usage.gateway_enabled` / `gateway_dir` | `AMARYL_USAGE_GATEWAY_DIR` | `false` *(opt-in Magpie adapter)* |
| `usage.sailbox_api_base` / `sailbox_api_key_file` | `AMARYL_USAGE_SAILBOX_API_BASE` / `AMARYL_SAILBOX_API_KEY` | `https://api.sailbox.dev` / *(unset)* |
| `web.worker_pool_state` | `AMARYL_WORKER_POOL_STATE` | `~/.local/state/worker-pool/hosts.json` |
| `alerts.dir` | `AMARYL_ALERTS_DIR` | `$XDG_STATE_HOME/dx-alerts` |
| `shipping_speed.dir` | `AMARYL_SHIPPING_SPEED_DIR` | `$XDG_STATE_HOME/dx-shipping-speed` |
| `evals.ledger_path` / `magpie_routing_dir` | `AMARYL_EVALS_LEDGER` / `AMARYL_MAGPIE_ROUTING_DIR` | *(unset; no routing default; see [docs/EVALS_SCHEMA.md](docs/EVALS_SCHEMA.md))* |
| `rex.state_dir` | `AMARYL_STATE_DIR` | `~/.local/state/amaryl` |

## Documentation

- [Model Framework & Presets](docs/MODEL_FRAMEWORK.md)
- [Alert Priority Ranking](docs/ALERT_PRIORITY.md)
- [Evals Ledger & Optional Magpie Schema](docs/EVALS_SCHEMA.md)
- [Web PWA Spec](docs/WEB_SPEC.md)
- [Board Architecture Spec](docs/SPEC.md)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md)

## Development & Tests

```bash
pytest
cd web && npm ci && npm test && npm run build   # or: python scripts/build_web.py
python3 scripts/audit_public_tree.py
python -m build --wheel && python scripts/wheel_check.py dist/*.whl
python scripts/isolated_install_check.py dist/*.whl
```

## License

[MIT](LICENSE)
