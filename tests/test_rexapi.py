"""The JSON CLI actions, against a fresh stock `bd init` store."""

from __future__ import annotations

import json
import os
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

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


def _inbox_cfg(**over):
    from amaryl.config import BoardConfig

    return BoardConfig(demo=False, needs_label="needs-me", answered_label="answered", **over)


def _gate(iid: str, created: str, *, blocked=(), meta=None, repo: str = "", closed=(), **extra) -> dict:
    """A human gate blocking work rows with the given priorities (`closed` rows are closed)."""
    rows = [
        {"id": f"work-{iid}-{n}", "title": "Blocked work", "status": "closed" if prio in closed else "open",
         "assignee": "" if prio in closed else "owner", "priority": prio,
         "metadata": {**({"repo": repo} if repo else {})}}
        for n, prio in enumerate(blocked)
    ]
    return {
        "id": iid,
        "title": f"Decide {iid}",
        "status": "open",
        "issue_type": "gate",
        "await_type": "human",
        "created_at": created,
        "updated_at": created,
        "metadata": {"ask": f"Decide {iid}?", **(meta or {}), **({"repo": repo} if repo else {})},
        "_blocked_work": rows,
        **extra,
    }


def _queue(monkeypatch, needs, **cfg_over):
    from amaryl import rexapi

    monkeypatch.setattr(rexapi, "load_fast_queues", lambda _cfg: {
        "needs": needs, "focus_now": [], "queue_source_state": "complete",
    })
    monkeypatch.setattr(rexapi, "load_ask_comments", lambda _cfg, _issue: [])
    monkeypatch.setattr(rexapi, "load_waiting", lambda _cfg: [])
    monkeypatch.setattr(rexapi, "_requested", lambda _cfg: [])
    queue = rexapi.queue_items(_inbox_cfg(**cfg_over))
    return [i for i in queue["items"] if i.get("needs_you")]


def test_queue_sorts_flat_by_effective_priority_repo_rank_created_at(monkeypatch) -> None:
    """One Needs Decision list ordered strictly by (effective_priority, repo_rank,
    created_at). Effective priority is the lowest priority of the open work the
    gate blocks (P2 when it blocks nothing), never the gate's own priority or
    its risk: a regular P0 ask ranks above a Red Zone P2 ask."""
    needs = [
        # Red Zone, P2 work, oldest wait among the P2 rows that carry a listed repo.
        _gate("gate-oldest", "2026-01-01T00:00:00Z", blocked=(2,), meta={"red_zone": "spend cap"}, repo="b-repo"),
        # Gate priority P0 but its blocked work is P3: sorts as P3, last.
        _gate("gate-p3", "2025-12-01T00:00:00Z", blocked=(3,), priority=0, repo="a-repo"),
        # Blocks P1 and P0 work: effective P0, above every P1+ row.
        _gate("gate-p0", "2026-01-05T00:00:00Z", blocked=(1, 0), repo="z-repo"),
        # Same effective P0 as gate-p0, listed in [inbox].repo_order: ranks first.
        _gate("gate-p0-ranked", "2026-01-09T00:00:00Z", blocked=(0,), repo="a-repo"),
        # Unlinked gate: falls back to P2 whatever its own priority says.
        _gate("gate-unlinked", "2025-12-20T00:00:00Z", priority=0),
        _gate("gate-p1", "2026-01-02T00:00:00Z", blocked=(1,), repo="c-repo"),
        # Closed blocked work does not lower the effective priority: only the P1 row counts.
        _gate("gate-closed-work", "2026-01-03T00:00:00Z", blocked=(1, 0), closed=(0,), repo="c-repo"),
    ]
    items = _queue(monkeypatch, needs, inbox_repo_order=["a-repo", "b-repo", "c-repo"])
    assert [i["id"] for i in items] == [
        "gate-p0-ranked",    # P0, repo rank 0
        "gate-p0",           # P0, repo rank 3 (unlisted)
        "gate-p1",           # P1, repo rank 2, older
        "gate-closed-work",  # P1, repo rank 2, newer
        "gate-oldest",       # P2, repo rank 1, created 2026-01-01
        "gate-unlinked",     # P2 fallback, repo rank 3 (no repo), created 2025-12-20
        "gate-p3",           # P3
    ]
    by_id = {i["id"]: i for i in items}
    assert by_id["gate-p0"]["effective_priority"] == 0
    assert by_id["gate-p0-ranked"]["effective_priority"] == 0
    assert by_id["gate-p1"]["effective_priority"] == 1
    assert by_id["gate-closed-work"]["effective_priority"] == 1, "closed blocked work is ignored"
    assert by_id["gate-oldest"]["effective_priority"] == 2
    assert by_id["gate-unlinked"]["effective_priority"] == 2, "an unlinked gate falls back to P2"
    assert by_id["gate-p3"]["effective_priority"] == 3, "the gate's own P0 never lowers the rank"
    assert [by_id[k]["repo_rank"] for k in ("gate-p0-ranked", "gate-p0", "gate-p1")] == [0, 3, 2]
    assert by_id["gate-unlinked"]["repo_rank"] == 3, "a gate with no repo sorts after every listed repo"
    # Risk is a caution badge, never a sort input.
    assert by_id["gate-oldest"]["tag"] == "Red Zone"
    assert by_id["gate-oldest"]["risk"] == "red_zone"
    assert items.index(by_id["gate-oldest"]) > items.index(by_id["gate-p1"])
    # The wait clock stays the gate's created_at.
    assert by_id["gate-oldest"]["wait_since"] == "2026-01-01T00:00:00Z"


