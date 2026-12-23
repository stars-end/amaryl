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

### Fixed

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

### Removed

- **Un-namespaced environment variables no longer configure Amaryl.** The settings
  for worker-pool state, alerts, shipping speed and the optional quota adapter are
  read only from `AMARYL_*` variables (or `config.toml`), for example
  `AMARYL_WORKER_POOL_STATE` and `AMARYL_ALERTS_DIR`. If you set one of the older
  names such as `WORKER_POOL_STATE` or `DX_ALERTS_DIR`, rename it; see the
  configuration table in the README.

[0.10.0]: https://github.com/stars-end/amaryl/compare/v0.9.2...v0.10.0
