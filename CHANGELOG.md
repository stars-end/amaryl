# Changelog

Notable, user-facing changes to Amaryl. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Session widgets in the transcript, and a Right Rail Stage.** A widget an agent
  puts in a reply (a choice list, a comparison, a KPI strip, a chart, a diff...) is drawn
  as that widget in the session transcript, and its raw JSON never shows there; a block the
  server rejected stays the ordinary code block it was. The Right Rail has a **Stage** tab
  (Inbox | Stage | Feed) that follows the focused pane on its own: it shows that session's
  newest published artifact, or failing that the widgets of its latest reply, with a compact
  header to quick-switch between them, expand the rail to 720px, or open the artifact in the
  full viewer. While the rail is open on a desktop the focused transcript collapses each widget
  reply to a one-line chip (kind icon, title, widget count, **Open in Stage**) that selects that
  reply on the Stage; with the rail closed or on a phone the widgets stay inline. An empty Stage
  offers quick jumps to other open panes that have something to show, and the first click into
  an inactive pane always lands, though the Stage follows it. Artifacts opened by hand from the
  Inbox still open in the Artifact side pane with its width choices and draft-to-composer.

- **Mechanical guard against <2h `*:agy` operational poll chains.** Creating a
  short-interval operational-poll or self-rearming schedule on a `*:agy` chair is
  rejected at `POST /schedules` and the CLI with a redirect to OpenCode `:4096` lead
  targets, `bd gate`, or `delivery_reconcile`. `>=2h` readbacks, lead targets, and
  an explicit `--allow-short-agy-poll --reason ... --max-runs 1` emergency one-shot
  remain available; overrides are persisted on the schedule, cannot contain
  self-rearming prompts, and stay inside the same 2h rolling window (which also
  counts recent completed chain links). A startup audit and
  `amaryl schedule prune-agy-polls` cancel stale active chains, and the delivery
  loop blocks any seeded outside create.
- **Schedules can target an OpenCode lead directly.** `amaryl schedule create --target <lead>`
  accepts an OpenCode lead next to the usual `name:agy` targets, by pin name
  (`[web].session_pins_file`), by a `lead-<x>` shorthand derived from that pin
  (`lead-<name>`, or `lead-<token>` for a hyphen word no other pin shares), or by any
  `[web.leads.<slug>]` name; a configured lead without a pin is found on the OpenCode
  server when the schedule fires. A lead-targeted firing is queued straight into that
  lead's own OpenCode session on `:4096` and never wakes an `:agy` chair, so a lead no
  longer has to borrow a high-cost companion session as a cron alarm. Names are
  case-insensitive and a lead schedule is stored under one canonical name, so every
  alias lists the same rows in the CLI and the web session pane. The lead is resolved to
  a session when the schedule fires, so re-pinning a lead redirects its pending
  schedules, and a lead that no longer resolves or an unreachable OpenCode server is
  recorded as an error firing rather than falling back to ACP.