def test_inbox_repo_order_falls_back_to_sidebar_repos(monkeypatch) -> None:
    needs = [
        _gate("b", "2026-01-02T00:00:00Z", blocked=(1,), repo="beta"),
        _gate("a", "2026-01-01T00:00:00Z", blocked=(1,), repo="alpha"),
    ]
    assert [i["id"] for i in _queue(monkeypatch, needs, sidebar_repos=["beta", "alpha"])] == ["b", "a"]
    items = _queue(monkeypatch, needs, sidebar_repos=["beta", "alpha"], inbox_repo_order=["alpha"])
    assert [i["id"] for i in items] == ["a", "b"]
    assert [i["repo_rank"] for i in items] == [0, 1], "unlisted repos follow the override list"


def test_withdrawn_gates_carry_the_flag_and_keep_their_place(monkeypatch) -> None:
    needs = [
        _gate("withdrawn", "2026-01-01T00:00:00Z", blocked=(1,), meta={"withdraw_requested": "2026-01-04"}),
        _gate("live", "2026-01-02T00:00:00Z", blocked=(1,)),
    ]
    items = {i["id"]: i for i in _queue(monkeypatch, needs)}
    assert items["withdrawn"]["withdraw_requested"] is True
    assert not items["live"].get("withdraw_requested")
    # Withdrawn rows stay in the one queue with their sort fields; the client collapses them.
    assert items["withdrawn"]["effective_priority"] == 1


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
    assert before["effective_priority"] == after["effective_priority"] == 2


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
        assert item["effective_priority"] in {0, 1, 2, 3}
        assert isinstance(item["repo_rank"], int) and item["repo_rank"] >= 0
        assert item["wait_since"]
        assert isinstance(item["tag"], str)
        assert item["tag"] in {"Red Zone", "PROD", "Irreversible", ""} or item["tag"].startswith("blocks ")
    # Provenance ("per <owner> · <age>"): the Red Zone card's strips name who asserted them.
    red = next(i for i in needs if i["tag"] == "Red Zone")
    assert red["owner_label"], "the Red Zone demo gate names its owner"
    assert red["age"], "the provenance age is the ask's wait age"


