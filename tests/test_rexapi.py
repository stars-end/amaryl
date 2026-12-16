"""The JSON CLI actions, against a fresh stock `bd init` store."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from amaryl.cli import main
from test_board import _scratch_bd


@pytest.fixture
def store(tmp_path: Path, monkeypatch, capsys, bd_template: Path):
    bd_bin, repo, env, bd = _scratch_bd(tmp_path, bd_template)
    for key in [k for k in list(os.environ) if k.startswith(("BEADS_", "BD_")) and k != "AMARYL_CONFIG"]:
        monkeypatch.delenv(key, raising=False)
    config = tmp_path / "board.toml"
    config.write_text(
        "[board]\nactor = \"rex-test\"\n"
        f"[beads]\nbd_bin = \"{bd_bin}\"\nbeads_dir = \"{repo / '.beads'}\"\n"
        "needs_label = \"needs-me\"\nanswered_label = \"answered\"\n"
        f"[rex]\nstate_dir = \"{tmp_path / 'state'}\"\n",
        encoding="utf-8",
    )
    monkeypatch.chdir(repo)

    def run(*args: str) -> tuple[int, dict]:
        capsys.readouterr()
        code = main(["--config", str(config), *args])
        return code, json.loads(capsys.readouterr().out)

    def show(iid: str) -> dict:
        return json.loads(bd("show", iid, "--json"))[0]

    def comments(iid: str) -> list[dict]:
        return json.loads(bd("comments", iid, "--json") or "[]")

    return run, bd, show, comments


def test_queue_json_carries_the_ask_recommendation_and_options(store) -> None:
    run, bd, _, _ = store
    ask_id = bd("q", "Pick the rollout window", "-p", "1", "-l", "needs-me")
    bd("update", ask_id, "--metadata", json.dumps({
        "ask": "Which window?", "rec": "Tuesday 10:00", "options": "Tuesday 10:00 | Friday 16:00"}))
    code, data = run("--queue-json")
    assert code == 0
    (item,) = [i for i in data["items"] if i["id"] == ask_id]
    assert item["section"] == "NEEDS YOU" and item["needs_you"] is True
    assert item["ask"] == "Which window?" and item["rec"] == "Tuesday 10:00"
    assert item["options"] == ["Tuesday 10:00", "Friday 16:00"]


def test_answer_moves_the_label_once_and_refuses_a_repeat(store) -> None:
    run, bd, show, comments = store
    ask_id = bd("q", "Pick the rollout window", "-p", "1", "-l", "needs-me")
    code, data = run("--answer", ask_id, "--body", "Tuesday 10:00")
    assert code == 0 and data["ok"] and not data["duplicate"], data
    labels = set(show(ask_id).get("labels") or [])
    assert "needs-me" not in labels and "answered" in labels, labels
    assert len(comments(ask_id)) == 1

    code, data = run("--answer", ask_id, "--body", "Wednesday 09:00")
    assert code == 1 and data["already_answered"] is True and not data["ok"], data
    assert len(comments(ask_id)) == 1, "a second answer must not post a second comment"

    code, data = run("--answer", ask_id, "--body", "Context for the owner", "--mode", "n", "--lead", "Ada")
    assert code == 0 and data["ok"], data
    code, data = run("--answer", ask_id, "--body", "Context for the owner", "--mode", "n", "--lead", "Ada")
    assert code == 0 and data["duplicate"] is True, data
    assert len(comments(ask_id)) == 2, "a repeated nudge within the window must not post twice"
    with pytest.raises(SystemExit):  # the discussion note (--mode d) is gone
        run("--answer", ask_id, "--body", "x", "--mode", "d")

    _, queue = run("--queue-json")
    assert ask_id not in {i["id"] for i in queue["items"] if i["needs_you"]}


def test_answer_closes_a_native_human_ask(store) -> None:
    run, bd, show, _ = store
    human_id = bd("q", "Approve the cache ceiling", "-p", "1", "-l", "human")
    code, data = run("--answer", human_id, "--body", "Approved: 2 GB")
    assert code == 0 and data["ok"], data
    assert str(show(human_id)["status"]).lower() == "closed"


def test_empty_answer_writes_nothing(store) -> None:
    run, bd, _, comments = store
    ask_id = bd("q", "Pick the rollout window", "-p", "1", "-l", "needs-me")
    code, data = run("--answer", ask_id, "--body", "   ")
    assert code == 1 and not data["ok"]
    assert comments(ask_id) == []


def test_park_and_defer(store) -> None:
    run, bd, show, _ = store
    a = bd("q", "Old spike", "-p", "3")
    b = bd("q", "Another old spike", "-p", "3")
    code, data = run("--park", a)
    assert code == 0 and data["parked"] == [a], data
    assert "focus:parked" in set(show(a).get("labels") or [])
    code, data = run("--defer", b, "--reason", "Not this quarter")
    assert code == 0 and data["deferred"] == [b], data
    assert str(show(b)["status"]).lower() == "deferred"


def test_unknown_issue_reports_json_not_a_traceback(store) -> None:
    run, *_ = store
    code, data = run("--answer", "ans-nope", "--body", "Hello")
    assert code == 1 and data["ok"] is False and data["message"]


def test_answer_resolves_a_human_gate(store) -> None:
    run, bd, show, _ = store
    blocked = bd("q", "Ship the release", "-p", "1")
    bd("gate", "create", "--type=human", "--blocks", blocked, "--reason", "Approve the release")
    (gate,) = json.loads(bd("gate", "list", "--json"))
    _, queue = run("--queue-json")
    assert gate["id"] in {i["id"] for i in queue["items"] if i["needs_you"]}
    code, data = run("--answer", gate["id"], "--body", "Approved")
    assert code == 0 and data["ok"] and "gate" in data["message"].lower(), data
    assert str(show(gate["id"])["status"]).lower() == "closed"


def _fake_queue(monkeypatch, needs, waiting=None):
    from amaryl import rexapi
    from amaryl.config import BoardConfig

    cfg = BoardConfig(demo=False, needs_label="needs-me", answered_label="answered")
    monkeypatch.setattr(rexapi, "load_fast_queues", lambda _cfg: {
        "needs": needs,
        "focus_now": [],
        "queue_source_state": "complete",
    })
    monkeypatch.setattr(rexapi, "load_ask_comments", lambda _cfg, _issue: [])
    monkeypatch.setattr(rexapi, "load_waiting", lambda _cfg: list(waiting or []))
    monkeypatch.setattr(rexapi, "_requested", lambda _cfg: [])
    return rexapi.queue_items(cfg)


def test_queue_buckets_sort_by_wait_since_and_tags(monkeypatch) -> None:
    """Priority = Red Zone, PROD-marked permission, or blocks active work; each
    bucket sorts oldest gate `created_at` first and carries one quiet tag."""
    needs = [
        {
            "id": "gate-rz",
            "title": "Approve the spend ceiling?",
            "status": "open",
            "created_at": "2026-01-03T00:00:00Z",
            "updated_at": "2026-01-10T00:00:00Z",
            "metadata": {"ask": "Approve the spend ceiling?", "red_zone": "spend cap"},
        },
        {
            "id": "gate-active",
            "title": "Ship the release?",
            "status": "open",
            "created_at": "2026-01-01T00:00:00Z",
            "updated_at": "2026-01-09T00:00:00Z",
            "_blocked_work": [
                {"id": "work-1", "status": "in_progress", "assignee": "owner", "metadata": {"repo": "r"}},
            ],
            "metadata": {"ask": "Approve the release?"},
        },
        {
            "id": "gate-prod",
            "title": "Run the migration?",
            "status": "open",
            "created_at": "2026-01-02T00:00:00Z",
            "updated_at": "2026-01-08T00:00:00Z",
            "_blocked_work": [
                {"id": "work-2", "status": "open", "assignee": "", "metadata": {"class": "prod"}},
            ],
            "metadata": {"ask": "Approve the migration?"},
        },
        {
            "id": "ask-plain",
            "title": "Pick a window",
            "status": "open",
            "assignee": "",
            "created_at": "2026-01-05T00:00:00Z",
            "updated_at": "2026-01-05T00:00:00Z",
            "metadata": {"ask": "Which window?", "options": "Tuesday|Friday", "rec": "Tuesday"},
        },
        {
            "id": "ask-older",
            "title": "Rename the flag",
            "status": "open",
            "assignee": "",
            "created_at": "2025-12-31T00:00:00Z",
            "updated_at": "2026-01-11T00:00:00Z",
            "metadata": {"ask": "Rename the flag?"},
        },
    ]
    queue = _fake_queue(monkeypatch, needs)
    needs_items = [i for i in queue["items"] if i.get("needs_you")]
    assert [i["id"] for i in needs_items] == [
        "gate-active", "gate-prod", "gate-rz", "ask-older", "ask-plain",
    ]
    by_id = {i["id"]: i for i in needs_items}
    assert [by_id[k]["bucket"] for k in ("gate-active", "gate-prod", "gate-rz", "ask-plain", "ask-older")] == [
        "priority", "priority", "priority", "other", "other",
    ]
    assert by_id["gate-rz"]["tag"] == "Red Zone"
    assert by_id["gate-prod"]["tag"] == "PROD"
    assert by_id["gate-active"]["tag"] == "blocks 1"
    assert by_id["ask-plain"]["tag"] == ""
    # The wait clock is the gate's created_at, never updated_at.
    assert by_id["gate-rz"]["wait_since"] == "2026-01-03T00:00:00Z"
    assert by_id["gate-active"]["wait_since"] == "2026-01-01T00:00:00Z"
    assert by_id["gate-rz"]["age"] and by_id["gate-rz"]["age"] != ""


def test_wait_since_ignores_owner_comment_updates(monkeypatch) -> None:
    base = {
        "id": "gate-1",
        "title": "Approve the release?",
        "status": "open",
        "created_at": "2026-01-02T00:00:00Z",
        "updated_at": "2026-01-02T00:00:00Z",
        "metadata": {"ask": "Approve the release?"},
    }
    before = {i["id"]: i for i in _fake_queue(monkeypatch, [dict(base)])["items"]}["gate-1"]
    commented = dict(base, updated_at="2026-01-09T12:34:56Z")
    after = {i["id"]: i for i in _fake_queue(monkeypatch, [commented])["items"]}["gate-1"]
    assert before["wait_since"] == after["wait_since"] == "2026-01-02T00:00:00Z"
    assert before["bucket"] == after["bucket"] == "other"


def test_wait_since_falls_back_to_updated_at(monkeypatch) -> None:
    issue = {
        "id": "ask-967",
        "title": "Pick a window",
        "status": "open",
        "assignee": "",
        "updated_at": "2026-01-04T00:00:00Z",
        "metadata": {"ask": "Which window?"},
    }
    item = {i["id"]: i for i in _fake_queue(monkeypatch, [issue])["items"]}["ask-967"]
    assert item["wait_since"] == "2026-01-04T00:00:00Z"


def test_demo_queue_carries_inbox_fields() -> None:
    from amaryl import rexapi
    from amaryl.config import BoardConfig

    queue = rexapi.queue_items(BoardConfig(demo=True))
    needs = [i for i in queue["items"] if i.get("needs_you")]
    assert needs, "demo needs-you queue should not be empty"
    for item in needs:
        assert item["bucket"] in {"priority", "other"}
        assert item["wait_since"]
        assert isinstance(item["tag"], str)
        assert item["tag"] in {"Red Zone", "PROD", ""} or item["tag"].startswith("blocks ")


def test_founder_asks_keeps_blocked_metadata_for_prod_detection() -> None:
    from amaryl import backend
    from amaryl.config import BoardConfig

    cfg = BoardConfig(demo=False)
    gate = {"id": "gate-1", "title": "Approve deploy?", "status": "open", "await_type": "human",
            "created_at": "2026-01-01T00:00:00Z", "metadata": {"ask": "Approve deploy?"}}
    dependencies = {"gate-1": [{"id": "work-1", "title": "Deploy", "status": "in_progress",
                                 "metadata": {"class": "prod"}}]}
    rows = backend._founder_asks(cfg, [gate], [], [], dependencies)
    (row,) = [r for r in rows if r["id"] == "gate-1"]
    assert row["_blocked_work"][0]["metadata"] == {"class": "prod"}
