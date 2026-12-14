"""Shared contract conformance test kit for Amaryl `[workers]` adapters.

Every adapter (`local`, external `command` shims, and future opt-in adapters such
as the stateless BYO-Colab starter) must pass this suite to prevent behavioral
divergence across implementations.
"""

from __future__ import annotations

from dataclasses import dataclass

from .workers import (
    VALID_WORKER_STATES,
    WorkerAdapter,
    WorkerLaunchRequest,
)


@dataclass(frozen=True, slots=True)
class ConformanceReport:
    passed: bool
    checks: tuple[str, ...]
    session_id: str


def run_worker_adapter_conformance(
    adapter: WorkerAdapter,
    *,
    repo: str,
    bead_id: str = "bd-conformance-1",
    prompt: str = "Verify worker adapter contract conformance.",
    verify: str | None = "true",
) -> ConformanceReport:
    """Execute the full 3-verb contract conformance suite against `adapter`."""
    checks: list[str] = []

    # 1. Invalid launch must fail closed with ok=False and non-empty error.
    bad_launch = adapter.launch(WorkerLaunchRequest(bead_id="", repo=repo, prompt=prompt))
    assert bad_launch.ok is False, f"expected bad launch ok=False, got {bad_launch}"
    assert bool(bad_launch.error), f"expected non-empty error on bad launch, got {bad_launch}"
    checks.append("invalid-launch-fails-closed")

    # 2. Valid launch returns ok=True with non-empty session_id, worktree, and bool remote.
    launched = adapter.launch(
        WorkerLaunchRequest(bead_id=bead_id, repo=repo, prompt=prompt, verify=verify)
    )
    assert launched.ok is True, f"expected launch ok=True, got {launched}"
    assert launched.session_id.strip(), f"launch missing session_id: {launched}"
    assert launched.worktree.strip(), f"launch missing worktree: {launched}"
    assert isinstance(launched.remote, bool), f"launch remote must be bool: {launched}"
    checks.append("valid-launch-schema")

    # 3. Status surfaces the launched session with a valid state enum.
    statuses = adapter.status()
    assert isinstance(statuses, list), f"status() must return list, got {type(statuses)}"
    match = next((s for s in statuses if s.session_id == launched.session_id), None)
    assert match is not None, f"launched session {launched.session_id} missing from status(): {statuses}"
    assert match.bead_id == bead_id, f"status bead_id mismatch: {match}"
    assert match.state in VALID_WORKER_STATES, f"invalid worker state: {match.state}"
    checks.append("status-lists-launched-session")

    # 4. Stop terminates the launched session cleanly.
    stopped = adapter.stop(launched.session_id)
    assert stopped.ok is True, f"expected stop ok=True, got {stopped}"
    checks.append("stop-launched-session")

    # 5. Stopping an unknown session fails closed with ok=False and error.
    bad_stop = adapter.stop("nonexistent-session-conformance-999")
    assert bad_stop.ok is False, f"expected unknown stop ok=False, got {bad_stop}"
    assert bool(bad_stop.error), f"expected error detail on unknown stop, got {bad_stop}"
    checks.append("unknown-stop-fails-closed")

    return ConformanceReport(passed=True, checks=tuple(checks), session_id=launched.session_id)