def test_owner_of_is_whoever_asserted_the_context(monkeypatch) -> None:
    """"per <owner>": the agent whose work the gate holds. A blocked row with an owning
    session wins over one without; an assignee wins over the row's lead; a gate that
    blocks nothing falls back to its own assignee or lead, then its owning session or
    creator; an open ask with no owner anywhere still carries a readable label."""
    from amaryl.rexapi import owner_of

    def row(iid: str, *, assignee: str = "", session: str = "", lead: str = "", status: str = "open") -> dict:
        return {"id": iid, "status": status, "assignee": assignee,
                "metadata": {"owner_session": session, "lead": lead}}

    # The row with an owning session is the one waiting on this decision.
    gate = {"id": "g", "_blocked_work": [row("w-plain", assignee="codex:a"), row("w-session", assignee="codex:b", session="ses_b")]}
    assert owner_of(gate) == "codex:b"
    # Closed blocked work is not waiting on the gate.
    gate = {"id": "g", "_blocked_work": [row("w-closed", assignee="codex:old", status="closed"), row("w-open", assignee="codex:new")]}
    assert owner_of(gate) == "codex:new"
    # An unassigned blocked row still names its lead.
    assert owner_of({"id": "g", "_blocked_work": [row("w", lead="Helios API")]}) == "Helios API"
    # A gate that blocks nothing: its own assignee, else its lead, else its owning session or creator.
    assert owner_of({"id": "g", "_blocked_work": [], "assignee": "claude:x", "metadata": {"lead": "Data"}}) == "claude:x"
    assert owner_of({"id": "g", "_blocked_work": [], "assignee": "", "metadata": {"lead": "Data"}}) == "Data"
    assert owner_of({"id": "g", "_blocked_work": [], "created_by": "codex:01a2:host",
                     "metadata": {"owner_session": "ses_example"}}) == "ses_example"
    assert owner_of({"id": "g", "_blocked_work": [], "created_by": "codex:01a2:host", "metadata": {}}) == "codex:01a2:host"
    assert owner_of({"id": "g", "_blocked_work": [], "metadata": {}}) == ""

    # The queue row carries it as a readable label beside the wait age.
    needs = [
        _gate("owned", "2026-01-01T00:00:00Z", blocked=(1,)),
        _gate("unowned", "2026-01-02T00:00:00Z", blocked=()),
    ]
    needs[0]["_blocked_work"][0]["assignee"] = "codex:01a2:host"
    by_id = {i["id"]: i for i in _queue(monkeypatch, needs)}
    assert by_id["owned"]["owner_label"] == "Codex · 01a2", "names.actor_label gives the readable form"
    assert by_id["owned"]["age"], "the label pairs with the wait age"
    assert by_id["unowned"]["owner_label"] == "Unattributed", "an open ask never renders an empty byline"


def test_owner_label_falls_back_to_owner_session_lead_when_blocked_assignee_is_null(monkeypatch, tmp_path) -> None:
    """An unassigned blocked Bead still gets provenance when the blocked or gate Bead
    names its owning session: resolve that session to the pinned lead name, never an
    opaque session id or a worker actor string."""
    pins = tmp_path / "tab-sessions"
    pins.write_text("helios-api=ses_example\n", encoding="utf-8")
    gate = _gate("unassigned-owner-session", "2026-01-01T00:00:00Z", blocked=(1,), repo="helios-api")
    gate["_blocked_work"][0]["assignee"] = None
    gate["created_by"] = "worker:ses_example_worker:bd-x"
    gate["metadata"]["owner_session"] = "ses_example"
    row = {i["id"]: i for i in _queue(monkeypatch, [gate], web_session_pins_file=pins)}["unassigned-owner-session"]
    assert row["owner_label"] == "helios-api"
    assert "ses_" not in row["owner_label"].lower()
    assert row["age"], "the byline still pairs with the wait age"

    # The owning session can live on the blocked Bead itself, even when the blocked
    # row carries a worker actor as its assignee: the pinned lead still owns the work.
    gate2 = _gate("unassigned-blocked-owner-session", "2026-01-01T00:00:00Z", blocked=(1,), repo="helios-api")
    gate2["_blocked_work"][0]["assignee"] = "worker:ses_example_worker:bd-y"
    gate2["_blocked_work"][0]["metadata"]["owner_session"] = "ses_example"
    gate2["created_by"] = "worker:ses_example_worker:bd-x"
    row2 = {i["id"]: i for i in _queue(monkeypatch, [gate2], web_session_pins_file=pins)}["unassigned-blocked-owner-session"]
    assert row2["owner_label"] == "helios-api"
    assert "ses_" not in row2["owner_label"].lower()


