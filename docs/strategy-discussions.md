# Shared strategy discussions

The Issues surface includes a read-only reader for shared strategy discussions.
The discussion lives in existing Beads records and their chronological comments;
there is no second store, no new endpoint, and no write path. The reader uses
only the existing `GET /api/board` and `GET /api/detail/<id>` reads.

## Wire format

Comments are read in chronological order. Only an exact marker comment counts:
the first non-empty line must be the marker itself. Plain comments, invitations
and prose that merely mentions a marker are ignored and never counted as votes.

### `STRATEGY_CAPTURE`

A capture is one attributed contribution:

- `CAPTURE_KEY` — stable key for the contribution.
- `ACTOR` — contributor identity.
- `MODEL` — model that produced the contribution.
- `POSITION` — `agree`, `amend`, `object` or `uncertain`.
- `SUMMARY` — short contribution summary.
- `EVIDENCE` — repeatable evidence line (zero or more).
- `OPEN_QUESTION` — optional open question.
- `UNCERTAINTY` — optional uncertainty note.
- `FOUNDER_DIRECTION` — optional founder direction.

A capture missing required fields or carrying an invalid position is shown as
partial data with an explicit malformed warning; its position is `Unknown`,
never treated as agreement.

### `STRATEGY_SYNTHESIS`

A synthesis summarizes the discussion up to a point:

- `SYNTHESIS_KEY` — stable key for the synthesis.
- `ACTOR` — synthesizer identity.
- `MODEL` — model that produced the synthesis.
- `THROUGH` — coverage boundary as the count of prior comments / zero-based
  comment index.
- `SUMMARY` — synthesis summary.
- `EVIDENCE` — repeatable evidence line (zero or more).
- `OPEN_QUESTION` — optional open question.

The reader renders the latest synthesis with its coverage note (for example
`Covers comments through #6`), actor, model, evidence and open question.
Human revision labels are 1-based (`Contribution #2`, `Synthesis #7`) while
the coverage boundary stays zero-based index math (`index < THROUGH`).
Captures before the boundary are covered by the synthesis; captures at or after
the boundary are shown as incremental contributions. Multiple syntheses are
kept in full history, with only the newest shown as the latest synthesis.

If `THROUGH` is missing, malformed, non-positive or larger than the number of
prior comments, the coverage warning is shown and no captures are hidden: every
capture remains visible as a contribution.

### Binding and unknown markers

`STRATEGY_BINDING` blocks and unrecognized `STRATEGY_*` markers are skipped and
counted in the ignored-marker note. The reader and the modal's raw comment view
never display binding locators, binding markers, raw session identifiers,
credentials or private paths; structured marker comments are replaced with a
short generic note in the raw comment list, and display fields are redacted.
Redaction covers quoted JSON keys (`"session_id":"..."`, `'root_ref': '...'`),
bare key/value pairs, tokens, locator schemes and private paths. Metadata whose
key names a session, binding, locator, token, secret or ref is shown as
`[redacted]` directly, including inside nested metadata objects; title, owner,
description, labels, comment authors and comment text are sanitized the same way.

## Discovery and deduplication

A shared `strategy-topic` links to `strategy-home` records through existing
non-blocking related links (`relates-to`, `related`, `related-to`, `relates`).
Every linked home is discovered from the detail read and matched against the
board's strategy homes. A shared topic appears once in the shared discussions
section with every participating home name, not once per domain card.

Legacy zero-home and one-home topics, unlinked topics, and closed or deferred
homes and topics remain readable. No home or domain is guessed when links or
domain labels are missing. A strategy home is never a discussion topic, even
when it carries capture markers; only `strategy-topic` records (including legacy
marker-only topics) open the reader. Related-link decision chips exclude
strategy-home records, including a one-home topic's own home link.

## Reader states

For a strategy topic the issue detail embeds a read-only discussion reader:

- Participating home names, or an explicit no-linked-homes / board-unavailable
  state.
- Resume and alias guidance using domain names only: continue in the same
  native chat when it matches, otherwise open a fresh chat and recover state
  from the named home. The guidance never launches a desktop app and never
  claims a session is active.
- Latest synthesis, or `No synthesis yet`.
- Incremental contributions since the synthesis, or `No contributions yet`.
- Dissent and challenges (object, amend, uncertain) shown separately and never
  treated as consensus.
- Aggregated open questions and evidence, attributed to their source comment.
- Full chronological history of structured entries.
- Explicit notes for ignored plain comments, omitted binding/unknown markers,
  malformed entries and coverage mismatches.

The only reader control is Refresh discussion. It re-fetches the existing issue
detail and board in place and updates the open dialog without closing it.
Refresh state is scoped to the open topic: stepping to another topic or closing
the dialog cancels an in-flight refresh and clears any stale refresh error, and
a slow response from the previous topic never overwrites the next topic. A live
revision refresh runs only for the same open topic when the board revision
advances, never redundantly when stepping onto a topic.

Strategy records are read-only in the existing modal: the reader has no write
controls, and the modal hides the Bead controls card, review prompt button,
Draft in composer card, evidence links, dominant signal and raw peer reviews
for strategy records while leaving other issues unchanged. Non-blocking related
links are not rendered as blockers and never feed the dominant signal or
continuation draft; only actual blocking links remain blockers.

## Fixtures and tests

Behavioural tests use synthetic fixtures only (`domain-alpha`, `domain-beta`,
`domain-gamma`, `fx-*` ids and synthetic model/actor labels). They cover parsing,
coverage and mismatch states, redaction of metadata/description/peer reviews
and related links, discovery and deduplication (including strategy homes that
carry capture markers and own-home chip exclusion), legacy and unlinked
records, 1-based revision labels, in-place refresh, stepping/cancellation and
live-revision refresh, read-only controls and the absence of non-refresh write
requests. No live strategy record is created or modified by the reader or its
tests.