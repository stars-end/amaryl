# Strategy-session hosting options — Stage 1 feasibility spike

**Status:** Stage 1 feasibility spike, documentation only. This document proposes and
compares hosting options for strategy sessions. It adds no runtime code, performs no
personal migration, changes no execution pins, switches no live ACP account, harvests no
credentials, spends no paid-eval budget, and does not represent CLI resume as a Desktop
reopen.

**Scope of this spike:** answer whether the existing strategy contracts, OpenCode, and
AGY ACP can support (a) Desktop-native conversations linked through the Beads forum,
(b) attaching strategy participation to existing conversations where natively supported,
and (c) an Amaryl-managed, disposable, isolated strategy session. The recommended path is
to keep the Beads forum as the discussion/binding source of truth and treat option C as
the only candidate for managed hosting; both harnesses are **CONDITIONAL** at Stage 1.

## Decision summary

| Harness | Stage 1 verdict | Why | Condition for PASS |
| --- | --- | --- | --- |
| OpenCode (Astra) | **CONDITIONAL** | Disposable isolated OpenCode server starts and basic session APIs work, and Desktop-native binding exists in the strategy contract. However, a managed server returns raw `ses_`-prefixed IDs, the browser/API/stream/cache surfaces currently use raw session IDs, and Desktop reopen of a managed server is unverified. | Implement opaque handle routes and browser/cache migration; prove a disposable Astra host runs outside execution authority with a dedicated provider account; verify Desktop attach/reopen behavior. |
| AGY ACP (Neon) | **CONDITIONAL** | Disposable `agy acp` starts and initializes; disposable manager mechanics (process recycle, active-account state, carry-over, separate instance state/chair maps) were validated with a fake ACP executable. However, session creation requires real authentication (not performed), the manager is single-active-account with shared flags, and the ACP launch environment injects execution-chair identity and the merge-guard shim. | Implement a disposable strategy host that strips execution authority, uses isolated HOME/app-data-dir and sandbox without skip-permissions, isolates provider account/quota, and exposes opaque handles only. |

| Option | OpenCode (Astra) | AGY ACP (Neon) | Summary |
| --- | --- | --- | --- |
| A. Desktop-native linked via Beads forum | **PASS** for native link/reopen (contract-audited); **HOLD** for managed hosting | **HOLD** for managed hosting; Desktop reopen via AGY CLI is not supported | Reuses native apps and existing strategy contracts; adds no Amaryl runtime, but provides no isolated managed session and cannot make AGY CLI a Desktop reopen. |
| B. Attach-existing where natively supported | **CONDITIONAL** (attach exists; isolation fails) | **CONDITIONAL** (attach exists; isolation fails) | Technically works today for parts of the lifecycle, but mixes strategy with execution permissions, account state, authority, and routing. |
| C. Amaryl-managed isolated strategy session | **CONDITIONAL** | **CONDITIONAL** | Only option that can satisfy isolation and opaque handles, but requires the scoped runtime-isolation follow-up in §9; no runtime code was changed in Stage 1. |

## 1. What a strategy session is (and is not)

A **strategy session** is a conversation used for opt-in strategy discussion across the
strategy homes/participants: reading a topic, forming an independent first take, or
participating in a round. It is not an execution/worker/lead session, does not own product
repositories, and must not carry execution authority, execution pins, worker metadata,
merge ownership, schedules, or broad automation hooks.

The existing strategy contracts already define the collaboration layer:

- Beads strategy topics/comments are the durable discussion record and carry only typed
  markers, opaque binding references, attribution, and explicit user-chosen aliases.
- Native trusted context is hashed immediately with an app-scoped digest into opaque
  references: conversation binding `bs1_<hex>` and workspace scope `ws1_<hex>`. Raw
  session IDs, workspace paths, prompts, personal data, credentials, and transcripts are
  never stored or printed in the private Beads store.
- Apps are distinct identities: `opencode-desktop`, `opencode-server`,
  `antigravity-app`, `agy-cli`, `amaryl`, and `manual`. A profile/service label
  distinguishes instances where needed; app and CLI identities are never conflated.
- Invitation delivery is opt-in typed comments plus at most one keyed read-only wake
  notice per `(topic, round, participant)`; it is not a scheduler, daemon, or memory tier.
- Fork/subagent contexts are distinguished by comparing the opaque session reference with
  the opaque root reference; a mismatch fails safely unless `--allow-fork` is explicit.

The hosting question is therefore narrower than “can a model talk”: **who owns the
conversation lifecycle, transcript, account, permissions, and runtime authority?**

## 2. Options

### Option A — Desktop-native linked via Beads forum

**Shape.** Each participant uses their existing Desktop application (OpenCode Desktop for
OpenCode; Antigravity App for AGY where supported). The Beads forum topic stores only
typed markers and opaque `bs1_`/`ws1_` references. A participant reopens the conversation
in their native app using the app’s own trusted context; the forum never mirrors the
transcript and never drives the app.

**OpenCode path.**

- OpenCode Desktop plugin GUI exposes native `props.sessionId`; the OpenCode server
  plugin context exposes `context.sessionID`. The strategy helper hashes that context
  immediately to an opaque reference. The app identity is `opencode-desktop` for the
  Desktop client and `opencode-server` for the server, never conflated.
- Native reopen works because the Desktop app owns the conversation. Amaryl does not need
  a server route, a handle registry, or a session cache for this option.
- The forum link is asynchronous and participant-driven; there is no managed wake or
  prompt path in Amaryl.

**AGY path.**

- Antigravity App exposes native hook context `conversationId`, `rootConversationId`, and
  `workspacePaths`; the strategy contract hashes those to opaque references. The
  Antigravity App sidecar adapter (`agentapi send-message`) is a one-shot notification
  path, not a live ACP session and not a Desktop reopen of an AGY CLI conversation.
- AGY CLI exposes one-shot `agy --print --conversation/--resume`. That is **CLI resume**,
  not a Desktop reopen, and its app identity is `agy-cli`, distinct from
  `antigravity-app`. It cannot reopen an Antigravity App conversation in the Desktop UI.
- An AGY ACP session created by `agy acp --stdio` is a CLI/ACP conversation, not an
  Antigravity App conversation. No evidence in this tree supports reopening it as a
  Desktop conversation.

**Isolation and maintenance.** Desktop apps run under the user’s own profile, provider
account, workspace, and permissions. Option A therefore does not provide a disposable
account, per-session sandbox, or an isolated runtime boundary; it deliberately avoids
adding any Amaryl-hosted runtime. That is appropriate for **linking** existing native
conversations through the forum, not for **hosting** isolated strategy sessions.

**Verdict.** OpenCode: **PASS** for native link/reopen (contract-audited; the Desktop GUI
was not exercised in this environment); **HOLD** for managed isolated hosting. AGY ACP:
**HOLD** (AGY CLI resume is not Desktop reopen; Antigravity App attach is a separate
app/sidecar path). Overall option A: **PASS for linking, HOLD for managed hosting**.

### Option B — Attach-existing where natively supported

**Shape.** Strategy participation attaches to an existing conversation/session rather
than creating a new disposable one: an existing OpenCode Desktop/server session, an
existing OpenCode lead/worker session, or an existing AGY ACP target/session. The forum
still stores only opaque references.

