"""Stage 2 multi-window workspaces: declarative config, live reload, undo, and fail-closed kind guards."""

from __future__ import annotations

import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig, load_config
from amaryl.session_identity import (
    StrategyTargetError,
    annotate_target_kind,
    assert_execution_target_allowed,
    is_strategy_target,
    normalize_participant_kind,
    participant_record,
    resolve_target_kind,
)
from amaryl.web.server import create_app
from amaryl.web.strategy_workspaces import WorkspaceStore

VALID_CONFIG = """
[workspaces.execution]
title = "Execution"
kind = "execution"
order = 0

[[workspaces.execution.panels]]
id = "sessions"
kind = "sessions"
title = "Sessions"
order = 0

[workspaces.research]
title = "Research"
kind = "strategy"
order = 2
groups = ["strategy-lab"]

[[workspaces.research.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0
group = "strategy-lab"

[[workspaces.research.panels]]
id = "strategy-decisions"
kind = "strategy-decisions"
title = "Decisions"
order = 1

[groups.strategy-lab]
title = "Strategy Lab"
order = 0
panels = ["strategy-overview"]

[participants.atlas-lead]
kind = "execution"
display = "Atlas Lead"
role = "lead"
lead = "atlas-lead"
target = "atlas-lead"
workspace = "execution"
aliases = ["atlas"]

[participants.strategy-analyst]
kind = "strategy"
display = "Strategy Analyst"
role = "analyst"
workspace = "strategy"
aliases = ["analyst"]

[targets.atlas-lead]
kind = "execution"

[targets.strategy-analyst]
kind = "strategy"
"""


def _write_cfg(tmp_path: Path, text: str) -> Path:
    path = tmp_path / "config.toml"
    path.write_text(text, encoding="utf-8")
    return path


def _demo_cfg(tmp_path: Path, path: Path | None = None) -> BoardConfig:
    cfg = load_config(path, demo=True) if path is not None else load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def test_workspace_config_parses_and_validates_strictly(tmp_path: Path) -> None:
    path = _write_cfg(tmp_path, VALID_CONFIG)
    cfg = load_config(path, demo=True)
    assert cfg.workspaces["execution"].title == "Execution"
    assert cfg.workspaces["research"].kind == "strategy"
    assert [p.id for p in cfg.workspaces["research"].panels] == [
        "strategy-overview",
        "strategy-decisions",
    ]
    assert cfg.groups["strategy-lab"].panels == ["strategy-overview"]
    assert cfg.participants["atlas-lead"].kind == "execution"
    assert cfg.participants["strategy-analyst"].kind == "strategy"
    assert cfg.target_kinds == {"atlas-lead": "execution", "strategy-analyst": "strategy"}
    assert cfg.config_path == path


def test_workspace_config_rejects_duplicates_invalid_kinds_and_native_locators(tmp_path: Path) -> None:
    cases = [
        # duplicate panel id within a workspace
        """
[[workspaces.execution.panels]]
id = "same"
kind = "sessions"
[[workspaces.execution.panels]]
id = "same"
kind = "sessions"
""",
        # duplicate workspace identifier after normalization
        """
[workspaces.Alpha]
title = "One"
[workspaces.alpha]
title = "Two"
""",
        # unsupported panel kind
        """
[[workspaces.execution.panels]]
id = "p1"
kind = "terminal-emulator"
""",
        # invalid participant kind
        """
[participants.analyst]
kind = "maybe"
""",
        # raw native locator keys are forbidden anywhere in shared workspace config
        """
[participants.analyst]
kind = "strategy"
window_id = "0xabc"
""",
        """
[[workspaces.execution.panels]]
id = "p1"
kind = "sessions"
rect = [0, 0, 800, 600]
""",
        # malformed TOML
        "[workspaces.execution\ntitle = ",
    ]
    for index, text in enumerate(cases):
        path = tmp_path / f"case-{index}.toml"
        path.write_text(text, encoding="utf-8")
        with pytest.raises(Exception):
            load_config(path, demo=True)


