# Amaryl Web Screen Spec (v1)

Status: living spec (2026-12-18). Implements [docs/SPEC.md](SPEC.md)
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
4. **Decision Core is strictly Beads-only (no session coupling in correctness).**
   Core Amaryl correctness never depends on sessions, and it contacts no agent
   runtime. The optional Cockpit/Discussion layer may read sessions for panes and
   widget rendering; any terminal/session deep link belongs strictly in optional
   deployment config (`[web].optional_link_template`).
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
| `POST /api/question` | "Need more information": post a `FENG_QUESTION` comment on the gate and its blocked Bead, wake the owner, gate stays open | `rexapi.ask_question(cfg, issue_id, body)`; caller allowlist only (no passkey: it cannot resolve anything); `200`, `409` stale revision, `400` empty |
| `POST /api/intent` | Create one `founder-intent` item | Create-only: label `founder-intent`, metadata `requested_by`, optional `repo`, founder text as description. Never assigns, prioritizes, or starts work. |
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
- No agent chat, terminal emulator, or session manager in Decision Core;
  the Cockpit/Discussion layer may read sessions for panes and widget rendering.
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

## 6a. Home: the Unified Priority Inbox

Home (`#/home`) is the founder's one inbox. `#/needs` is an alias and a
deep-link into it (it selects the Needs Decision section), never a second list.
The same inbox data and answer writer as [design/decision-inbox.md](design/decision-inbox.md)
apply; this section defines where it lives and how it is laid out.

### Layout

Full-bleed split view: the left sidebar stays; there is no extra rail.

- **Left: compact priority list.** One row per item, headline plus one quiet
  tag and age, in this fixed order:
  1. **Needs Decision** — open asks, bucketed and ordered as in the decision
     inbox design (Priority, then Everything else, then Answered).
  2. **Discussions & Artifacts** — items that came out of a session: a
     session's latest widget or artifact awaiting a look, grouped by session.
  3. **Briefings** — the daily repo briefs, one inbox item per repo.
  4. **Updates** — the feed.
- **Right: wide, full-height reading / artifact pane.** Whatever the left
  selection points at renders here at reading width: the decision card for an
  ask, the artifact (widget, table, diagram, gallery) for a discussion item,
  the brief for a briefing, a feed entry for an update.
- Phone keeps the existing list-then-detail switch; the sidebar becomes the
  tab bar.

### Briefings are one inbox item type

The daily repo brief is not a separate screen inside the inbox: it is a row in
the Briefings section. Selecting it opens the **brief in the reading pane**
(its headline, the `Brief · <time>` clock and the daily-run state it has
today), with **Refresh brief** on the row and in the pane, and **drill-in to
the repo's track scopes** from the brief. Refreshing keeps the row's place in
the list.

### Boundary: gates, widgets, feed

| Surface | Resolves a gate? | Where it lives |
|---|---|---|
| Formal gate (Bead + passkey) | **Yes — the only way** | Needs Decision → decision card → `POST /api/answer` |
| Discussion / artifact (session widget) | No | Discussions & Artifacts → reading pane; reply is a normal user message to the owning session |
| Briefing | No | Briefings → reading pane |
| Update (feed) | No | Updates → reading pane |