def test_owner_label_falls_back_to_repo_worker_when_owner_session_is_not_pinned(monkeypatch, tmp_path) -> None:
    """An unpinned worker session (or worker creator) falls back to a readable role plus
    repo, else Unattributed: the byline never contains raw session ids or actor strings."""
    pins = tmp_path / "tab-sessions"
    pins.write_text("other-lead=ses_example_other\n", encoding="utf-8")
    gate = _gate("unpinned-owner-session", "2026-01-01T00:00:00Z", blocked=(1,), repo="helios-api")
    gate["_blocked_work"][0]["assignee"] = None
    gate["created_by"] = "worker:ses_example_worker:bd-x"
    gate["metadata"]["owner_session"] = "ses_example"
    row = {i["id"]: i for i in _queue(monkeypatch, [gate], web_session_pins_file=pins)}["unpinned-owner-session"]
    assert row["owner_label"] == "helios-api worker"
    assert "ses_" not in row["owner_label"].lower()
    assert row["age"]

    # With no owning session at all, the worker creator still maps to a readable fallback.
    gate2 = _gate("unpinned-worker-creator", "2026-01-01T00:00:00Z", blocked=(1,), repo="helios-api")
    gate2["_blocked_work"][0]["assignee"] = None
    gate2["created_by"] = "worker:ses_example_worker:bd-x"
    row2 = {i["id"]: i for i in _queue(monkeypatch, [gate2], web_session_pins_file=pins)}["unpinned-worker-creator"]
    assert row2["owner_label"] == "helios-api worker"
    assert "ses_" not in row2["owner_label"].lower()

    # Without a repo to disambiguate a bare session id, open asks read Unattributed.
    gate3 = _gate("unpinned-no-repo", "2026-01-01T00:00:00Z", blocked=(1,))
    gate3["_blocked_work"][0]["assignee"] = None
    gate3["created_by"] = "worker:ses_example_worker:bd-x"
    gate3["metadata"]["owner_session"] = "ses_example"
    row3 = {i["id"]: i for i in _queue(monkeypatch, [gate3], web_session_pins_file=pins)}["unpinned-no-repo"]
    assert row3["owner_label"] == "Unattributed"


def test_owner_label_falls_back_to_created_by_when_blocked_assignee_is_null(monkeypatch) -> None:
    """With no assignee and no owning session, the gate's creator names the owner;
    readable actor labels keep their detail, generic roles pair with the repo."""
    gate = _gate("unassigned-created-by", "2026-01-01T00:00:00Z", blocked=(1,), repo="helios-api")
    gate["_blocked_work"][0]["assignee"] = None
    gate["created_by"] = "codex:01a2:host"
    row = {i["id"]: i for i in _queue(monkeypatch, [gate])}["unassigned-created-by"]
    assert row["owner_label"] == "Codex · 01a2"
    assert "ses_" not in row["owner_label"].lower()

    # A tool session whose id is not pinned keeps a readable role plus repo.
    gate2 = _gate("unassigned-tool-session", "2026-01-01T00:00:00Z", blocked=(1,), repo="helios-api")
    gate2["_blocked_work"][0]["assignee"] = None
    gate2["created_by"] = "codex:ses_example_worker:host"
    row2 = {i["id"]: i for i in _queue(monkeypatch, [gate2])}["unassigned-tool-session"]
    assert row2["owner_label"] == "helios-api codex"
    assert "ses_" not in row2["owner_label"].lower()


def test_owner_label_never_returns_a_raw_session_id(monkeypatch, tmp_path) -> None:
    """No provenance input yields raw session text, even when the session is unpinned."""
    from amaryl.config import BoardConfig
    from amaryl.rexapi import owner_label

    pins = tmp_path / "tab-sessions"
    pins.write_text("helios-api=ses_example\n", encoding="utf-8")
    cfg = BoardConfig(demo=False, web_session_pins_file=pins)
    pinned = {"ses_example": "helios-api", "ses_example_other": "other-lead"}
    for raw in (
        "ses_example_worker",
        "worker:ses_example_worker:bd-x",
        "codex:ses_example_worker:host",
        "worker",
        "ses_example",
        "helios-api",
        "codex:01a2:host",
        "",
    ):
        label = owner_label(cfg, raw, pinned, repo="helios-api")
        assert label, f"{raw!r} must never produce an empty byline"
        assert "ses_" not in label.lower(), f"{raw!r} leaked a session id as {label!r}"


