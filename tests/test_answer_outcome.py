"""What happened downstream after the founder resolved a gate.

The card used to show only "Resolved gate X." and move on. It now also says whether the
answer was dispatched to the owner's work, or whether that work is still held by another
item in the Bead dependency graph (the graph the board already reads for WAITING).
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

from amaryl.config import load_config

import amaryl.asks as asks
import amaryl.backend as backend
from amaryl.asks import answer_outcome
from amaryl.rexapi import answer


class _StubDelivery:
    status = "started"
    message = "delivery started"

    def as_json(self) -> dict:
        return {"target": "w-1", "status": "started", "message": "delivery started"}


def _open(iid: str, title: str = "", **extra) -> dict:
    return {"id": iid, "title": title or f"Work {iid}", "status": "open", "dependency_type": "blocks", **extra}


# ---- the pure builder -------------------------------------------------------


def test_unblocked_work_reads_as_dispatched() -> None:
    out = answer_outcome([_open("w-1", "Ship the retry patch")], [])
    assert out == {"state": "dispatched", "unblocks": [{"id": "w-1", "title": "Ship the retry patch"}], "blocked_by": []}


def test_work_held_by_another_item_names_that_item() -> None:
    """The gate is resolved but the Bead it unblocks still waits on another blocker."""
    blockers = [
        _open("g-77", "Approve the migration plan", issue_type="gate", await_type="human"),
        _open("t-9", "Provision the fixture bucket"),
    ]
    out = answer_outcome([_open("w-1", "Ship the retry patch")], blockers)
    assert out["state"] == "blocked"
    assert out["blocked_by"] == [
        {"id": "g-77", "title": "Approve the migration plan"},
        {"id": "t-9", "title": "Provision the fixture bucket"},
    ]
    assert out["unblocks"] == [{"id": "w-1", "title": "Ship the retry patch"}]


def test_only_closed_and_tombstone_blockers_are_resolved() -> None:
    blockers = [
        _open("t-old", "Already done", status="closed"),
        _open("t-gone", "Deleted for good", status="tombstone"),
    ]
    out = answer_outcome([_open("w-1")], blockers)
    assert out["state"] == "dispatched" and out["blocked_by"] == [], out


def test_a_deferred_blocker_still_blocks() -> None:
    """Deferring a blocker pauses it, not the work it holds."""
    blockers = [_open("t-later", "Parked for later", status="deferred")]
    out = answer_outcome([_open("w-1")], blockers)
    assert out["state"] == "blocked", out
    assert out["blocked_by"] == [{"id": "t-later", "title": "Parked for later"}], out


def test_a_hold_intent_never_reports_the_work_as_freed() -> None:
    out = answer_outcome([_open("w-1", "Ship the retry patch")], [], intent="defer")
    assert out == {"state": "held", "unblocks": [], "blocked_by": []}, out
    stopped = answer_outcome([_open("w-1")], [], intent="stop")
    assert stopped == {"state": "held", "unblocks": [], "blocked_by": []}, stopped


def test_the_answered_gate_itself_is_never_its_own_blocker() -> None:
    """The dep read can still list the gate that was just resolved (a stale graph)."""
    out = answer_outcome([_open("w-1")], [_open("g-1", "This very gate", status="open")], answered_id="g-1")
    assert out["state"] == "dispatched" and out["blocked_by"] == [], out


def test_a_gate_that_blocks_nothing_reads_as_dispatched_with_nothing_to_unblock() -> None:
    out = answer_outcome([], [])
    assert out == {"state": "dispatched", "unblocks": [], "blocked_by": []}


def test_missing_titles_and_ids_are_dropped_rather_than_rendered_blank() -> None:
    out = answer_outcome([{"id": "", "title": "no id"}, _open("w-2")], [{"id": "x", "title": None}, {"title": "no id"}])
    assert out["unblocks"] == [{"id": "w-2", "title": "Work w-2"}]
    assert out["blocked_by"] == [{"id": "x", "title": ""}]


# ---- wired into the answer writer ------------------------------------------


def _fake_store(
    monkeypatch,
    tmp_path: Path,
    *,
    deps_down: dict[str, list[dict]] | None,
    feng_intents: dict[str, str] | None = None,
):
    meta: dict = {"ask": "Ship it?"}
    if feng_intents:
        meta = {
            **meta,
            "options": "|".join(feng_intents),
            "rec": next(iter(feng_intents)),
            "feng_intents": json.dumps(feng_intents),
        }
    shown = [{"id": "g-1", "status": "open", "issue_type": "gate", "await_type": "human",
              "updated_at": "2026-01-05T00:00:00Z", "metadata": meta}]
    reads: list[tuple[str, ...]] = []

    def fake_bd_json(_cfg, args, strict=True):
        reads.append(tuple(args))
        if args[1] == "show":
            return [dict(shown[0])]
        if args[1:3] == ["dep", "list"]:
            direction = args[args.index("--direction") + 1]
            if direction == "up":
                return [_open("w-1", "Ship the retry patch")]
            return list((deps_down or {}).get(args[3], []))
        if args[1] == "comments":
            return []
        return []

    monkeypatch.setattr(asks, "_bd_json", fake_bd_json)
    monkeypatch.setattr(backend, "_bd_json", fake_bd_json)
    monkeypatch.setattr(backend, "_bd_json_result", lambda c, a: backend._BdJsonResult(fake_bd_json(c, a), True))
    monkeypatch.setattr(asks, "_recent_duplicate", lambda *_a: False)
    monkeypatch.setattr(asks, "already_answered", lambda _cfg, _issue: "")
    # The upstream read stays in the writer's own hands: no `_blocked_work` on the issue
    # leaves it for the outcome step to fetch, so a case can time that read too.
    upstream: list[dict] | None = []
    monkeypatch.setattr(asks, "write_confirmed_answer", lambda _cfg, _issue, _mode, body: (True, "written"))
    monkeypatch.setattr(asks, "_mark_blocked_answered_with_deps", lambda _cfg, _gid: ("", upstream))
    monkeypatch.setattr("amaryl.rexapi.start_delivery", lambda *_a: _StubDelivery())
    backend.clear_read_caches()
    cfg = load_config(demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    return cfg, reads


def test_a_resolved_gate_that_unblocks_work_reports_dispatched(monkeypatch, tmp_path: Path) -> None:
    cfg, reads = _fake_store(monkeypatch, tmp_path, deps_down={"w-1": []})
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["ok"] is True, result
    assert result["outcome"] == {
        "state": "dispatched",
        "unblocks": [{"id": "w-1", "title": "Ship the retry patch"}],
        "blocked_by": [],
    }, result
    # The graph read is the Bead the gate blocks, downwards: what still holds it.
    assert ("--readonly", "dep", "list", "w-1", "--direction", "down", "--json") in reads, reads


def test_a_resolved_gate_whose_work_is_still_held_reports_the_blocker(monkeypatch, tmp_path: Path) -> None:
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={
        "w-1": [_open("g-77", "Approve the migration plan", issue_type="gate", await_type="human")],
    })
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["outcome"]["state"] == "blocked", result
    assert result["outcome"]["blocked_by"] == [{"id": "g-77", "title": "Approve the migration plan"}]
    assert result["outcome"]["unblocks"] == [{"id": "w-1", "title": "Ship the retry patch"}]


def test_a_downward_parent_child_row_is_not_a_blocker(monkeypatch, tmp_path: Path) -> None:
    """The downward dep list carries parent-child rows; only `blocks` rows hold the work."""
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={
        "w-1": [
            _open("demo-100", "Helios API v2 launch milestone", dependency_type="parent"),
            _open("t-9", "Provision the fixture bucket", dependency_type="blocks"),
        ],
    })
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["ok"] is True, result
    assert result["outcome"]["state"] == "blocked", result
    assert result["outcome"]["blocked_by"] == [{"id": "t-9", "title": "Provision the fixture bucket"}], result


def test_a_deferred_downward_blocker_still_blocks(monkeypatch, tmp_path: Path) -> None:
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={
        "w-1": [_open("t-later", "Parked for later", status="deferred")],
    })
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["outcome"]["state"] == "blocked", result
    assert result["outcome"]["blocked_by"] == [{"id": "t-later", "title": "Parked for later"}], result


def test_answering_with_a_defer_or_stop_option_reports_a_hold(monkeypatch, tmp_path: Path) -> None:
    intents = {"Ship behind flag": "resume", "Wait for tests": "defer", "Stop the rollout": "stop"}
    for body in ("Wait for tests", "Wait for tests: after the soak", "Stop the rollout"):
        cfg, reads = _fake_store(monkeypatch, tmp_path, deps_down={"w-1": []}, feng_intents=intents)
        result = answer(cfg, "g-1", body)
        assert result["ok"] is True, result
        assert result["outcome"] == {"state": "held", "unblocks": [], "blocked_by": []}, result
        # A hold frees nothing, so there is no dependency graph to read.
        assert not any(a[1:3] == ["dep", "list"] for a in reads), reads


def test_an_unreadable_graph_returns_no_outcome(monkeypatch, tmp_path: Path) -> None:
    """The answer is already written; a failed dep read must not turn it into a fabricated result."""
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down=None)
    real_result = backend._bd_json_result

    def failed_down_read(cfg_, args):
        if args[1:3] == ["dep", "list"] and args[args.index("--direction") + 1] == "down":
            return backend._BdJsonResult([], False, "bd dep list failed: read failed")
        return real_result(cfg_, args)

    monkeypatch.setattr(backend, "_bd_json_result", failed_down_read)
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["ok"] is True, result
    assert "outcome" not in result, result


def test_an_unreadable_upstream_graph_returns_no_outcome(monkeypatch, tmp_path: Path) -> None:
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={})
    monkeypatch.setattr(asks, "_mark_blocked_answered_with_deps", lambda _cfg, _gid: ("", []))
    real_result = backend._bd_json_result

    def failed_up_read(cfg_, args):
        if args[1:3] == ["dep", "list"] and args[args.index("--direction") + 1] == "up":
            return backend._BdJsonResult([], False, "bd dep list failed: read failed")
        return real_result(cfg_, args)

    monkeypatch.setattr(backend, "_bd_json_result", failed_up_read)
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["ok"] is True, result
    assert "outcome" not in result, result


# ---- the owner hears first: delivery never waits on the dependency graph -------------


class _RecordingDelivery:
    """Delivery stub that records when it started, beside every dependency read."""

    status = "started"
    message = "delivery started"

    def __init__(self) -> None:
        self.events: list[tuple[str, str]] = []

    def as_json(self) -> dict:
        return {"target": "w-1", "status": "started", "message": "delivery started"}


def _record_events(monkeypatch, *, down_rows=None, read_sleep=0.0, read_raises=False):
    """One timeline: every dependency read and the delivery start land on it in order.
    `read_sleep` / `read_raises` apply to every dependency read, up or down."""

    delivery = _RecordingDelivery()
    real_result = backend._bd_json_result

    def timed_read(cfg_, args):
        if args[1:3] == ["dep", "list"]:
            direction = args[args.index("--direction") + 1]
            delivery.events.append((f"dep:{direction}", str(args[3])))
            if read_raises:
                raise RuntimeError("bd dep list crashed mid-read")
            if read_sleep:
                time.sleep(read_sleep)
            if direction == "down":
                return backend._BdJsonResult(list(down_rows or []), True)
        return real_result(cfg_, args)

    def start(_cfg, issue):
        delivery.events.append(("delivery", str(issue.get("id"))))
        return delivery

    monkeypatch.setattr(backend, "_bd_json_result", timed_read)
    monkeypatch.setattr("amaryl.rexapi.start_delivery", start)
    return delivery


def test_delivery_starts_before_any_dependency_read(monkeypatch, tmp_path: Path) -> None:
    """The owner is told the gate is resolved at once; the graph read for the outcome is
    only a courtesy to the founder and must never delay it."""
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={"w-1": []})
    delivery = _record_events(monkeypatch, down_rows=[])
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["ok"] is True, result
    kinds = [name for name, _ in delivery.events]
    assert kinds.index("delivery") == 0, delivery.events
    assert result["outcome"]["state"] == "dispatched", result


def test_a_slow_dependency_read_yields_no_outcome_and_never_delays_the_answer(
    monkeypatch, tmp_path: Path
) -> None:
    """The outcome reads share one short time bound, counted from the first read: past
    it the answer is still saved and delivered, with no outcome rather than one found
    too late. Each read alone would fit; together they do not."""
    budget = 0.3
    monkeypatch.setattr(asks, "OUTCOME_TIME_BUDGET_SECONDS", budget)
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={"w-1": []})
    # Two reads (up, then down), each eating most of the bound on its own.
    delivery = _record_events(monkeypatch, down_rows=[], read_sleep=budget * 0.8)
    started = time.monotonic()
    result = answer(cfg, "g-1", "Ship behind flag")
    elapsed = time.monotonic() - started
    assert result["ok"] is True, result
    assert "outcome" not in result, result
    assert result["delivery"]["status"] == "started", result
    assert [name for name, _ in delivery.events].index("delivery") == 0, delivery.events
    # The bound is one for all the reads: the second never gets its own full allowance.
    assert elapsed < budget * 3, elapsed


def test_a_hung_dependency_read_cannot_hold_the_answer(monkeypatch, tmp_path: Path) -> None:
    """A `bd` that never answers is abandoned at the bound, on its own thread: the saved
    answer still goes out."""
    import threading

    released = threading.Event()

    def hang_read(*_a, **_k):
        released.wait(10)
        return backend._BdJsonResult([], True)

    budget = 0.1
    monkeypatch.setattr(asks, "OUTCOME_TIME_BUDGET_SECONDS", budget)
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={"w-1": []})
    monkeypatch.setattr(asks, "_dep_list_result", hang_read)
    started = time.monotonic()
    try:
        result = answer(cfg, "g-1", "Ship behind flag")
    finally:
        released.set()
    assert time.monotonic() - started < 2.0, "the hung read held the answer"
    assert result["ok"] is True and "outcome" not in result, result
    assert result["delivery"]["status"] == "started", result


def test_a_raising_dependency_read_never_fails_a_saved_answer(monkeypatch, tmp_path: Path) -> None:
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={"w-1": []})
    delivery = _record_events(monkeypatch, read_raises=True)
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["ok"] is True, result
    assert "outcome" not in result, result
    assert result["delivery"]["status"] == "started", result
    assert [name for name, _ in delivery.events].index("delivery") == 0, delivery.events


def test_a_raising_outcome_step_never_fails_a_saved_answer(monkeypatch, tmp_path: Path) -> None:
    """Any failure in the outcome step is contained: the decision is already written."""
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={"w-1": []})

    def explode(*_a, **_k):
        raise RuntimeError("dependency graph exploded")

    monkeypatch.setattr("amaryl.rexapi.answer_outcome_for", explode)
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["ok"] is True, result
    assert "outcome" not in result, result
    assert result["delivery"]["status"] == "started", result


# ---- the built-in Decline choice is a hold, never "Unblocked" ----------------------

_DECLINE_BODIES = ("Decline", "  decline  ", "Decline: too broad for this quarter", "Decline\ntoo broad for this quarter")


@pytest.mark.parametrize("body", _DECLINE_BODIES)
def test_a_declined_gate_reports_a_hold_not_unblocked(monkeypatch, tmp_path: Path, body: str) -> None:
    """A gate with no listed options offers Approve / Decline. Declining ends the work, so
    it must never read as "Unblocked · ready for owner"."""
    cfg, reads = _fake_store(monkeypatch, tmp_path, deps_down={"w-1": []})
    result = answer(cfg, "g-1", body)
    assert result["ok"] is True, result
    assert result["outcome"] == {"state": "held", "unblocks": [], "blocked_by": []}, result
    assert not any(a[1:3] == ["dep", "list"] for a in reads), reads


@pytest.mark.parametrize("body", _DECLINE_BODIES)
def test_a_demo_declined_gate_reports_a_hold_not_unblocked(body: str) -> None:
    from amaryl.asks import demo_answer_outcome

    assert demo_answer_outcome("demo-g1", body) == {"state": "held", "unblocks": [], "blocked_by": []}


def _demo_outcome_with_intents(monkeypatch, intents: dict[str, str], body: str) -> dict | None:
    """The demo outcome for a gate whose options state intents (the store's gates list none)."""
    from amaryl.asks import demo_answer_outcome, load_demo_raw

    real = load_demo_raw()
    store = {
        **real,
        "gates": [
            {**g, "metadata": {**g.get("metadata", {}), "feng_intents": json.dumps(intents)}}
            if str(g.get("id")) == "demo-g1" else g
            for g in real["gates"]
        ],
    }
    monkeypatch.setattr(asks, "load_demo_raw", lambda: store)
    return demo_answer_outcome("demo-g1", body)


def test_a_listed_option_is_judged_by_its_stated_intent_never_by_its_label(monkeypatch) -> None:
    """A listed option labelled "Decline" is whatever its intent says it is."""
    listed = {"Decline": "resume", "Ship it": "defer"}
    assert _demo_outcome_with_intents(monkeypatch, listed, "Decline")["state"] == "dispatched"
    assert _demo_outcome_with_intents(monkeypatch, listed, "Decline: not this time")["state"] == "dispatched"
    assert _demo_outcome_with_intents(monkeypatch, listed, "Ship it: after the soak")["state"] == "held"


def test_the_builtin_decline_holds_when_no_option_applies(monkeypatch) -> None:
    """The answer names no listed option, so no explicit intent applies: the built-in
    Decline still holds the work."""
    listed = {"Ship behind flag": "resume", "Wait for tests": "defer"}
    assert _demo_outcome_with_intents(monkeypatch, listed, "Decline: too broad")["state"] == "held"
    assert _demo_outcome_with_intents(monkeypatch, listed, "Ship behind flag")["state"] == "dispatched"


def test_an_approved_gate_is_not_a_hold() -> None:
    """Approve lets the work run: the plain Approve / Decline card's other choice."""
    from amaryl.asks import demo_answer_outcome

    assert demo_answer_outcome("demo-g1", "Approve")["state"] == "dispatched"


def test_a_declined_gate_still_wins_when_its_options_state_an_intent(monkeypatch, tmp_path: Path) -> None:
    """An explicit intent is the authority: a listed option is never second-guessed."""
    intents = {"Ship behind flag": "resume", "Wait for tests": "defer"}
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={"w-1": []}, feng_intents=intents)
    assert answer(cfg, "g-1", "Ship behind flag")["outcome"]["state"] == "dispatched"
    assert answer(cfg, "g-1", "Wait for tests")["outcome"]["state"] == "held"