- The Cmd+K Quick Search has scope tabs (All, Sessions, Artifacts, Issues, Commands) and ranks titles first on every keystroke: a title that starts with the query comes before one that merely contains it or matches only its id, status or repo, and every row can be found by the id it opens with. Tab cycles the scopes while the query stays in the input, an empty scope says so in words, and a source that fails simply leaves its rows out. On desktop, hovering a worker row in the sidebar shows a calm preview card (repo and folder, status and age, the open gate or blocker, the last message) that switches at once between rows, dismisses with Escape, and never fetches; it is off on touch and phone layouts.
- Sessions open instantly from a bounded offline cache of recently viewed conversations on a phone or flaky connection, showing a subtle *Reconnecting...* indicator until the live stream resumes and merges in place; catalog reads and the event stream now negotiate gzip and conditional requests to stay light on cellular.
- Sessions now include a **Context X-Ray** drawer that breaks context-window use down by source, counts compactions and charts per-turn token growth; Compact view shows calm single-line thinking headlines instead of hidden reasoning walls; and an ACP quota-exhausted error (`-32003` or `provider.quota`) shows an inline banner with *Switch account* and *Open Quotas* actions.
- **Links from an agent open on your own device.** `[board] browser = "rex-open"` (or
  `AMARYL_BROWSER=rex-open`) hands every agent and worker Amaryl starts a
  `BROWSER=rex-open`, so a `localhost` URL an agent wants to open (an OAuth sign-in
  callback, a worker's dev preview) is forwarded with its port and opens on the Mac,
  phone or other paired device running Rex, instead of on a host with no display. It
  is only set when `rex-open` is installed, and is off by default.
- **One-call submit in the Rex terminal pane.** On a Rex server at 1.0.2 or newer the
  composer's text and its Enter are sent together (`send --submit`), so a slow paste
  can no longer have its Enter arrive first and a multiline message is not split by the
  paste race. An older Rex keeps the previous two-step send, and nothing is ever sent
  twice.
- Hold-to-talk dictation in the composer: hold the mic button (or press ⇧⌘M on a Mac, Shift+Ctrl+M elsewhere) to record, and the transcript drops into the draft ready to edit and send; nothing is sent until you confirm. Inbox briefings and Needs Decision cards get a *Listen* button that reads the text aloud with play/pause and 1x, 1.25x or 1.5x speed. Both controls hide themselves when the microphone or the OpenCode speech endpoints are unavailable, and a clip or readback that cannot be served degrades to a clean error instead of a failure state.
- **Export Session, Quote-to-Reply and prompt navigation in sessions.** The session
  header of every OpenCode and agy pane has an *Export session* menu that saves the
  conversation as Markdown or JSON, serialised in the browser with credentials and
  internal transport details scrubbed. Selecting text in an assistant message offers a
  floating *Quote* action that puts a Markdown blockquote of the passage in the
  composer. *Previous / Next prompt* (`Alt+[` / `Alt+]`, or the compact buttons in the
  header) jumps between your prompts in a long session; the shortcuts never fire while
  you are typing.
  In a narrower pane (the 2x1 split) the agy header's *Threads* and *+ New* show as
  icons, so the session name stays whole beside the new controls; a wider pane keeps the text
  buttons.
  Exports list the assistant's tool calls as title, kind, status and summary (never their
  raw input or output), and a Markdown export closes a code block a reply leaves open so
  the rest of the file stays readable. The Quote action follows the visible selection,
  sits below the pane header, and is only offered for text on screen.
- Sessions now have a **Media** gallery: a drawer that pages through every image, screenshot, plot, video and document produced in an OpenCode session, loading each page as you scroll and showing a plain notice when the session has no media index; clicking a Mermaid diagram or an inline image in a reply, briefing or decision card opens it in the lightbox with zoom and pan, and `Esc` closes it.

### Security

- **ACP sessions refuse workspaces that carry executable agent config.** Before `agy acp`
  is started in a working directory, Amaryl walks up to the checkout's `.git` root and
  refuses (HTTP 400, before any `session/new` or `session/load`) a directory that holds
  `.agents/`, `.agent/`, or `.gemini/` hooks, plugins, custom agents, or `mcp_config.json`
  that Amaryl was not told to trust, because `agy` runs that code unattended and with no CLI
  switch to disable it. Read-only instructions such as `GEMINI.md` never block a launch.
  Configured and roster `*:agy` target directories are trusted by default, so existing
  chairs keep launching; list further directories in the new `[acp].trusted_roots`
  (or `AMARYL_ACP_TRUSTED_ROOTS`) to opt in. A `.git` entry or directory that cannot be
  inspected (a dangling `gitdir:` pointer, a missing `HEAD`, an unreadable path) is refused
  rather than guessed at.
- **A permission prompt now names the real command.** `agy` sends a tool call's title,
  kind, input and paths in `tool_call`/`tool_call_update` updates but often repeats only
  the `toolCallId` in the `session/request_permission` frame that follows; Amaryl now
  merges the earlier fields in, so the session event reads
  `Running command: <command>` instead of `Permission requested`. The merge cache is
  bounded per session and cleared when the turn ends.
- **`agy usage --json` replies that spent a model turn are rejected.** A reply whose
  `command.name` is not `usage`, or that reports `num_turns > 0` or
  `usage.total_tokens > 0`, is a model answer rather than the local quota read, and is
  shown as an error instead of being stored as quota data. CLIs that omit those fields,
  and the existing epoch-zero reset filtering, are unaffected.

### Fixed

- The `amaryl-acp` daemon now writes its `gh` merge-guard chair map (`0600`) at
  startup instead of on the first session load or launch, so a fresh daemon boot never
  has a window in which the map is missing; an explicit `AMARYL_AGY_CHAIR_MAP` override
  is resolved to its real path, so Amaryl and the `gh` shim always address one file.
- A schedule set with `agy`'s Run schedule tool is no longer lost when another prompt
  arrives before it fires: it is moved into Amaryl's durable schedules, keeping the time
  it had left, and shows in *Active schedules*. Cancelling it from the session cancels
  the moved copy too.

### Added