def test_lead_field_stays_empty_for_an_unassigned_blocked_bead(monkeypatch, tmp_path) -> None:
    """`lead` feeds Discuss/nudge/dispatch targets, so an unassigned blocked Bead must
    not push owner_session or created_by into it; provenance belongs only in owner_label."""
    pins = tmp_path / "tab-sessions"
    pins.write_text("helios-api=ses_example\n", encoding="utf-8")
    gate = _gate("unassigned-lead-field", "2026-01-01T00:00:00Z", blocked=(1,), repo="helios-api")
    gate["_blocked_work"][0]["assignee"] = None
    gate["created_by"] = "worker:ses_example_worker:bd-x"
    gate["metadata"]["owner_session"] = "ses_example"
    row = {i["id"]: i for i in _queue(monkeypatch, [gate], web_session_pins_file=pins)}["unassigned-lead-field"]
    assert row["lead"] == "", "no lead: the blocked Bead is unassigned and the gate names no lead"
    assert row["owner_label"] == "helios-api"

    # An explicit gate lead still ships unchanged.
    gate2 = _gate("explicit-lead-field", "2026-01-01T00:00:00Z", blocked=(1,), repo="helios-api",
                  meta={"lead": "helios-api:oc"})
    gate2["_blocked_work"][0]["assignee"] = None
    gate2["created_by"] = "worker:ses_example_worker:bd-x"
    gate2["metadata"]["owner_session"] = "ses_example"
    row2 = {i["id"]: i for i in _queue(monkeypatch, [gate2], web_session_pins_file=pins)}["explicit-lead-field"]
    assert row2["lead"] == "helios-api:oc"

    # The lead never falls back to the blocked row's owning session either.
    gate3 = _gate("legacy-lead-field", "2026-01-01T00:00:00Z", blocked=(1,), repo="helios-api")
    gate3["_blocked_work"][0]["assignee"] = None
    gate3["_blocked_work"][0]["metadata"]["owner_session"] = "ses_example"
    row3 = {i["id"]: i for i in _queue(monkeypatch, [gate3], web_session_pins_file=pins)}["legacy-lead-field"]
    assert row3["lead"] == ""
    assert row3["owner_label"] == "helios-api"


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


def _rex_probe_cfg(tmp_path: Path):
    from amaryl.config import BoardConfig

    return BoardConfig(
        demo=False,
        state_dir=tmp_path / "state",
        review_command="review-ping",
        web_session_server="",
        web_session_web_url="",
        web_session_pins_file=tmp_path / "no-pins",
        web_worker_pool_state=tmp_path / "no-worker-pool" / "hosts.json",
    )


def _isolate_rex_probe(monkeypatch) -> None:
    from amaryl import rexapi

    monkeypatch.setattr(rexapi, "_REX_SOURCE_TRACKERS", {})
    monkeypatch.setattr(rexapi, "_REX_LAST_SEEN", {})
    monkeypatch.setattr(rexapi, "_resolve_review_cmd", lambda _cfg: "review-ping")
    monkeypatch.setattr(rexapi, "list_remote_pool_workers", lambda *a, **k: ([], []))


def test_review_targets_distinguishes_zero_live_panes_from_a_blind_probe(tmp_path: Path, monkeypatch) -> None:
    from amaryl import rexapi

    _isolate_rex_probe(monkeypatch)
    cfg = _rex_probe_cfg(tmp_path)
    payload = json.dumps({"session": "s", "targets": []})
    monkeypatch.setattr(
        rexapi.subprocess, "run",
        lambda *a, **k: SimpleNamespace(returncode=0, stdout=payload, stderr=""),
    )
    res = rexapi.review_targets(cfg, now=datetime(2026, 12, 1, tzinfo=timezone.utc))
    assert res["available"] is True
    assert res["targets"] == []
    assert res["rex_source"]["state"] == "ok"
    assert res["rex_source"]["degraded"] is False
    assert res["rex_source"]["reason"] == ""
    assert res["rex_source"]["warning"] == ""