def test_a_declined_demo_answer_route_reports_a_hold(tmp_path: Path) -> None:
    _cfg, client, payload_sha256 = _demo_cfg(tmp_path)
    body = {"issue_id": "demo-g1", "body": "Decline: not this quarter", "mode": "a", "lead": ""}
    digest = payload_sha256({"body": body["body"], "mode": body["mode"], "lead": body["lead"]})
    cid = client.post("/api/auth/challenge", json={
        "action": "answer", "issue_id": body["issue_id"], "payload_sha256": digest,
    }).json()["challenge_id"]
    res = client.post("/api/answer", json={**body, "challenge_id": cid})
    assert res.status_code == 200, res.text
    assert res.json()["outcome"] == {"state": "held", "unblocks": [], "blocked_by": []}, res.text


def test_a_refused_answer_carries_no_outcome(monkeypatch, tmp_path: Path) -> None:
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={})
    monkeypatch.setattr(asks, "already_answered", lambda _cfg, _issue: "already answered at 2026-01-05T00:00:00Z")
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["ok"] is False and "outcome" not in result, result


def test_a_failed_write_carries_no_outcome(monkeypatch, tmp_path: Path) -> None:
    cfg, _ = _fake_store(monkeypatch, tmp_path, deps_down={})
    monkeypatch.setattr(asks, "write_confirmed_answer", lambda _cfg, _issue, _mode, body: (False, "bd gate resolve failed"))
    result = answer(cfg, "g-1", "Ship behind flag")
    assert result["ok"] is False and "outcome" not in result, result