- **Pair a Rex device from Fleet.** The Host card in Fleet → Usage & Quotas shows Rex pairing readiness and opens an on-demand pairing sheet with a scannable QR code, an *Open in Rex* (`rex://pair`) link, and a copy fallback for iPhone, iPad, and iPhone Duo.

### Changed

- The Fleet Usage Logins list no longer shows email addresses: signed-in accounts are
  shown with their configured account label or id, or a neutral status label, and
  gateway accounts with an email label show as active.

## [0.10.0] - 2026-12-23

### Added

- **Visual artifacts in chat.** Sessions can publish widgets, and the board now draws
  four more kinds both in session widgets and in decision cards:
  - `kpi_strip`: a compact strip of up to six headline metrics, each with a label,
    value, optional unit and optional delta.
  - `chart`: bar and line charts drawn as SVG in the board itself, with an optional
    unit and a labelled reference line.
  - `diff`: a code or text change, either as unified hunks with additions, removals
    and context marked, or as before-and-after text.
  - `checklist`: a read-only list of up to thirty items, each with a status (done,
    pending, blocked, failed or skipped) and an optional note.

  All four are for display only: none of them is a decision gate.
- **Published artifacts in the Inbox.** An artifact a session has published waits in
  the Inbox's *Discussions & Artifacts* section, alongside that session's widget
  that is waiting for a look, grouped by session, and counts toward the section's
  badge. **Done** clears the row; it is a mark kept on your device, and the artifact
  itself stays in the Artifacts gallery.
- **Side-by-side Artifact pane.** Selecting a published artifact in the Inbox opens
  it beside the session that owns it: the artifact on one side, that session's
  conversation on the other. A reply or a draft queued from the artifact lands in a
  composer you can see at the same time. On a phone the artifact opens as a sheet
  over the session instead.
- **Unread badge and arrival toast for artifacts.** The **Artifacts** link in the
  right rail carries a count badge for artifacts you have not looked at yet, and a
  short *New artifact* toast appears when one arrives while the board is open. A
  batch of arrivals is announced once, as a count, and nothing is announced for
  artifacts that arrived while the board was closed. Opening an artifact, or its
  review, clears its badge.
- **Artifact publishing from the command line.** `amaryl artifact publish` files
  local prototypes, screenshots, specs and guided reviews from configured artifact
  roots into the immutable artifact store, and `amaryl artifact list` reads them
  back. Both take `--json` for scripts.
- **Drafts from an artifact.** An HTML artifact can offer a *send as draft* button
  through `window.amaryl.sendDraft`. The text goes into the owning session's
  composer as an untrusted draft that you review and send yourself; nothing is sent
  on your behalf, and the button explains why when no live session owns the artifact.
- **Errors from an HTML artifact.** When a prototype or page raises errors inside its
  sandboxed frame, the viewer shows a small count that opens a list of what went
  wrong, and **Send errors to draft** queues that report into the owning session's
  composer. The list scrolls inside the viewer on a phone, and messages from
  anywhere other than the artifact's own frame are ignored.
- **Fleet Usage, revised.**
  - Full plans and balances for each provider, including unlimited plans, shown
    without the list and value caps the old view applied.
  - With more than one `agy` account configured, Provider Quotas lists every account,
    the active one first and marked *active*, each with its own provider bars and reset
    times. An account that is signed out, or whose quota could not be read, stays as one
    short line instead of disappearing, and a *stale* badge marks an account's previous
    good numbers, kept from its last successful read. Lockouts and 24-hour traffic appear
    on the active account's rows only, since that is the account the traffic went through.
  - A **Pay-as-you-go & Overflow** section for providers that have no quota bars,
    with 24-hour calls, tokens, rate-limit and error chips on every provider that
    had traffic.
  - A **Routing Pools & Overflow Chains** card, when routing telemetry is configured.
  - Free slot counts now include only schedulable machines: machines that are
    draining are listed separately and are never counted as free capacity.
- **Lead display names.** `[web.leads.<slug>] display_name` gives a lead or
  repository a friendly label in the sidebar, headings and chips. The name is for
  display only; actions and resolvers keep using the canonical key.
- **Undo for Defer and Not needed.** Parked or declined asks keep their draft for
  five seconds, with an undo toast, and the ask stepper stays in view on a phone
  with larger tap targets.
- **Settings, regrouped.** Settings is now a two-pane dialog with grouped tabs. The
  account switcher for the optional `agy` integration has moved to Fleet Usage &
  Quotas, and is only shown when more than one account is configured.
- **Guided review artifacts.** A session can publish a `*.review.json` step-by-step
  review that opens in a dedicated review view from the artifact viewer.
