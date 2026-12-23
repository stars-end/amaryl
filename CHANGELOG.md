# Changelog

Notable, user-facing changes to Amaryl. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.10.0] - Unreleased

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
  - A **Pay-as-you-go & Overflow** section for providers that have no quota bars,
    with 24-hour calls, tokens, rate-limit and error chips on every provider that
    had traffic.
  - A **Routing Pools & Overflow Chains** card, when routing telemetry is configured.
  - Free slot counts now include only schedulable machines: machines that are
    draining are listed separately and are never counted as free capacity.
  - **Provider Quotas lists every configured Antigravity account**, not only the
    active one: each account's Gemini and Claude & GPT 5h and 7d bars with their
    reset times, the active account first and the rest in configured order. Each
    row is tagged with its account and marked `active` or `stale`. Lockouts and
    24-hour traffic are shown on the active account's rows only, because that is
    the traffic the gateway routed. An account with no quota to show (signed out,
    or its last poll failed) stays in the list as a short status line instead of
    disappearing. With one account the view is unchanged.
- **Lead display names.** `[web.leads.<slug>] display_name` gives a lead or
  repository a friendly label in the sidebar, headings and chips. The name is for
  display only; actions and resolvers keep using the canonical key.
- **Undo for Defer and Not needed.** Parked or declined asks keep their draft for
  five seconds, with an undo toast, and the ask stepper stays in view on a phone
  with larger tap targets.
- **Hold options are marked in decision cards.** When a Bead states that a listed
  option defers or stops the work (`feng_intents`), the card marks it with a
  **Hold · Not now** or **Hold · Stop** cue and a calm amber frame, so it cannot be
  mistaken for the option that lets the work run. With such an option selected the
  send button, its helper line and the confirm dialog say *hold*, never *Approve*.
  The cue follows the stated intent only; it is never guessed from the option's
  wording, and an ask that states no intent looks as before.
- **The outcome of a decision.** After a gate is answered, the board says what
  became of the work it was holding, in a toast and on the answered card:
  *Unblocked*, with the items now ready for their owner; *Still blocked*, naming
  the item that still holds the work; or *Hold recorded* when the answer was a
  hold. The board stays on the card it advanced to, and the result is only ever
  shown on the answered card. When the dependency graph cannot be read in time,
  the answer is saved and delivered as normal and the board shows no outcome
  rather than invent one.
- **Settings, regrouped.** Settings is now a two-pane dialog with grouped tabs. The
  account switcher for the optional `agy` integration has moved to Fleet Usage &
  Quotas, and is only shown when more than one account is configured.
- **Guided review artifacts.** A session can publish a `*.review.json` step-by-step
  review that opens in a dedicated review view from the artifact viewer.
- **Worker pool warnings.** Fleet Usage warns when a configured worker-pool host is
  unreachable, and the active workers list is no longer cut short.
- **Lead capacity in Worker stats.** The sidebar's Worker stats section counts
  work in progress per lead, beside the pool's slots: **Coding** (a worker with a
  live claim and no open pull request), **In CI** (a pull request waiting on CI or
  the merge queue) and **Deferred** (items a lead has put off). A board that
  carries no lead counts shows none of the three rows rather than three zeros.

### Fixed

- **A wheel no longer ships stale web bundle files.** On a checkout that keeps
  its `build/` directory between builds (a deploy host), each new wheel also
  packed the hashed assets of every earlier build, and served them. The packaging
  backend now removes the bundle staged by an earlier build and refuses a wheel
  whose web bundle is not exactly the current one.
- **Lead counts that used to miss work.** A lead's worker count now also counts
  in-progress items whose pull request is open, read from GitHub once per refresh
  for the board's known repos, so a lead whose team has pull requests sitting in
  CI or the merge queue no longer looks idle. A pull request is matched to an item
  only by a `feature-<id>` or `feature-<id>-<suffix>` head branch, and, when the
  item names its repo, against that repo alone, so a same-named branch in another
  repo is not mistaken for it. An item that two leads could claim is counted under
  one, the one it names most specifically. A repo that cannot be read keeps its
  last good answer for a short while instead of stalling every refresh.
- **A declined decision is reported as a hold.** The built-in **Decline** choice
  reads *Hold recorded*, never *Unblocked* (a listed option is still judged by its
  own stated intent), and the owner is told the decision was saved before the
  board reads the dependency graph, so a slow read no longer delays the work.
- **Antigravity account labels.** When a configured account label is an email
  address, the account's id is shown instead, in Provider Quotas and in the
  account switcher.
- **Fleet Usage no longer shows login email addresses.** Capacity provider names are
  built from the provider's own label, with the account part removed. Providers that
  are switched off or hidden are left out, and a provider shown under several
  account keys appears once.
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

### Security

- `domutils`, a development dependency of the web build pulled in through
  `css-select`, is pinned to 4.1.2, which includes the `dom-serializer` 3.1.2 fixes
  for text that a browser could parse as HTML ([GHSA-q2fm-67v7-6h8w]) and for
  stack overflows on deeply nested documents ([GHSA-w993-rw2g-cjqj]).

### Removed

- **Un-namespaced environment variables no longer configure Amaryl.** The settings
  for worker-pool state, alerts, shipping speed and the optional quota adapter are
  read only from `AMARYL_*` variables (or `config.toml`), for example
  `AMARYL_WORKER_POOL_STATE` and `AMARYL_ALERTS_DIR`. If you set one of the older
  names such as `WORKER_POOL_STATE` or `DX_ALERTS_DIR`, rename it; see the
  configuration table in the README.

[0.10.0]: https://github.com/stars-end/amaryl/compare/v0.9.2...v0.10.0
[GHSA-q2fm-67v7-6h8w]: https://github.com/cheeriojs/dom-serializer/security/advisories/GHSA-q2fm-67v7-6h8w
[GHSA-w993-rw2g-cjqj]: https://github.com/cheeriojs/dom-serializer/security/advisories/GHSA-w993-rw2g-cjqj