def test_a_label_ask_answer_carries_no_outcome(monkeypatch, tmp_path: Path) -> None:
    """Only a gate has a blocked Bead to look at; a label ask is delivered as before."""
    cfg, reads = _fake_store(monkeypatch, tmp_path, deps_down={})
    monkeypatch.setattr(asks, "_fresh", lambda _cfg, _iid: {
        "id": "ask-1", "status": "open", "updated_at": "2026-01-05T00:00:00Z", "labels": ["needs-me"], "metadata": {},
    })
    result = answer(cfg, "ask-1", "Tuesday")
    assert result["ok"] is True and "outcome" not in result, result
    assert not any(a[1:3] == ["dep", "list"] and a[-2] == "down" for a in reads), reads


# ---- the bundled demo (no `bd`): the same pure builder over the fixture's own graph ----


def test_demo_gate_ignores_parent_child_dependency_as_blocker() -> None:
    """demo-101 lists its milestone as a `parent` dependency, not a blocker."""
    from amaryl.asks import demo_answer_outcome

    out = demo_answer_outcome("demo-g1")
    assert out == {
        "state": "dispatched",
        "unblocks": [{"id": "demo-101", "title": "Enable Helios public API v2 burst quota defaults"}],
        "blocked_by": [],
    }, out


def test_demo_gate_keeps_blocking_dependencies_and_deferred_still_blocks(monkeypatch) -> None:
    from amaryl.asks import demo_answer_outcome

    raw = {
        "gates": [{"id": "g-x", "title": "Gate", "blocks": ["w-1"], "metadata": {}}],
        "issues": [{
            "id": "w-1",
            "title": "Work w-1",
            "status": "in_progress",
            "dependencies": [
                {"id": "m-1", "title": "Milestone", "type": "parent"},
                {"id": "t-9", "title": "Provision the fixture bucket", "type": "blocks", "status": "deferred"},
                {"id": "t-old", "title": "Already done", "dependency_type": "blocks", "status": "closed"},
            ],
        }],
    }
    monkeypatch.setattr(asks, "load_demo_raw", lambda: raw)
    out = demo_answer_outcome("g-x")
    assert out["state"] == "blocked", out
    assert out["blocked_by"] == [{"id": "t-9", "title": "Provision the fixture bucket"}], out


