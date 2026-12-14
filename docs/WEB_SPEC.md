# Amaryl Web Screen Spec (v1)

Status: proposed (`bd-qs2m6.34`, 2026-11-26). Implements [docs/SPEC.md](SPEC.md)
and version 1 of the founder decisions contract.

## 1. Goal and Cutover

Replace Amaryl's Textual screen layer with a small, calm web Progressive Web App
(PWA) served over Amaryl's existing Python engine (`amaryl/asks.py`,
`amaryl/backend.py`, `amaryl/rexapi.py`, `amaryl/delivery.py`).

- **Same interface on macOS and iPhone** over Tailscale HTTPS: macOS Safari
  "Add to Dock" (standalone window, Dock icon, notifications) and iOS Home
  Screen web app (push notifications).
- **No Tauri and no Electron in v1.** Adding a native wrapper later is optional
  and out of scope for v1.
- **One clean cutover:** Textual stays until the web board reaches full parity
  for asks, answers (first-answer-wins), work view, and founder intents. Then
  switch the board entrypoint to the web board and remove the Textual screen in
  the same change—do not maintain both screens long-term.

## 2. Invariants (Inherited Unchanged from `docs/SPEC.md`)

All nine invariants in [docs/SPEC.md](SPEC.md) apply without exception:

1. **Beads is the only record.** The web server stores no tasks, decisions, or
   audit state of its own—only WebAuthn public keys and UI display preferences.
2. **Native Beads fields only.** Every ask, waiting row, and work-view lane
   comes from existing `amaryl` read functions.
3. **Owner recommendation attribution.** The recommendation field (`rec` /
   `rec_meta_key`) is always shown as the asking owner's recommendation, never
   attributed to a hardcoded coordinator name.
4. **No session, tab, or platform coupling in core.** Core Amaryl never renders
   terminal/session deep links or contacts agent runtimes. Any workspace link
   belongs strictly in optional deployment config (`[web].optional_link_template`).
5. **Single locked answer writer.** Every answer flows through `rexapi.answer()`
   (`asks.answer_once()` + lock + re-read first-answer-wins + optional detached
   `delivery_command`).
6. **Public code, private content.** No hostnames, emails, credentials, or
   Beads data live in this repository.

## 3. Security Model (Board Token Protection — Hard Requirement)

In the terminal board, agents cannot resolve founder gates because agent
sandboxes deny access to `credential_file` (`board-token`). An HTTP server
holding that token on a localhost TCP port would break that boundary: any
co-located agent could call `POST /api/answer`.

The web server MUST enforce **all three layers** before accepting any live
request or write:

### Layer 1: Transport Isolation (No Localhost TCP Listener)
- In production (non-`--demo`) mode, the server binds **only** to a `0600` Unix
  domain socket inside the board's protected config directory (e.g.,
  `~/.config/amaryl/web.sock`, masked from agent sandboxes alongside
  `board-token`), exposed over Tailscale HTTPS via:
  ```bash
  tailscale serve --bg --https=<port> unix:/path/to/web.sock
  ```
  Alternatively, bind TLS directly to the host's Tailscale interface IP.
- **Never bind `127.0.0.1` or `0.0.0.0` in non-demo mode.**
- **Never trust loopback peers** (`127.0.0.1` / `::1`) on any endpoint.
- HTTPS via Tailscale Serve (MagicDNS HTTPS, tailnet-only—never Tailscale
  Funnel) is required for both WebAuthn/Passkeys and PWA installation/push.