A `choices` widget in a discussion looks like an ask and must still never
behave like one: it renders as a session widget, replying sends a normal
message, and no passkey prompt appears because nothing is written to Beads.
A reply is never retracted from the widget: after a pick the only control is
**Reply again**, which re-opens the choices (with an empty note) so a second
pick sends a follow-up message. A failed send restores the choices with the
typed note kept for the retry.
Widget validation and the protocol are in [SPEC.md](SPEC.md#session-widgets-protocol-v1).

### Rendering contract

- The server attaches `widgets[]` and `widget_rejections[]` to assistant
  messages wherever it serializes a whole message: agy ACP snapshots and
  message pages, OpenCode message payloads and stream snapshots. Streamed
  text deltas are unchanged (raw text); a widget renders from the next
  whole-message payload, never from client-side parsing. The client renders a
  `widgets[]` entry by `kind` and never renders a rejected block as rich.
- In a session transcript, the fences listed in `widgets[]` are left out of the
  markdown and each widget is drawn in their place. With the right rail open on a
  desktop the focused pane instead draws a one-line chip for that reply (kind icon,
  title, widget count, **Open in Stage**) that selects the reply on the Stage tab;
  with the rail closed or on a phone the widgets stay inline. Every other fence stays
  markdown.
- A rejected block stays as the plain markdown code block the client already
  shows; `widget_rejections[].reason` may be shown as a quiet tooltip.

*Check (UI PR):* `web/tests/` — `#/needs` and `#/home` land on the same inbox;
the four sections render in order; selecting a brief opens it in the right
pane with Refresh brief; a `choices` widget reply sends a session prompt and
never calls `/api/answer`; smoke at `1440×900` and `390×844` with zero
horizontal overflow.

### Alerts and priority ranking

Active error/critical alerts render in the Alerts section between Briefings and
Updates; warn/info/ops notices stay in Updates. When the optional System-1
decision model is configured (see [ALERT_PRIORITY.md](ALERT_PRIORITY.md)), the
Alerts section and alert rows in Updates sort by `priority_score` descending,
tie-breaking by severity (`critical` > `error` > `warn` > `info`) then
recency. Unscored/unavailable alerts fall back cleanly to severity then
recency, and active error/critical alerts never leave Alerts regardless of
score.

## 6b. Artifacts: gallery, carousel, Pick, and annotations

The `#/artifacts` route is the artifact gallery. Its rail entry is the
**Artifacts** link in the right rail's header strip (see below). The route takes
`?repo=<slug>` for the repository filter and `?a=<artifact id>` for the open
artifact, so both survive a reload; the bare route lists every repository.

### Gallery and viewer

- **Listing.** The gallery reads `GET /api/artifacts` once for the whole
  listing (and again on a manual refresh). Filtering is client-side, so the
  repository choices always cover every repository and switching repositories
  never refetches. Manifests are parsed and validated on the client; a file's
  kind is the server-sniffed kind (never its extension), its name is validated
  against traversal, and the opaque id is 64 lowercase hex characters.
- **Order and filter.** Rows are **newest first** by `createdAt` (ties by id
  descending), never the server's order. The filter strip shows `All repos`
  with the total, then each repository alphabetically with its count; it is
  hidden when there is only one repository. A row shows the title, its kind
  pill (`Prototype`, `Screenshot`, `Video`, `Spec`, `Text`, `Diagram`,
  `Review`, `File`), repo, file kinds/count and age.
- **Series versions.** Revisions of one artifact collapse into a single gallery
  row, newest first, with a subtle `N versions` pill; standalone artifacts stay
  one-version rows unchanged. Grouping uses existing manifest metadata only: the
  repository, owning session (`ownerTarget`) and a deterministic normalized stem
  of the title (falling back to the primary file's name), with trailing version
  markers (`v2`, `version 3`, `(2)`, `[3]`, `#4`, `rev 5`, `iteration 2`, a
  trailing short number) stripped. Every revision keeps its own immutable
  manifest id and SHA-256-addressed bytes in the store; the server still lists
  them all. The viewer header carries a compact `< vN / M >` stepper and a
  **Go to newest** button for a series; an older version is marked **Older
  version** and offers **Go to newest** while its collapsed row stays selected.
  Switching versions reloads the sandboxed frame and resets artifact-scoped
  state (picked file, annotate mode, annotations) keyed by the artifact id. On a
  390px phone the stepper and **Go to newest** are at least 36px touch targets
  with no horizontal overflow. The carousel steps the collapsed rows, opening
  on the selected older revision when one is showing.
- **Layout.** On desktop the viewer is a split beside a `340px` list. On a
  phone (`narrow`, below `768px`) it is one screen at a time: the list, then
  the full-width detail with a **Back** control; the detail has one way back.
  An open artifact shows its title, repo and age, a file strip when it has more
  than one viewable file, and **Full screen**. The picked file resets with each
  artifact. The viewer opens the primary file: the HTML prototype if there is
  one, else the first image, else the first video, else the first text file.
- **Rendering.** HTML renders only inside `SandboxedArtifactFrame`: an
  `srcdoc` iframe with `sandbox="allow-scripts"` alone (opaque origin, no
  network, no same-origin, forms, popups or top navigation) and a CSP meta
  first in `head` (`default-src 'none'`, inline script/style only, `img-src
  data: blob:`, `connect-src 'none'`, `frame-src 'none'`, `base-uri 'none'`,
  `form-action 'none'`). An image is a plain same-origin `<img>` built from the
  opaque id and validated file name; a video is a plain same-origin `<video
  controls preload="metadata" playsinline>` built the same way; text is escaped
  React text in a `<pre>`, and a failed text read shows an error instead of an
  empty page.
- **Draft bridge (`window.amaryl.sendDraft`).** HTML frames expose one frozen
  `window.amaryl = Object.freeze({ sendDraft(payload) })`. The payload is text
  only: a non-blank string or a plain object with exact keys `text` and
  optional `title`. Blank or over-long text (8,000 characters), a title over
  120 collapsed characters, over 32 KiB of JSON, nesting depth over 16,
  symbols, extra keys, own `__proto__` and exotic prototypes are refused
  without posting. An accepted payload posts one
  `{type: "amaryl-artifact-message", sha, kind: "draft", text}` message on the
  same channel as frame errors, where `text` is canonical JSON of
  `{text, title?}`, at most five per 10 seconds per frame. The parent accepts
  only drafts from that frame's own `contentWindow` naming the sha the frame
  was built from, applies the same validation and burst limit, serializes an
  `## Artifact draft · <title>` block labelled as untrusted text from the
  sandboxed artifact frame with a fenced `amaryl-artifact-draft` JSON block,
  and queues it into the owning session's composer through the Pick owner
  resolution. It never sends and makes no non-GET request. When no live session
  owns the artifact, nothing is queued, a visible note says why, and the bridge
  turns off for that file.
- **Video.** `mp4`, `webm` and `mov` are content-sniffed at ingest (ISO BMFF
  `ftyp`/media atoms for MP4/MOV, EBML DocType `webm` for WebM), never by
  extension, and admitted up to 100 MB. Stored video is served inline with its
  sniffed MIME type (`video/mp4`, `video/webm`, `video/quicktime`),
  `Accept-Ranges: bytes`, `206 Partial Content` + `Content-Range` for one byte
  range, and `416` + `Content-Range: bytes */<size>` for a malformed or
  unsatisfiable range. Video is never read as text or HTML.

### Review artifacts (`*.review.json`)

A review artifact is a stored guided review in the existing artifact store: one
file named `*.review.json` holding the review payload. It is a text kind
(`reviewjson`, MIME `application/json`) served like `diagramjson` — inert
`text/plain; charset=utf-8` inline with a sandboxed CSP and the artifact
security headers, never an executable document. Sniffing is content-first: a
JSON object carrying both `guide` and `patch` is the review kind regardless of
extension, and a `*.review.json` name is always validated as one. The file is
capped at 8 MB overall and the patch at 2 MB.

The payload is strictly validated on publish (`422` for any shape error,
`413` for a patch over 2 MB). It has exact keys, plain objects, no own
`__proto__`, and no `session` key (the owning session comes from the artifact
manifest):

```json
{
  "guide": {
    "title": "<=120 chars, non-empty>",
    "intent": "<=2000 chars, non-empty>",
    "sections": [
      {
        "title": "<=120 chars, non-empty>",
        "overview": "<=2000 chars, non-empty>",
        "diffs": [
          { "file": "<=512 chars, non-empty, single line>", "summary": "<=500 chars, non-empty>" }
        ]
      }
    ],
    "unplacedFiles": ["<=512 chars, non-empty, single line>"]
  },
  "patch": "<unified diff, <=2 MB>",
  "pr": { "repo": "owner/name", "number": 1, "head_sha": "<7-40 hex>" },
  "gate": "<optional Red Zone gate id>"
}
```

`guide` uses the same rules as `web/src/lib/guidedReview.ts` (`title`,
`intent`, `sections[{title, overview, diffs[{file, summary}]}]`,
`unplacedFiles[]`); `pr` and `gate` are optional. A file path must not contain
NUL, CR or LF.

**Publishing.** A session writes the JSON file under a configured
`.amaryl-artifacts` worktree root and publishes it through the existing
artifact path, `POST /api/artifacts` (same caller auth and store as every
other artifact):

```json
{
  "repo": "<repository slug>",
  "title": "Checkout flow review",
  "ownerTarget": "<owning session target>",
  "ownerHarness": "opencode",
  "files": ["<worktree>/.amaryl-artifacts/checkout.review.json"]
}
```

The store copies the bytes into its immutable manifest, sniffs and validates
the review, and records `ownerTarget` as the owning session. Publishing stores
the artifact only; nothing is sent or delivered. From a local shell, the same
ingest path (same allowlist, size, MIME, and HTML/review safety checks) is
available as:

```bash
amaryl artifact publish --repo <slug> --title <title> \
  [--owner-target <target>] [--owner-harness <harness>] [--config <path>] [--json] <file>...
amaryl artifact list [--repo <slug>] [--config <path>] [--json]
```

Publish prints the manifest (`--json` prints it as JSON); list prints stored
artifacts (`--json` outputs `{"artifacts": [...]}`). Errors exit non-zero with
a clear message.

**Reading.** `GET /api/review?artifact=<id>` (behind `require_caller`) validates
`<id>` like the other artifact routes (traversal-like ids `403`, malformed or
unknown ids `404`), loads the stored review artifact, and answers
`{guide, patch, session, pr?, gate?}` with `Cache-Control: private, no-store`
and the artifact security headers. `session` is the manifest's owning session
(`ownerTarget`), never a value from the file. A non-review artifact or invalid
stored content is `422`; no `artifact` parameter keeps the bare route's `404`
`{"detail":"No review loaded"}`. In the gallery, the artifact viewer shows an
**Open review** action when the artifact holds a review file; it routes to
`#/review?artifact=<id>`, which passes the id to `/api/review?artifact=<id>`.
The bare `#/review` route still reads `/api/review`.

### Right rail strip

The App shell has one right rail. Its header is a tablist of three tabs,
**Inbox**, **Stage** and **Feed**, with an **Artifacts** link beside the tablist
(Inbox | Stage | Feed, then Artifacts):

- **Inbox** (default, remembered under `amaryl.inbox.rail.tab.v1`) shows the
  unified inbox stacked: the same four sections, list above reading pane, same
  answer writer as Home.
- **Stage** follows the focused pane on its own and shows that session's newest
  published artifact, or failing that the widgets of its latest reply. Its compact
  header carries the pane and session label, a quick switcher when the session has
  an artifact and a widget turn (or several recent widget turns), the rail's expand
  toggle at ultrawide, and a jump to the artifact's full viewer. A live dot marks
  the tab while the focused session has something to show. An empty Stage offers
  quick jumps to the other open panes that have widgets or an owned artifact. The
  Stage follows pointer focus only after the click that focused the pane lands
  (`useHeldWhilePointer`), and keyboard focus immediately.
- **Feed** shows the existing `FeedDrawer` embedded in the rail, never as a
  second rail, overlay or sheet.
- **Artifacts** is a route link (`<a href="#/artifacts">`), not a tab and not a
  pane: it owns no panel, is marked `aria-current="page"` while `#/artifacts`
  is showing, and leaves the Inbox/Stage/Feed pane untouched so the rail still
  works on that route. Below `1600px` the rail is a dismissible overlay and the
  link closes it on the way to the gallery; a docked rail stays open.

A published artifact opened by hand from the Inbox (or an artifact arrival toast)
still opens in the separate Artifact side pane beside the owning session, with its
1/3, 1/2 and Full width choices and its phone sheet; that pane never follows focus
on its own.

The rail is a docked `440–480px` column at `1600px` and wider when open, and a
dismissible overlay below `1600px`. Its width persists under
`amaryl.inbox.rail.v1` (width only). At ultrawide (`≥ 2200px`) the header's
expand toggle widens the docked rail to `720px` for the session only; Esc
restores the stored width. It starts closed below the ultrawide tier; at
ultrawide it starts docked open unless the stored prefs closed or unpinned it.

### Full-window carousel and Pick

**Full screen** in the viewer opens `ArtifactCarousel`: a full-window
`<dialog open>` over the gallery, starting on the artifact the viewer had open
and stepping through the gallery's current filtered rows in list order (newest
first, wrapping at both ends, duplicate ids once). It shows one artifact with
the same renderers as the viewer (no third way to render an artifact), its
title, repo/age, position `n / total` when there are several, previous/next
buttons and its file strip.

- **Keys.** `ArrowLeft`/`ArrowRight` step (heard on `window` in capture; left
  alone when focus is on a carousel input, textarea, select, slider or listbox
  that owns arrows). `Esc` closes the carousel and returns focus to the
  **Full screen** button that opened it; the stepped-to artifact is left
  selected in the gallery. The Close button does the same.
- **Interact shield.** An HTML prototype is covered by a transparent shield
  while it is not being used: the iframe is out of the tab order
  (`tabindex="-1"`), the shield carries a visible pill (`Click to interact ·
  ←/→ step · Esc close`), and the header offers **Interact**. Clicking either
  the shield or **Interact** lowers the shield; the frame then takes clicks
  and its own keyboard, and a bar says the carousel's arrow keys and Esc are
  paused with a **Done** button. `Esc` first leaves the interaction; **Done**
  brings the shield and the carousel's keys back. Stepping to another artifact
  or closing leaves the interaction, so the next prototype starts shielded.
  Non-HTML files are not shielded, and the gallery viewer itself is not
  shielded.
- **Pick.** **Pick** in the carousel header drafts a reference into the
  owning session's composer, opens that session and focuses the composer. It
  **never sends**: the founder presses Send. The draft is one line ending in
  `: ` for the founder's own words:
  `About the artifact "<title>" (<repo>) <id>: ` or, when naming a file,
  `About "<file>" in the artifact "<title>" (<repo>) <id>: `. The title is
  collapsed and capped at 120 characters, the repo at 64, and the opaque id is
  included only when it is 64 lowercase hex; no path, URL or host is ever in
  the draft. A file the founder chose from the file strip is always named; the
  default file is named only when it is a text file (a default prototype or
  image is self-evident).
- **Owner resolution order.** The draft goes to the first live session target
  matching: (1) `manifest.ownerTarget`, matched by exact session name
  (trimmed, case-insensitive, by name alone); else (2) the repository's own
  `agy` session (`app` is `antigravity` or `delivery_mode` starts with `agy`,
  with the target name's repo prefix before `:` matching `manifest.repo`);
  else (3) the repository's lead session (same repo prefix); else (4) no
  session, so nothing is drafted and the carousel says `No live session for
  <repo>: nothing was drafted.` for that artifact. The note is keyed per
  artifact and does not follow the founder to the next one.

### Annotate mode

Annotatable files are images (`png`, `jpeg`, `webp`), video (`mp4`, `webm`,
`mov`), text (`md`, `txt`, `mmd`, `dot`, `svg`) and `html`. The viewer header
shows `Interact | Annotate` for them. Annotations are local to the open
artifact/file (switching artifact or file starts on Interact with an empty
list); the annotation list is never written to the server (a paused video
frame's PNG is uploaded beside its artifact when captured), and **Send to
draft** only queues a composer draft.

- **Images — pins and boxes.** A click on the rendered image adds an
  `image_pin` (normalized `x`, `y` in 0..1); a drag beyond 4px adds an
  `image_box` (normalized `x`, `y`, `w`, `h` in 0..1). Coordinates are relative
  to the fitted `object-fit: contain` image content, snapped to a `1e-4` grid,
  and overlays stay pinned to that content. Numbered pins and boxes render over
  the image. Keyboard: arrow keys move a cursor (1% per press, 5% with Shift),
  `Enter`/`Space` adds a pin and `B` adds a 0.2 × 0.2 box.
- **Markdown/text — highlights.** The source is shown as plain text in a
  `<pre>`. Selecting text (on mouseup/touchend, `Ctrl`/`Cmd+Enter`, or the
  **Highlight selection** button) adds an `md_highlight` whose `target` is
  `{startOffset, endOffset, quote}`: UTF-16 string offsets into the source and
  the quote sliced from that source. Highlights render as `<mark>` segments
  without changing the text; overlapping ranges merge for display while
  keeping their ids. `text` must match the joined DOM text exactly or the
  selection is refused.
- **HTML — parent-owned shim.** `SandboxedArtifactFrame` in annotate mode
  injects a static parent-owned shim into the `srcdoc` immediately after the
  CSP meta and before any artifact markup; the sandbox stays `allow-scripts`
  alone and the existing inline-script policy is unchanged. The shim is inert
  until the parent posts `{type: "amaryl-annotate", on: boolean}` to the
  frame's `contentWindow` (target origin `*`; the message carries only the
  boolean mode). While on, a status strip rendered above the frame says
  `Annotate mode · prototype clicks are paused — click any element to anchor
  a note`; inside the frame the shim draws a dual-contrast hover outline and
  crosshair cursor, swallows pointer/mouse/click/submit events and blocks
  focus into editable elements, then on a click posts `{type:
  "amaryl-annotate-pick", selector, outerText, box}` to the parent. The
  selector is a plain CSS path (a unique `#id` or up to 32
  `tag`/`#id`/`.class` steps, shortened by dropping leading segments to at
  most 200 characters), the box is normalized to the iframe viewport (`0..1`,
  `1e-4` grid), and `outerText` is capped at 200 characters.
- **Trust rule for HTML picks.** A pick is untrusted input. The parent accepts
  it only when `event.source === iframe.contentWindow` (and that window
  exists) **and** the payload passes the strict validator: a plain object with
  exactly `type`, `selector`, `outerText`, `box` and no own `__proto__` or
  unknown/symbol keys; `type` exactly `amaryl-annotate-pick`; `selector` a
  non-empty trimmed plain CSS path (a bare `#id`, or tag/`#id`/`.class`
  segments joined by ` > ` or one space; at most 200 chars, no
  `script`/`javascript`); `outerText` a string of at most 200 chars; `box` exactly `{x, y, w, h}` with finite
  normalized numbers (`x`,`y` in `0..1`; `w`,`h` > 0 and ≤ 1; `x+w ≤ 1`,
  `y+h ≤ 1`). Anything else — the top window, a sibling iframe, a missing
  source or a bad shape from the frame itself — is dropped silently. The shim
  likewise accepts toggles only from `window.parent` with the exact two-key
  shape.
- **Video — paused frames.** Annotate mode shows the same `<video controls>`
  under a stage bar that carries the playback status and **Comment on frame**;
  the annotations panel header carries only `Annotations N` and **Send to
  draft**. The status says `Loading the video frame…` until the video has
  decoded data (`readyState >= 2`), `Seeking — wait for the frame to settle.`
  while seeking, `Playing — pause the video to comment on a frame.` while
  playing, and `Paused — add a comment on this frame.` on a settled paused
  frame. **Comment on frame** is enabled only when the video is paused, has
  `readyState >= 2`, is not seeking and no capture is in flight; switching to
  another video resets readiness, paused/seeking state, the capture note and
  frame previews. Clicking it draws the paused frame to a `<canvas>`, encodes
  it as PNG (`image/png`), uploads it with `POST /api/artifacts/<artifact
  id>/frames` (same caller auth and security headers as the other artifact
  routes; `Content-Type: image/png` only), and adds a `video_frame` annotation
  whose target is `{timeSec, frameFile}` (`timeSec` = paused `currentTime`,
  finite ≥ 0; `frameFile` = `<sha256>.png` returned by the server). The server
  accepts only `image/png`, verifies the PNG signature, caps the body at 2 MB
  (`413`), names the file by its sha256, stores it beside the immutable
  manifest at `<artifact dir>/frames/<sha256>.png` (scoped to that artifact
  id; path traversal ids are rejected), and is idempotent: repeating the same
  bytes returns the same `{frameFile, sha256, bytes}` without rewriting. A bad
  type or signature is `415`.
- **Video — frame cards.** Each `video_frame` annotation card shows a
  thumbnail of the captured frame and the time label `Frame at <timeSec>s`,
  while keeping the full `frameFile` in the card's `title` and
  `data-frame-file`. The thumbnail prefers the local `blob:` object URL created
  from the captured PNG blob and revokes it when the annotation is deleted, the
  video changes or the annotator unmounts. When no local preview exists (for
  example after re-entering Annotate) it falls back to the read-only
  authenticated `GET /api/artifacts/<artifact id>/frames/<frameFile>`, which
  serves only names exactly 64 lowercase hex characters + `.png`, stays inside
  that artifact's own `frames` directory with no symlinks, verifies the bytes
  still match the sha256 the name encodes (`500` if tampered), and answers with
  `image/png`, `Cache-Control: private, no-store`, `Content-Disposition:
  inline`, a sandboxed CSP and the artifact security headers.

The annotations panel lists each annotation with a comment field and delete;
**Send to draft** is enabled only when there is at least one annotation and
every annotation has a non-empty (trimmed) comment. Sending validates the
payload, checks `payload.artifact_id` is the open manifest, serializes it, and
queues it through the same Pick path and owner resolution; it never sends.

### Send-to-draft format (`amaryl-annotations`)

The payload is:

```json
{
  "artifact_id": "<64 lowercase hex>",
  "revision": "<non-empty: file sha256, else manifest createdAt, else manifest id>",
  "annotations": [
    {
      "id": "ann-1",
      "kind": "image_pin | image_box | md_highlight | html_element | video_frame | code_line | review_global",
      "target": { "...": "per kind below" },
      "comment": "<non-empty string>",
      "createdAt": "<non-empty string>"
    }
  ]
}
```

| Kind | `target` |
|---|---|
| `image_pin` | `{x, y}` normalized `0..1` |
| `image_box` | `{x, y, w, h}` normalized `0..1`; `w`,`h` > 0; `x+w ≤ 1`; `y+h ≤ 1` |
| `md_highlight` | `{startOffset, endOffset, quote}`: non-negative safe integers with `endOffset > startOffset`, non-empty quote (UTF-16 source offsets) |
| `html_element` | `{selector, outerText, box}`: non-empty selector string, string `outerText`, and a normalized box as above |
| `video_frame` | `{timeSec, frameFile}`: finite `timeSec` ≥ 0 and `frameFile` exactly 64 lowercase hex + `.png` |
| `code_line` | `{file, line, side, quote}`: non-empty `file`, positive safe integer `line`, `side` `old` or `new`, string `quote` |
| `review_global` | `{}`: no keys (a comment on the review as a whole) |

Validation is strict at every level: exact keys (no unknown or symbol keys),
plain objects, no own `__proto__`, a non-empty `annotations` array, unique
annotation ids, non-empty `id`/`comment`/`createdAt`/`revision`, a 64-hex
`artifact_id`, and finite normalized coordinates. Errors carry the offending
field path.

`serializeAnnotationsDraft(payload, title)` validates first, then emits one
Markdown block:

````markdown
## Annotation feedback · <title>
- **image_pin** (x, y): <comment>
- **image_box** (x, y, w, h): <comment>
- **md_highlight** start–end "<quote>": <comment>
- **html_element** "<selector>" "<outerText>": <comment>
- **video_frame** <timeSec>s <frameFile>: <comment>
- **code_line** <file>:<line> (<side>) "<quote>": <comment>
- **review_global**: <comment>
```amaryl-annotations
{...compact canonical JSON of the payload...}
```
````

The title is whitespace-collapsed, capped at 120 characters (with `…`) and
falls back to `Untitled artifact` when empty. Each bullet is one line
(whitespace in the comment/quote/selector/text collapsed) and rounds
coordinates to 4 decimals and frame times to 3 decimals for display only; the
JSON keeps full precision.
The fenced `amaryl-annotations` block holds the validated payload as compact
canonical JSON with object keys sorted recursively and array order preserved.
`parseAnnotationsDraft(markdown)` finds the first opening fence (three or
more backticks followed by the info string `amaryl-annotations`, up to three
leading spaces), matches a closing fence of at least the same length, parses
the JSON and runs the same strict validator, returning null when the fence is
missing or unclosed, the JSON is malformed, or the payload fails; a valid
draft round-trips exactly.

### Guided code review comments (`#/review`)

Every diff line in both the desktop side-by-side and phone unified layouts is a
click target for a `code_line` comment (the viewer records the file, 1-based
line, `old`/`new` side, and quoted line text). One `review_global` comment
covers the review as a whole. The batch panel groups comments by file (global
first, then patch order), lets the founder Edit or Skip each comment or Skip
all, and shows the review's deterministic `artifact_id` and `revision` (derived
from the guide title and patch).

**Send to draft** validates and serializes only the non-skipped comments and
queues the Markdown block into the composer of the review payload's optional
`session` (the owning session), opening that session and focusing its composer;
it makes no non-GET request and never sends. When the payload has no `session`,
or there are no included comments, the button stays disabled and names the
reason. A review payload is `{guide, patch, session?, pr?, gate?}`; when the
review is opened from a stored review artifact (`#/review?artifact=<id>`),
`session` comes from the artifact manifest's `ownerTarget`, never from the
file.

*Check:* `web/tests/` — `artifactsGalleryModel`, `artifactsGallery`,
`artifactsRoute`, `railTabs`, `artifactCarousel`, `annotations`,
`annotationGeometry`, `annotationMessages`, `artifactSrcDoc`,
`sandboxedArtifactFrame`, `annotationViewer` and `artifactDraft`; browser gates
`artifactsGallery.e2e.mjs`, `artifactCarousel.e2e.mjs`,
`artifactsAnnotate.e2e.mjs`, `artifactsDraft.e2e.mjs`,
`artifactsVideo.e2e.mjs`, `guidedReview.e2e.mjs` and
`reviewArtifact.e2e.mjs` at `3440×1440`, `1440×900` and `390×844`.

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
