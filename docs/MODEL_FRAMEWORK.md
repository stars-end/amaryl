# Amaryl Opinionated Model Framework

Running a multi-agent engineering workspace gets expensive or chaotic fast when every session uses the same model. Amaryl ships with an opinionated **4-role model framework** built directly on **OpenCode** and **Antigravity (`agy`)** — zero proxy required out of the box.

```
Human (Amaryl Board: NEEDS YOU human gates)
  ├── Lead (OpenCode)        — planning, PR review, delegation, Red Zone gates
  │     ├── Worker Primary   — bounded branch/worktree implementation + tests
  │     └── Overflow/Compact — long-context compaction & quota spillover
  └── Companion (agy)        — interactive terminal steering & second opinions
```

## The 4 Roles

| Role | Responsibility | Recommended Default (`frontier-workhorse`) | Why Separate? |
| --- | --- | --- | --- |
| **Lead** | Architecture, task decomposition, PR review, dispatching workers, opening Red Zone human gates | `anthropic/claude-opus-4-6` | Needs high instruction-following fidelity and judgment; calls are lower volume than workers. |
| **Worker Primary** | Bounded single-Bead coding changes in isolated git worktrees, running tests & linters | `zhipu/glm-5` | High throughput and strong tool-calling at a fraction of frontier cost. |
| **Worker Overflow & Compaction** | Context compaction, log summarization, and overflow when primary worker quota is busy | `deepseek/deepseek-chat` | Fast, inexpensive, high-context safety net that keeps workers moving cleanly. |
| **Interactive Companion** | Same-workspace terminal peer for rapid steering, live debugging, and cross-vendor second opinions | Antigravity (`agy`) | Keeps a distinct vendor/runtime paired beside OpenCode without polluting the Lead's context. |

## Built-In Presets (`amaryl init`)

Generate a standalone `~/.config/amaryl/config.toml` and matching OpenCode agent snippet in one command:

```bash
# Recommended frontier Lead + high-throughput Worker + Antigravity companion
amaryl init --preset frontier-workhorse

# Lower-cost everyday stack (Sonnet-class Lead + DeepSeek Worker)
amaryl init --preset balanced

# Zero-spend / air-gapped local Ollama stack
amaryl init --preset local-ollama

# Preview the matching OpenCode agent config snippet
amaryl init --preset frontier-workhorse --print-opencode
```

Every preset writes only standard provider/model IDs for OpenCode and Antigravity (`runtime = "opencode+agy"`, `gateway_enabled = false`).

## Recommended Best Practice: Optional Magpie Adapter

Amaryl treats **OpenCode + Antigravity** as the first-class native runtime with zero proxy dependency.

Once you run several concurrent Leads or Workers across multiple provider subscriptions, you may want **multi-provider quota pacing, soft-cap spillover, and automatic failover** (for example: routing workers 85% to your primary provider before spilling over to a secondary model, or failing a Lead over automatically when a 5-hour quota window fills).

Amaryl ships a first-class **optional Magpie adapter** for that workflow:

```bash
amaryl init --preset frontier-workhorse --with-magpie
```

Passing `--with-magpie`:
1. Sets `[usage] gateway_enabled = true` and points `gateway_dir` at `~/.config/magpie` so **Fleet → Usage** shows live 5h/7d provider quotas.
2. Configures `[evals] magpie_routing_dir = "~/.config/magpie/routing"` so **Fleet → Evals** aggregates TTFT, turn latency, decode tokens/sec, cache hit rate, and failovers by role (`lead` vs `worker`).
3. Switches the printed OpenCode snippet to group endpoints (`magpie/group/lead` and `magpie/group/worker`).

Without `--with-magpie`, Amaryl never expects or shells out to Magpie, and hides optional gateway/compute panels automatically.

## Human Escalation Principle

Amaryl's opinionated workflow separates **execution** from **authority**:
- Agents work autonomously in isolated git worktrees and coordinate exclusively through **Beads** (`bd >= 1.3.4`).
- Whenever an action crosses a destructive or high-risk boundary (production teardown, external spend above cap, public publishing), the Lead creates a native human gate (`bd gate create --type human`) instead of stalling silently or guessing.
- **NEEDS YOU** shows *only* open human gates and explicit `human`-labelled asks — never routine backlog noise.