### Layer 2: Tailscale Device Allowlist
- Every HTTP and SSE request must carry a verified Tailscale peer identity.
- Resolve the remote Tailscale IP via `tailscale whois --json <peer_ip>` (with
  a short TTL cache) and require the caller's Tailscale **node key** to be in
  `[web].allowed_node_keys` (the founder's own Mac and phone devices only).
- **Fail closed:** if `allowed_node_keys` is empty, `tailscale whois` fails, or
  the peer is loopback/unlisted, return `403 Forbidden`.

### Layer 3: Per-Write WebAuthn / Passkey Confirmation
Every mutating endpoint (`POST /api/answer`, `POST /api/intent`,
`POST /api/park`, `POST /api/defer`) requires a fresh hardware passkey assertion
(Touch ID on macOS / Face ID on iOS):

1. Client calls `POST /api/auth/challenge` with `{action, issue_id, payload_sha256}`.
2. Server generates a 32-byte cryptographic nonce, stores
   `challenge = sha256(nonce || action || issue_id || payload_sha256)` in
   memory with a **60-second TTL**, and returns WebAuthn
   `PublicKeyCredentialRequestOptions`.
3. Browser invokes `navigator.credentials.get()` and posts the signed WebAuthn
   assertion alongside the mutation payload.
4. Server verifies:
   - The assertion signature matches an enrolled public key in
     `[web].webauthn_file` (`0600`, outside the repository);
   - The signed challenge matches the stored `(action, issue_id, payload_sha256)`
     and has not expired or been used;
   - Burns the challenge immediately (single-use, replay-proof);
   - Updates credential `sign_count` (monotonic check).
5. Only after verification passes does the server load `board_token` and invoke
   the underlying Amaryl write function.

**Enrollment:** One-time CLI command `amaryl web enroll` opens a 5-minute
enrollment window (requiring Layer 1 + Layer 2) so the founder can register Mac
Touch ID and iPhone Face ID passkeys into `webauthn_file`.

**Demo / Playwright test mode:** `--demo --unsafe-demo-auth` enables an
in-memory test bypass **only** when `cfg.demo is True` AND `cfg.board_token == ""`.
The server MUST refuse to start if demo auth is combined with a non-demo store
or a loaded board token.

## 4. Architecture and Stack

- **Backend:** FastAPI + Uvicorn inside `amaryl/web/` (Python 3.11+, optional
  `[project.optional-dependencies] web = ["fastapi", "uvicorn", "webauthn"]`),
  reusing `amaryl` functions directly—no subprocess hop to `amaryl` CLI.
- **Polling + SSE fan-out:** Beads has no change feed. A single background
  asyncio loop polls the existing fast queue (`[board].refresh_seconds`, default
  30s) and full work view (`[board].full_refresh_seconds`, default 300s), hashes
  each normalized payload, and broadcasts changes over `GET /api/events` (SSE)
  to all connected browsers. Any successful write triggers an immediate poll
  and broadcast.
- **Frontend:** React + TypeScript + Vite + Tailwind CSS +
  `react-resizable-panels` (in `web/`), compiled to static assets bundled into
  the wheel and served directly by FastAPI. Zero Node runtime in production.
- **PWA:** `manifest.webmanifest` (`display: standalone`, dark slate theme
  colors, app icons) + minimal Service Worker for app-shell caching and
  optional Web Push alerts when a new open ask appears.

## 5. HTTP API Contract

All endpoints require Layers 1 & 2; all `POST` mutations also require Layer 3.

| Method & Path | Purpose | Backing Function / Behavior |
|---|---|---|
| `GET /api/health` | Liveness and freshness | `{ok, version, demo, last_queue_at, last_work_at, stale}` |
| `GET /api/queue` | Open asks (`NEEDS YOU`) + answered waiting (`WAITING`) | `rexapi.queue_items(cfg)` (asks + waiting + counts + `as_of`) |
| `GET /api/work` | Read-only work view per owner lane | `backend.load_state(cfg)["work"]` (`in_flight`, `stuck`, `shipped`) |
| `GET /api/detail/{issue_id}` | Full item metadata and comments (read-only) | `backend.fetch_detail(cfg, issue_id)` |
| `GET /api/events` | Server-Sent Events stream | Emits `queue_changed`, `work_changed`, `heartbeat` |
| `POST /api/auth/challenge` | Issue single-use bound WebAuthn challenge | `{action, issue_id, payload_sha256}` → `PublicKeyCredentialRequestOptions` |
| `POST /api/answer` | Resolve gate or post confirmed answer | `rexapi.answer(cfg, issue_id, body, mode, lead)`; returns `200` on write, `409 Conflict` if `already_answered` |
| `POST /api/intent` | Create one `founder-intent` item (`bd-bbu72.2`) | Create-only: label `founder-intent`, metadata `requested_by`, optional `repo`, founder text as description. Never assigns, prioritizes, or starts work. |
| `POST /api/park` | Park open ask(s) | `rexapi.park(cfg, issue_ids, reason)` |
| `POST /api/defer` | Defer open ask(s) | `rexapi.defer(cfg, issue_ids, reason)` |

## 6. UI Scope and Design (v1)

### Scope (Strict Contract Fit)
1. **Asks (`NEEDS YOU` + `WAITING`):** View open asks with question, 2–4
   selectable options, asking owner's recommendation, Red Zone badge, evidence
   links, optional draft pre-fill, passkey-confirmed answer with
   first-answer-wins conflict feedback, delivery status line, and Park / Defer.
2. **Work view (read-only):** Per-owner lanes showing `In flight`, `Stuck`
   (with native Beads `why` and timestamp age), and `Shipped` (24h).
3. **Founder intent capture:** Compact create-only intent composer (`+ New
   Intent`, description + optional repo tag) that creates one `founder-intent`
   Bead and shows unclaimed intents with age.

### Explicit v1 Non-Goals (Cut from v1)
- No side-by-side second-ask comparison pane.
- No inline git/PR diff viewer (evidence remains clickable links).
- No Tauri or Electron desktop wrapper.
- No agent chat, terminal emulator, or session manager.
- No work assignment, claiming, prioritization, or scheduling.
- No `Requested-by` / `Accept 24h` triage panels (revisit only if needed after
  v1 cutover).

### Visual Direction
Calm, uncluttered dark-slate 2-pane workspace inspired by modern native macOS
clients:
- **Layout:** Collapsible left rail (`~260px`, resizable via
  `react-resizable-panels`; collapses to a drawer below `768px` for iPhone) +
  single spacious main reading/acting canvas.
- **Surfaces & borders:** Cool dark slate luminance hierarchy (`#191b20` left
  rail, `#21242b` main canvas, `#2b2f38` active pills/cards) separated by `1px`
  low-contrast hairlines (`rgba(255, 255, 255, 0.06)`). No heavy box borders.
- **Typography:** System proportional sans-serif (`-apple-system,
  BlinkMacSystemFont, Inter, sans-serif`) with clear display/body/caption scale;
  monospace reserved for Bead IDs and inline code chips.
- **Color restraint:** Neutral slate + off-white text by default; semantic
  color strictly limited to status pills (soft emerald `• Done` / recommended
  option, soft amber `• Red Zone` / `• Waiting`, muted red `• Late` / error).
- **Keyboard-first on desktop, thumb-friendly on iPhone:** `j`/`k` navigate
  asks, `1`–`4` pick an option, `Enter` opens passkey confirm, `w` toggles
  Work view, `n` opens New Intent, `p`/`z` park/defer.

## 7. Configuration (`[web]` in `config.toml`)

```toml
[web]
# 0600 Unix socket path (empty = <config_dir>/web.sock). Ignored in --demo mode.
socket_path = ""
# Required in non-demo mode: Tailscale node keys of the founder's own devices.
allowed_node_keys = []
# 0600 JSON file storing enrolled WebAuthn public keys.
webauthn_file = ""
# WebAuthn Relying Party ID (Tailscale MagicDNS hostname) and HTTPS origin.
rp_id = ""
origin = ""
# Optional deployment-only link template (e.g. external tracker URL); empty by default.
optional_link_template = ""
```

## 8. Verification Plan and Acceptance

1. **Security & API unit tests (`pytest`):**
   - Reject loopback peers, missing Tailscale identity, and non-allowlisted
     node keys (`403`).
   - Reject missing, expired, replayed, or payload-mismatched WebAuthn
     assertions (`403`).
   - Refuse startup if `--unsafe-demo-auth` is paired with a non-demo store or
     loaded `board_token`.
   - Confirm `POST /api/answer` enforces first-answer-wins (`409` on second
     answer) and invokes `delivery_command` detached.
   - Confirm `POST /api/intent` creates a `founder-intent` Bead with
     `requested_by` and optional `repo` metadata and leaves assignee empty.
   - Confirm SSE pushes updates when poll snapshot hash changes.
2. **Browser E2E tests (Playwright on Linux):**
   - Run against `--demo` and against a fresh stock `bd init` scratch store
     using Chromium CDP virtual WebAuthn (`WebAuthn.addVirtualAuthenticator`).
   - Verify full ask → select option → passkey confirm → waiting/delivery
     status flow, `409` conflict banner, read-only Work view, and New Intent
     creation.
   - Capture and inspect desktop (`1440×900`) and iPhone (`390×844`)
     screenshots with zero horizontal overflow.
3. **Live Tailscale smoke test (founder's Mac & iPhone):**
   - Serve over `tailscale serve` HTTPS Unix socket; verify Touch ID (Safari
     "Add to Dock") and Face ID (iOS Home Screen PWA) confirm on a disposable
     gate; verify co-located agent sandbox cannot connect to socket or answer.
4. **Cutover:**
   - Switch deployment board command to `amaryl web` and remove `amaryl/app.py`
     (Textual screen) in the same cutover PR, keeping `amaryl` CLI JSON actions
     intact.