**OpenCode path.**

- Attaching to an existing OpenCode conversation is natively supported in principle:
  native context exposes `props.sessionId`/`context.sessionID`; Amaryl’s OpenCode
  adapter already reads messages/assets, sends prompts, aborts turns, replies to
  permissions, and streams events for a session ID.
- However, the current browser/API surface assumes a raw session ID:
  `web/src/api.ts` sends `sessionId` in `/api/opencode/sessions/{sessionId}/...` paths
  and WebAuthn digest payloads; `web/src/hooks/useOpenCodeSessionStream.ts` builds an
  EventSource URL from `encodeURIComponent(sessionId)` and keys snapshot state/cache by
  `${sessionId}:${server}`; `web/src/sessions/sessionSnapshotCache.ts` stores snapshots
  under the raw session/server key. Attaching to a lead/worker/execution session also
  exposes the strategy discussion to that session’s tools, permissions, hooks, and
  review/worker automation.
- An OpenCode server started by Amaryl or a user logs a random Basic-auth password at
  startup; attaching to that server means sharing its credential boundary and all of its
  sessions.

**AGY ACP path.**

- The ACP manager natively supports existing targets/sessions: `get_session`,
  `get_messages`, `list_saved_conversations`, `switch_conversation`, `send_prompt`, and
  per-target event streams. Attaching to an existing target is therefore technically
  possible.
- But `AgyAcpManager` has one active Antigravity account per manager, one shared ACP
  process, and manager-level flags (`--dangerously-skip-permissions` defaults true,
  `--sandbox` defaults false, `--settings` shared). `switch_account` cancels active turn,
  load, and drain tasks; snapshots carry-over; writes active account state; stops the ACP
  process; resets sessions; and restarts ACP if it was running or subscribed. Attaching
  strategy discussion to a target managed by that daemon would share all of those effects.
- `acp_launch_env` always injects `AMARYL_AGY_ACP=1` and `AMARYL_AGY_CHAIR_MAP` (the
  canonical-cwd to chair map), and prepends the AGY `gh` merge-guard shim to `PATH` when
  installed. Attaching to an existing target would place the strategy conversation inside
  that execution-chair identity boundary.
- Attaching to an AGY CLI conversation via `--resume` is still one-shot CLI resume, not
  Desktop reopen, and Antigravity App conversations are a separate app identity.

**Verdict.** OpenCode: **CONDITIONAL** for attach support, **HOLD** for isolated strategy
hosting. AGY ACP: **CONDITIONAL** for attach support, **HOLD** for isolated strategy
hosting; Desktop reopen remains **UNVERIFIED** (no supported path). Overall option B:
**CONDITIONAL** technically, **HOLD** as an isolation strategy.

### Option C — Amaryl-managed isolated strategy session (disposable OpenCode Astra + disposable AGY ACP Neon)

**Shape.** Amaryl owns a bounded strategy host that creates a disposable, isolated
conversation for a participant/session, exposes it to the strategy web surface through
opaque handles, and tears it down explicitly or on expiry. Two harness adapters share the
same host contract:

- **Disposable OpenCode Astra host:** a per-session OpenCode server with isolated
  `HOME`/XDG directories and workspace, a random loopback port, its own Basic-auth
  credential, and an explicit disposable Astra provider account/credential. No execution
  pins, no shared execution server, no lead/worker metadata.
- **Disposable AGY ACP Neon host:** a per-session `agy acp --stdio --process-per-session`
  process with isolated `HOME` and a safe relative `--app-data-dir`, `--sandbox` enabled,
  `--dangerously-skip-permissions` disabled, no execution-chair environment/chair map/`gh`
  shim, and an explicit disposable Neon provider account/credential. No shared execution
  ACP daemon, no account switch on a live daemon.

**What the disposable probes established.**

- **OpenCode (v2.6.7)** starts in an isolated HOME/XDG/workspace tree on a random loopback
  port. It prints a random Basic-auth password in its server log; authenticated
  `/api/info`, `/api/session`, `/api/session/active`, `/api/agent`, `/api/config`, and
  `/api/project` respond. `POST /api/session` creates a disposable session and returns a
  raw `ses_`-prefixed ID. No model prompt was sent.
  - Important isolation finding: because the scratch workspace was created inside a git
    worktree, `/api/project` discovered the parent repository’s canonical git path. A
    disposable strategy workspace must therefore be outside any product git worktree (or
    be its own isolated repository with no remotes, hooks, or execution config).
  - The Basic-auth password is printed at startup; a managed host must keep that log
    private (0600, owned by the host) and must not expose it to the browser or forum.
- **AGY ACP (v1.5.31)** starts with
  `agy acp --stdio --process-per-session --app-data-dir <relative> --sandbox`.
  `initialize` succeeds and advertises load/session capabilities plus `oauth-personal`,
  `gemini-api-key`, and `agent-platform` auth methods. `session/new` fails with
  `-32000 Authentication required` in the isolated HOME, which is the expected safe result
  without using credentials. Absolute `--app-data-dir` paths are rejected by `agy`;
  relative names create `$HOME/.gemini/<name>` and still share `$HOME/.gemini/config`, so
  HOME isolation is required in addition to the app-data-dir name.
- **Disposable manager mechanics** were exercised with a fake `agy` executable and private
  state (no real provider, no live daemon): manager start/stop, prompt/response, account
  switch with process recycle, active-account state, chair map, carry-over file, session
  reset, and two independent manager instances. Details are in §7.3.

**What remains before PASS.** Runtime isolation, opaque handle plumbing, disposable
account/quota provisioning, and Desktop/App reopen verification. Those are scoped in §9.

**Verdict.** OpenCode: **CONDITIONAL**. AGY ACP: **CONDITIONAL**. Overall option C:
**CONDITIONAL**; it is the recommended direction for managed hosting, pending the
follow-up spec.

## 3. Per-harness support matrix (10 dimensions)

Cell states: **Supported** (existing code/contract or probe covers it), **Partial**
(primitives exist but isolation/handle/lifecycle work remains), **Gap** (not supported or
would violate the boundary), **Unverified** (not exercised in this spike). Option letters
refer to §2.

