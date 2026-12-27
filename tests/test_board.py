"""Automated tests for amaryl: synthetic demo + real fresh `bd init` scratch repo."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from amaryl.backend import (
    classify_blocked_kind,
    load_fast_queues,
    load_state,
    priority_sort_key,
    triage_repo_label,
    write_confirmed_answer,
)
from amaryl.config import BoardConfig, load_config
from amaryl.web.poller import serialize_board_state


def test_board_snapshot_preserves_strategy_labels_and_deferred(tmp_path: Path) -> None:
    """Closed, all_issues, and deferred board rows carry labels (and closed_at) so strategy discovery can read them."""
    cfg = BoardConfig(demo=False, state_dir=tmp_path / "state")
    state = {
        "closed": [
            {"id": "s-closed", "title": "Closed home", "priority": 1, "closed_at": "2026-01-02T03:04:05Z", "labels": ["strategy-home", " domain-alpha ", ""]},
        ],
        "all_issues": [
            {"id": "s-open", "title": "Open topic", "status": "open", "assignee": "lead", "updated_at": "2026-01-03T00:00:00Z", "labels": ["strategy-topic", "domain-alpha"], "closed_at": None},
        ],
        "deferred": [
            {"id": "s-deferred", "title": "Deferred topic", "status": "deferred", "priority": 2, "assignee": "lead", "updated_at": "2026-01-04T00:00:00Z", "labels": ["strategy-topic", "domain-beta"], "closed_at": None},
        ],
        "strategy": [
            {"id": "s-home", "title": "Closed strategy home", "status": "closed", "priority": 4, "assignee": "", "updated_at": "2026-01-01T00:00:00Z", "closed_at": "2026-01-02T03:04:05Z", "labels": ["strategy-home", "domain-alpha"]},
            {"id": "s-topic-closed", "title": "Closed retained topic", "status": "closed", "priority": 2, "assignee": "lead", "updated_at": "2026-01-01T00:00:00Z", "closed_at": "2026-01-03T00:00:00Z", "labels": ["strategy-topic", "domain-alpha"]},
        ],
    }
    board = serialize_board_state(cfg, state)
    closed = board["closed"][0]
    assert closed["labels"] == ["strategy-home", " domain-alpha "]
    assert closed["closed_at"] == "2026-01-02T03:04:05Z"
    open_row = board["all_issues"][0]
    assert open_row["labels"] == ["strategy-topic", "domain-alpha"]
    assert open_row["closed_at"] is None
    deferred = board["deferred"][0]
    assert deferred["id"] == "s-deferred"
    assert deferred["status"] == "deferred"
    assert deferred["human_status"]
    assert deferred["labels"] == ["strategy-topic", "domain-beta"]
    assert deferred["closed_at"] is None
    strategy = board["strategy"]
    assert [row["id"] for row in strategy] == ["s-home", "s-topic-closed"]
    home_row = strategy[0]
    assert home_row["status"] == "closed"
    assert home_row["human_status"]
    assert home_row["priority"] == 4
    assert home_row["labels"] == ["strategy-home", "domain-alpha"]
    assert home_row["updated_at"] == "2026-01-01T00:00:00Z"
    assert home_row["closed_at"] == "2026-01-02T03:04:05Z"
    topic_row = strategy[1]
    assert topic_row["status"] == "closed"
    assert topic_row["labels"] == ["strategy-topic", "domain-alpha"]
    assert topic_row["closed_at"] == "2026-01-03T00:00:00Z"


def test_p0_priority_sorts_before_p1_and_unset() -> None:
    items = [
        {"id": "t-unset", "priority": None},
        {"id": "t-missing"},
        {"id": "t-p2", "priority": 2},
        {"id": "t-p1", "priority": 1},
        {"id": "t-p0", "priority": 0},
    ]
    ordered = [i["id"] for i in sorted(items, key=lambda x: (priority_sort_key(x), x["id"]))]
    assert ordered == ["t-p0", "t-p1", "t-p2", "t-missing", "t-unset"]


def test_config_defaults_and_env(monkeypatch, tmp_path: Path) -> None:
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text('[board]\ntitle = "Custom Board"\n[beads]\nfocus_label = "focus:now"\n', encoding="utf-8")
    monkeypatch.setenv("AMARYL_OWNER_NAME", "Alex")
    cfg = load_config(cfg_file)
    assert cfg.title == "Custom Board"
    assert cfg.focus_label == "focus:now"
    assert cfg.owner_name == "Alex"
    assert cfg.needs_label == ""
    assert cfg.lead_status_cmd == []
    assert cfg.spec_proof_cmd == []


def test_demo_state_semantics_and_triage_split() -> None:
    cfg = load_config(demo=True)
    cfg.focus_label = "focus:now"
    state = load_state(cfg)
    needs_ids = [i["id"] for i in state["needs"]]
    assert needs_ids.count("demo-g1") == 1
    assert "demo-101" not in needs_ids  # Work unlocked by the gate, not a second decision.
    gate = next(row for row in state["needs"] if row["id"] == "demo-g1")
    assert [row["id"] for row in gate["_blocked_work"]] == ["demo-101"]
    assert "demo-102" in [i["id"] for i in state["focus_now"]]
    recent_ids = [i["id"] for i in state["triage"]]
    old_ids = [i["id"] for i in state["triage_old"]]
    assert "demo-105" in recent_ids and "demo-106" in recent_ids
    assert "demo-107" in old_ids and "demo-107" not in recent_ids
    assert "demo-102" not in recent_ids
    assert isinstance(state.get("strategy"), list)
    board = serialize_board_state(cfg, state)
    assert isinstance(board.get("strategy"), list)


def test_triage_rows_carry_kind_and_repo_group() -> None:
    cfg = load_config(demo=True)
    cfg.focus_label = "focus:now"
    state = load_state(cfg)
    rows = [*state["triage"], *state["triage_old"]]
    assert rows
    for row in rows:
        assert row["triage_kind"] in {"blocked", "stalled", "unassigned"}
        assert row["repo"]
    old_row = next(row for row in rows if row["id"] == "demo-107")
    assert old_row["triage_kind"] == "stalled"
    assert old_row["repo"] == "Atlas Core"


def test_triage_repo_label_prefers_explicit_repo_then_lead_then_label() -> None:
    assert triage_repo_label({"labels": ["atlas"], "metadata": {"repo": "atlas-core", "lead": "Lead"}}) == "atlas-core"
    assert triage_repo_label({"labels": ["repo:vega-ui"], "metadata": {"lead": "Lead"}}) == "vega-ui"
    assert triage_repo_label({"labels": ["human"], "metadata": {"lead": "Helios API"}}) == "Helios API"
    assert triage_repo_label({"labels": ["human", "atlas"]}) == "atlas"
    assert triage_repo_label({}) == "(no repo)"


def test_classify_blocked_kind() -> None:
    assert classify_blocked_kind({"title": "OAuth login required"}, "Sign in") == "auth"
    assert classify_blocked_kind({"title": "Approve release"}, "Approve PROD deploy?") == "permission"
    assert classify_blocked_kind({"title": "Pick theme"}, "Which color?") == "question"


def test_fast_queue_refresh() -> None:
    cfg = load_config(demo=True)
    fast = load_fast_queues(cfg)
    assert "demo-g1" in [i["id"] for i in fast["needs"]]
    assert len(fast["focus_now"]) >= 3


def test_cli_snapshot() -> None:
    proc = subprocess.run(
        [sys.executable, "-m", "amaryl.cli", "--demo", "--snapshot"],
        text=True,
        capture_output=True,
        check=True,
    )
    data = json.loads(proc.stdout)
    assert data["demo"] is True
    assert "demo-g1" in data["needs_ids"]
    assert "demo-107" in data["triage_old_ids"]


def test_fresh_bd_init_zero_config(tmp_path: Path) -> None:
    """Verify zero-config amaryl works out of the box on a fresh stock `bd init` repo."""
    import os

    bd_bin = shutil.which("bd")
    if not bd_bin:
        pytest.skip("stock bd is not installed")
    repo = tmp_path / "scratch-beads"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    # Isolate test completely from any ambient host BEADS_*/BD_* env vars (preserve OSC capture)
    saved_env = {
        k: os.environ.pop(k)
        for k in list(os.environ)
        if k.startswith(("BEADS_", "BD_")) and k != "AMARYL_STATUS_FILE"
    }
    try:
        def bd(*args: str) -> str:
            res = subprocess.run(
                [bd_bin, *args], cwd=repo, stdin=subprocess.DEVNULL, text=True, capture_output=True, check=True
            )
            return res.stdout.strip()

        bd("init", "--quiet", "--prefix", "tst")
        wip_id = bd("q", "Implement cache compaction", "-p", "1")
        bd("update", wip_id, "--status", "in_progress", "--assignee", "alice")
        bd("comments", "add", wip_id, "OUTCOME: Cache benchmark green on local fixture.")

        human_id = bd("q", "Approve cache memory ceiling", "-p", "1", "-l", "human")
        gate_target = bd("q", "Roll out compaction flag", "-p", "1")
        bd("gate", "create", "--type=human", "--blocks", gate_target, "--reason", "Confirm rollout window")

        unassigned_id = bd("q", "Investigate flaky retry test", "-p", "0")
        done_id = bd("q", "Fix typo in CLI help", "-p", "2")
        bd("close", done_id, "--reason", "Fixed")

        # Load amaryl with ZERO custom config pointing only at the fresh .beads dir
        cfg = load_config(demo=False, cwd=str(repo))
        cfg.beads_dir = str(repo / ".beads")
        cfg.bd_bin = bd_bin
        state = load_state(cfg)

        assert state["focus_mode"] == "in_progress_fallback"
        assert state["leads_mode"] == "assignee_fallback"
        needs_ids = {i["id"] for i in state["needs"]}
        assert human_id in needs_ids, f"Expected native `human` issue {human_id} in NEEDS YOU, got {needs_ids}"
        assert any(i.get("_is_human_gate") for i in state["needs"]), "Expected native human gate in NEEDS YOU"
        assert wip_id in {i["id"] for i in state["focus_now"]}
        assert any(l["roster"]["lead"] == "alice" for l in state["leads"])
        assert unassigned_id in {i["id"] for i in state["triage"]}
        assert done_id in {i["id"] for i in state["closed"]}
        assert any(ev["issue_id"] == wip_id for ev in state["activity"])
    finally:
        os.environ.update(saved_env)


def _scratch_bd(tmp_path: Path, template: Path):
    """A fresh stock `bd init` store, isolated from any ambient BEADS_*/BD_* settings.

    `bd init` (embedded Dolt) takes seconds, so each test copies one store the
    session initialised once (the `bd_template` fixture) instead of running it again."""
    import os

    bd_bin = shutil.which("bd")
    assert bd_bin, "bd_template skips when stock bd is not installed"
    repo = tmp_path / "answer-beads"
    shutil.copytree(template, repo, symlinks=True)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("BEADS_", "BD_"))}

    def bd(*args: str) -> str:
        proc = subprocess.run([bd_bin, *args], cwd=repo, env=env, stdin=subprocess.DEVNULL, text=True,
                              capture_output=True)
        assert proc.returncode == 0, f"bd {' '.join(args)} failed ({proc.returncode}): {proc.stderr or proc.stdout}"
        return proc.stdout.strip()

    return bd_bin, repo, env, bd


def test_answer_leaves_needs_you_on_stock_bd(tmp_path: Path, monkeypatch, bd_template: Path) -> None:
    """Answering removes the ask from NEEDS YOU: `bd human respond` for `human` asks,
    comment + needs_label -> answered_label for a custom-label ask."""
    bd_bin, repo, env, bd = _scratch_bd(tmp_path, bd_template)
    for key in [k for k in list(__import__("os").environ) if k.startswith(("BEADS_", "BD_")) and k not in ("AMARYL_STATUS_FILE", "AMARYL_CONFIG")]:
        monkeypatch.delenv(key, raising=False)
    human_id = bd("q", "Approve cache memory ceiling", "-p", "1", "-l", "human")
    custom_id = bd("q", "Pick the rollout window", "-p", "1", "-l", "needs-me")

    cfg = load_config(demo=False, cwd=str(repo))
    cfg.beads_dir = str(repo / ".beads")
    cfg.bd_bin = bd_bin
    cfg.needs_label = "needs-me"
    state = load_state(cfg)
    by_id = {i["id"]: i for i in state["needs"]}
    assert {human_id, custom_id} <= set(by_id), f"both asks should start in NEEDS YOU: {set(by_id)}"

    ok, msg = write_confirmed_answer(cfg, by_id[human_id], "a", "Approved: 2 GB ceiling")
    assert ok, msg
    human = json.loads(bd("show", human_id, "--json"))[0]
    assert str(human.get("status")).lower() == "closed", human.get("status")
    assert "Approved: 2 GB ceiling" in bd("comments", human_id)

    ok, msg = write_confirmed_answer(cfg, by_id[custom_id], "a", "Tuesday 10:00")
    assert ok, msg
    custom = json.loads(bd("show", custom_id, "--json"))[0]
    labels = set(custom.get("labels") or [])
    assert "needs-me" not in labels and "answered" in labels, labels
    assert str(custom.get("status")).lower() != "closed", "a custom-label ask stays open for its owner"
    assert "HUMAN_ANSWER" in bd("comments", custom_id)

    after = {i["id"] for i in load_state(cfg)["needs"]}
    assert human_id not in after and custom_id not in after, f"answered asks must leave NEEDS YOU: {after}"


def test_comment_templates_load_and_validate(tmp_path: Path) -> None:
    from amaryl.config import (
        DEFAULT_ANSWER_TEMPLATE,
        render_comment,
    )

    # Defaults reproduce the comment text earlier releases wrote.
    assert render_comment(DEFAULT_ANSWER_TEMPLATE, actor="me", id="x-1", body="Yes") == "HUMAN_ANSWER actor=me\nIssue: x-1\nYes"

    good = tmp_path / "good.toml"
    good.write_text(
        '[comments]\n'
        'answer_template = "ANSWER_V2 by={actor}\\nBead: {id}\\nAnswer: {body}"\n'
        'nudge_template = "NUDGE to={lead} {{literal}}\\n{body}"\n',
        encoding="utf-8",
    )
    cfg = load_config(good)
    assert render_comment(cfg.answer_template, actor="a", id="b-2", body="{not a field}") == "ANSWER_V2 by=a\nBead: b-2\nAnswer: {not a field}"
    assert render_comment(cfg.nudge_template, lead="Atlas", body="ping") == "NUDGE to=Atlas {literal}\nping"

    for bad, message in (
        ('answer_template = "X {who}\\n{body}"', "unknown placeholder {who}"),
        ('answer_template = "X {0} {body}"', "unknown placeholder {0}"),
        ('answer_template = "no body here"', "must contain {body}"),
        ('nudge_template = "broken {body"', "comments.nudge_template"),
    ):
        path = tmp_path / "bad.toml"
        path.write_text(f"[comments]\n{bad}\n", encoding="utf-8")
        with pytest.raises(ValueError, match=re.escape(message)):
            load_config(path)


def test_comment_templates_reach_stock_bd(tmp_path: Path, monkeypatch, bd_template: Path) -> None:
    """Custom answer and nudge templates are what actually lands in bd."""
    bd_bin, repo, env, bd = _scratch_bd(tmp_path, bd_template)
    for key in [k for k in list(__import__("os").environ) if k.startswith(("BEADS_", "BD_")) and k not in ("AMARYL_STATUS_FILE", "AMARYL_CONFIG")]:
        monkeypatch.delenv(key, raising=False)
    ask_id = bd("q", "Pick the rollout window", "-p", "1", "-l", "needs-me")
    work_id = bd("q", "Ship the importer", "-p", "1")

    cfg = load_config(demo=False, cwd=str(repo))
    cfg.beads_dir = str(repo / ".beads")
    cfg.bd_bin = bd_bin
    cfg.actor = "owner-bot"
    cfg.needs_label = "needs-me"
    cfg.answer_template = "ANSWER_V2 requested_by=owner\nBead: {id}\nAnswer: {body}"
    cfg.nudge_template = "NUDGE to={lead}\n{body}"

    ask = next(i for i in load_state(cfg)["needs"] if i["id"] == ask_id)
    ok, msg = write_confirmed_answer(cfg, ask, "a", "Tuesday 10:00")
    assert ok, msg
    ok, msg = write_confirmed_answer(cfg, {"id": work_id, "_nudge_lead": "Atlas Core"}, "n", "Status please")
    assert ok and "Atlas Core" in msg, msg

    def texts(iid: str) -> list[str]:
        return [str(c.get("text")) for c in json.loads(bd("comments", iid, "--json") or "[]")]

    assert "ANSWER_V2 requested_by=owner\nBead: %s\nAnswer: Tuesday 10:00" % ask_id in texts(ask_id)
    assert "NUDGE to=Atlas Core\nStatus please" in texts(work_id)
