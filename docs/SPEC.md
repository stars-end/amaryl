# Amaryl product spec

Amaryl is a founder's decision board over stock Beads. It
shows what needs the founder, records the founder's answers, and shows where
work stands. It works the same whatever runs the agents that do the work.

## Invariants

These hold for every version and every agent platform.

1. **Beads is the only record.** Amaryl keeps no store of its own beyond
   display preferences. Agents are visible only through what they write to
   Beads.
2. **Views use native Beads fields only:** status, gates, dependencies,
   assignee and metadata. Amaryl never reads an agent's transcript, session or
   platform status.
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

## Scope

| Feature | Status |
|---|---|
| Asks first: open decision gates with ask, options and recommendation | Shipped (0.5) |
| One answer writer, first answer wins, optional delivery hook | Shipped (0.6) |
| Work view per owner: in flight, stuck, shipped (read-only) | Shipped (0.8) |
| Founder intents: create one `founder-intent` item with `requested_by` metadata, nothing else | Approved, not built |
| Two-key decisions: an ordinary ask whose evidence lists the batch | Covered by asks |
| Screen layer: Textual now; a thin OpenTUI or small web frontend later | Textual shipped; web PWA spec in [WEB_SPEC.md](WEB_SPEC.md) |

## Boundaries

| Area | Amaryl does | Amaryl never does |
|---|---|---|
| Decisions | Shows open asks; records answers; parks or defers | Decides; edits a recorded answer |
| Work | Shows work per owner, read-only; creates a founder intent | Assigns, claims, prioritizes, schedules or starts work |
| Agents | Knows owners by Beads actor | Chats with agents; knows sessions, tabs, models or platforms |

## Deployment contract

A deployment binds these invariants to its own tooling: the gate fields, the
answer comment format, how the board proves it is the board, and the push
hooks for each agent platform. The reference deployment's binding is version 1
of its founder decisions contract. Amaryl releases name the contract version
they implement.