| # | Dimension | OpenCode (Astra) | AGY ACP (Neon) |
| --- | --- | --- | --- |
| 1 | **Native Desktop reopen / resume** | **A Supported:** `opencode-desktop` native `props.sessionId` / `opencode-server` `context.sessionID` hashed to `bs1_`; Desktop owns the conversation. **B Partial:** native app can reopen an existing conversation, but Amaryl browser routes require raw IDs. **C Unverified:** disposable server session has a raw `ses_` ID; OpenCode Desktop attach/reopen of a managed server was not exercised. | **A Gap:** `agy --print --conversation/--resume` is one-shot CLI resume, not Desktop reopen; Antigravity App uses a separate hook (`conversationId`/`rootConversationId`) and one-shot `agentapi send-message` sidecar. **B Gap:** ACP `switch_conversation` is manager-level, not Desktop; CLI resume is one-shot. **C Unverified:** disposable ACP session is a CLI/ACP conversation, not an Antigravity App conversation; no supported Desktop reopen path was found. |
| 2 | **Disposable session creation and teardown** | **A Gap:** Desktop creates conversations manually; Amaryl does not manage their lifecycle. **B Gap:** reuses an existing session; teardown would disrupt its owner. **C Partial:** probe starts isolated server and `POST /api/session` creates a disposable session; no strategy host lifecycle/TTL/cleanup code yet. | **A Gap:** CLI/App owns lifecycle; forum does not manage sessions. **B Gap:** `delete_session` exists but acts inside the live manager. **C Partial:** `agy acp` starts isolated; fake-manager probe validated start/stop/recycle/delete; real auth required; no strategy supervisor/TTL/cleanup code yet. |
| 3 | **Prompt delivery / wake** | **A Partial:** forum invitation markers plus at most one keyed read-only wake notice; not a direct prompt. **B Supported:** `send_opencode_prompt` uses V2 `POST /api/session/{id}/prompt`; review-ping uses V2 synthetic queue; execution coupling is the risk. **C Partial:** upstream prompt API exists; managed host needs a handle-scoped prompt route; no live model prompt sent in the spike. | **A Partial:** forum markers/notice only; Antigravity App sidecar is one-shot; AGY CLI `--print` is one-shot. **B Supported:** ACP `/sessions/{target}/prompt` and direct socket delivery exist; shared manager/account risks. **C Partial:** ACP initialize works; `session/new` requires auth; fake-manager probe validated prompt/echo path; no live account used. |
| 4 | **Transcript read / live stream** | **A Gap:** forum does not mirror transcripts; native app owns them; no cross-client read. **B Supported:** Amaryl OpenCode routes expose messages/assets/events; SSE carries raw session context today. **C Partial:** probe endpoints and upstream message/event/asset APIs exist; managed host needs handle-scoped stream and cache; Desktop stream behavior unverified. | **A Gap:** native app/CLI only; one-shot CLI resume is not a live stream. **B Supported:** ACP snapshots/messages/history/events are available over the daemon socket, addressed by raw target name. **C Partial:** manager snapshots/SSE exist and fake probe exercised snapshots; real stream requires auth; handle-scoped stream not implemented. |
| 5 | **Participant identity and opaque binding** | **A Supported:** native context hashed app-scoped to `bs1_`/`ws1_`; app identities `opencode-desktop` vs `opencode-server` are distinct; manual alias fallback exists. **B Partial:** binding to an existing conversation is possible, but execution identity and native context may be conflated. **C Partial:** managed session needs a server-generated participant handle plus binding ref; not implemented. | **A Partial:** Antigravity App exposes native `conversationId`/`rootConversationId`; AGY CLI lacks native Desktop context and uses one-shot resume/alias; app identities are distinct. **B Partial:** ACP target/session binding is server-side; raw target names embed private repo/chair slugs and native app context is absent. **C Partial:** needs handle registry + binding refs; not implemented. |
| 6 | **Opaque conversation handles in web/API (no raw IDs)** | **A Supported:** forum stores only opaque refs; no Amaryl web handle needed. **B Gap:** `web/src/api.ts` and `useOpenCodeSessionStream.ts` use raw `sessionId` in URLs, WebAuthn digests, EventSource, and IndexedDB keys; server routes accept raw `{session_id}`. **C Gap:** needs handle registry/routes/hook/cache migration; probe shows `POST /api/session` returns a raw `ses_` ID. | **A Supported:** forum refs are opaque. **B Gap:** web API routes use raw `{target}` and snapshots/events carry raw session identifiers; target names leak private slugs. **C Gap:** needs handles; no implementation. |
| 7 | **Account isolation and switch safety** | **A Partial:** Desktop profile/provider account is shared with the user; no per-strategy account isolation. **B Gap:** attached execution server shares credentials/sessions. **C Partial:** probe shows isolated HOME/XDG; disposable Astra provider account/credential not provisioned or verified; Basic password is logged at startup; no account-switch model. | **A Gap:** CLI/App share the user’s Google account profile; no disposable account path. **B Gap:** manager has one active account; `switch_account` cancels turns/loads/drains, snapshots carry-over, writes state, stops/recycles ACP, resets sessions; shared flags/env; never test against live daemon. **C Partial:** isolated HOME/app-data-dir probe; fake-manager probe validated recycle/state/carry-over and separate-instance isolation; real account/quota unverified; single-active-account per manager remains. |
| 8 | **Permission and sandbox policy** | **A Partial:** Desktop user policy; not strategy-scoped. **B Gap:** execution server permissions/tools/hooks are shared. **C Partial:** isolated server can be configured per instance; probe did not exercise tools/permissions; needs explicit strategy-only policy and no execution hooks. | **A Partial:** App/CLI user settings; not strategy-scoped. **B Gap:** manager-level shared `--dangerously-skip-permissions` (default true), `--sandbox` (default false), `--settings` apply to every session/target. **C Partial:** probe starts with `--sandbox` and no skip-permissions when configured; fake-manager probe verified argv; follow-up must force sandbox on and skip-permissions off. |
| 9 | **Runtime authority boundary (execution pins, merge guard, routing)** | **A Supported:** separate Desktop app outside Amaryl runtime authority. **B Gap:** shared server/session is reachable by review-ping V2 synthetic and can be affected by worker-stall metadata/interrupt/archive; execution pins/lead metadata could expose it. **C Partial:** isolated server/workspace outside product repo and no pins/metadata/schedules is the design; boundary guards not implemented. | **A Supported:** CLI/App is outside Amaryl ACP runtime; forum does not manage it (though a CLI run in a product cwd still uses the user’s environment). **B Gap:** shared daemon/socket/chair map; `acp_launch_env` sets `AMARYL_AGY_ACP=1`, `AMARYL_AGY_CHAIR_MAP`, and prepends the `gh` shim; review-ping posts to the socket; schedules target registered targets; `gh` merge guard relies on the chair map. **C Partial:** fake-manager probe shows separate state/chair map/instance isolation; current `acp_launch_env` still injects execution identity/`gh` shim, so follow-up must strip/override it; not implemented. |
| 10 | **Provider quota / usage accounting** | **A Partial / Unverified:** uses the user’s existing provider plan; no separate quota; not verified. **B Gap / Unverified:** shares execution account/quota. **C Unverified:** isolated HOME/XDG does not create provider quota; disposable Astra account needed; no credential/auth/quota test performed. | **A Partial / Unverified:** uses the user’s Google account/plan. **B Gap:** shared account/quota; switching affects live daemon. **C Partial / Unverified:** app-data-dir is not a quota boundary; quota is per Google account/plan; a separate host instance only has independent quota if it authenticates a distinct provider account; no auth/quota test performed. |

## 4. Three ACP topology options

These are the AGY ACP placement choices for option C. They apply equally to the
control-plane question for OpenCode (shared server vs dedicated server vs per-session
process).