- **Worker pool warnings.** Fleet Usage warns when a configured worker-pool host is
  unreachable, and the active workers list is no longer cut short.
- **Lead capacity in Worker stats.** The expanded Worker stats in the sidebar shows three
  labelled counts under *Slots*, each on its own line: **Coding** (items being worked on
  now), **In CI** (items with an open pull request, waiting on CI or the merge queue)
  and **Deferred** (items a lead has parked; a parked item takes no slot). One row per
  lead with work follows, with the same three numbers. An item counts as in CI when it
  names an open pull request, or when GitHub has one open on the item's `feature-<id>`
  branch in the item's own repository, so a branch of the same name in another
  repository is never taken for it.
- **Options that hold the work are marked.** In a decision card, a listed option that
  the Bead states will defer or stop the work is drawn as a hold: a text cue beside its
  label (**Hold · Not now** for defer, **Hold · Stop** for stop) and a calm amber frame.
  The cue comes from the option's stated intent, never from its wording. With such an
  option selected, the button says **Hold and send** (or **Hold with Notes**), and the
  helper line and the confirmation dialog say that nothing is approved.
- **What became of the work after a decision.** Answering a decision ends with a toast
  that says the work is unblocked, still blocked by the item that holds it, or on hold
  when the answer was a hold or the request was declined. The answered card shows the
  same result under the recorded answer, naming the item now ready for its owner or the
  one still in the way, while the board stays on the next card. `amaryl --answer`
  reports the same result as an `outcome` field in its JSON. If the dependencies cannot
  be read in time, the decision is still saved and delivered, and the card shows only
  that it was saved.

### Fixed

- **Provider names, quota rows and the `agy` account switcher no longer show email
  addresses.** Capacity provider names are built from the provider's own label, with the
  account part removed. Providers that are switched off or hidden are left out, and a
  provider shown under several account keys appears once. The `agy` account switcher and
  the per-account quota rows follow the same rule: an account label that is an email
  address is shown as the account's id instead. The Logins list still names the signed-in
  accounts.
- **Leads with pull requests in CI no longer look idle.** A lead's active work counted
  only live claims, so it fell as soon as a worker pushed a pull request and stopped,
  and deferred items were left out altogether. It is now counted per item, in the three
  counts above. A paused lead and a coordinator hold no slots, so their counts are
  empty rather than zero.
- **An item is counted under one lead only.** An in-progress or deferred item belongs
  to the lead it names most specifically: its `lead` field, then its repository, then a
  shared label, then a session. Before, an item could be held by two leads at once, and
  a shared label could attach it to a lead whose repository it was not in.
- **A wheel holds only the current web bundle.** A wheel built from a checkout that
  keeps its `build/` directory, as a deploy host does, shipped the files of every
  earlier web build next to the current ones. The staged bundle is cleared before the
  wheel is built, and the finished wheel is checked against the checkout's bundle: one
  holding a stale file, or missing a current one, is refused.
- Only the topmost dialog closes when you press Escape in a stack of dialogs, so a
  dialog opened from another dialog no longer takes both down.
- Ordered lists keep their numbering, indented sub-items and continuation lines in
  session markdown.
- A session is no longer left showing *working* for good after the `agy` Run schedule
  tool is called, and prompts held for it are delivered as normal.
- A second prompt sent to an `agy` session while one is still waiting no longer
  overwrites the first.
- In decision cards, numeric table and comparison cells can be formatted with a unit:
  `usd`, `percent`, `count` or `duration_ms`.

### Changed

- **UI copy lint.** Interface text is checked by a copy linter that understands JSX,
  and several messages were reworded in plainer language.

### Removed

- **Un-namespaced environment variables no longer configure Amaryl.** The settings
  for worker-pool state, alerts, shipping speed and the optional quota adapter are
  read only from `AMARYL_*` variables (or `config.toml`), for example
  `AMARYL_WORKER_POOL_STATE` and `AMARYL_ALERTS_DIR`. If you set one of the older
  names such as `WORKER_POOL_STATE` or `DX_ALERTS_DIR`, rename it; see the
  configuration table in the README.

### Security

- **`domutils` raised to the patched 4.1.2 or later.** The web project now overrides
  `domutils` to `^4.1.2` across its whole dependency tree, which removes the older 3.2.2
  copy that a test dependency had pulled in. The bundle Amaryl serves was never affected:
  the package is used only by the web project's tests.

[Unreleased]: https://github.com/stars-end/amaryl/compare/v0.10.0...HEAD
[0.10.0]: https://github.com/stars-end/amaryl/compare/v0.9.2...v0.10.0