def test_demo_gate_answering_a_hold_option_reports_a_hold() -> None:
    from amaryl.asks import demo_answer_outcome

    out = demo_answer_outcome("demo-g2", "Hold until the soak finishes")
    assert out == {"state": "held", "unblocks": [], "blocked_by": []}, out
    # A non-hold answer still reports what became of the work it freed.
    assert demo_answer_outcome("demo-g2", "Release it")["state"] == "dispatched"


def test_demo_gate_with_no_other_blocker_reports_dispatched() -> None:
    from amaryl.asks import demo_answer_outcome

    assert demo_answer_outcome("demo-g2") == {
        "state": "dispatched",
        "unblocks": [{"id": "demo-104", "title": "Helios webhook replay idempotency verification"}],
        "blocked_by": [],
    }


def test_demo_outcome_is_none_for_anything_that_is_not_a_gate() -> None:
    from amaryl.asks import demo_answer_outcome

    assert demo_answer_outcome("demo-101") is None
    assert demo_answer_outcome("not-a-gate") is None


def test_demo_outcome_is_none_when_the_store_read_fails(monkeypatch) -> None:
    from amaryl.asks import demo_answer_outcome

    def unreadable():
        raise RuntimeError("demo store read failed")

    monkeypatch.setattr(asks, "load_demo_raw", unreadable)
    assert demo_answer_outcome("demo-g1") is None