| Topology | Shape | Isolation | Maintenance | Verdict |
| --- | --- | --- | --- | --- |
| **T1. Shared execution ACP daemon + strategy target** | Add strategy targets to the existing execution ACP daemon/socket and manager. | **Fails.** One active account per manager; `switch_account` cancels active turns, drain tasks, and recycles the process; shared `--dangerously-skip-permissions`/`--sandbox`/`--settings`; shared `agy-chair-map.json`; `acp_launch_env` injects `AMARYL_AGY_ACP=1`/chair map/`gh` shim; review-ping and schedules can address registered targets. | Reuses existing daemon, but every strategy use is coupled to execution lifecycle and upgrades. | **HOLD / rejected** for strategy hosting. |
| **T2. Dedicated long-lived strategy ACP daemon/manager** | A separate Amaryl ACP instance with its own state dir, sessions file, queue DB, control socket, chair map, account config, and target namespace. | **Partial.** Isolates execution state and process recycling, and allows a distinct account per daemon. Still one active account per manager (multiple accounts need multiple instances), still needs launch-env stripping and opaque handle routes, and adds a second long-lived unit to operate. | New daemon/unit/config surface to deploy, monitor, upgrade, and clean up. | **CONDITIONAL**; acceptable only if a long-lived strategy daemon is explicitly wanted. |
| **T3. Per-session disposable ACP process (recommended)** | Amaryl strategy host spawns an ephemeral `agy acp --stdio --process-per-session` per strategy session/participant with isolated HOME/app-data-dir/workspace, sandbox on, skip-permissions off, no execution env/`gh` shim, explicit teardown, and an opaque handle mapped server-side. | **Strongest.** No shared manager/account/process/queue/socket with execution; one active account per disposable process; teardown is process termination plus scratch cleanup; no standing daemon or schedule DB. | Requires a bounded strategy host supervisor and lifecycle code (the follow-up), but avoids a new long-lived daemon and reuses `agy acp` stdio semantics. | **CONDITIONAL / recommended** follow-up topology. |

**OpenCode topology note.** The same three-way choice applies: do not attach strategy to
the shared execution OpenCode server (T1); a dedicated strategy server is possible (T2);
per-session disposable `opencode serve` with isolated HOME/XDG/workspace and its own
credential (T3) is the recommended shape. For T3, keep the workspace outside product git
worktrees and do not register it in execution/lead pins or review-ping rosters.

## 5. Opaque participant/conversation handle design

**Goal.** The browser, HTTP API, SSE stream, browser cache, forum markers, logs, and
errors must never expose raw OpenCode `ses_`-prefixed IDs, raw AGY target names (which
embed private repo/chair slugs), raw AGY session IDs, provider account labels/emails,
app-data-dir names, host names, or filesystem paths. Handles are opaque bearer references
whose meaning exists only in the server-side registry, and they are never sufficient
authorization on their own: existing caller authentication and WebAuthn write challenges
still apply.

### Handle types

| Handle | Shape | Server-side mapping | Lifetime |
| --- | --- | --- | --- |
| Participant handle `ph1_<hex>` | Random 128-bit hex, non-sequential | `{participant_role, harness, app, profile, account_ref, binding_ref}` | Binding/participant lifetime; rotate on rebind. |
| Conversation/session handle `sh1_<hex>` | Random 128-bit hex or keyed HMAC with a nonce; never reversible to a raw ID | `{harness, host_ref, raw_session_id, raw_target_name, workspace_ref, account_ref, app, profile, binding_ref, state, created_at, expires_at}` stored in a 0600 registry in the strategy host state dir | Session lifetime; rotate on account switch/process recycle/rebind; revoked on teardown. |
| Host reference `hh1_<hex>` | Opaque host/instance reference | `{strategy_host_instance, transport, port/socket ref, profile}` | Host lifetime; never a raw hostname or path. |
| Existing binding/workspace refs | `bs1_<hex>`, `ws1_<hex>` | Existing app-scoped digest contract | Existing contract lifetime. |

**Rules.**

1. Handles are generated server-side from a CSPRNG (or keyed HMAC with a server-held key)
   and carry at least 128 bits of entropy; they are not hashes of raw IDs that can be
   dictionary-tested, and are never sequential.
2. Lookup is exact-match/constant-time against the registry; unknown, expired, or revoked
   handles return `404` (or `410` for torn-down sessions) with a generic message and no
   raw identifier in the error body or logs.
3. The registry is stored with `0600` permissions inside the strategy host state dir,
   separate from execution state; it is not a memory tier and does not store transcript
   content. Teardown deletes the mapping.
4. Handle rotation is mandatory when an account switch or process recycle invalidates the
   underlying session, and when a participant is rebound. Old handles are revoked
   immediately.
5. Server logs, audit events, and metrics use handle values or one-way tags, never raw
   session IDs, target names, paths, account labels, or credentials.
6. Forum comments/markers store only `bs1_`/`ws1_` binding/workspace refs (never `sh1_`,
   `ph1_`, or raw IDs); a server-side mapping may associate a strategy conversation
   handle with a binding ref, but the forum never needs to know the conversation handle.

### `web/src/api.ts` changes

The current OpenCode write/read functions take `sessionId: string` and embed it directly
in URLs and WebAuthn digest payloads:

- `getOpenCodeMessages(sessionId, opts)`
- `getOpenCodeSessionAssets(sessionId, opts)`
- `sendOpenCodePrompt(sessionId, text, opts)`
- `abortOpenCodeTurn(sessionId, opts)`
- `replyOpenCodePermission(sessionId, permId, decision, opts)`

For managed strategy sessions, replace the parameter with `sessionHandle: string` (and an
opaque `hostRef`/`server` reference where a host selector is still required, never a raw
hostname/path):

- URLs become `/api/opencode/sessions/${encodeURIComponent(sessionHandle)}/messages`,
  `.../assets`, `.../events`, `.../prompt`, `.../abort`, `.../permission/{permHandle}`.
  The server resolves `sessionHandle` to the raw session ID and target only after caller
  authentication and participant authorization; raw routes reject `sh1_` handles and
  handle routes reject raw `ses_` IDs.
- WebAuthn write challenges sign the handle-based digest (`session_handle`,
  `participant_handle`, `host_ref`, `perm_handle`), not raw IDs. The server validates the
  challenge against the resolved session before forwarding.
- Responses rewrite any raw `sessionId`, `session_id`, `target`, `target_name`,
  `server`, workspace path, or account label fields to handle/ref fields. Asset URLs use
  the handle route plus a blob handle; permission IDs are mapped to opaque `pm1_<hex>`
  handles if they are not already non-sensitive.
- AGY equivalents follow the same rule: `/api/agy/sessions/${encodeURIComponent(sessionHandle)}/...`
  or a unified `/api/strategy/sessions/{handle}/...` surface; `getAgySessions`,
  `getAgySession`, `getAgyMessages`, `getAgyHistory`, `switchAgyConversation`,
  `sendAgyPrompt`, `cancelAgyTurn`, `retryAgyStalled`, `setAgyConfig`,
  `deleteAgySession`, `clearAgyCarryover`, and AGY schedules must not accept or return
  raw target names/session IDs for strategy sessions.
- Keep existing raw-ID functions for legacy execution/lead surfaces only if they cannot
  reach managed strategy sessions; do not add a dual raw-ID route for strategy sessions.

