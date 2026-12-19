"""Founder asks v2: native gates, first answer wins, waiting on owner and drafts."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

from amaryl.config import load_config
from test_rexapi import store  # noqa: F401  (fixture)


def _gate(bd, blocks: str, **meta: str) -> str:
    out = json.loads(bd("gate", "create", "--blocks", blocks, "--reason", "Decision needed", "--json"))
    gid = out["id"] if isinstance(out, dict) else out[0]["id"]
    if meta:
        args = []
        for key, value in meta.items():
            args += ["--set-metadata", f"{key}={value}"]
        bd("update", gid, *args)
    return gid


def _work(bd, title: str, owner: str = "alice") -> str:
    iid = bd("q", title, "-p", "1")
    bd("update", iid, "--assignee", owner)
    return iid


def test_gate_ask_fields_reach_the_rex_queue(store) -> None:
    run, bd, _, _ = store
    work = _work(bd, "Ship the cache change")
    gate = _gate(bd, work, ask="Raise the cache ceiling to 2 GB?", rec="Yes, 2 GB",
                 options="Yes, 2 GB|No, keep 1 GB|Ask again after load test",
                 evidence="https://github.com/o/r/pull/1 https://ci/run/2", red_zone="PROD setting")
    code, queue = run("--queue-json")
    assert code == 0
    item = next(i for i in queue["items"] if i["id"] == gate)
    assert item["needs_you"] and item["ask"].startswith("Raise the cache")
    assert item["options"] == ["Yes, 2 GB", "No, keep 1 GB", "Ask again after load test"]
    assert item["rec_index"] == 0, "lumen-park sees the same recommended option as the board"
    assert item["evidence"] == ["https://github.com/o/r/pull/1", "https://ci/run/2"]
    assert item["red_zone"] == "PROD setting", "the Red Zone copy reaches the card"
    # Needs Decision v1.1: one flat list. `detail` is the effective priority (the gate blocks
    # P1 work), and risk is only a caution badge (`tag` / `risk`), never a bucket or a rank.
    assert item["detail"] == "P1" and item["effective_priority"] == 1
    assert item["tag"] == "Red Zone" and item["risk"] == "red_zone"


def test_first_answer_wins_on_a_gate(store) -> None:
    run, bd, show, _ = store
    work = _work(bd, "Pick the rollout day")
    gate = _gate(bd, work, ask="Which day?", options="Tuesday|Thursday")

    code, first = run("--answer", gate, "--body", "Tuesday")
    assert code == 0 and first["ok"], first
    code, second = run("--answer", gate, "--body", "Thursday")
    assert code == 1 and second["already_answered"] and not second["ok"], second
    closed = show(gate)
    assert closed["status"] == "closed" and closed["close_reason"] == "Tuesday", closed


def test_first_answer_wins_when_two_devices_answer_at_once(store, tmp_path: Path) -> None:
    """Rex prompts every connected app; two answers that start together write once."""
    _, bd, show, _ = store
    work = _work(bd, "Approve the migration")
    gate = _gate(bd, work, ask="Run it now?", options="Yes|No")
    config = tmp_path / "board.toml"
    env = {k: v for k, v in os.environ.items() if not k.startswith(("BEADS_", "BD_"))}
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[1])
    procs = [
        subprocess.Popen([sys.executable, "-m", "amaryl.cli", "--config", str(config), "--answer", gate, "--body", body],
                         stdout=subprocess.PIPE, text=True, env=env, cwd=os.getcwd())
        for body in ("Yes (Mac)", "No (phone)")
    ]
    results = [json.loads(p.communicate(timeout=120)[0]) for p in procs]
    assert sorted(bool(r["ok"]) for r in results) == [False, True], results
    winner = next(r for r in results if r["ok"])
    loser = next(r for r in results if not r["ok"])
    assert loser["already_answered"], loser
    expected = "Yes (Mac)" if winner is results[0] else "No (phone)"
    assert show(gate)["close_reason"] == expected


def test_answered_gate_waits_on_the_owner_until_the_blocked_bead_moves(store) -> None:
    run, bd, _, _ = store
    work = _work(bd, "Deploy the fix", owner="atlas")
    gate = _gate(bd, work, ask="Deploy today?", options="Yes|No")
    assert run("--answer", gate, "--body", "Yes")[0] == 0

    _, queue = run("--queue-json")
    waiting = [i for i in queue["items"] if i["section"] == "WAITING"]
    assert [(w["id"], w["blocked_id"], w["owner"]) for w in waiting] == [(gate, work, "atlas")], waiting
    assert waiting[0]["subtitle"] == f"Answered · waiting on atlas · {work}"
    assert not waiting[0]["needs_you"] and not waiting[0]["stale"]

    # The board's own label write on `work` (inside LABEL_MOVE_SLACK) did not clear the row;
    # the timing itself is covered by test_waiting_clears_only_on_a_change_after_the_slack.
    bd("close", work, "--reason", "Deployed", "--actor", "atlas")
    _, queue = run("--queue-json")
    assert not [i for i in queue["items"] if i["section"] == "WAITING"], "the row clears once the owner acts"


def test_answered_label_ask_waits_until_it_changes(store) -> None:
    run, bd, _, _ = store
    ask = bd("q", "Pick a name", "-p", "1", "-l", "needs-me")
    bd("update", ask, "--assignee", "lyra")
    assert run("--answer", ask, "--body", "amaryl")[0] == 0
    _, queue = run("--queue-json")
    assert [(i["id"], i["owner"]) for i in queue["items"] if i["section"] == "WAITING"] == [(ask, "lyra")]

    bd("close", ask, "--reason", "Named it", "--actor", "lyra")
    _, queue = run("--queue-json")
    assert not [i for i in queue["items"] if i["section"] == "WAITING"]


def test_waiting_clears_only_on_a_change_after_the_slack(monkeypatch) -> None:
    """The board's own write lands inside LABEL_MOVE_SLACK after the answer; only a
    later change is the owner acting. Timestamps are fixed, so no test waits on the clock."""
    from datetime import datetime, timedelta, timezone

    import amaryl.asks as asks

    answered = datetime(2026, 11, 25, 10, 0, 0, tzinfo=timezone.utc)
    stamp = lambda dt: dt.strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    inside, after = answered + asks.LABEL_MOVE_SLACK - timedelta(seconds=1), answered + asks.LABEL_MOVE_SLACK + timedelta(seconds=1)
    blocked = {"id": "w-1", "status": "open", "assignee": "atlas", "dependency_type": "blocks", "updated_at": stamp(inside)}
    label_ask = {"id": "l-1", "status": "open", "assignee": "lyra", "updated_at": stamp(inside),
                 "metadata": {asks.ANSWERED_AT_KEY: stamp(answered)}}

    def fake_bd_json(cfg, args, strict=True):
        if args[1:3] == ["gate", "list"]:
            return [{"id": "g-1", "status": "closed", "await_type": "human", "closed_at": stamp(answered), "close_reason": "Yes"}]
        if args[1:3] == ["dep", "list"]:
            return [dict(blocked)]
        if args[1] == "list":
            return [dict(label_ask)]
        if args[1] == "comments":
            return [{"author": cfg.actor, "created_at": stamp(answered), "text": "HUMAN_ANSWER\nAnswer: Yes"}]
        raise AssertionError(args)

    monkeypatch.setattr(asks, "_bd_json", fake_bd_json)
    cfg = load_config(demo=True)
    cfg.demo, cfg.needs_label, cfg.answered_label = False, "needs-me", "answered"
    now = answered + timedelta(minutes=1)
    rows = asks.load_waiting(cfg, now)
    assert [r["id"] for r in rows] == ["g-1", "l-1"], "a write inside the slack is the board's own"
    assert rows[1]["answer"] == "Yes", "a label ask shows the answer the board recorded"
    blocked["updated_at"] = label_ask["updated_at"] = stamp(after)
    assert asks.load_waiting(cfg, now) == [], "a change after the slack is the owner acting"


def test_waiting_clears_on_post_answer_comment_and_ignores_automated_comments(monkeypatch) -> None:
    """`bd comments add` does not bump `updated_at`; non-automated post-answer comments
    clear WAITING, while automated/board/nudge comments keep unhandled asks in WAITING."""
    from datetime import datetime, timedelta, timezone

    import amaryl.asks as asks

    asks._DONE_CLOSED_GATES.clear()
    answered = datetime(2026, 12, 4, 18, 0, 0, tzinfo=timezone.utc)
    stamp = lambda dt: dt.strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    before = answered - timedelta(hours=1)
    inside = answered + timedelta(seconds=2)
    after = answered + asks.LABEL_MOVE_SLACK + timedelta(seconds=15)

    blocked = {
        "id": "issue-1",
        "title": "Blocked work",
        "status": "open",
        "assignee": "lead-owner",
        "dependency_type": "blocks",
        "updated_at": stamp(before),
    }
    label_ask = {
        "id": "ask-1",
        "title": "Label ask",
        "status": "open",
        "assignee": "lead-owner",
        "updated_at": stamp(inside),
        "metadata": {asks.ANSWERED_AT_KEY: stamp(answered)},
    }
    comments_by_id: dict[str, list[dict[str, str]]] = {
        "issue-1": [
            {"author": "lead-owner", "created_at": stamp(before), "text": "Waiting on decision."},
            {"author": "watcher", "created_at": stamp(after), "text": "HANDOFF from=watcher to=lead-owner\nStill WAITING."},
            {"author": "helper", "created_at": stamp(after), "text": "OWNER_NUDGE\nIssue: issue-1\nPlease check."},
            {"author": "answer-deliver", "created_at": stamp(after), "text": "Delivered answer."},
            {"author": "amaryl", "created_at": stamp(after), "text": "HUMAN_ANSWER actor=amaryl\nIssue: issue-1\nDone"},
        ],
        "ask-1": [
            {"author": "amaryl", "created_at": stamp(answered), "text": "OWNER_ANSWER_V2\nAnswer: Yes"},
            {"author": "watcher", "created_at": stamp(after), "text": "HANDOFF from=watcher to=lead-owner\nStill WAITING."},
        ],
    }
    dep_calls = 0

    def fake_bd_json(cfg, args, strict=True):
        nonlocal dep_calls
        if args[1:3] == ["gate", "list"]:
            return [
                {"id": "gate-1", "status": "closed", "await_type": "human", "closed_at": stamp(answered), "close_reason": "Done"},
                {"id": "gate-no-deps", "status": "closed", "await_type": "human", "closed_at": stamp(answered), "close_reason": "Done"},
            ]
        if args[1:3] == ["dep", "list"]:
            dep_calls += 1
            return [dict(blocked)] if args[3] == "gate-1" else []
        if args[1] == "list":
            return [dict(label_ask)]
        if args[1] == "comments":
            return list(comments_by_id.get(args[2], []))
        raise AssertionError(args)

    monkeypatch.setattr(asks, "_bd_json", fake_bd_json)
    cfg = load_config(demo=True)
    cfg.demo, cfg.needs_label, cfg.answered_label = False, "needs-me", "answered"
    now = answered + timedelta(minutes=10)

    # Automated comments alone do not clear WAITING; gate with 0 open deps clears.
    rows = asks.load_waiting(cfg, now)
    assert [r["id"] for r in rows] == ["gate-1", "ask-1"]
    assert dep_calls == 2

    # Post-answer non-automated lead comments clear both without bumping `updated_at`.
    comments_by_id["issue-1"].append({
        "author": "opencode:ses_lead:host",
        "created_at": stamp(after),
        "text": "Lead readback after founder answer Done: verified and continuing.",
    })
    comments_by_id["ask-1"].append({
        "author": "opencode:ses_lead:host",
        "created_at": stamp(after),
        "text": "Lead acknowledged answer; work queued.",
    })
    assert asks.load_waiting(cfg, now) == []
    assert dep_calls == 3  # gate-no-deps was already cached; gate-1 checked once and now cached

    # Subsequent poll skips dep_list for already-cleared closed gates.
    assert asks.load_waiting(cfg, now) == []
    assert dep_calls == 3


def test_waiting_clears_when_lead_records_decision_comment_without_updated_at_bump(monkeypatch) -> None:
    """A lead comment starting with HUMAN_DECISION (authored by the lead, not the board)
    counts as owner action, and clears WAITING across /api/queue as well."""
    from datetime import datetime, timedelta, timezone

    import amaryl.asks as asks
    from amaryl.rexapi import queue_items

    asks._DONE_CLOSED_GATES.clear()
    answered = datetime(2026, 12, 8, 22, 39, 54, tzinfo=timezone.utc)
    stamp = lambda dt: dt.strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    before = answered - timedelta(days=5)
    after = answered + timedelta(seconds=22)

    blocked = {
        "id": "issue-2",
        "title": "Tracked feature",
        "status": "open",
        "assignee": "lead-owner",
        "dependency_type": "blocks",
        "updated_at": stamp(before),
    }

    def fake_bd_json(cfg, args, strict=True):
        if args[1:3] == ["gate", "list"]:
            if "--all" in args:
                return [{"id": "gate-2", "status": "closed", "await_type": "human", "closed_at": stamp(answered), "close_reason": "Option B"}]
            return []
        if args[1:3] == ["dep", "list"]:
            return [dict(blocked)]
        if args[1] == "comments" and args[2] == "issue-2":
            return [{
                "author": "opencode:ses_lead:host",
                "created_at": stamp(after),
                "text": "HUMAN_DECISION requested_by=founder (answered on board): Option B\n\nNext steps committed.",
            }]
        return []

    monkeypatch.setattr(asks, "_bd_json", fake_bd_json)
    import amaryl.backend as backend
    monkeypatch.setattr(backend, "_bd_json", fake_bd_json)
    monkeypatch.setattr(backend, "_bd_json_result", lambda cfg, args: backend._BdJsonResult(fake_bd_json(cfg, args), True))

    cfg = load_config(demo=True)
    cfg.demo = False
    assert asks.load_waiting(cfg, answered + timedelta(minutes=5)) == []
    q = queue_items(cfg)
    assert not any(i.get("id") == "gate-2" for i in q["items"])


def test_api_queue_excludes_commented_closed_gate_and_keeps_unhandled_waiting_gate(
    tmp_path: Path, monkeypatch
) -> None:
    """GET /api/queue excludes a closed gate whose blocked Bead has a post-answer lead
    comment from all sections, while keeping a newly answered unhandled gate in WAITING."""
    from datetime import datetime, timedelta, timezone

    from fastapi.testclient import TestClient

    import amaryl.asks as asks
    import amaryl.backend as backend
    from amaryl.web.server import create_app

    asks._DONE_CLOSED_GATES.clear()
    now = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
    answered_old = now - timedelta(days=4)
    answered_new = now - timedelta(minutes=10)
    stamp = lambda dt: dt.strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731

    gates = [
        {"id": "gate-old", "status": "closed", "await_type": "human", "closed_at": stamp(answered_old), "close_reason": "Done"},
        {"id": "gate-new", "status": "closed", "await_type": "human", "closed_at": stamp(answered_new), "close_reason": "Proceed"},
    ]
    deps = {
        "gate-old": [{"id": "issue-old", "title": "Old work", "status": "open", "assignee": "lead-a", "dependency_type": "blocks", "updated_at": stamp(answered_old - timedelta(hours=2))}],
        "gate-new": [{"id": "issue-new", "title": "New work", "status": "open", "assignee": "lead-b", "dependency_type": "blocks", "updated_at": stamp(answered_new)}],
    }
    comments = {
        "issue-old": [{"author": "opencode:ses_1:host", "created_at": stamp(answered_old + timedelta(minutes=2)), "text": "Lead readback: done."}],
        "issue-new": [],
    }

    def fake_bd_json(_cfg, args, strict=True):
        if args[1:3] == ["gate", "list"]:
            return list(gates) if "--all" in args else []
        if args[1:3] == ["dep", "list"]:
            return list(deps.get(args[3], []))
        if args[1] == "comments":
            return list(comments.get(args[2], []))
        return []

    monkeypatch.setattr(asks, "_bd_json", fake_bd_json)
    monkeypatch.setattr(backend, "_bd_json", fake_bd_json)
    monkeypatch.setattr(backend, "_bd_json_result", lambda c, args: backend._BdJsonResult(fake_bd_json(c, args), True))
    monkeypatch.setattr(asks, "utc_now", lambda: now)

    cfg = load_config(demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_allowed_node_keys = ["nodekey:test-device"]
    cfg.agy_enabled = False

    app = create_app(
        cfg,
        unsafe_demo_auth=False,
        whois_fn=lambda _ip: {"Node": {"Key": "nodekey:test-device"}, "UserProfile": {"LoginName": "user"}},
        start_poller=False,
    )
    with TestClient(app) as client:
        resp = client.get("/api/queue", headers={"x-forwarded-for": "198.51.100.10"})
        assert resp.status_code == 200
        items = resp.json()["items"]
        assert not any(i.get("id") == "gate-old" for i in items)
        waiting = [i for i in items if i.get("section") == "WAITING"]
        assert [w["id"] for w in waiting] == ["gate-new"]
        assert waiting[0]["blocked_id"] == "issue-new"


def test_queue_json_clears_answered_gate_after_lead_comment_on_blocked_bead(store, monkeypatch) -> None:
    from datetime import timedelta

    import amaryl.asks as asks

    run, bd, _, _ = store
    work = _work(bd, "Finish integration check", owner="atlas")
    gate = _gate(bd, work, ask="Environment created?", options="Done|Skip")
    assert run("--answer", gate, "--body", "Done")[0] == 0

    _, q1 = run("--queue-json")
    assert [i["id"] for i in q1["items"] if i["section"] == "WAITING"] == [gate]

    # Automated HANDOFF comment does not clear WAITING, even with zero slack.
    monkeypatch.setattr(asks, "LABEL_MOVE_SLACK", timedelta(0))
    bd("comments", "add", work, "HANDOFF from=watcher to=atlas\nStill waiting.", "--actor", "watcher")
    _, q_handoff = run("--queue-json")
    assert [i["id"] for i in q_handoff["items"] if i["section"] == "WAITING"] == [gate]

    # A post-answer lead comment clears WAITING without bumping updated_at.
    bd("comments", "add", work, "Lead readback: verified and proceeding.", "--actor", "lead-agent")
    _, q2 = run("--queue-json")
    assert not any(i["id"] == gate for i in q2["items"]), f"closed gate should clear from queue after comment: {q2['items']}"


def test_draft_is_stored_for_the_board_and_refused_after_an_answer(store) -> None:
    run, bd, show, _ = store
    work = _work(bd, "Choose the budget")
    gate = _gate(bd, work, ask="Budget?", options="$50|$100")
    code, data = run("--draft", gate, "--body", "$50 for now,\n raise later")
    assert code == 0 and data["ok"], data
    assert show(gate)["metadata"]["draft"] == "$50 for now, raise later"
    _, queue = run("--queue-json")
    assert next(i for i in queue["items"] if i["id"] == gate)["draft"] == "$50 for now, raise later"
    run("--answer", gate, "--body", "$50")
    code, data = run("--draft", gate, "--body", "too late")
    assert code == 1 and "already answered" in data["message"], data


def test_question_reply_never_resolves_the_gate_and_reaches_the_blocked_bead(monkeypatch, tmp_path: Path) -> None:
    """"Need more information" is not an answer: it posts one FENG_QUESTION comment
    on the gate and mirrors it onto the blocked Bead, wakes the owner through the
    delivery command, and leaves the gate open in NEEDS YOU."""
    import amaryl.asks as asks
    import amaryl.backend as backend
    from amaryl.rexapi import ask_question

    calls: list[tuple[str, list[str]]] = []
    deliveries: list[dict] = []
    gate = {
        "id": "gate-7", "title": "Approve the rollout?", "status": "open", "issue_type": "gate", "await_type": "human",
        "created_at": "2026-01-02T00:00:00Z", "updated_at": "2026-01-05T00:00:00Z",
        "metadata": {"ask": "Approve the rollout?"},
        "_blocked_work": [{"id": "work-7", "title": "Roll out", "status": "in_progress", "assignee": "lead-a",
                           "metadata": {"owner_session": "lead-a:oc"}}],
    }

    def fake_run_bd(_cfg, args, timeout=30, *, write=False):
        calls.append(("write" if write else "read", list(args)))
        return subprocess.CompletedProcess(args, 0, stdout="ok\n", stderr="")

    monkeypatch.setattr(backend, "_run_bd", fake_run_bd)
    monkeypatch.setattr(asks, "_run_bd", fake_run_bd)
    monkeypatch.setattr(asks, "_fresh", lambda _cfg, _iid: dict(gate))
    monkeypatch.setattr(asks, "_recent_duplicate", lambda *_a: False)
    monkeypatch.setattr(asks, "already_answered", lambda _cfg, _issue: "")
    monkeypatch.setattr("amaryl.rexapi.check_expected_updated_at", lambda *_a: None)
    monkeypatch.setattr("amaryl.rexapi.start_delivery", lambda _cfg, issue: deliveries.append(dict(issue)) or _StubDelivery())

    cfg = load_config(demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    result = ask_question(cfg, "gate-7", "Which region does this cover?")

    assert result["ok"] is True and result["gate_open"] is True, result
    assert "delivery" in result and result["delivery"]["status"] == "started"
    writes = [args for kind, args in calls if kind == "write"]
    assert not any(args[0] == "gate" for args in writes), "a question must never resolve the gate"
    assert not any(args[:2] == ["human", "respond"] for args in writes)
    added = [args for args in writes if args[:2] == ["comments", "add"]]
    assert [args[2] for args in added] == ["gate-7", "work-7"], "mirrored onto the gate and the blocked Bead"
    for args in added:
        assert args[3].startswith("FENG_QUESTION ")
        assert "Which region does this cover?" in args[3]
    assert deliveries and deliveries[0]["id"] == "gate-7", "the owner is woken through delivery"


class _StubDelivery:
    status = "started"
    message = "delivery started"

    def as_json(self) -> dict:
        return {"status": "started", "message": "delivery started"}


def test_question_reply_refuses_a_closed_gate_and_empty_text(monkeypatch, tmp_path: Path) -> None:
    import amaryl.asks as asks
    from amaryl.rexapi import ask_question

    cfg = load_config(demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    assert ask_question(cfg, "gate-7", "   ")["ok"] is False
    monkeypatch.setattr(asks, "_fresh", lambda _cfg, _iid: {"id": "gate-7", "status": "closed"})
    monkeypatch.setattr(asks, "already_answered", lambda _cfg, _issue: "already answered at 2026-01-05T00:00:00Z")
    refused = ask_question(cfg, "gate-7", "Which region?")
    assert refused["ok"] is False and refused["already_answered"] is True


def test_question_force_skips_the_stale_check_like_an_answer(monkeypatch, tmp_path: Path) -> None:
    """"Send anyway" on a stale card: `force` reaches `rexapi.ask_question` and skips its
    stale check, exactly as `answer` does. The server used to drop the flag on the live
    path, so the stale refusal came back anyway and a question could never be forced."""
    import amaryl.asks as asks
    from amaryl.rexapi import ask_question

    gate = {"id": "gate-7", "status": "open", "issue_type": "gate", "await_type": "human",
            "updated_at": "2026-01-05T00:00:00Z", "metadata": {"ask": "Approve the rollout?"}}
    stale_checks: list[tuple[str, str]] = []
    writes: list[list[str]] = []

    def run_bd(_cfg, args, timeout=30, *, write=False):
        if write:
            writes.append(list(args))
        return subprocess.CompletedProcess(args, 0, stdout="ok\n", stderr="")

    monkeypatch.setattr("amaryl.backend._run_bd", run_bd)
    monkeypatch.setattr(asks, "_run_bd", run_bd)
    monkeypatch.setattr(asks, "_fresh", lambda _cfg, _iid: dict(gate))
    monkeypatch.setattr(asks, "already_answered", lambda _cfg, _issue: "")
    monkeypatch.setattr("amaryl.rexapi._bd_json", lambda _cfg, _args, strict=True: [dict(gate)])
    monkeypatch.setattr("amaryl.rexapi.start_delivery", lambda _cfg, _issue: _StubDelivery())

    def stale(_cfg, iid, expected):
        stale_checks.append((iid, expected))
        return {"ok": False, "id": iid, "conflict": True, "stale_revision": True, "current_updated_at": gate["updated_at"],
                "message": f"{iid} changed since you opened it."}

    monkeypatch.setattr("amaryl.rexapi.check_expected_updated_at", stale)
    cfg = load_config(demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    opened = "2026-01-05T00:00:00Z#0"

    refused = ask_question(cfg, "gate-7", "Which region?", expected_updated_at=opened)
    assert refused["ok"] is False and refused["stale_revision"] is True and refused["gate_open"] is True
    assert writes == [], "a stale question must not be written"
    assert stale_checks == [("gate-7", opened)]

    forced = ask_question(cfg, "gate-7", "Which region?", expected_updated_at=opened, force=True)
    assert forced["ok"] is True and forced["gate_open"] is True, forced
    assert stale_checks == [("gate-7", opened)], "force must skip the stale check"
    added = [args for args in writes if args[:2] == ["comments", "add"]]
    assert [args[2] for args in added] == ["gate-7"] and added[0][3].startswith("FENG_QUESTION Which region?")


def test_question_refuses_an_id_that_is_not_an_open_gate_or_ask(monkeypatch, tmp_path: Path) -> None:
    """`/api/question` needs no passkey, so "is this an open gate or ask?" is the only thing
    between a caller and a FENG_QUESTION comment on an arbitrary Bead. A closed gate, a parked
    ask, a non-human gate and a plain work Bead are refused before anything is written, and
    `force` (a stale-revision override) does not get past it. The check rides the writer's own
    locked re-read, so a question costs one `bd show`, not one for the check and one for the write."""
    import amaryl.asks as asks
    from amaryl.rexapi import ask_question

    shown: dict[str, dict] = {}
    writes: list[list[str]] = []
    stale_checks: list[str] = []
    shows: list[str] = []

    def run_bd(_cfg, args, timeout=30, *, write=False):
        if write:
            writes.append(list(args))
        return subprocess.CompletedProcess(args, 0, stdout="ok\n", stderr="")

    def fresh(_cfg, iid):
        shows.append(iid)
        if iid not in shown:
            raise RuntimeError(f"Issue not found: {iid}")
        return dict(shown[iid])

    monkeypatch.setattr(asks, "_run_bd", run_bd)
    monkeypatch.setattr(asks, "_fresh", fresh)
    monkeypatch.setattr("amaryl.rexapi.start_delivery", lambda _cfg, _issue: _StubDelivery())
    monkeypatch.setattr("amaryl.rexapi.check_expected_updated_at",
                        lambda _cfg, iid, _exp: stale_checks.append(iid) or None)
    cfg = load_config(demo=True)
    cfg.demo = False
    cfg.needs_label = "needs-me"
    cfg.park_state = "parked"
    cfg.state_dir = tmp_path / "state"

    open_gate = {"id": "gate-open", "status": "open", "issue_type": "gate", "await_type": "human",
                 "updated_at": "2026-01-05T00:00:00Z"}
    shown.update({
        "gate-open": open_gate,
        "ask-label": {"id": "ask-label", "status": "open", "labels": ["needs-me"], "updated_at": "2026-01-05T00:00:00Z"},
        "gate-closed": {**open_gate, "id": "gate-closed", "status": "closed"},
        "gate-deferred": {**open_gate, "id": "gate-deferred", "status": "deferred"},
        "ask-parked": {"id": "ask-parked", "status": "open", "labels": ["needs-me", "parked"], "updated_at": "2026-01-05T00:00:00Z"},
        "gate-nonhuman": {**open_gate, "id": "gate-nonhuman", "await_type": "agent"},
        "work-item": {"id": "work-item", "status": "open", "issue_type": "task", "updated_at": "2026-01-05T00:00:00Z"},
        "gate-unflagged": {**open_gate, "id": "gate-unflagged", "await_type": ""},
    })

    # An open human gate and an open labelled ask both take a question.
    for good in ("gate-open", "ask-label"):
        ok = ask_question(cfg, good, "Which region?")
        assert ok["ok"] is True, (good, ok)
    assert [args[2] for args in writes if args[:2] == ["comments", "add"]] == ["gate-open", "ask-label"]
    assert shows == ["gate-open", "ask-label"], "one locked re-read per question"

    # Everything else is refused with nothing written and no stale verdict offered.
    for bad in ("gate-deferred", "ask-parked", "gate-nonhuman", "work-item", "gate-unflagged"):
        writes.clear()
        refused = ask_question(cfg, bad, "Which region?")
        assert refused["ok"] is False and refused.get("not_an_ask") is True, (bad, refused)
        assert "not an open gate or ask" in refused["message"]
        assert writes == [], f"{bad}: a question was written to a Bead that is not an open gate or ask"
    assert stale_checks == [], "a non-ask is refused before the stale check, so no 409 is offered"
    # A closed gate is a consumed ask: it keeps the specific "already answered" verdict (so the
    # owner is told what happened to it), still with nothing written.
    writes.clear()
    closed = ask_question(cfg, "gate-closed", "Which region?")
    assert closed["ok"] is False and closed["already_answered"] is True and closed.get("not_an_ask") is None, closed
    assert writes == []
    # `force` overrides a stale revision, never the ask check. A missing Bead is refused too.
    forced = ask_question(cfg, "work-item", "Which?", force=True)
    assert forced["ok"] is False and forced["not_an_ask"] is True and writes == []
    missing = ask_question(cfg, "ghost-1", "Which?")
    assert missing["ok"] is False and missing["not_an_ask"] is True and "not found" in missing["message"]
    assert shows.count("work-item") == 2 and shows[-1] == "ghost-1", shows
    # A malformed id never reaches `bd` at all: this route has no passkey binding the id the
    # owner opened, so flag injection is stopped before the locked re-read.
    shows.clear()
    bad = ask_question(cfg, "--flag", "Which?")
    assert bad["ok"] is False and bad["not_an_ask"] is True and "Invalid Bead ID" in bad["message"]
    assert shows == [] and stale_checks == []


def test_revision_follows_comment_count_and_rejects_a_stale_card(monkeypatch) -> None:
    """`bd comments add` does not bump updated_at, so the card revision is
    `<updated_at>#<comment_count>`. A comment posted since the card opened makes
    the write 409; the bare stamp (older clients) still matches."""
    from amaryl.backend import issue_revision, revision_is_stale

    assert issue_revision("2026-01-05T00:00:00Z", 3) == "2026-01-05T00:00:00Z#3"
    assert issue_revision("2026-01-05T00:00:00Z", -1) == "2026-01-05T00:00:00Z", "unknown count keeps the bare stamp"
    assert not revision_is_stale("2026-01-05T00:00:00Z#0", "2026-01-05T00:00:00Z", 0)
    assert not revision_is_stale("2026-01-05T00:00:00Z", "2026-01-05T00:00:00Z", 2), "older clients send the bare stamp"
    assert revision_is_stale("2026-01-05T00:00:00Z#0", "2026-01-05T00:00:00Z", 1), "a new comment is a change"
    assert revision_is_stale("2026-01-05T00:00:00Z#0", "2026-01-06T00:00:00Z", 0), "an edit is a change"
    assert not revision_is_stale("2026-01-05T00:00:00Z#0", "2026-01-05T00:00:00Z", -1), "unknown count compares stamps only"

    import amaryl.asks as asks
    from amaryl.rexapi import check_expected_updated_at

    shown = [{"id": "gate-9", "status": "open", "updated_at": "2026-01-05T00:00:00Z"}]
    comments = [{"id": "c-1", "author": "lead", "created_at": "2026-01-06T00:00:00Z", "text": "Which region?"}]

    def fake_bd_json(_cfg, args, strict=True):
        if args[1] == "show":
            return list(shown)
        if args[1] == "comments":
            return list(comments)
        return []

    monkeypatch.setattr(asks, "_bd_json", fake_bd_json)
    import amaryl.backend as backend
    monkeypatch.setattr(backend, "_bd_json", fake_bd_json)
    monkeypatch.setattr(backend, "_bd_json_result", lambda c, args: backend._BdJsonResult(fake_bd_json(c, args), True))
    backend.clear_read_caches()
    cfg = load_config(demo=True)
    cfg.demo = False
    stale = check_expected_updated_at(cfg, "gate-9", "2026-01-05T00:00:00Z#0")
    assert stale and stale["stale_revision"] and stale["current_updated_at"] == "2026-01-05T00:00:00Z"
    assert check_expected_updated_at(cfg, "gate-9", "2026-01-05T00:00:00Z#1") is None
    assert check_expected_updated_at(cfg, "gate-9", "2026-01-05T00:00:00Z") is None


def test_write_time_stale_checks_see_an_external_comment_that_leaves_updated_at_alone(monkeypatch, tmp_path: Path) -> None:
    """`bd comments add` does not bump `updated_at`. A lead can reply to the founder's question
    from outside the board (another terminal, the agent itself) and the Bead's `updated_at`
    stays put, so an `(id, updated_at)`-keyed comment cache would serve the pre-reply count
    forever and the write-time stale checks (`answer_once`, `check_expected_updated_at`) would
    let an answer composed on the pre-reply card through. The write path must read the
    comments fresh every time."""
    import amaryl.asks as asks
    import amaryl.backend as backend
    from amaryl.rexapi import answer, check_expected_updated_at

    shown = [{"id": "gate-9", "status": "open", "issue_type": "gate", "await_type": "human", "updated_at": "2026-01-05T00:00:00Z",
              "metadata": {"ask": "Ship it?"}}]
    comments: list[dict] = []
    reads: list[str] = []

    def fake_bd_json(_cfg, args, strict=True):
        reads.append(args[1])
        if args[1] == "show":
            return [dict(shown[0])]
        if args[1] == "comments":
            return [dict(c) for c in comments]
        return []

    monkeypatch.setattr(asks, "_bd_json", fake_bd_json)
    monkeypatch.setattr(backend, "_bd_json", fake_bd_json)
    monkeypatch.setattr(backend, "_bd_json_result", lambda c, args: backend._BdJsonResult(fake_bd_json(c, args), True))
    monkeypatch.setattr(asks, "_recent_duplicate", lambda *_a: False)
    monkeypatch.setattr(asks, "already_answered", lambda _cfg, _issue: "")
    written: list[str] = []
    monkeypatch.setattr(asks, "write_confirmed_answer", lambda _cfg, _issue, _mode, body: (written.append(body), (True, "written"))[1])
    monkeypatch.setattr("amaryl.rexapi.start_delivery", lambda *_a: _StubDelivery())
    backend.clear_read_caches()
    cfg = load_config(demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    opened = "2026-01-05T00:00:00Z#0"

    # The board read the card once at zero comments: the cache is primed at the opened revision.
    assert backend.comment_counts_for(cfg, shown) == {"gate-9": 0}
    assert check_expected_updated_at(cfg, "gate-9", opened) is None

    # An external reply lands. updated_at is untouched, so the cache key is unchanged.
    comments.append({"id": "c-1", "author": "lead", "created_at": "2026-01-06T00:00:00Z", "text": "us-east-1 only."})
    assert shown[0]["updated_at"] == "2026-01-05T00:00:00Z"

    reads.clear()
    conflict = check_expected_updated_at(cfg, "gate-9", opened)
    assert conflict is not None and conflict["stale_revision"] is True, (
        f"the write-time stale check missed the external comment: {conflict}"
    )
    assert "comments" in reads, "the stale check must read the comments, not trust the (id, updated_at) cache"

    reads.clear()
    refused = answer(cfg, "gate-9", "Approve", expected_updated_at=opened)
    assert refused["ok"] is False and refused["stale_revision"] is True, refused
    assert written == [], "an answer composed before the external reply must not be written"
    assert "comments" in reads, "answer_once must read the comments fresh"

    # A card opened AFTER the reply carries #1 and goes through.
    assert check_expected_updated_at(cfg, "gate-9", "2026-01-05T00:00:00Z#1") is None
    ok = answer(cfg, "gate-9", "Approve", expected_updated_at="2026-01-05T00:00:00Z#1")
    assert ok["ok"] is True and written == ["Approve"], ok


def test_open_need_comments_cache_expires_so_a_comment_only_change_is_seen(monkeypatch, tmp_path: Path) -> None:
    """The board's own reads (queue, state) go through the cache. It used to be keyed on
    `updated_at` alone with no expiry, so a reply that leaves `updated_at` alone was invisible
    until something else bumped the Bead. It now expires after a short TTL: the next board
    read after the reply re-reads the comments and the card revision follows the count."""
    import amaryl.backend as backend

    shown = [{"id": "gate-9", "status": "open", "updated_at": "2026-01-05T00:00:00Z"}]
    comments: list[dict] = []
    comment_reads: list[int] = []

    def fake_bd_json(_cfg, args, strict=True):
        if args[1] == "show":
            return [dict(shown[0])]
        if args[1] == "comments":
            comment_reads.append(len(comments))
            return [dict(c) for c in comments]
        return []

    monkeypatch.setattr(backend, "_bd_json", fake_bd_json)
    monkeypatch.setattr(backend, "_bd_json_result", lambda c, args: backend._BdJsonResult(fake_bd_json(c, args), True))
    backend.clear_read_caches()
    cfg = load_config(demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"

    assert backend.comment_counts_for(cfg, shown) == {"gate-9": 0}
    # Inside the TTL the cached count is reused: no second read.
    assert backend.comment_counts_for(cfg, shown) == {"gate-9": 0}
    assert comment_reads == [0], "the cache should serve a repeat read inside the TTL"

    comments.append({"id": "c-1", "author": "lead", "created_at": "2026-01-06T00:00:00Z", "text": "us-east-1 only."})
    # Still inside the TTL: unchanged updated_at alone would have served 0 forever.
    assert backend.comment_counts_for(cfg, shown) == {"gate-9": 0}
    # Past the TTL the comments are re-read, and the count follows.
    clock = [backend.time.monotonic()]
    monkeypatch.setattr(backend.time, "monotonic", lambda: clock[0])
    clock[0] += backend._COMMENTS_TTL_SECONDS + 1
    assert backend.comment_counts_for(cfg, shown) == {"gate-9": 1}
    assert len(comment_reads) == 2, "the expired entry must be re-read, not served from the cache"