# ---- the demo route: `/api/answer` builds its own response and must carry it too ----


def _demo_cfg(tmp_path: Path):
    from fastapi.testclient import TestClient
    from amaryl.web.security import payload_sha256
    from amaryl.web.server import create_app

    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    client = TestClient(create_app(cfg, unsafe_demo_auth=True, start_poller=False))
    return cfg, client, payload_sha256


def test_demo_answer_route_reports_the_outcome(tmp_path: Path) -> None:
    _cfg, client, payload_sha256 = _demo_cfg(tmp_path)
    # The digest covers the mutation {body, mode, lead}; the gate is bound by the challenge.
    body = {"issue_id": "demo-g2", "body": "Release it", "mode": "a", "lead": ""}
    digest = payload_sha256({"body": body["body"], "mode": body["mode"], "lead": body["lead"]})
    cid = client.post("/api/auth/challenge", json={
        "action": "answer", "issue_id": body["issue_id"], "payload_sha256": digest,
    }).json()["challenge_id"]
    res = client.post("/api/answer", json={**body, "challenge_id": cid})
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["ok"] is True
    assert data["outcome"]["state"] == "dispatched", data
    assert data["outcome"]["unblocks"] == [{"id": "demo-104", "title": "Helios webhook replay idempotency verification"}], data
    assert data["outcome"]["blocked_by"] == [], data