### `web/src/hooks/useOpenCodeSessionStream.ts` changes

Current behavior: the hook accepts `{sessionId, server, active, reloadKey}`, builds
`new EventSource('/api/opencode/sessions/${encodeURIComponent(sessionId)}/events?server=...')`,
keys `prevKeyRef`/`lastWrittenKeyRef` by `${sessionId}:${server}`, calls
`getOpenCodeMessages(sessionId, { server })`, and reads/writes the snapshot cache by
`(sessionId, server)`.

Required changes:

- Replace `sessionId` with `sessionHandle` (and optional `hostRef` for multi-host
  selection; no raw `server` path/hostname in strategy mode). Keep the public hook name or
  add a strategy wrapper; do not pass raw IDs into the hook.
- EventSource URL:
  `/api/opencode/sessions/${encodeURIComponent(sessionHandle)}/events` (with
  `?host=${encodeURIComponent(hostRef)}` only if needed; `hostRef` is opaque).
- All internal keys (`prevKeyRef`, `lastWrittenKeyRef`, optimistic message keys,
  snapshot/delta reconciliation state) use `${sessionHandle}:${hostRef}`.
- Server SSE frames rewrite `session_id`/`target_name`/`server` to handles before
  sending. The client should defensively reject or strip raw-looking `ses_` IDs and raw
  target/path fields from incoming snapshots/deltas as defense in depth.
- On `404`/`410` (expired/revoked/torn down), close the EventSource, stop retries, clear
  the in-memory snapshot, delete the cached snapshot for that handle, and show a generic
  “strategy session ended” state; do not expose raw error details.
- Reconnect/backoff and visibility refresh behavior stay as-is, keyed by handle.

### `web/src/sessions/sessionSnapshotCache.ts` changes

- `sessionSnapshotKey(sessionHandle, hostRef)` replaces `(sessionId, server)`; the
  IndexedDB record key is opaque (`sh1_...` + `hh1_...`), never a raw session ID or raw
  host.
- Before writing, sanitize/rewrite snapshot fields so raw `sessionId`, `target_name`,
  `server`, workspace paths, and account labels are absent. Existing secret-key scrubbing
  stays as defense in depth.
- Handle rotation/revocation deletes the old cache entry; eviction/limits are unchanged.
- AGY stream state/cache follows the same handle-keyed rule; no raw target names in
  IndexedDB.

### Server-side resolver (follow-up module)

A new strategy-host module (for example `amaryl/strategy_handles.py`, to be created in the
follow-up) owns the registry and resolution:

- `create_participant_handle(...)`, `create_session_handle(...)`,
  `resolve_session(handle, caller)`, `rotate_handle(...)`, `revoke_handle(...)`.
- Authorization checks bind the handle to the caller/participant and allowed operation
  (read, prompt, abort, permission, delete); handle possession alone is not authorization.
- Resolution happens before any OpenCode/AGY client call; the resolver returns internal
  raw coordinates only to the server adapter and never serializes them into responses.
- The resolver does not store transcripts, does not mirror forum content, and is not a
  new memory tier; it is an ephemeral routing table in the strategy host state dir.

## 6. Mandatory audits

### 6.1 Strategy contract and privacy audit

| Contract requirement | Finding |
| --- | --- |
| Apps remain distinct (`opencode-desktop`, `opencode-server`, `antigravity-app`, `agy-cli`, `amaryl`, `manual`) | Options A/B/C must preserve this. Option C must expose app identity as a handle-mapped field, not collapse CLI/ACP sessions into `antigravity-app`. |
| Native context hashed immediately to opaque refs (`bs1_`, `ws1_`) | Option A already follows this. Option C must add server-generated participant/conversation handles and map them to binding refs without putting raw IDs in Beads. |
| No raw session IDs, workspace paths, prompts, personal data, credentials, or transcripts in Beads | Current forum markers comply. Option B/C web surfaces currently expose raw IDs/targets and must be fixed by §5 handles before strategy use. |
| Fork/subagent distinction (`root` reference mismatch fails safely) | Preserve in managed sessions; handle registry should record optional root ref and refuse mismatched attach unless explicitly allowed. |
| Invitations are opt-in typed comments plus at most one keyed read-only wake notice; no scheduler/daemon/memory tier | Option A reuses this directly. Option C must not add strategy delivery schedules; user prompts are explicit, and any expiry cleanup is lazy/on-demand, not a standing timer. |
| Manual alias fallback when native context is unavailable | Keep `--alias` + explicit user selection; managed handles can use participant handles as the stable alias target without exposing raw IDs. |

### 6.2 Harness surface audit

**OpenCode.**

- `amaryl/opencode_native.py` resolves targets, lists/sends/streams sessions, reads
  messages/assets, aborts turns, replies to permissions, and multiplexes upstream
  `/api/event`. Session IDs are raw `ses_`-prefixed IDs in upstream paths
  (`/api/session/{id}`, `/api/session/{id}/message`, `/api/session/{id}/permission`,
  `/api/experimental/session/{id}/asset`, `/api/experimental/blob/{blob}/content`) and
  in the event stream.
- The OpenCode v2 server requires Basic auth (`opencode:<password>`); the server prints a
  random password at startup. A managed host must protect that log/credential and never
  pass it to the browser or forum.
- `amaryl/web/server.py` exposes `/api/opencode/sessions/{session_id}/...` routes using
  `validate_session_id`; `web/src/api.ts` and `web/src/hooks/useOpenCodeSessionStream.ts`
  build URLs, WebAuthn digests, EventSource URLs, and IndexedDB keys from the raw ID.
- Probe: `/api/project` discovered the parent git repository canonical path from a
  scratch workspace inside a worktree. Managed strategy workspaces must be outside
  product worktrees (or isolated repositories).

**AGY ACP.**

- `amaryl/agy_acp.py` owns `AgyAcpManager`: one active account per manager, one `_proc`,
  shared manager flags in `_build_acp_command` (`--dangerously-skip-permissions` default
  true, `--sandbox` default false, `--settings`), persisted sessions file with `account_id`
  guard, carry-over file, queue DB, and a 0600 Unix control socket.
- `switch_account` holds `_switch_lock`, hydrates unloaded targets, cancels delta/quiet/
  cancel/stall timers, cancels `_turn_tasks`/`_load_tasks`/`_drain_tasks`, snapshots
  carry-over per target, writes active account state, stops the ACP process, resets
  sessions, restarts ACP if it was running/subscribed, broadcasts, and emits an
  account-switched event. It is unsafe for any live execution daemon and must only ever be
  exercised in a disposable environment.
- `acp_launch_env` always sets `AMARYL_AGY_ACP=1` and `AMARYL_AGY_CHAIR_MAP` and prepends
  the installed AGY `gh` shim directory to `PATH`. This is execution-chair identity
  plumbing, not a neutral harness environment.