def test_workspace_store_live_reload_last_good_fallback_and_undo(tmp_path: Path) -> None:
    path = _write_cfg(tmp_path, VALID_CONFIG)
    cfg = _demo_cfg(tmp_path, path)
    store = WorkspaceStore(cfg)

    first = store.snapshot()
    assert first["ok"] is True
    assert first["stale"] is False
    assert "research" in first["workspaces"]
    assert first["workspaces"]["research"]["kind"] == "strategy"
    first_rev = first["revision"]
    assert first_rev

    # Valid live edit is picked up on the next read (well inside the 5s target).
    edited = VALID_CONFIG.replace('title = "Research"', 'title = "Research v2"')
    path.write_text(edited, encoding="utf-8")
    started = time.monotonic()
    second = store.snapshot()
    assert time.monotonic() - started < 5.0
    assert second["ok"] is True
    assert second["workspaces"]["research"]["title"] == "Research v2"
    assert second["revision"] != first_rev
    assert second["history_depth"] == 1

    # A malformed save keeps the last-good snapshot and returns actionable placeholders.
    path.write_text("[workspaces.execution\ntitle = ", encoding="utf-8")
    broken = store.snapshot()
    assert broken["ok"] is False
    assert broken["stale"] is True
    assert broken["workspaces"]["research"]["title"] == "Research v2"
    assert broken["revision"] == second["revision"]
    assert broken["errors"] and broken["errors"][0]["message"]
    assert broken["placeholders"]
    placeholder = broken["placeholders"][0]
    assert placeholder["title"] and placeholder["message"] and placeholder["action"]

    # Undo restores the previous valid snapshot (and ignores the undone file bytes).
    undone = store.undo()
    assert undone["undone"] is True
    assert undone["ok"] is True
    assert undone["workspaces"]["research"]["title"] == "Research"
    assert undone["revision"] == first_rev
    # The live cfg follows the last-good snapshot so kind guards stay authoritative.
    assert store.snapshot()["workspaces"]["research"]["title"] == "Research"


def test_workspace_store_invalid_initial_file_falls_back_without_crashing(tmp_path: Path) -> None:
    path = tmp_path / "broken.toml"
    path.write_text("[workspaces.execution\ntitle = ", encoding="utf-8")
    cfg = BoardConfig(config_path=path)
    store = WorkspaceStore(cfg)
    snap = store.snapshot()
    assert snap["ok"] is False
    assert snap["stale"] is True
    assert "execution" in snap["workspaces"]
    assert "strategy" in snap["workspaces"]
    assert snap["placeholders"]