def test_demo_answer_route_ignores_parent_child_dependency(tmp_path: Path) -> None:
    _cfg, client, payload_sha256 = _demo_cfg(tmp_path)
    body = {"issue_id": "demo-g1", "body": "Approve the burst tier", "mode": "a", "lead": ""}
    digest = payload_sha256({"body": body["body"], "mode": body["mode"], "lead": body["lead"]})
    cid = client.post("/api/auth/challenge", json={
        "action": "answer", "issue_id": body["issue_id"], "payload_sha256": digest,
    }).json()["challenge_id"]
    res = client.post("/api/answer", json={**body, "challenge_id": cid})
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["outcome"]["state"] == "dispatched", data
    assert data["outcome"]["blocked_by"] == [], data


def test_demo_answer_route_reports_hold_for_a_defer_option(tmp_path: Path) -> None:
    _cfg, client, payload_sha256 = _demo_cfg(tmp_path)
    body = {"issue_id": "demo-g2", "body": "Hold until the soak finishes", "mode": "a", "lead": ""}
    digest = payload_sha256({"body": body["body"], "mode": body["mode"], "lead": body["lead"]})
    cid = client.post("/api/auth/challenge", json={
        "action": "answer", "issue_id": body["issue_id"], "payload_sha256": digest,
    }).json()["challenge_id"]
    res = client.post("/api/answer", json={**body, "challenge_id": cid})
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["ok"] is True
    assert data["outcome"] == {"state": "held", "unblocks": [], "blocked_by": []}, data


def test_demo_nudge_carries_no_outcome(tmp_path: Path) -> None:
    """A nudge resolves nothing, so there is no downstream result to report."""
    _cfg, client, payload_sha256 = _demo_cfg(tmp_path)
    body = {"issue_id": "demo-g2", "body": "Any update?", "mode": "n", "lead": "helios-lead"}
    digest = payload_sha256({"body": body["body"], "mode": body["mode"], "lead": body["lead"]})
    cid = client.post("/api/auth/challenge", json={
        "action": "answer", "issue_id": body["issue_id"], "payload_sha256": digest,
    }).json()["challenge_id"]
    res = client.post("/api/answer", json={**body, "challenge_id": cid})
    assert res.status_code == 200, res.text
    assert "outcome" not in res.json(), res.text
