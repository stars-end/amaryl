# Amaryl product spec

Amaryl is a founder's decision board over stock Beads. It
shows what needs the founder, records the founder's answers, and shows where
work stands. It works the same whatever runs the agents that do the work.

## Invariants

These hold for every version and every agent platform.

1. **Beads is the only record.** Amaryl keeps no store of its own beyond
   display preferences. Agents are visible only through what they write to
   Beads.
2. **Decision Core is strictly Beads-only:** status, gates, dependencies,
   assignee and metadata. Correctness never depends on sessions. The optional
   Cockpit/Discussion layer may read sessions for panes and widget rendering,
   but never as a decision record or answer path.
3. **One owner per open item.** Amaryl shows the claim's actor as the owner.
4. **A decision is a native human gate on the item it blocks.** A gate's ask
   carries the question, 2–4 options, a recommendation that equals one option,
   evidence links and why only the founder can decide.
5. **Agents open decision gates; only the founder resolves them, through
   Amaryl.** The deployment enforces this. In the reference deployment, the
   Beads wrapper accepts a founder-gate resolve only with Amaryl's board token.
6. **Answers are append-only, and the first answer wins.** Amaryl writes each
   answer under a lock. It re-reads the ask first and refuses the write if the
   ask is already answered. A change of mind is a new ask, never an edit.
7. **Correctness never depends on delivery.** An owner finds its answer by
   reading Beads. A hook that pushes the answer to a waiting agent is an
   optional, idempotent extra, and Amaryl never contacts an agent itself.
8. **Public code, private content.** This repository holds no Beads content,
   email addresses, host names or credentials. Deployment config lives outside
   it.
9. **Staleness comes from Beads timestamps**, never from process liveness.
10. **A session widget is not a gate.** An agent may put a widget (a choice
    list, comparison, table, diagram, gallery, KPI strip, chart, diff or checklist) in a session reply. A reply to
    it is a normal user message to that session. Only a native human gate on a
    Bead, resolved through Amaryl, is a formal decision, and a widget can never
    stand in for one.

## Scope

| Feature | Status |
|---|---|
| Asks first: open decision gates with ask, options and recommendation | Shipped (0.5) |
| One answer writer, first answer wins, optional delivery hook | Shipped (0.6) |
| Work view per owner: in flight, stuck, shipped (read-only) | Shipped (0.8) |
| Founder intents: create one `founder-intent` item with `requested_by` metadata, nothing else | Approved, not built |
| Artifact gallery: `#/artifacts` with per-repo filter, viewer, carousel, Pick, and annotations (image, text, HTML) | Shipped |
| Right rail: Inbox, Stage and Feed tabs with an Artifacts route link | Shipped |
| Two-key decisions: an ordinary ask whose evidence lists the batch | Covered by asks |
| Widgets: strict `amaryl-widget` blocks in session replies (choices, compare, table, diagram, gallery, kpi_strip, chart, diff, checklist) | Protocol v1 defined; parser shipped; web transcript draws them |
| Screen layer: Textual now; a thin OpenTUI or small web frontend later | Textual shipped; web PWA spec in [WEB_SPEC.md](WEB_SPEC.md) |

## Boundaries

| Area | Amaryl does | Amaryl never does |
|---|---|---|
| Decisions | Shows open asks; records answers; parks or defers | Decides; edits a recorded answer |
| Work | Shows work per owner, read-only; creates a founder intent | Assigns, claims, prioritizes, schedules or starts work |
| Agents | Knows owners by Beads actor | Chats with agents; knows sessions, tabs, models or platforms |
| Sessions | Shows a session's transcript, including validated widgets, and a Right Rail Stage for the focused session's latest widgets or newest artifact | Treats a session reply as a decision; renders a widget that failed validation |

## Session widgets (protocol v1)

Sessions are for discussion. An agent working a session can include a
**widget** in its reply so the founder reads a structured block instead of
prose. The widget protocol is the boundary between discussion and decision:

| Surface | What it is | What it is not |
|---|---|---|
| **Formal gate** | A native human gate on a Bead: ask, 2–4 options, the asking owner's recommendation, evidence, resolved by the founder through Amaryl under passkey | Anything a session can produce |
| **Session widget** | A validated `amaryl-widget` block in an assistant message, scoped to the session that produced it | A gate; a way to record an answer; a way to act |
| **Update** | A feed item from Beads fields | A decision or a discussion |

A widget is display only. Picking an option in one composes an ordinary user
message to the owning session; the agent reads it as a message and nothing is
written to Beads by the widget. If the discussion reaches a decision, the agent
opens a gate as usual (invariant 4) and the founder resolves it through Amaryl.

**Format.** One fenced code block with the language `amaryl-widget` and exactly
one JSON object inside, no other text:

```amaryl-widget
{"kind": "choices", "prompt": "Ship behind a flag?", "options": [{"label": "Ship"}, {"label": "Hold"}]}
```

**Kinds (v1):** `choices`, `compare`, `table`, `diagram`, `gallery`, `kpi_strip`, `chart`, `diff`, `checklist`. The
versioned contract is [`amaryl/schemas/amaryl-widget-v1.schema.json`](../amaryl/schemas/amaryl-widget-v1.schema.json);
producers validate against that file and [`amaryl/schemas/amaryl-widget-v1.examples.json`](../amaryl/schemas/amaryl-widget-v1.examples.json)
holds one valid example per kind.

**Rules, enforced by the server** (`amaryl/widgets.py`) wherever an assistant
message is read (agy ACP and OpenCode alike):

- No raw HTML and no script, in any text field: no tags, no entities, no
  `javascript:` or `data:` URLs. Diff line text and before/after text are the
  exception: they are rendered literally as text and may contain markup-looking
  characters. Diagram source is Mermaid text without
  `click`/`callback` bindings. Gallery images are absolute `https:` URLs.
- `kind` must be one of the nine; any other field, at any depth, is rejected.
- Size caps: 16 KiB per block body, at most 4 widgets per message, bounded
  text, row, column, option and item counts (all stated in the schema).
- Strict JSON: one object, no duplicate keys, no `NaN`/`Infinity`.
- Only assistant messages are parsed; a user message is never promoted.

**On rejection, nothing breaks.** A block that fails any rule stays ordinary
markdown and the rest of the message, including its other widgets, is
unaffected. The message carries `widgets[]` (validated, in document order) and
`widget_rejections[]` (block index and a reason code, never the block's
content), so the board can leave a validated block's raw JSON out of the
transcript (it draws the widget in its place) and keep a rejected one as the
ordinary code block it is, and an agent can see why its widget did not render. The
Right Rail's Stage tab follows the focused session, showing its newest published
artifact or else the widgets of its latest reply; with the rail open on a desktop the
focused transcript may collapse those widgets to a one-line chip that selects that reply
on the Stage, while with the rail closed or on a phone they stay inline.

Limits live in the schema file and the constants at the top of
`amaryl/widgets.py`; the tests check the two against each other.

## Deployment contract

A deployment binds these invariants to its own tooling: the gate fields, the
answer comment format, how the board proves it is the board, and the push
hooks for each agent platform. The reference deployment's binding is version 1
of its founder decisions contract. Amaryl releases name the contract version
they implement.