def test_workspace_http_endpoints_reload_undo_and_stale_revision(tmp_path: Path) -> None:
    path = _write_cfg(tmp_path, VALID_CONFIG)
    cfg = _demo_cfg(tmp_path, path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    resp = client.get("/api/workspaces")
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    body = resp.json()
    assert body["ok"] is True
    assert body["workspaces"]["research"]["kind"] == "strategy"
    rev1 = body["revision"]

    # Stale expected_revision fails safely with 409.
    stale = client.post("/api/workspaces/reload", json={"expected_revision": "deadbeefdeadbeef"})
    assert stale.status_code == 409
    assert stale.json()["error"] == "stale_revision"
    assert stale.json()["workspaces"]["ok"] is True

    # A valid edit is reloaded without restarting the app.
    path.write_text(VALID_CONFIG.replace('title = "Research"', 'title = "Research API"'), encoding="utf-8")
    # The file already changed, so a client still expecting rev1 gets a stale conflict.
    stale_edit = client.post("/api/workspaces/reload", json={"expected_revision": rev1})
    assert stale_edit.status_code == 409
    assert stale_edit.json()["current_revision"] != rev1
    reloaded = client.post("/api/workspaces/reload")
    assert reloaded.status_code == 200
    assert reloaded.json()["ok"] is True
    assert reloaded.json()["workspaces"]["research"]["title"] == "Research API"
    rev2 = reloaded.json()["revision"]
    assert rev2 != rev1

    # An invalid save returns last-good placeholders over HTTP.
    path.write_text("[workspaces.execution\ntitle = ", encoding="utf-8")
    broken = client.get("/api/workspaces").json()
    assert broken["ok"] is False
    assert broken["stale"] is True
    assert broken["workspaces"]["research"]["title"] == "Research API"
    assert broken["placeholders"]

    undone = client.post("/api/workspaces/undo", json={"expected_revision": rev2})
    assert undone.status_code == 200
    assert undone.json()["undone"] is True
    assert undone.json()["workspaces"]["research"]["title"] == "Research"


def test_authoritative_kind_resolution_and_conflict_fail_closed() -> None:
    cfg = BoardConfig()
    assert normalize_participant_kind(" Strategy ") == "strategy"
    assert normalize_participant_kind("execution") == "execution"
    assert normalize_participant_kind("bogus") is None
    assert normalize_participant_kind(None) is None

    from amaryl.config import ParticipantConfig

    cfg.participants = {
        "atlas": ParticipantConfig(id="atlas", kind="execution", lead="atlas", target="atlas", aliases=["atlas-alias"]),
        "analyst": ParticipantConfig(id="analyst", kind="strategy", lead="analyst", target="analyst"),
        "conflict": ParticipantConfig(id="conflict", kind="strategy", lead="conflict"),
    }
    cfg.target_kinds = {"atlas": "execution", "analyst": "strategy", "conflict": "execution"}
    assert resolve_target_kind(cfg, "atlas") == "execution"
    assert resolve_target_kind(cfg, "atlas-alias") == "execution"
    assert resolve_target_kind(cfg, "analyst") == "strategy"
    # Conflicting records fail closed to strategy, never elevated to execution.
    assert resolve_target_kind(cfg, "conflict") == "strategy"
    assert is_strategy_target(cfg, "analyst") is True
    assert is_strategy_target(cfg, "atlas") is False
    assert resolve_target_kind(cfg, "unknown") == ""

    assert_execution_target_allowed(cfg, "atlas", action="prompt")
    with pytest.raises(StrategyTargetError):
        assert_execution_target_allowed(cfg, "analyst", action="prompt")

    record = participant_record(cfg, "analyst")
    assert record["kind"] == "strategy"
    assert record["id"] == "analyst"

    row = annotate_target_kind(cfg, {"target_name": "analyst", "state": "idle"})
    assert row["kind"] == "strategy"
    assert row["state"] == "idle"
    assert annotate_target_kind(cfg, {"target_name": "unknown"})["kind"] == "execution"


def _guard_cfg(tmp_path: Path) -> tuple[BoardConfig, Path]:
    pins = tmp_path / "pins.txt"
    pins.write_text("strategy-analyst=ses_strategy1\natlas-lead=ses_atlas1\n", encoding="utf-8")
    path = _write_cfg(tmp_path, VALID_CONFIG)
    cfg = _demo_cfg(tmp_path, path)
    cfg.web_session_pins_file = pins
    return cfg, path


def test_review_targets_annotated_with_authoritative_kind(tmp_path: Path) -> None:
    text = VALID_CONFIG + """
[participants.session-a]
kind = "strategy"
aliases = ["session-a:oc"]
"""
    path = _write_cfg(tmp_path, text)
    cfg = _demo_cfg(tmp_path, path)
    cfg.web_session_web_url = "http://127.0.0.1:4096"
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    resp = client.get("/api/review-targets")
    assert resp.status_code == 200
    rows = resp.json()["targets"]
    by_name = {row.get("target_name"): row for row in rows}
    assert by_name["session-a:oc"]["kind"] == "strategy"
    assert by_name["session-c:oc"]["kind"] == "execution"


def test_execution_actions_fail_closed_for_strategy_participants(tmp_path: Path) -> None:
    cfg, _path = _guard_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    focus = client.post("/api/focus-session", json={"target": "strategy-analyst"})
    assert focus.status_code == 403
    assert "strategy" in focus.json()["detail"].lower()

    pane = client.post("/api/pane-input/strategy-analyst", json={"text": "hello"})
    assert pane.status_code == 403

    answer = client.post(
        "/api/answer",
        json={
            "issue_id": "demo-g1",
            "body": "nudge",
            "mode": "n",
            "lead": "strategy-analyst",
            "challenge_id": "not-needed-guard-first",
        },
    )
    assert answer.status_code == 403

    action = client.post(
        "/api/beads/demo-g1/action",
        json={
            "action": "dispatch_to_lead",
            "lead": "strategy-analyst",
            "challenge_id": "not-needed-guard-first",
        },
    )
    assert action.status_code == 403

    pair = client.post(
        "/api/pair-launch",
        json={"target": "strategy-analyst", "challenge_id": "not-needed-guard-first"},
    )
    assert pair.status_code == 403

    review = client.post(
        "/api/review-request",
        json={"target": "strategy-analyst", "challenge_id": "not-needed-guard-first"},
    )
    assert review.status_code == 403

    agy = client.post("/api/agy/sessions/strategy-analyst/prompt", json={"text": "hello"})
    assert agy.status_code == 403
    agy_switch = client.post(
        "/api/agy/sessions/strategy-analyst/switch", json={"session_id": "ses_other"}
    )
    assert agy_switch.status_code == 403
    agy_cancel = client.post("/api/agy/sessions/strategy-analyst/cancel")
    assert agy_cancel.status_code == 403
    agy_delete = client.delete("/api/agy/sessions/strategy-analyst")
    assert agy_delete.status_code == 403

    harness = client.post(
        "/api/cf-harness/strategy-analyst/prompt", json={"prompt": "hello"}
    )
    assert harness.status_code == 403

    oc = client.post(
        "/api/opencode/sessions/ses_strategy1/prompt",
        json={"text": "hello", "challenge_id": "not-needed-guard-first"},
    )
    assert oc.status_code == 403

    # The execution participant is not refused by the guard (the action proceeds to
    # the normal path, which in demo mode does not require a real rex pane here).
    assert is_strategy_target(cfg, "atlas-lead") is False