def test_review_targets_gates_blind_probe_warnings_with_patience_and_keeps_last_seen(
    tmp_path: Path, monkeypatch
) -> None:
    from amaryl import rexapi

    _isolate_rex_probe(monkeypatch)
    cfg = _rex_probe_cfg(tmp_path)
    t0 = datetime(2026, 12, 1, 12, 0, 0, tzinfo=timezone.utc)
    live = {
        "session": "s",
        "targets": [{
            "target_name": "session-a:agy",
            "window_label": "session-a",
            "block_id": "b1",
            "app": "antigravity",
            "state": "idle",
            "pid": 4242,
        }],
    }
    monkeypatch.setattr(
        rexapi.subprocess, "run",
        lambda *a, **k: SimpleNamespace(returncode=0, stdout=json.dumps(live), stderr=""),
    )
    ok = rexapi.review_targets(cfg, now=t0)
    assert ok["targets"][0]["target_name"] == "session-a:agy"
    assert ok["targets"][0]["pid"] == 4242
    assert ok["targets"][0]["identity"] == "b1:4242"
    assert ok["rex_source"]["state"] == "ok"
    assert ok["rex_source"]["last_seen_at"] == "2026-12-01T12:00:00Z"

    # A single unreadable mid-write read is pending, not degraded: no warning flicker.
    def timeout(*_a, **_k):
        raise subprocess.TimeoutExpired(cmd="review-ping", timeout=8)

    monkeypatch.setattr(rexapi.subprocess, "run", timeout)
    first = rexapi.review_targets(cfg, now=t0 + timedelta(seconds=5))
    assert first["rex_source"]["state"] == "pending"
    assert first["rex_source"]["degraded"] is False
    assert first["rex_source"]["warning"] == ""
    assert first["rex_source"]["reason"] == "timeout"
    assert first["targets"][0]["stale"] is True
    assert first["targets"][0]["last_seen_at"] == "2026-12-01T12:00:00Z"

    # Recovered before the patience window: back to ok with fresh last-seen data.
    monkeypatch.setattr(
        rexapi.subprocess, "run",
        lambda *a, **k: SimpleNamespace(returncode=0, stdout=json.dumps(live), stderr=""),
    )
    recovered = rexapi.review_targets(cfg, now=t0 + timedelta(seconds=10))
    assert recovered["rex_source"]["state"] == "ok"
    assert recovered["rex_source"]["degraded"] is False
    assert "stale" not in recovered["targets"][0]

    # Sustained failure past the patience window emits the degraded warning and stale data.
    monkeypatch.setattr(rexapi.subprocess, "run", timeout)
    pending = rexapi.review_targets(cfg, now=t0 + timedelta(seconds=20))
    assert pending["rex_source"]["state"] == "pending"
    assert pending["rex_source"]["degraded"] is False
    degraded = rexapi.review_targets(cfg, now=t0 + timedelta(seconds=40))
    assert degraded["rex_source"]["state"] == "degraded"
    assert degraded["rex_source"]["degraded"] is True
    assert "degraded" in degraded["rex_source"]["warning"].lower()
    assert degraded["rex_source"]["last_seen_at"] == "2026-12-01T12:00:10Z"
    assert degraded["targets"][0]["stale"] is True
    assert degraded["targets"][0]["last_seen_at"] == "2026-12-01T12:00:10Z"


@pytest.mark.parametrize(
    "payload",
    [
        json.dumps(["not", "an", "object"]),
        json.dumps({"session": "s"}),
        json.dumps({"session": "s", "targets": "not-a-list"}),
        json.dumps({"session": "s", "targets": ["not-a-target-object"]}),
    ],
)
def test_review_targets_reports_schema_mismatch_instead_of_an_empty_calm_list(
    tmp_path: Path, monkeypatch, payload: str
) -> None:
    from amaryl import rexapi

    _isolate_rex_probe(monkeypatch)
    cfg = _rex_probe_cfg(tmp_path)
    monkeypatch.setattr(
        rexapi.subprocess, "run",
        lambda *a, **k: SimpleNamespace(returncode=0, stdout=payload, stderr=""),
    )
    res = rexapi.review_targets(cfg, now=datetime(2026, 12, 1, tzinfo=timezone.utc))
    assert res["available"] is False
    assert res["targets"] == []
    assert res["rex_source"]["state"] == "pending"
    assert res["rex_source"]["reason"] == "schema_mismatch"
    assert res["error"]