- `amaryl/config.py::validate_agy_app_data_dir` allows only a safe relative name under
  `~/.gemini/` (no `/`, `\`, or `..`). `agy` rejects absolute `--app-data-dir`; relative
  names still live under `$HOME/.gemini` and share `$HOME/.gemini/config`, so HOME
  isolation is required.
- Probe: `agy acp --stdio --process-per-session --app-data-dir <relative> --sandbox`
  initializes (v1.5.31) with `oauth-personal`, `gemini-api-key`, and `agent-platform`
  auth methods; `session/new` fails `-32000 Authentication required` without credentials.
  No credential was read or used.
- `amaryl/web/server.py` AGY routes use raw `{target}` in URLs and return snapshots/SSE
  payloads containing session identifiers; `web/src/api.ts` addresses `/api/agy/sessions/{target}`
  and `/api/sessions/{target}/schedules`. Strategy sessions need handle-only routes.

### 6.3 Runtime boundary audit and four isolation guarantees

**Routing paths that could cross a strategy boundary if shared.**

| Surface | Current behavior | Boundary consequence |
| --- | --- | --- |
| `review-ping` (OpenCode targets) | Takes the lead’s pinned conversation (or tab `--session`), verifies not archived, inspects `/permission` and `/form`, then wakes via V2 `POST /api/session/<id>/synthetic` with `delivery: "queue"` and deterministic `msg_` ID. | If a strategy session lives on a shared OpenCode server or is pinned/discoverable as a target, review-ping can inject a synthetic queued prompt. Strategy sessions must not be in pins/rosters and must not share an addressable execution server. |
| `review-ping` (AGY targets) | Short-circuits directly to `amaryl-acp.sock` `POST /sessions/{target}/prompt` with `steer=false` by default, idempotency key, `source_target`, cooldown, and `source=review-ping`; bypasses Amaryl web UI. | A strategy target on the shared ACP daemon/socket is addressable by review-ping. Strategy targets must not be registered on the execution daemon or socket. |
| `worker-stall` | Operates on OpenCode worker sessions via Beads metadata/`worker_session`, interrupts/archives sessions, and wakes leads through answer-deliver. | Attaching strategy to a worker session exposes it to interrupt/archive and worker metadata. Strategy sessions must never carry worker metadata or attach to worker sessions. |
| `acp_daemon` schedules | Durable schedules in `acp-queue.sqlite`; firing delivers through `mgr.send_prompt` or `OpenCodeLeadDeliverer`, bypassing Amaryl web UI; target must be registered. | Registering a strategy target on the execution daemon makes it schedule-addressable. Strategy sessions must not be registered targets and must not use the execution schedule DB. |
| `gh` merge guard / chair map | ACP launch env sets `AMARYL_AGY_ACP=1` and `AMARYL_AGY_CHAIR_MAP`; the `gh` shim refuses `gh pr merge`/`ready`/merge-queue mutations when the canonical cwd maps to a product `*:agy` chair (a configured exempt non-product chair is excluded; `AMARYL_AGY_MERGE_OWNERSHIP_OVERRIDE=1` lifts). | A strategy session launched with this env/cwd could gain or be misclassified by merge-ownership authority. Strategy launch env must omit `AMARYL_AGY_ACP`/chair map/`gh` shim, and its workspace must not resolve to a product chair cwd. |
| Execution pins / lead metadata | Web session pins (`<name>=ses_...`), lead configs, target registries, and worker metadata drive delivery and UI discovery. | Strategy handles/sessions must never be written into pins, leads, `agy_targets`, worker metadata, or schedule targets. |

**The four isolation guarantees required for managed strategy sessions.**

1. **Control-plane isolation.** A strategy host uses its own state dir, sessions file,
   queue DB (if any), control socket or loopback port, chair map (if any), and target
   namespace. It never shares the execution ACP daemon, execution OpenCode server,
   execution socket, or execution schedule DB.
2. **Authority isolation.** A strategy session runs in a strategy-only workspace outside
   product repo/chair cwds, with no execution pins, worker metadata, lead registrations,
   schedules, review-ping/worker-stall/answer-deliver reachability, and no
   `AMARYL_AGY_ACP`/`AMARYL_AGY_CHAIR_MAP`/`gh` merge-guard shim in its launch environment.
   It has no merge-ownership or execution authority.
3. **Account and lifecycle isolation.** A strategy host uses an explicit disposable
   provider account/credential (or an explicit quota boundary) and isolated
   HOME/XDG/app-data-dir. Account switch/recycle only affects that disposable process;
   never trigger `switch_account` on a live execution daemon. Teardown terminates the
   disposable process, revokes handles, and cleans scratch state.
4. **Identifier isolation.** Browser, API, SSE, browser cache, forum markers, logs, and
   errors use opaque handles and `bs1_`/`ws1_` refs only. Raw `ses_` IDs, target names,
   workspace paths, account labels, host names, and filesystem paths never cross the
   boundary.

**Boundary readback note.** The boundary readback from the lead skill plane was not
retrievable from this environment, so the routing audit above was reconstructed from the checked-in code
(`review-ping`, `worker-stall`, `amaryl/acp_daemon.py`, `amaryl/acp_client.py`,
`amaryl/agy_acp.py`, `amaryl/opencode_native.py`, `amaryl/web/server.py`). The four
guarantees must be reconciled with that readback before implementation.

### 6.4 Account, quota, and lifecycle audit

- **OpenCode:** the probe used an isolated HOME/XDG tree and an isolated workspace, but
  provider authentication/quota was not exercised. A disposable Astra account/credential
  must be provisioned explicitly; no credential harvesting or reuse of personal
  credentials is in scope. The server’s random Basic password and startup log must be
  treated as host-local secrets.
- **AGY ACP:** provider quota is per Google account/plan, not per `--app-data-dir`.
  Separate app-data-dir directories do not create independent quota; a separate host
  instance only has independent quota if it authenticates a distinct provider account.
  `AgyAcpManager` has one active account per manager, and `switch_account` recycles the
  process and resets sessions; this is safe only inside a disposable strategy process,
  never on the live execution daemon. No live account switching was performed in this
  spike; the manager experiment used a fake ACP executable and scratch state only.
- **Lifecycle:** option C needs explicit create/attach/prompt/stream/teardown semantics,
  idle/TTL expiry, handle revocation, scratch cleanup, and crash recovery. None of this
  runtime lifecycle code exists yet; it is scoped in §9.

### 6.5 Disposable experiment evidence

All probes ran under the gitignored scratch tree (`.agent-scratch/strategy-spike/`) with
private HOME/XDG/state directories. They touched no live execution ACP daemon, no
execution pins, no personal config/state, and no real credentials; no model prompts were
sent.

| Probe | Command (from scratch) | Observed result | What it proves / does not prove |
| --- | --- | --- | --- |
| OpenCode isolated host | `python3 .agent-scratch/strategy-spike/opencode_probe.py` | OpenCode v2.6.7 server starts on a random loopback port with isolated HOME/XDG/workspace; Basic auth password printed in private server log; `/api/info` 200 with isolated tmp path; `/api/session` empty list; `/api/session/active` `{}`; `/api/agent` reports scratch workspace; `/api/config` reports scratch config; `/api/project` discovered the parent git canonical path; `POST /api/session` returns 200 with a raw `ses_`-prefixed ID (no prompt sent). | Proves disposable server creation and session creation work; identifies raw-ID and workspace-git-discovery gaps. Does not prove Desktop attach/reopen, model auth/quota, or permission/tool policy. |
| AGY isolated ACP | `timeout 60 python3 .agent-scratch/strategy-spike/agy_probe.py` | `agy acp --stdio --process-per-session --app-data-dir strategy-spike-appdata --sandbox` starts (v1.5.31); `initialize` succeeds with load/session capabilities and auth methods `oauth-personal`, `gemini-api-key`, `agent-platform`; `session/new` returns `-32000 Authentication required`; relative app-data-dir created under `$HOME/.gemini/strategy-spike-appdata` alongside shared `$HOME/.gemini/config`; absolute app-data-dir rejected in an earlier probe. | Proves isolated ACP startup/initialize and the auth boundary; does not prove real login, session creation, or quota isolation. |
| Disposable fake-manager lifecycle | `timeout 90 python3 .agent-scratch/strategy-spike/manager_probe.py` | Fake `agy` executable and two private manager instances. Command construction: `--app-data-dir` per active account, `--dangerously-skip-permissions`/`--settings`/`--sandbox` only when configured; spawn env always had `AMARYL_AGY_ACP=1` and a per-instance `AMARYL_AGY_CHAIR_MAP`. Prompt/echo succeeded. Switching account: old PID exited, new PID spawned with the new `--app-data-dir`; other manager instance stayed alive with its own active account; active-state file updated; distinct chair maps; carry-over file contained `from_account`/`to_account`/`from_session_id`/`handoff_prompt`; session reset and carry-over flag true. | Proves manager lifecycle mechanics and separate-instance state isolation with a fake ACP. Does not prove real auth/quota, Desktop behavior, or strategy-host isolation (current manager still injects execution env). |

### 6.6 Public-tree and privacy audit

- The only tracked file added by this spike is this document; no runtime code, config,
  pins, personal state, or credentials were changed.
- The document contains no bead/tracker IDs, no raw session IDs, no private hostnames or
  paths, no real email addresses, and no secret material.
- `python3 scripts/audit_public_tree.py` is run as the public-tree check; `git diff --check`
  is the declared verify command for this documentation-only change.

## 7. Six-part maintenance-avoidance accounting

The strategy delivery contract defines six things a strategy surface must avoid adding:
a new service, a daemon, a scheduler, a standing timer, a broad hook, or a memory tier.
Accounting for each option:

| Maintenance part | Option A (Desktop-native via forum) | Option B (Attach-existing) | Option C (Amaryl-managed disposable) |
| --- | --- | --- | --- |
| **New service** | Avoids: reuses Beads forum, strategy helper, and native apps. | Avoids: reuses existing sessions/daemon. | Avoids a new standalone service; adds a bounded strategy-host module and routes inside existing Amaryl web/CLI (follow-up scope). |
| **Daemon** | Avoids: no Amaryl-hosted conversation process. | Avoids: reuses existing execution daemon/server (but inherits its lifecycle). | Avoids a long-lived strategy daemon under recommended T3: on-demand disposable child processes supervised by the existing Amaryl process; no standing ACP manager. |
| **Scheduler** | Avoids: invitations are typed markers plus at most one keyed wake notice; no schedule engine. | Avoids: no new schedules; inherits execution schedules only if shared (a reason not to share). | Avoids: no strategy schedules; explicit user prompts only. TTL/idle cleanup is lazy/on-demand, not a schedule engine. |
| **Standing timer** | Avoids: no periodic polling/timer owned by Amaryl. | Avoids: no new timer. | Avoids: no standing timer; per-turn timeouts and lazy cleanup only. |
| **Broad hook** | Avoids: opt-in forum markers/local adapter, no global hook. | Avoids: no new hook (but inherits execution hooks/permissions). | Avoids: no global OpenCode/AGY hook or merge/worker hook; any strategy skill/instructions live only in the disposable strategy workspace. |
| **Memory tier** | Avoids: native app owns transcript; forum stores only typed markers/opaque refs. | Avoids: existing session owns transcript; no new store. | Avoids: disposable session owns transcript; handle registry is ephemeral routing metadata, not a derived store; forum keeps only opaque refs/markers, no transcript mirror. |

## 8. Per-harness verdicts

| Harness | Option A | Option B | Option C | Stage 1 hosting verdict |
| --- | --- | --- | --- | --- |
| **OpenCode (Astra)** | **PASS** for native link/reopen; **HOLD** for managed hosting | **CONDITIONAL** for attach; **HOLD** for isolation | **CONDITIONAL** | **CONDITIONAL** — viable with the runtime-isolation follow-up and Desktop attach verification. |
| **AGY ACP (Neon)** | **HOLD** (CLI resume is not Desktop reopen; Antigravity App sidecar is one-shot/separate) | **CONDITIONAL** for attach; **HOLD** for isolation | **CONDITIONAL** | **CONDITIONAL** — viable with disposable process/account isolation and handle plumbing; real auth/quota unverified. |

**Why not PASS.** Stage 1 forbids runtime code changes; the opaque-handle layer, strategy
host lifecycle, launch-environment stripping, boundary guards, and disposable provider
account/quota provisioning are not implemented. Desktop/App reopen for a managed session
is unverified.

**Why not HOLD/UNVERIFIED.** The disposable probes show that both harnesses can start in
isolated environments, that OpenCode creates disposable sessions, that AGY ACP initializes
without credentials and fails closed at session creation, and that the disposable AGY
manager mechanics (process recycle, state, carry-over, separate-instance isolation) work.
There is no fundamental blocker; the remaining work is scoped runtime isolation.

## 9. Scoped runtime-isolation follow-up spec

This follow-up is required to move either harness from **CONDITIONAL** to **PASS**. It is
a specification only; Stage 1 implements none of it.

### 9.1 Goal and non-goals

**Goal.** Add an Amaryl-managed, disposable, isolated strategy-session host for OpenCode
Astra and AGY ACP Neon, exposed to the strategy web surface only through opaque handles,
with no execution authority and no shared runtime state with execution/leads/workers.

**Non-goals.**

- No changes to the live execution ACP daemon behavior, execution pins, worker/lead
  flows, or `review-ping`/`worker-stall` behavior beyond rejecting strategy handles/targets.
- No new service, daemon, scheduler, standing timer, broad hook, or memory tier.
- No personal migration, no credential harvesting, no live ACP account switching, no
  paid-eval spend.
- No representation of AGY CLI `--resume`/`--print` or Antigravity App sidecar delivery as
  a Desktop reopen.
- No raw session IDs/target names/paths in browser, API, SSE, cache, forum, logs, or
  errors.

### 9.2 Work packages and acceptance criteria

| # | Work package | Scope | Acceptance criteria |
| --- | --- | --- | --- |
| 1 | **Handle registry and resolver** | New strategy-host module (e.g. `amaryl/strategy_handles.py`) with 0600 registry in a separate strategy state dir; CSPRNG `ph1_`/`sh1_`/`hh1_` handles; participant/caller authorization; rotation/revocation; 404/410 semantics; no raw IDs in logs/errors. | Unit tests cover creation, exact lookup, expiry, rotation, revocation, unauthorized caller, unknown/expired handle, and log redaction. No raw ID can be resolved by a handle route; raw routes reject handles. |
| 2 | **Strategy API routes** | `/api/strategy/sessions` create/list/get/delete and handle-scoped messages/events/prompt/abort/permission/assets routes (or handle-scoped `/api/opencode` + `/api/agy` strategy namespace); responses/SSE rewrite raw fields to handles; WebAuthn challenges bind handles. | API tests prove no raw `ses_` ID, target name, path, or account label appears in any response, SSE frame, error, or digest payload; write challenges validate against the resolved session. |
| 3 | **Browser handle migration** | `web/src/api.ts`, `web/src/hooks/useOpenCodeSessionStream.ts`, `web/src/sessions/sessionSnapshotCache.ts`, AGY stream/cache hooks: handle-keyed URLs, EventSource, state, and IndexedDB; sanitize snapshots; revoke/clear on 404/410/rotation. | Web unit tests (and browser tests where available) prove no raw IDs in URLs/SSE/IndexedDB; expired/revoked handle closes stream and clears cache; legacy execution surfaces cannot address strategy handles. |
| 4 | **Disposable OpenCode Astra host** | Per-session isolated server: private HOME/XDG, workspace outside any product git worktree (isolated repo or non-repo dir with no remotes/hooks/execution config), random loopback port, private Basic-auth credential, explicit disposable Astra provider account/credential, explicit teardown/TTL, no execution pins/lead metadata. | Isolated probe/test starts and tears down the host; `/api/project` cannot discover a product repository; server log/credential is 0600 and never exposed; prompt/stream works only via handle routes; no model call without explicit user action; teardown kills process and removes scratch state. |
| 5 | **Disposable AGY ACP Neon host** | Per-session `agy acp --stdio --process-per-session` with isolated HOME, safe relative `--app-data-dir`, `--sandbox` forced on, `--dangerously-skip-permissions` forced off, explicit disposable Neon provider account/credential, explicit teardown/TTL; launch env strips `AMARYL_AGY_ACP`, `AMARYL_AGY_CHAIR_MAP`, and `gh` shim PATH; no execution chair map/queue/schedules; never calls live daemon `switch_account`. | Fake-ACP integration tests prove argv/env isolation, separate state/control plane, no execution env, process termination on teardown, and that switching/recycling one strategy session cannot affect another manager/session or execution state. Real auth/quota verification is a host-bound check. |
| 6 | **Runtime boundary guards** | Strategy sessions use a separate target namespace/port/socket/state dir and are rejected by review-ping, worker-stall, acp_daemon schedules, answer-deliver, execution pins, lead configs, and `agy_targets`; strategy workspace cannot resolve to a product chair cwd; `gh` shim/merge-guard env absent. | Boundary tests cover each route: review-ping (OpenCode synthetic and AGY socket), worker-stall, schedule delivery, pin/lead/target registration, chair-map/merge-guard env, and strategy handle rejection. Tests prove strategy sessions have no execution/merge authority. |
| 7 | **Account and quota boundary** | Explicit disposable provider accounts/credentials for Astra and Neon (no credential harvesting; no personal account reuse); startup verifies the configured strategy account ref without parsing tokens; document that app-data-dir/HOME isolation does not create provider quota; usage accounting tagged to strategy handles/account refs. | Account config tests prove execution and strategy account refs are distinct; no live daemon switch path is reachable from strategy host; quota boundary is documented and observable in usage snapshots without exposing raw account labels. |
| 8 | **Lifecycle and cleanup** | Create/attach/prompt/stream/close lifecycle; idle/TTL expiry checked lazily on access/startup/close (no standing timer); handle revocation; scratch/workspace/process cleanup; crash recovery for stale strategy processes/dirs; forum retains only typed markers/opaque refs. | Lifecycle tests cover explicit close, idle expiry, crash/restart cleanup, handle revocation, cache purge, and forum payload privacy; no transcript is copied to Beads; no new service/daemon/scheduler/timer/hook/memory tier is added. |
| 9 | **Verification and host-bound checks** | Fast check + targeted tests + public-tree audit + disposable probes; host-bound checks on a host with Desktop apps/provider accounts/systemd. | Local: declared verify command, targeted unit/integration/boundary tests, `audit_public_tree.py`, no raw IDs in public tree. Host-bound: Desktop reopen/attach (OpenCode Desktop, Antigravity App), real disposable Astra/Neon auth/quota, and systemd/live-daemon non-interference checks. |

### 9.3 Decisions/open questions before implementation

1. **Disposable provider accounts.** Who provisions the disposable Astra/Neon accounts,
   and what quota/usage limits apply? This is a product/account decision; Stage 1 does not
   assume personal accounts or credentials.
2. **Desktop reopen of managed sessions.** Can OpenCode Desktop attach to a managed
   OpenCode server, and can Antigravity App attach to a managed AGY ACP session? If not,
   managed sessions remain Amaryl-web-only and the forum binding should be represented as
   `amaryl`/`opencode-server`/`agy-cli`, not Desktop app reopen.
3. **Transcript retention.** Default is no transcript in Beads; the disposable session
   owns the transcript until teardown. If participants need a durable record, it must use
   the existing strategy marker/opaque-ref contract, not a new memory tier.
4. **Boundary readback reconciliation.** Reconcile the four isolation guarantees with the
   boundary readback from the lead skill plane before coding.

## 10. Verification, limitations, and evidence index

**Verified in this spike (scratch-only, disposable):**

- OpenCode isolated server probe: isolated HOME/XDG/workspace, random loopback port,
  Basic auth, empty session list, session creation returning raw ID, `/api/project` git
  discovery finding.
- AGY ACP isolated probe: startup, `initialize`, auth-method list, expected
  `Authentication required` on `session/new`, relative app-data-dir layout, absolute
  app-data-dir rejection.
- Fake-ACP manager probe: command/env construction, prompt/echo, account switch with
  process recycle, active-account state, distinct chair maps, carry-over file, session
  reset, and independent manager-instance isolation.
- Repository audits: strategy contracts, OpenCode adapter/web/hook/cache, AGY ACP
  manager/accounts/config, review-ping/worker-stall/ACP daemon/schedules/merge-guard
  routing, public-tree privacy rules.

**Not verified in this environment (host-bound):**

- Real Desktop/App/forum experiment (OpenCode Desktop native reopen, Antigravity App
  `conversationId`/`rootConversationId` hook and sidecar, Beads forum invitation flow).
- Real disposable Astra/Neon provider authentication, account separation, and quota
  behavior.
- Live `amaryl-acp`/systemd non-interference checks (deliberately not touched; no live
  daemon operations were performed).
- Lead-side boundary readback (not retrievable on this host; reconstructed from code as
  noted in §6.3).
- `dx-verify` receipt and PR guard checks are run at PR time; `git diff --check` is the
  declared verify command for this documentation-only change.

**Evidence index (scratch-only, not committed):**

- `.agent-scratch/strategy-spike/opencode_probe.py` — disposable OpenCode host probe.
- `.agent-scratch/strategy-spike/agy_probe.py` — disposable AGY ACP probe.
- `.agent-scratch/strategy-spike/manager_probe.py` — disposable fake-ACP manager lifecycle
  and separate-instance probe.