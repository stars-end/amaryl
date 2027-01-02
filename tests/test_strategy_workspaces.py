"""Stage 2 multi-window workspaces: declarative config, live reload, undo, and fail-closed kind guards."""

from __future__ import annotations

import asyncio
import json
import os
import re
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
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
from amaryl.strategy_handles import (
    StrategyHandleConflict,
    StrategyHandleForbidden,
    StrategyHandleGone,
    StrategyHandleInvalid,
    StrategyHandleNotFound,
    StrategyNativeError,
)
from amaryl.web.security import CallerIdentity, payload_sha256
from amaryl.web.server import create_app
from amaryl.strategy_agy_handoff import build_handoff_preview
from amaryl.web.strategy_workspaces import (
    StrategyWorkspaceError,
    StrategyWorkspaceForbidden,
    StrategyWorkspaceNotFound,
    StrategyWorkspaceService,
    StrategyWorkspaceStaleRevision,
    StrategyWorkspaceUnavailable,
    WorkspaceStore,
    discover_agy_originals,
    discover_desktop_cli_originals,
    discover_opencode_sessions,
)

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

    # A valid edit is reloaded without restarting the app. The revision check is
    # against the currently loaded revision (rev1), so a normal reload with
    # expected_revision=rev1 succeeds and loads the new file revision atomically.
    path.write_text(VALID_CONFIG.replace('title = "Research"', 'title = "Research API"'), encoding="utf-8")
    reloaded = client.post("/api/workspaces/reload", json={"expected_revision": rev1})
    assert reloaded.status_code == 200
    assert reloaded.json()["ok"] is True
    assert reloaded.json()["workspaces"]["research"]["title"] == "Research API"
    rev2 = reloaded.json()["revision"]
    assert rev2 != rev1

    # A genuinely stale revision (not the loaded one) fails with 409 and does not
    # read or apply newer disk bytes.
    path.write_text(VALID_CONFIG.replace('title = "Research"', 'title = "Research v3"'), encoding="utf-8")
    stale_again = client.post("/api/workspaces/reload", json={"expected_revision": rev1})
    assert stale_again.status_code == 409
    assert stale_again.json()["current_revision"] == rev2
    assert stale_again.json()["workspaces"]["workspaces"]["research"]["title"] == "Research API"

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
    assert undone.json()["undone_persisted"] is True
    assert undone.json()["workspaces"]["research"]["title"] == "Research"
    # Undo rewrote the broken managed tables back to the last valid snapshot, so a
    # restart (new config load) serves the undone layout instead of the broken save.
    import tomllib

    persisted = tomllib.loads(path.read_text(encoding="utf-8"))
    assert persisted["workspaces"]["research"]["title"] == "Research"
    restarted_cfg = _demo_cfg(tmp_path, path)
    restarted = TestClient(create_app(restarted_cfg, unsafe_demo_auth=True, start_poller=False))
    restarted_body = restarted.get("/api/workspaces").json()
    assert restarted_body["ok"] is True
    assert restarted_body["workspaces"]["research"]["title"] == "Research"


def test_undo_persists_atomically_preserves_unrelated_config_and_survives_restart(tmp_path: Path) -> None:
    import tomllib

    base = "# keep this comment\n" + VALID_CONFIG + '\n[board]\ntitle = "Demo Board"\n'
    path = _write_cfg(tmp_path, base)
    cfg = _demo_cfg(tmp_path, path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    first = client.get("/api/workspaces").json()
    assert first["workspaces"]["research"]["title"] == "Research"
    assert first["history_depth"] == 0

    path.write_text(base.replace('title = "Research"', 'title = "Research API"'), encoding="utf-8")
    edited = client.get("/api/workspaces").json()
    assert edited["workspaces"]["research"]["title"] == "Research API"
    assert edited["history_depth"] == 1

    undone = client.post("/api/workspaces/undo", json={"expected_revision": edited["revision"]})
    assert undone.status_code == 200
    body = undone.json()
    assert body["undone"] is True
    assert body["undone_persisted"] is True
    assert body["workspaces"]["research"]["title"] == "Research"
    assert body["history_depth"] == 0

    text = path.read_text(encoding="utf-8")
    assert "# keep this comment" in text
    assert "[board]" in text
    assert 'title = "Demo Board"' in text
    assert "Research API" not in text
    parsed = tomllib.loads(text)
    assert parsed["workspaces"]["research"]["title"] == "Research"
    assert parsed["board"]["title"] == "Demo Board"
    assert not list(tmp_path.glob(".config.toml.undo-*"))

    restarted_cfg = _demo_cfg(tmp_path, path)
    restarted = TestClient(create_app(restarted_cfg, unsafe_demo_auth=True, start_poller=False))
    restarted_body = restarted.get("/api/workspaces").json()
    assert restarted_body["ok"] is True
    assert restarted_body["workspaces"]["research"]["title"] == "Research"

    # Nothing left to undo after the persisted undo.
    empty = client.post("/api/workspaces/undo")
    assert empty.status_code == 200
    assert empty.json()["undone"] is False
    assert empty.json()["undone_persisted"] is False
    assert "warning" in empty.json()


def test_undo_falls_back_to_memory_when_config_cannot_be_written(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = _write_cfg(tmp_path, VALID_CONFIG)
    cfg = _demo_cfg(tmp_path, path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)
    assert client.get("/api/workspaces").json()["workspaces"]["research"]["title"] == "Research"

    edited_text = VALID_CONFIG.replace('title = "Research"', 'title = "Research API"')
    path.write_text(edited_text, encoding="utf-8")
    edited = client.get("/api/workspaces").json()
    assert edited["workspaces"]["research"]["title"] == "Research API"

    import amaryl.web.strategy_workspaces as workspaces_module

    def _boom(*_args: Any, **_kwargs: Any) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(workspaces_module.os, "replace", _boom)
    undone = client.post("/api/workspaces/undo", json={"expected_revision": edited["revision"]})
    assert undone.status_code == 200
    body = undone.json()
    assert body["undone"] is True
    assert body["undone_persisted"] is False
    assert "Could not persist undo" in body["warning"]
    assert body["workspaces"]["research"]["title"] == "Research"
    # The file was left untouched and no temp file leaked.
    assert path.read_text(encoding="utf-8") == edited_text
    assert not list(tmp_path.glob(".config.toml.undo-*"))

    # An invalid save while undo is in-memory still recovers once the file is fixed
    # back to bytes the server saw before (no stuck "undone hash" error state).
    path.write_text("[workspaces.execution\ntitle = ", encoding="utf-8")
    broken = client.get("/api/workspaces").json()
    assert broken["ok"] is False
    assert broken["errors"]
    path.write_text(edited_text, encoding="utf-8")
    fixed = client.get("/api/workspaces").json()
    assert fixed["ok"] is True
    assert fixed["errors"] == []
    assert fixed["workspaces"]["research"]["title"] == "Research API"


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
    agy_retry = client.post("/api/agy/sessions/strategy-analyst/retry")
    assert agy_retry.status_code == 403
    agy_cancel = client.post("/api/agy/sessions/strategy-analyst/cancel")
    assert agy_cancel.status_code == 403
    agy_config = client.patch(
        "/api/agy/sessions/strategy-analyst/config",
        json={"config_id": "model", "value": "test-model"},
    )
    assert agy_config.status_code == 403
    agy_carryover = client.delete("/api/agy/sessions/strategy-analyst/carryover")
    assert agy_carryover.status_code == 403
    agy_delete = client.delete("/api/agy/sessions/strategy-analyst")
    assert agy_delete.status_code == 403

    harness = client.post(
        "/api/cf-harness/strategy-analyst/prompt", json={"prompt": "hello"}
    )
    assert harness.status_code == 403
    harness_save = client.post(
        "/api/cf-harness/strategy-analyst/snippets",
        json={"name": "snippet", "description": "d", "code": "print(1)"},
    )
    assert harness_save.status_code == 403
    harness_run = client.post(
        "/api/cf-harness/strategy-analyst/snippets/run",
        json={"name": "snippet", "input": {}},
    )
    assert harness_run.status_code == 403

    oc = client.post(
        "/api/opencode/sessions/ses_strategy1/prompt",
        json={"text": "hello", "challenge_id": "not-needed-guard-first"},
    )
    assert oc.status_code == 403
    oc_abort = client.post("/api/opencode/sessions/ses_strategy1/abort", json={})
    assert oc_abort.status_code == 403
    oc_permission = client.post(
        "/api/opencode/sessions/ses_strategy1/permission/perm_fixture",
        json={"decision": "once"},
    )
    assert oc_permission.status_code == 403

    # The execution participant is not refused by the guard (the action proceeds to
    # the normal path, which in demo mode does not require a real rex pane here).
    assert is_strategy_target(cfg, "atlas-lead") is False


def test_workspace_config_cannot_elevate_strategy_kind_and_no_pin_route(tmp_path: Path) -> None:
    text = VALID_CONFIG.replace(
        '[targets.strategy-analyst]\nkind = "strategy"',
        '[targets.strategy-analyst]\nkind = "execution"',
    ) + """
[workspaces.execution-lab]
title = "Execution Lab"
kind = "execution"
order = 5

[[workspaces.execution-lab.panels]]
id = "strategy-sessions"
kind = "sessions"
target = "strategy-analyst"
order = 0
"""
    path = _write_cfg(tmp_path, text)
    cfg = _demo_cfg(tmp_path, path)
    pins = tmp_path / "pins.txt"
    pins.write_text("strategy-analyst=ses_strategy1\n", encoding="utf-8")
    cfg.web_session_pins_file = pins
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    snap = client.get("/api/workspaces").json()
    assert snap["ok"] is True
    assert snap["workspaces"]["execution-lab"]["kind"] == "execution"
    # A workspace panel naming a strategy participant, plus a conflicting [targets.*]
    # table, still fails closed to strategy and cannot elevate execution actions.
    assert resolve_target_kind(cfg, "strategy-analyst") == "strategy"
    focus = client.post("/api/focus-session", json={"target": "strategy-analyst"})
    assert focus.status_code == 403

    # There is no HTTP route that mutates session pins; unknown pin paths stay unmounted.
    for method, route in (
        ("post", "/api/pins"),
        ("put", "/api/session-pins"),
        ("post", "/api/pins/ses_strategy1"),
    ):
        resp = getattr(client, method)(route, json={"target": "strategy-analyst"})
        assert resp.status_code in (404, 405)


def test_workspace_config_rejects_case_duplicate_targets_and_validation_gaps(tmp_path: Path) -> None:
    cases = [
        # case-duplicate [targets.*] keys
        """
[targets.Atlas]
kind = "execution"
[targets.atlas]
kind = "strategy"
""",
        # dict-form panel value must be a table
        """
[workspaces.execution.panels]
foo = "not-a-table"
""",
        # dict-form panel inner id must not override/conflict with its key
        """
[workspaces.execution.panels]
foo = { id = "bar", kind = "sessions" }
""",
        # boolean order is not an integer
        """
[[workspaces.execution.panels]]
id = "p1"
kind = "sessions"
order = true
""",
        # WorkspaceConfig.kind is validated
        """
[workspaces.custom]
title = "Custom"
kind = "bogus"
""",
        # a panel cannot belong to a second group via panel.group
        """
[[workspaces.execution.panels]]
id = "p1"
kind = "sessions"
group = "g2"

[groups.g1]
title = "G1"
panels = ["p1"]

[groups.g2]
title = "G2"
""",
    ]
    for index, text in enumerate(cases):
        path = tmp_path / f"gap-{index}.toml"
        path.write_text(text, encoding="utf-8")
        with pytest.raises(Exception):
            load_config(path, demo=True)

    # Explicit order = 0 on a later panel is preserved (not treated as falsy index).
    path = _write_cfg(
        tmp_path,
        """
[[workspaces.execution.panels]]
id = "first"
kind = "sessions"
order = 1

[[workspaces.execution.panels]]
id = "second"
kind = "sessions"
order = 0
""",
    )
    cfg = load_config(path, demo=True)
    panels = cfg.workspaces["execution"].panels
    assert [(p.id, p.order) for p in panels] == [("first", 1), ("second", 0)]


def test_participant_record_conflict_fails_closed() -> None:
    from amaryl.config import ParticipantConfig

    cfg = BoardConfig()
    cfg.participants = {
        "one": ParticipantConfig(id="one", kind="execution", aliases=["shared"]),
        "two": ParticipantConfig(id="two", kind="strategy", aliases=["shared"]),
    }
    assert participant_record(cfg, "shared")["kind"] == "strategy"
    assert resolve_target_kind(cfg, "shared") == "strategy"


def test_workspace_store_seed_error_recovery_and_path_redaction(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from amaryl.config import ParticipantConfig

    # A broken initial file keeps startup participants/targets in the fallback.
    path = tmp_path / "broken.toml"
    path.write_text("[workspaces.execution\ntitle = ", encoding="utf-8")
    cfg = BoardConfig(config_path=path)
    cfg.participants = {"strategy-analyst": ParticipantConfig(id="strategy-analyst", kind="strategy")}
    cfg.target_kinds = {"strategy-analyst": "strategy"}
    store = WorkspaceStore(cfg)
    snap = store.snapshot()
    assert snap["ok"] is False
    assert snap["stale"] is True
    assert "strategy-analyst" in snap["participants"]
    assert snap["targets"]["strategy-analyst"]["kind"] == "strategy"
    assert snap["config_path"] == "broken.toml"
    assert snap["errors"][0]["path"] == "broken.toml"
    assert snap["placeholders"][0]["path"] == "broken.toml"
    assert str(tmp_path) not in str(snap)

    # A transient OSError clears the raw hash so identical bytes recover cleanly.
    good_path = _write_cfg(tmp_path, VALID_CONFIG)
    good_cfg = _demo_cfg(tmp_path, good_path)
    good_store = WorkspaceStore(good_cfg)
    assert good_store.snapshot()["ok"] is True
    original_read = Path.read_bytes

    def _boom(self: Path) -> bytes:
        raise OSError("transient read failure")

    monkeypatch.setattr(Path, "read_bytes", _boom)
    unreadable = good_store.snapshot()
    assert unreadable["ok"] is False
    assert unreadable["errors"][0]["code"] == "config_unreadable"
    assert str(tmp_path) not in str(unreadable)
    monkeypatch.setattr(Path, "read_bytes", original_read)
    recovered = good_store.snapshot()
    assert recovered["ok"] is True
    assert recovered["errors"] == []


def test_workspace_reload_and_undo_atomic_revision_and_concurrent_undo(tmp_path: Path) -> None:
    from concurrent.futures import ThreadPoolExecutor

    path = _write_cfg(tmp_path, VALID_CONFIG)
    cfg = _demo_cfg(tmp_path, path)
    store = WorkspaceStore(cfg)
    rev1 = store.snapshot()["revision"]

    path.write_text(VALID_CONFIG.replace('title = "Research"', 'title = "Research v2"'), encoding="utf-8")
    rev2 = store.snapshot()["revision"]
    path.write_text(VALID_CONFIG.replace('title = "Research"', 'title = "Research v3"'), encoding="utf-8")
    rev3 = store.snapshot()["revision"]
    assert len({rev1, rev2, rev3}) == 3

    # Stale reload does not read/apply newer disk bytes and leaves loaded state alone.
    path.write_text(VALID_CONFIG.replace('title = "Research"', 'title = "Research v4"'), encoding="utf-8")
    stale_payload, applied = store.reload("deadbeefdeadbeef")
    assert applied is False
    assert stale_payload["revision"] == rev3
    assert stale_payload["workspaces"]["research"]["title"] == "Research v3"
    fresh_payload, applied = store.reload(rev3)
    assert applied is True
    assert fresh_payload["workspaces"]["research"]["title"] == "Research v4"
    rev4 = fresh_payload["revision"]

    # Stale undo does not mutate cfg or pop history.
    stale_undo, applied = store.try_undo("deadbeefdeadbeef")
    assert applied is False
    assert stale_undo["revision"] == rev4
    assert stale_undo["history_depth"] == 3
    assert store.snapshot()["history_depth"] == 3

    # Concurrent undo calls with the same expected revision: exactly one applies.
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: store.try_undo(rev4), range(2)))
    assert sorted(applied for _, applied in results) == [False, True]
    assert store.snapshot()["history_depth"] == 2


def test_gate_and_agy_and_alias_guards_fail_closed(tmp_path: Path) -> None:
    pins = tmp_path / "pins.txt"
    pins.write_text("strategy-analyst=ses_strategy1\natlas-lead=ses_atlas1\n", encoding="utf-8")
    text = VALID_CONFIG + """
[participants.strategy-ui]
kind = "strategy"
aliases = ["session-a"]
"""
    path = _write_cfg(tmp_path, text)
    cfg = _demo_cfg(tmp_path, path)
    cfg.web_session_pins_file = pins
    cfg.web_session_web_url = "http://127.0.0.1:4096"
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    app.state.poller.queue_snapshot = {
        "items": [
            {"id": "gate-1", "section": "NEEDS YOU", "lead": "strategy-analyst"},
            {"id": "gate-wait", "section": "WAITING", "lead": "strategy-analyst"},
        ],
        "counts": {},
        "intents": [],
        "alerts": [],
    }

    answer = client.post(
        "/api/answer",
        json={"issue_id": "gate-1", "body": "nudge", "mode": "a", "lead": "", "challenge_id": "x"},
    )
    assert answer.status_code == 403
    question = client.post("/api/question", json={"issue_id": "gate-1", "body": "question"})
    assert question.status_code == 403
    deliver = client.post("/api/deliver", json={"issue_id": "gate-wait"})
    assert deliver.status_code == 403

    agy_create = client.post(
        "/api/agy/sessions", json={"cwd": str(tmp_path), "label": "strategy-analyst", "prompt": "hi"}
    )
    assert agy_create.status_code == 403

    # Canonical alias resolved from inventory: the raw request target does not match the
    # strategy participant, but the inventory row's window_label alias does.
    focus = client.post("/api/focus-session", json={"target": "session-a:oc"})
    assert focus.status_code == 403
    pane = client.post("/api/pane-input/session-a:oc", json={"text": "hi"})
    assert pane.status_code == 403

    # Fresh OpenCode session resolution populates review targets from the inventory
    # (no pin for ses_demo_a) and checks all candidate identifiers on the matching row.
    oc = client.post(
        "/api/opencode/sessions/ses_demo_a/prompt",
        json={"text": "hi", "challenge_id": "x"},
    )
    assert oc.status_code == 403


def test_acp_daemon_schedule_and_prompt_fail_closed_for_strategy(tmp_path: Path) -> None:
    from amaryl.acp_daemon import create_acp_app

    cfg, _path = _guard_cfg(tmp_path)
    app = create_acp_app(cfg)
    client = TestClient(app)
    prompt = client.post("/sessions/strategy-analyst/prompt", json={"text": "hello"})
    assert prompt.status_code == 403
    prompt_alias = client.post("/sessions/analyst/prompt", json={"text": "hello"})
    assert prompt_alias.status_code == 403
    schedule = client.post(
        "/schedules",
        json={
            "target": "strategy-analyst",
            "prompt": "hello",
            "kind": "once",
            "spec": "2099-01-01T00:00:00Z",
        },
    )
    assert schedule.status_code == 403


# -- Paired Strategy opaque-handle HTTP routes --------------------------------


def _strategy_client(tmp_path: Path) -> tuple[Any, TestClient]:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    return app, TestClient(app)


def _signed_post(
    client: TestClient,
    method: str,
    path: str,
    *,
    action: str,
    issue_id: str,
    body: dict[str, Any] | None = None,
    params: dict[str, Any] | None = None,
    webauthn: dict[str, Any] | None = None,
) -> Any:
    """Issue a bound WebAuthn challenge for a mutating Strategy route and call it."""
    payload = dict(body or {})
    digest = payload_sha256(
        {k: v for k, v in payload.items() if k not in ("challenge_id", "webauthn")}
    )
    ch = client.post(
        "/api/auth/challenge",
        json={"action": action, "issue_id": issue_id, "payload_sha256": digest},
    )
    assert ch.status_code == 200, ch.text
    cid = str(ch.json()["challenge_id"])
    json_body = {**payload, "challenge_id": cid}
    if webauthn is not None:
        json_body["webauthn"] = webauthn
    return client.request(
        method,
        path,
        json=json_body,
        params=params,
    )


def test_strategy_handle_routes_require_caller_auth(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    client = TestClient(app)

    assert client.get("/api/strategy/workspaces").status_code == 403
    assert client.post("/api/strategy/workspaces/select", json={"project": "amaryl"}).status_code == 403
    assert client.get("/api/strategy/sessions/sh_demo/messages").status_code == 403
    assert client.post("/api/strategy/sessions/sh_demo/prompt", json={"text": "hi"}).status_code == 403
    assert client.post("/api/strategy/sessions/sh_demo/abort").status_code == 403
    assert client.get("/api/strategy/sessions/sh_demo/events").status_code == 403
    assert client.get("/api/strategy/handoffs/hk_demo/snapshot").status_code == 403
    assert client.post("/api/strategy/handoffs/hk_demo/prompt", json={"text": "hi"}).status_code == 403
    assert client.post("/api/strategy/handoffs/preview", json={}).status_code == 403
    assert client.post("/api/strategy/handoffs/confirm", json={}).status_code == 403


def test_strategy_workspace_snapshot_is_handle_only_and_no_store(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    resp = client.get("/api/strategy/workspaces")
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    body = resp.json()
    assert body["ok"] is True
    text = resp.text
    assert "raw_session_id" not in text
    assert "session_id" not in text
    assert "ses_" not in text
    assert str(tmp_path) not in text


def test_strategy_workspace_routes_call_service_and_parse_args(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    calls: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

    def fake(name: str):
        def fn(*args: Any, **kwargs: Any) -> dict[str, Any]:
            calls.append((name, args, kwargs))
            return {"ok": True, "route": name}

        return fn

    for method_name in (
        "snapshot",
        "select_project",
        "add_shortcut",
        "remove_shortcut",
        "set_preferred",
        "register_original",
        "list_originals",
        "scan_originals",
        "preview_import",
        "confirm_import",
        "cancel_import",
        "unlink",
        "replace_setup",
        "preview_share",
        "confirm_share",
        "read_share",
    ):
        setattr(service, method_name, fake(method_name))

    def check(resp: Any, name: str) -> tuple[tuple[Any, ...], dict[str, Any]]:
        assert resp.status_code == 200, resp.text
        assert resp.headers.get("cache-control") == "private, no-store"
        assert resp.json() == {"ok": True, "route": name}
        assert calls[-1][0] == name
        return calls[-1][1], calls[-1][2]

    args, kwargs = check(client.get("/api/strategy/workspaces"), "snapshot")
    assert args == ()
    assert kwargs == {}

    args, kwargs = check(
        _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/select",
            action="strategy_workspace_select",
            issue_id="amaryl",
            body={"project": "amaryl", "expected_revision": "rev1"},
        ),
        "select_project",
    )
    assert args == ("amaryl",)
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    args, kwargs = check(
        _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/shortcuts",
            action="strategy_workspace_add_shortcut",
            issue_id="amaryl",
            body={
                "project": "amaryl",
                "client": "opencode",
                "original_handle": "oh_1",
                "expected_revision": "rev1",
                "title": "Lab",
            },
        ),
        "add_shortcut",
    )
    assert args == ("amaryl", "opencode", "oh_1")
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["title"] == "Lab"
    assert kwargs["principal"]

    args, kwargs = check(
        _signed_post(
            client,
            "DELETE",
            "/api/strategy/workspaces/shortcuts/sc_1",
            action="strategy_workspace_remove_shortcut",
            issue_id="sc_1",
            body={"project": "amaryl", "expected_revision": "rev1", "shortcut_id": "sc_1"},
        ),
        "remove_shortcut",
    )
    assert args == ("amaryl", "sc_1")
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    args, kwargs = check(
        _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/preferred",
            action="strategy_workspace_preferred",
            issue_id="amaryl",
            body={
                "project": "amaryl",
                "client": "agy",
                "session_handle": "sh_1",
                "expected_revision": "rev1",
            },
        ),
        "set_preferred",
    )
    assert args == ("amaryl", "agy", "sh_1")
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    register = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/originals",
        action="strategy_workspace_register_original",
        issue_id="amaryl",
        body={
            "client": "opencode",
            "app": "amaryl",
            "raw_session_id": "ses_native123",
            "title": "Original",
            "directory": "/home/yourname/secret/project",
            "target_name": "strategy-analyst",
            "upstream_ref": "up_1",
            "host": "host-a",
            "source_thread": {"kind": "thread"},
            "project": "amaryl",
            "verified": False,
            "eligible": False,
            "reason": "manual",
        },
    )
    assert register.status_code == 403
    assert register.headers.get("cache-control") == "private, no-store"
    register_body = register.json()
    assert register_body["ok"] is False
    assert register_body["error"] == "forbidden"
    assert "server-side" in register_body["message"].lower()
    assert "ses_native123" not in register.text
    assert "/home/yourname/secret" not in register.text
    assert all(name != "register_original" for name, _args, _kwargs in calls)

    args, kwargs = check(
        client.get("/api/strategy/workspaces/originals", params={"client": "opencode", "project": "amaryl"}),
        "list_originals",
    )
    assert args == ()
    assert kwargs == {"client": "opencode", "project": "amaryl"}

    args, kwargs = check(
        _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/originals/scan",
            action="strategy_workspace_scan_originals",
            issue_id="amaryl",
            body={"client": "opencode", "project": "amaryl"},
        ),
        "scan_originals",
    )
    assert args == ()
    assert kwargs == {"client": "opencode", "project": "amaryl"}

    args, kwargs = check(
        _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/import/preview",
            action="strategy_workspace_import_preview",
            issue_id="oh_1",
            body={
                "original_handle": "oh_1",
                "project": "amaryl",
                "client": "opencode",
                "expected_revision": "rev1",
                "replace": True,
            },
        ),
        "preview_import",
    )
    assert args == ("oh_1",)
    assert kwargs["project"] == "amaryl"
    assert kwargs["client"] == "opencode"
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["replace"] is True
    assert kwargs["principal"]

    confirm = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/import/confirm",
        action="strategy_workspace_import_confirm",
        issue_id="hk_1",
        body={
            "handoff_key": "hk_1",
            "expected_revision": "rev1",
            "target_name": "strategy-analyst",
            "native_session_id": "ses_native123",
            "replace": True,
        },
    )
    args, kwargs = check(confirm, "confirm_import")
    assert args == ("hk_1",)
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["replace"] is True
    assert kwargs["principal"]
    # Browser-supplied native locators are never forwarded to the service.
    assert "target_name" not in kwargs
    assert "native_session_id" not in kwargs
    assert "ses_native123" not in confirm.text

    args, kwargs = check(
        _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/import/cancel",
            action="strategy_workspace_import_cancel",
            issue_id="hk_1",
            body={"handoff_key": "hk_1", "expected_revision": "rev1"},
        ),
        "cancel_import",
    )
    assert args == ("hk_1",)
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    args, kwargs = check(
        _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/unlink",
            action="strategy_workspace_unlink",
            issue_id="amaryl",
            body={"project": "amaryl", "client": "opencode", "expected_revision": "rev1"},
        ),
        "unlink",
    )
    assert args == ("amaryl", "opencode")
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    replace = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/replace",
        action="strategy_workspace_replace",
        issue_id="amaryl",
        body={
            "project": "amaryl",
            "client": "opencode",
            "original_handle": "oh_1",
            "handoff_key": "hk_1",
            "confirm": True,
            "expected_revision": "rev1",
            "expected_session_handle": "sh_1",
            "target_name": "strategy-analyst",
            "native_session_id": "ses_native123",
        },
    )
    args, kwargs = check(replace, "replace_setup")
    assert args == ("amaryl", "opencode")
    assert kwargs["original_handle"] == "oh_1"
    assert kwargs["handoff_key"] == "hk_1"
    assert kwargs["confirm"] is True
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["expected_session_handle"] == "sh_1"
    assert kwargs["principal"]
    # Browser-supplied native locators are never forwarded to the service.
    assert "target_name" not in kwargs
    assert "native_session_id" not in kwargs
    assert "ses_native123" not in replace.text

    args, kwargs = check(
        _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/share/preview",
            action="strategy_workspace_share_preview",
            issue_id="amaryl",
            body={
                "project": "amaryl",
                "client": "opencode",
                "finding": "finding text",
                "recipients": ["alpha", "beta"],
                "artifact_id": "art_1",
                "topic_id": "topic-1",
                "position": "amend",
                "model": "gpt-test",
                "sender_role": "astra-opencode",
                "app": "opencode-desktop",
                "expected_revision": "rev1",
            },
        ),
        "preview_share",
    )
    assert args == ()
    assert kwargs["project"] == "amaryl"
    assert kwargs["client"] == "opencode"
    assert kwargs["finding"] == "finding text"
    assert kwargs["recipients"] == ["alpha", "beta"]
    assert kwargs["artifact_id"] == "art_1"
    assert kwargs["topic_id"] == "topic-1"
    assert kwargs["position"] == "amend"
    assert kwargs["model"] == "gpt-test"
    assert kwargs["sender_role"] == "astra-opencode"
    assert kwargs["app"] == "opencode-desktop"
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    args, kwargs = check(client.get("/api/strategy/workspaces/share/sk_1"), "read_share")
    assert args == ("sk_1",)
    assert kwargs["principal"]

    args, kwargs = check(
        _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/share/confirm",
            action="strategy_workspace_share_confirm",
            issue_id="sk_1",
            body={"share_key": "sk_1", "consent": True, "expected_revision": "rev1"},
        ),
        "confirm_share",
    )
    assert args == ("sk_1",)
    assert kwargs["consent"] is True
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    args, kwargs = check(
        _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/share/confirm",
            action="strategy_workspace_share_confirm",
            issue_id="sk_1",
            body={"share_key": "sk_1", "consent": "yes"},
        ),
        "confirm_share",
    )
    assert args == ("sk_1",)
    assert kwargs["consent"] is False


def test_strategy_session_handle_routes_call_service(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    calls: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

    def fake(name: str, payload: dict[str, Any]):
        def fn(*args: Any, **kwargs: Any) -> dict[str, Any]:
            calls.append((name, args, kwargs))
            return payload

        return fn

    service.read_session = fake(
        "read_session", {"ok": True, "session_handle": "sh_demo", "messages": [], "next_cursor": ""}
    )
    service.send_prompt = fake("send_prompt", {"ok": True, "session_handle": "sh_demo", "state": "working"})
    service.cancel_session = fake("cancel_session", {"ok": True, "session_handle": "sh_demo", "state": "idle"})
    service.read_assets = fake("read_assets", {"ok": True, "session_handle": "sh_demo", "assets": []})
    service.fetch_asset = fake("fetch_asset", {"content": b"PNGDATA", "mime": "image/png"})
    service.reply_permission = fake("reply_permission", {"ok": True, "session_handle": "sh_demo"})
    service.agy_snapshot = fake("agy_snapshot", {"ok": True, "handoff_key": "hk_1", "messages": []})
    service.agy_prompt = fake("agy_prompt", {"ok": True, "handoff_key": "hk_1", "state": "working"})

    resp = client.get("/api/strategy/sessions/sh_demo/messages", params={"limit": 25, "cursor": "c1"})
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    assert resp.json()["session_handle"] == "sh_demo"
    assert "ses_" not in resp.text
    name, args, kwargs = calls[-1]
    assert name == "read_session"
    assert args == ("sh_demo",)
    assert kwargs["limit"] == 25
    assert kwargs["cursor"] == "c1"
    assert isinstance(kwargs["principal"], str) and kwargs["principal"]

    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/sessions/sh_demo/prompt",
        action="strategy_prompt",
        issue_id="sh_demo",
        body={"text": "hello", "idempotency_key": "idem-1", "delivery": "queue"},
    )
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    name, args, kwargs = calls[-1]
    assert name == "send_prompt"
    assert args == ("sh_demo", "hello")
    assert kwargs["idempotency_key"] == "idem-1"
    assert kwargs["delivery"] == "queue"
    assert kwargs["principal"]

    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/sessions/sh_demo/prompt",
        action="strategy_prompt",
        issue_id="sh_demo",
        body={"text": "again"},
    )
    assert resp.status_code == 200
    name, args, kwargs = calls[-1]
    assert name == "send_prompt"
    assert args == ("sh_demo", "again")
    assert kwargs["idempotency_key"] == ""
    assert kwargs["delivery"] == "steer"

    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/sessions/sh_demo/cancel",
        action="strategy_cancel",
        issue_id="sh_demo",
    )
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    name, args, kwargs = calls[-1]
    assert name == "cancel_session"
    assert args == ("sh_demo",)
    assert kwargs["principal"]

    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/sessions/sh_demo/abort",
        action="strategy_cancel",
        issue_id="sh_demo",
    )
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    name, args, kwargs = calls[-1]
    assert name == "cancel_session"
    assert args == ("sh_demo",)
    assert kwargs["principal"]

    resp = client.get(
        "/api/strategy/sessions/sh_demo/assets",
        params=[("type", "image"), ("type", "bogus"), ("order", "asc"), ("limit", "7"), ("cursor", "c2"), ("counts", "true")],
    )
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    name, args, kwargs = calls[-1]
    assert name == "read_assets"
    assert args == ("sh_demo",)
    assert kwargs["types"] == ("image",)
    assert kwargs["order"] == "asc"
    assert kwargs["limit"] == 7
    assert kwargs["cursor"] == "c2"
    assert kwargs["counts"] is True
    assert kwargs["principal"]

    resp = client.get("/api/strategy/sessions/sh_demo/assets/bl_1/content")
    assert resp.status_code == 200
    assert resp.content == b"PNGDATA"
    assert resp.headers["content-type"] == "image/png"
    assert resp.headers.get("cache-control") == "private, max-age=3600"
    assert resp.headers.get("x-content-type-options") == "nosniff"
    assert "sandbox" in resp.headers.get("content-security-policy", "")
    name, args, kwargs = calls[-1]
    assert name == "fetch_asset"
    assert args == ("sh_demo", "bl_1")
    assert kwargs["principal"]

    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/sessions/sh_demo/permission/pm_1",
        action="strategy_permission",
        issue_id="sh_demo:pm_1",
        body={"decision": "allow", "message": "ok"},
    )
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    name, args, kwargs = calls[-1]
    assert name == "reply_permission"
    assert args == ("sh_demo", "pm_1")
    assert kwargs["decision"] == "allow"
    assert kwargs["message"] == "ok"
    assert kwargs["principal"]

    resp = client.get("/api/strategy/handoffs/hk_1/snapshot")
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    assert resp.json()["handoff_key"] == "hk_1"
    name, args, kwargs = calls[-1]
    assert name == "agy_snapshot"
    assert args == ("hk_1",)
    assert kwargs["principal"]

    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/handoffs/hk_1/prompt",
        action="strategy_handoff_prompt",
        issue_id="hk_1",
        body={"text": "hello agy", "idempotency_key": "idem-2"},
    )
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    name, args, kwargs = calls[-1]
    assert name == "agy_prompt"
    assert args == ("hk_1", "hello agy")
    assert kwargs["idempotency_key"] == "idem-2"
    assert kwargs["principal"]


def test_strategy_session_events_streams_sse(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    captured: dict[str, Any] = {}

    def fake_context(handle: str, principal: str = "") -> tuple[dict[str, Any], dict[str, Any]]:
        captured["context_handle"] = handle
        captured["principal"] = principal
        return {}, {}

    class _FakeSessionService:
        async def stream_events(
            self,
            handle: str,
            binding: dict[str, Any],
            *,
            is_disconnected: Any = None,
            shutdown_event: Any = None,
        ) -> Any:
            captured["stream_handle"] = handle
            yield "event: ready\ndata: {\"ok\": true}\n\n"

    service._handle_context = fake_context
    service._require_session_service = lambda: _FakeSessionService()

    resp = client.get("/api/strategy/sessions/sh_demo/events")
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/event-stream")
    assert resp.headers.get("cache-control") == "no-cache"
    assert resp.headers.get("x-accel-buffering") == "no"
    assert "event: ready" in resp.text
    assert captured["context_handle"] == "sh_demo"
    assert captured["stream_handle"] == "sh_demo"
    assert isinstance(captured["principal"], str) and captured["principal"]

    def missing(handle: str, principal: str = "") -> tuple[dict[str, Any], dict[str, Any]]:
        raise StrategyHandleNotFound("Strategy session is not available.")

    service._handle_context = missing
    denied = client.get("/api/strategy/sessions/sh_missing/events")
    assert denied.status_code == 200
    assert denied.headers["content-type"].startswith("text/event-stream")
    assert denied.headers.get("cache-control") == "no-cache"
    assert "event: error" in denied.text
    assert "sh_missing" not in denied.text


@pytest.mark.parametrize(
    ("exc_factory", "expected"),
    [
        (lambda: StrategyHandleInvalid("bad ses_native123 at /home/yourname/secret/file"), 400),
        (lambda: StrategyHandleForbidden("forbidden ses_native123"), 403),
        (lambda: StrategyHandleNotFound("missing ses_native123"), 404),
        (lambda: StrategyHandleConflict("conflict ses_native123"), 409),
        (lambda: StrategyHandleGone("gone ses_native123"), 410),
        (lambda: StrategyNativeError("native failed ses_native123"), 502),
    ],
)
def test_strategy_handle_error_status_mapping_and_redaction(
    tmp_path: Path, exc_factory: Any, expected: int
) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace

    def boom(*args: Any, **kwargs: Any) -> dict[str, Any]:
        raise exc_factory()

    service.read_session = boom
    resp = client.get("/api/strategy/sessions/sh_demo/messages")
    assert resp.status_code == expected
    assert resp.headers.get("cache-control") == "private, no-store"
    body = resp.json()
    assert body["ok"] is False
    assert body["error"]["code"]
    assert body["error"]["message"]
    assert "ses_native123" not in resp.text
    assert "/home/yourname/secret" not in resp.text
    assert str(tmp_path) not in resp.text


@pytest.mark.parametrize(
    ("exc_factory", "expected", "error_code"),
    [
        (lambda: StrategyWorkspaceStaleRevision("Workspace config changed."), 409, "stale_revision"),
        (lambda: StrategyWorkspaceForbidden("Not allowed."), 403, "forbidden"),
        (lambda: StrategyWorkspaceNotFound("Not found."), 404, "not_found"),
        (lambda: StrategyWorkspaceUnavailable("Unavailable."), 503, "unavailable"),
        (
            lambda: StrategyWorkspaceError("Bad request.", status_code=400, error="bad_request"),
            400,
            "bad_request",
        ),
    ],
)
def test_strategy_workspace_error_status_mapping(
    tmp_path: Path, exc_factory: Any, expected: int, error_code: str
) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace

    def boom(*args: Any, **kwargs: Any) -> dict[str, Any]:
        raise exc_factory()

    service.select_project = boom
    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/select",
        action="strategy_workspace_select",
        issue_id="amaryl",
        body={"project": "amaryl"},
    )
    assert resp.status_code == expected
    assert resp.headers.get("cache-control") == "private, no-store"
    body = resp.json()
    assert body["ok"] is False
    assert body["error"] == error_code
    assert body["message"]
    assert "ses_native123" not in resp.text
    assert "/home/yourname/secret" not in resp.text


def test_existing_strategy_and_opencode_routes_unchanged(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    routes: dict[str, set[str]] = {}
    for route in app.routes:
        path = getattr(route, "path", "")
        methods = getattr(route, "methods", None)
        if path:
            routes.setdefault(path, set()).update(methods or ())

    for path in (
        "/api/strategy/overview",
        "/api/strategy/topics/{issue_id}",
        "/api/strategy/index",
        "/api/opencode/sessions/{session_id}/messages",
        "/api/opencode/sessions/{session_id}/prompt",
        "/api/opencode/sessions/{session_id}/abort",
        "/api/opencode/sessions/{session_id}/events",
        "/api/opencode/sessions/{session_id}/assets",
        "/api/opencode/sessions/{session_id}/assets/{blob_id}/content",
        "/api/opencode/sessions/{session_id}/permission/{perm_id}",
    ):
        assert path in routes, path
    assert "GET" in routes["/api/strategy/overview"]
    assert "GET" in routes["/api/opencode/sessions/{session_id}/messages"]
    assert "POST" in routes["/api/opencode/sessions/{session_id}/prompt"]

    assert client.post("/api/strategy/overview").status_code == 405
    assert client.post("/api/strategy/index").status_code == 405
    overview = client.get("/api/strategy/overview")
    assert overview.status_code == 200
    assert overview.headers.get("cache-control") == "private, no-store"
    assert "raw_session_id" not in overview.text


# -- Phase E: real server wiring, WebAuthn, principal isolation, lifecycle, defaults, redaction


REAL_STRATEGY_CONFIG = """
[workspaces.domain-alpha]
title = "Alpha"
kind = "strategy"
order = 0

[[workspaces.domain-alpha.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0

[participants.strategy-analyst]
kind = "strategy"
display = "Strategy Analyst"
role = "analyst"
aliases = ["opencode"]

[targets.strategy-analyst]
kind = "strategy"
"""

LAB_STRATEGY_CONFIG = """
[workspaces.lab-one]
title = "Lab One"
kind = "strategy"
order = 0

[[workspaces.lab-one.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0

[workspaces.lab-two]
title = "Lab Two"
kind = "strategy"
order = 1

[[workspaces.lab-two.panels]]
id = "strategy-decisions"
kind = "strategy-decisions"
title = "Decisions"
order = 0

[participants.strategy-analyst]
kind = "strategy"
display = "Strategy Analyst"
role = "analyst"
aliases = ["opencode"]

[participants.strategy-agy]
kind = "strategy"
display = "Strategy AGY"
role = "analyst"
aliases = ["agy"]

[targets.strategy-analyst]
kind = "strategy"

[targets.strategy-agy]
kind = "strategy"
"""

HANDLE_SHAPE = re.compile(r"^(?:sh1|hk1)_[0-9a-f]{32}$")


def _as_principal(app: Any, name: str) -> None:
    """Authenticate every request to a test app as a named principal."""
    app.state.tailscale_auth.verify_request = lambda request: CallerIdentity(
        peer_ip=name, node_key=name, user_login=name, demo=True
    )


def _opencode_session(
    *, title: str, directory: str, user_text: str, assistant_text: str
) -> dict[str, Any]:
    return {
        "title": title,
        "directory": directory,
        "messages": [
            {"id": "msg_u1", "type": "user", "text": user_text, "time": {"created": 1700000000000}},
            {
                "id": "msg_a1",
                "type": "assistant",
                "content": assistant_text,
                "time": {"created": 1700000001000},
            },
        ],
    }


def _opencode_handler(sessions: dict[str, dict[str, Any]]) -> Any:
    """Synthetic OpenCode V2 upstream over httpx.MockTransport."""
    calls: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        calls.append((request.method, path))
        if request.method == "GET" and path == "/api/session/active":
            return httpx.Response(200, json={"data": []})
        if request.method == "GET" and path.startswith("/api/session/"):
            parts = path[len("/api/session/") :].split("/")
            sid = parts[0]
            sess = sessions.get(sid)
            if len(parts) == 1:
                if sess is None:
                    return httpx.Response(404, json={"error": "not found"})
                return httpx.Response(
                    200,
                    json={
                        "id": sid,
                        "title": sess.get("title", ""),
                        "directory": sess.get("directory", ""),
                    },
                )
            if len(parts) == 2 and parts[1] == "message":
                if sess is None:
                    return httpx.Response(404, json={"error": "not found"})
                return httpx.Response(
                    200, json={"data": sess.get("messages", []), "cursor": {"next": None}}
                )
            if len(parts) == 2 and parts[1] == "permission":
                return httpx.Response(200, json={"data": []})
        return httpx.Response(404, json={"error": "not found"})

    handler.calls = calls  # type: ignore[attr-defined]
    return handler


def _seed_enrolled_webauthn(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            [
                {
                    "credential_id": "cred-alpha",
                    "public_key": "cHVibGljLWtleQ",
                    "sign_count": 1,
                    "label": "Test TouchID",
                    "created_at": "2026-12-04T00:00:00Z",
                }
            ]
        ),
        encoding="utf-8",
    )
    os.chmod(path, 0o600)


def _real_strategy_app(
    tmp_path: Path,
    monkeypatch: Any,
    *,
    sessions: dict[str, dict[str, Any]] | None = None,
    config_text: str = REAL_STRATEGY_CONFIG,
) -> tuple[Any, TestClient]:
    """Build a non-demo server wired to a real OpenCode strategy adapter + MockTransport."""
    path = tmp_path / "config.toml"
    path.write_text(config_text, encoding="utf-8")
    cfg = load_config(path)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    cfg.credential_file = tmp_path / "cred" / "board-token"
    cfg.agy_sessions_file = tmp_path / "cred" / "agy-sessions.json"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    cfg.web_session_server = "http://127.0.0.1:4096"
    cfg.web_allowed_node_keys = ["nodekey:demo"]
    cfg.agy_enabled = True
    _seed_enrolled_webauthn(cfg.web_webauthn_file)
    handler = _opencode_handler(
        sessions
        if sessions is not None
        else {
            "ses_demo1": _opencode_session(
                title="Alpha check-in",
                directory="/work/strategy/alpha",
                user_text="Alpha question",
                assistant_text="Alpha reply",
            )
        }
    )
    real_client = httpx.AsyncClient

    def factory(*args: Any, **kwargs: Any) -> Any:
        kwargs.pop("limits", None)
        kwargs.pop("transport", None)
        return real_client(transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", factory)
    import webauthn

    monkeypatch.setattr(
        webauthn,
        "verify_authentication_response",
        lambda **kwargs: SimpleNamespace(new_sign_count=2),
    )
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    app.state.tailscale_auth.verify_request = lambda request: CallerIdentity(
        peer_ip="198.51.100.10", node_key="nodekey:demo", user_login="alpha"
    )
    return app, TestClient(app)


class _FakeAgyHandoff:
    """Synthetic Antigravity handoff boundary used by workspace tests."""

    def __init__(self, handoff_key: str = "hk1_" + "a" * 32) -> None:
        self.handoff_key = handoff_key
        self.previews: list[dict[str, Any]] = []
        self.confirms: list[dict[str, Any]] = []
        self.turns: list[tuple[str, str, str]] = []
        self.snapshots: dict[str, dict[str, Any]] = {}
        self.ensure_snapshot_calls: list[str] = []
        self.ensure_snapshot_pages: list[dict[str, Any]] = []

    def preview(
        self,
        thread: Any,
        *,
        source_host: str = "",
        source_app: str = "",
        destination_target: str = "",
    ) -> dict[str, Any]:
        messages = thread.get("messages") if isinstance(thread, dict) else []
        count = len(messages) if isinstance(messages, list) else 0
        self.previews.append(
            {
                "source_host": source_host,
                "source_app": source_app,
                "destination_target": destination_target,
            }
        )
        return {
            "handoff_key": self.handoff_key,
            "source": {
                "host": source_host,
                "app": source_app,
                "title": str(thread.get("title") or "") if isinstance(thread, dict) else "",
            },
            "destination": {
                "harness": "agy-acp",
                "scope": "isolated-strategy",
                "label": "Imported",
                "imported": True,
            },
            "history": {
                "total_messages": count,
                "covered_messages": count,
                "omitted_messages": 0,
                "complete": True,
                "omitted_fields": [],
                "omissions": [],
            },
            "native_transfer": {"programmatic_import": False, "native_transfer_required": True},
            "no_sync_notice": "One-time copy only; later changes do not sync back.",
        }

    async def confirm(
        self,
        raw_preview: Any,
        *,
        source_thread: Any,
        target_name: str = "",
        native_session_id: str = "",
    ) -> dict[str, Any]:
        self.confirms.append(
            {
                "handoff_key": str(raw_preview.get("handoff_key") or "")
                if isinstance(raw_preview, dict)
                else "",
                "target_name": target_name,
                "native_session_id": native_session_id,
                "source_thread": source_thread,
            }
        )
        return {"ok": True, "imported": True}

    def snapshot(
        self, handoff_key: str, *, limit: int = 30, before: int | None = None
    ) -> dict[str, Any]:
        if handoff_key not in self.snapshots:
            raise KeyError(handoff_key)
        snap = dict(self.snapshots[handoff_key])
        messages = snap.get("messages")
        if isinstance(messages, list):
            total = len(messages)
            end = total if before is None else max(0, min(int(before), total))
            start = 0 if limit is None or limit <= 0 else max(0, end - int(limit))
            snap["messages"] = messages[start:end]
            snap["total_messages"] = total
            snap["window_offset"] = start
            snap["end_offset"] = end
            snap["has_more"] = start > 0
        return snap

    async def ensure_snapshot(
        self, handoff_key: str, *, limit: int = 30, before: int | None = None
    ) -> dict[str, Any]:
        self.ensure_snapshot_calls.append(handoff_key)
        self.ensure_snapshot_pages.append({"limit": limit, "before": before})
        return self.snapshot(handoff_key, limit=limit, before=before)

    async def send_turn(
        self, handoff_key: str, text: str, *, idempotency_key: str = ""
    ) -> dict[str, Any]:
        self.turns.append((handoff_key, text, idempotency_key))
        return {"ok": True, "handoff_key": handoff_key, "state": "working"}


MUTATING_STRATEGY_CALLS: tuple[tuple[str, str, dict[str, Any]], ...] = (
    ("POST", "/api/strategy/workspaces/select", {"project": "domain-alpha"}),
    (
        "POST",
        "/api/strategy/workspaces/shortcuts",
        {"project": "domain-alpha", "client": "opencode", "original_handle": "hk1_demo"},
    ),
    ("DELETE", "/api/strategy/workspaces/shortcuts/sh_demo", {"project": "domain-alpha"}),
    (
        "POST",
        "/api/strategy/workspaces/preferred",
        {"project": "domain-alpha", "client": "opencode", "session_handle": "sh1_demo"},
    ),
    ("POST", "/api/strategy/workspaces/originals", {"project": "domain-alpha", "client": "opencode"}),
    (
        "POST",
        "/api/strategy/workspaces/originals/scan",
        {"project": "domain-alpha", "client": "opencode"},
    ),
    (
        "POST",
        "/api/strategy/workspaces/import/preview",
        {"original_handle": "hk1_demo", "project": "domain-alpha", "client": "opencode"},
    ),
    ("POST", "/api/strategy/workspaces/import/confirm", {"handoff_key": "hk1_demo"}),
    ("POST", "/api/strategy/workspaces/import/cancel", {"handoff_key": "hk1_demo"}),
    ("POST", "/api/strategy/workspaces/unlink", {"project": "domain-alpha", "client": "opencode"}),
    (
        "POST",
        "/api/strategy/workspaces/replace",
        {"project": "domain-alpha", "client": "opencode", "confirm": True},
    ),
    (
        "POST",
        "/api/strategy/workspaces/share/preview",
        {
            "project": "domain-alpha",
            "client": "opencode",
            "finding": "Alpha finding",
            "recipients": ["beta"],
        },
    ),
    (
        "POST",
        "/api/strategy/workspaces/share/confirm",
        {"share_key": "hk1_demo", "consent": True},
    ),
    ("POST", "/api/strategy/sessions/sh1_demo/prompt", {"text": "hello"}),
    ("POST", "/api/strategy/sessions/sh1_demo/cancel", {}),
    ("POST", "/api/strategy/sessions/sh1_demo/abort", {}),
    ("POST", "/api/strategy/sessions/sh1_demo/unlink", {}),
    ("POST", "/api/strategy/sessions/sh1_demo/rotate", {}),
    ("POST", "/api/strategy/sessions/sh1_demo/revoke", {}),
    (
        "POST",
        "/api/strategy/sessions/sh1_demo/permission/pm1_demo",
        {"decision": "allow"},
    ),
    (
        "POST",
        "/api/strategy/handoffs/preview",
        {"project": "domain-alpha", "client": "opencode", "original_handle": "hk1_" + "d" * 32},
    ),
    (
        "POST",
        "/api/strategy/handoffs/confirm",
        {"project": "domain-alpha", "client": "opencode", "handoff_key": "hk1_" + "e" * 32},
    ),
    ("POST", "/api/strategy/handoffs/hk1_demo/prompt", {"text": "hello"}),
)


def test_strategy_real_server_wiring_direct_resume_and_sse_errors(
    tmp_path: Path, monkeypatch: Any
) -> None:
    app, client = _real_strategy_app(tmp_path, monkeypatch)
    with client:
        service = app.state.strategy_workspace
        assert service.session_service is not None
        handoff = app.state.strategy_agy_handoff()
        assert handoff is not None
        assert getattr(handoff, "scope", None) is not None

        snapshot = client.get("/api/strategy/workspaces")
        assert snapshot.status_code == 200
        body = snapshot.json()
        assert [row["id"] for row in body["projects"]] == ["domain-alpha"]
        assert body["projects"][0]["label"] == "Alpha"
        clients = {row["id"]: row for row in body["clients"]}
        assert clients["opencode"]["participant"] == "strategy-analyst"
        assert clients["opencode"]["display"] == "Strategy Analyst"
        assert clients["opencode"]["capability"] == "paired"
        assert clients["agy"]["capability"] == "paired"

        original = service.register_original(
            client="opencode",
            raw_session_id="ses_demo1",
            title="Alpha check-in",
            directory="/work/strategy/alpha",
            target_name="strategy-analyst",
            upstream_ref="http://127.0.0.1:4096",
            project="domain-alpha",
        )
        original_handle = original["original"]["handle"]
        preview = _signed_post(
            client,
            "POST",
            "/api/strategy/workspaces/import/preview",
            action="strategy_workspace_import_preview",
            issue_id=original_handle,
            body={
                "original_handle": original_handle,
                "project": "domain-alpha",
                "client": "opencode",
            },
            webauthn={"id": "cred-alpha"},
        )
        assert preview.status_code == 200, preview.text
        assert preview.headers.get("cache-control") == "private, no-store"
        preview_body = preview.json()
        assert preview_body["mode"] == "direct_resume"
        handle = preview_body["session_handle"]
        assert HANDLE_SHAPE.fullmatch(handle)
        for raw in ("ses_demo1", "/work/strategy/alpha", "127.0.0.1:4096"):
            assert raw not in preview.text

        read = client.get(f"/api/strategy/sessions/{handle}")
        assert read.status_code == 200, read.text
        assert read.headers.get("cache-control") == "private, no-store"
        read_body = read.json()
        assert read_body["session_handle"] == handle
        assert [m["text"] for m in read_body["messages"]] == ["Alpha question", "Alpha reply"]
        for raw in ("ses_demo1", "/work/strategy/alpha", "127.0.0.1:4096"):
            assert raw not in read.text

        events = client.get("/api/strategy/sessions/sh1_unknown/events")
        assert events.status_code == 200
        assert events.headers["content-type"].startswith("text/event-stream")
        assert "event: error" in events.text
        assert "sh1_unknown" not in events.text
        for raw in ("ses_demo1", "/work/strategy/alpha", "strategy-analyst"):
            assert raw not in events.text


def test_strategy_mutating_routes_require_webauthn_challenge(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path / "live")
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    _as_principal(app, "alpha")
    client = TestClient(app)
    assert client.get("/api/strategy/workspaces").status_code == 200
    for method, path, body in MUTATING_STRATEGY_CALLS:
        resp = client.request(method, path, json=body)
        assert resp.status_code == 403, (method, path, resp.text)
        text = resp.text.lower()
        assert "challenge" in text or "webauthn" in text

    demo_dir = tmp_path / "demo"
    demo_dir.mkdir()
    _demo_app, demo_client = _strategy_client(demo_dir)
    before = demo_client.get("/api/strategy/workspaces").json()
    invalid = demo_client.post(
        "/api/strategy/workspaces/select",
        json={"project": "domain-beta", "challenge_id": "not-a-real-challenge"},
    )
    assert invalid.status_code == 403
    assert "challenge" in invalid.text.lower() or "webauthn" in invalid.text.lower()
    after_invalid = demo_client.get("/api/strategy/workspaces").json()
    assert after_invalid["revision"] == before["revision"]
    assert after_invalid["selected_project"] == before["selected_project"]

    digest = payload_sha256({"project": "domain-alpha"})
    challenge = demo_client.post(
        "/api/auth/challenge",
        json={
            "action": "strategy_workspace_select",
            "issue_id": "domain-alpha",
            "payload_sha256": digest,
        },
    )
    assert challenge.status_code == 200
    cid = challenge.json()["challenge_id"]
    mismatch = demo_client.post(
        "/api/strategy/workspaces/select",
        json={"project": "domain-beta", "challenge_id": cid},
    )
    assert mismatch.status_code == 403
    assert "match" in mismatch.text.lower() or "challenge" in mismatch.text.lower()
    after_mismatch = demo_client.get("/api/strategy/workspaces").json()
    assert after_mismatch["revision"] == before["revision"]
    assert after_mismatch["selected_project"] == before["selected_project"]

    ok = _signed_post(
        demo_client,
        "POST",
        "/api/strategy/workspaces/select",
        action="strategy_workspace_select",
        issue_id="domain-alpha",
        body={"project": "domain-alpha"},
    )
    assert ok.status_code == 200, ok.text
    assert demo_client.get("/api/strategy/workspaces").json()["selected_project"] == "domain-alpha"


def test_strategy_cross_principal_mutations_are_forbidden(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    fake = _FakeAgyHandoff(handoff_key="hk1_" + "a" * 32)
    service._agy_handoff = fake
    service._agy_factory = None

    _as_principal(app, "alpha")
    thread = {
        "thread_id": "thread-alpha-001",
        "title": "Alpha planning",
        "messages": [
            {"role": "user", "text": "Alpha question"},
            {"role": "assistant", "text": "Alpha reply"},
        ],
    }
    registered = service.register_original(
        client="agy",
        app="antigravity-app",
        title="Alpha planning",
        host="demo-host",
        project="domain-alpha",
        source_thread=thread,
    )
    original_handle = registered["original"]["handle"]

    preview = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/import/preview",
        action="strategy_workspace_import_preview",
        issue_id=original_handle,
        body={"original_handle": original_handle, "project": "domain-alpha", "client": "agy"},
    )
    assert preview.status_code == 200, preview.text
    preview_body = preview.json()
    assert preview_body["mode"] == "handoff_preview"
    handoff_key = preview_body["handoff_key"]
    assert handoff_key == fake.handoff_key
    assert preview_body["source"]["original_handle"] == original_handle

    _as_principal(app, "beta")
    denied_confirm = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/import/confirm",
        action="strategy_workspace_import_confirm",
        issue_id=handoff_key,
        body={"handoff_key": handoff_key},
    )
    assert denied_confirm.status_code == 403, denied_confirm.text
    denied_cancel = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/import/cancel",
        action="strategy_workspace_import_cancel",
        issue_id=handoff_key,
        body={"handoff_key": handoff_key},
    )
    assert denied_cancel.status_code == 403, denied_cancel.text
    assert fake.confirms == []

    _as_principal(app, "alpha")
    confirmed = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/import/confirm",
        action="strategy_workspace_import_confirm",
        issue_id=handoff_key,
        body={"handoff_key": handoff_key},
    )
    assert confirmed.status_code == 200, confirmed.text
    confirmed_body = confirmed.json()
    assert confirmed_body["mode"] == "handoff_complete"
    assert confirmed_body["client"] == "agy"
    assert confirmed_body["setup"]["handoff_key"] == handoff_key
    assert len(fake.confirms) == 1

    _as_principal(app, "beta")
    revision = client.get("/api/strategy/workspaces").json()["revision"]
    replay = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/import/confirm",
        action="strategy_workspace_import_confirm",
        issue_id=handoff_key,
        body={"handoff_key": handoff_key},
    )
    assert replay.status_code == 403, replay.text
    unlink_denied = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/unlink",
        action="strategy_workspace_unlink",
        issue_id="domain-alpha",
        body={"project": "domain-alpha", "client": "agy"},
    )
    assert unlink_denied.status_code == 403, unlink_denied.text
    replace_key_denied = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/replace",
        action="strategy_workspace_replace",
        issue_id="domain-alpha",
        body={
            "project": "domain-alpha",
            "client": "agy",
            "handoff_key": handoff_key,
            "confirm": True,
            "expected_revision": revision,
        },
    )
    assert replace_key_denied.status_code == 403, replace_key_denied.text
    replace_original_denied = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/replace",
        action="strategy_workspace_replace",
        issue_id="domain-alpha",
        body={
            "project": "domain-alpha",
            "client": "agy",
            "original_handle": original_handle,
            "confirm": True,
            "expected_revision": revision,
        },
    )
    assert replace_original_denied.status_code == 403, replace_original_denied.text
    assert len(fake.confirms) == 1
    assert client.get(f"/api/strategy/handoffs/{handoff_key}/snapshot").status_code == 403
    assert (
        _signed_post(
            client,
            "POST",
            f"/api/strategy/handoffs/{handoff_key}/prompt",
            action="strategy_handoff_prompt",
            issue_id=handoff_key,
            body={"text": "hello"},
        ).status_code
        == 403
    )

    _as_principal(app, "alpha")
    snapshot = client.get("/api/strategy/workspaces")
    assert snapshot.status_code == 200
    alpha_project = next(row for row in snapshot.json()["projects"] if row["id"] == "domain-alpha")
    setup = alpha_project["setups"]["agy"]
    assert setup["handoff_key"] == handoff_key
    assert setup["mode"] == "handoff_complete"
    assert setup["title"] == "Alpha planning"
    assert alpha_project["authorship"] == []

    share = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/share/preview",
        action="strategy_workspace_share_preview",
        issue_id="domain-alpha",
        body={
            "project": "domain-alpha",
            "client": "agy",
            "finding": "Alpha finding",
            "recipients": ["beta"],
        },
    )
    assert share.status_code == 200, share.text
    share_key = share.json()["share_key"]
    _as_principal(app, "beta")
    denied_share = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/share/confirm",
        action="strategy_workspace_share_confirm",
        issue_id=share_key,
        body={"share_key": share_key, "consent": True},
    )
    assert denied_share.status_code == 403, denied_share.text
    _as_principal(app, "alpha")
    confirmed_share = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/share/confirm",
        action="strategy_workspace_share_confirm",
        issue_id=share_key,
        body={"share_key": share_key, "consent": True},
    )
    assert confirmed_share.status_code == 200, confirmed_share.text
    assert confirmed_share.json()["shared"] is True
    assert confirmed_share.json()["standing_subscription"] is False


def test_strategy_originals_route_rejects_browser_forged_locators(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    select = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/select",
        action="strategy_workspace_select",
        issue_id="domain-beta",
        body={"project": "domain-beta"},
    )
    assert select.status_code == 200, select.text
    before = client.get("/api/strategy/workspaces").json()
    forged = {
        "project": "domain-alpha",
        "client": "opencode",
        "title": "Forged ses_native123",
        "raw_session_id": "ses_native123",
        "raw": {
            "raw_session_id": "ses_native123",
            "directory": "/home/yourname/private/dir",
            "target_name": "strategy-analyst",
            "upstream_ref": "http://127.0.0.1:4096",
            "source_thread": {"thread_id": "thread-forged", "messages": []},
        },
        "source_thread": {"thread_id": "thread-forged", "messages": []},
        "path": "/home/yourname/private/file",
        "host": "demo-host ses_native123",
    }
    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/originals",
        action="strategy_workspace_register_original",
        issue_id="domain-alpha",
        body=forged,
    )
    assert resp.status_code == 403, resp.text
    assert resp.headers.get("cache-control") == "private, no-store"
    payload = resp.json()
    assert payload["ok"] is False
    assert payload["error"] == "forbidden"
    assert "server-side" in payload["message"].lower()
    for raw in (
        "ses_native123",
        "/home/yourname/private",
        "strategy-analyst",
        "127.0.0.1:4096",
        "thread-forged",
    ):
        assert raw not in resp.text
    assert service.list_originals()["originals"] == []
    raw_state = service.state_path.read_text(encoding="utf-8")
    state = json.loads(raw_state)
    assert state.get("originals") == {}
    for raw in ("ses_native123", "/home/yourname/private", "thread-forged"):
        assert raw not in raw_state
    assert client.get("/api/strategy/workspaces").json()["revision"] == before["revision"]


def test_strategy_session_lifecycle_routes_rotate_unlink_revoke(
    tmp_path: Path, monkeypatch: Any
) -> None:
    app, client = _real_strategy_app(tmp_path, monkeypatch)
    with client:
        service = app.state.strategy_workspace
        original = service.register_original(
            client="opencode",
            raw_session_id="ses_demo1",
            title="Alpha check-in",
            directory="/work/strategy/alpha",
            target_name="strategy-analyst",
            upstream_ref="http://127.0.0.1:4096",
            project="domain-alpha",
        )
        original_handle = original["original"]["handle"]

        def import_preview() -> Any:
            return _signed_post(
                client,
                "POST",
                "/api/strategy/workspaces/import/preview",
                action="strategy_workspace_import_preview",
                issue_id=original_handle,
                body={
                    "original_handle": original_handle,
                    "project": "domain-alpha",
                    "client": "opencode",
                },
                webauthn={"id": "cred-alpha"},
            )

        first = import_preview()
        assert first.status_code == 200, first.text
        handle = first.json()["session_handle"]
        assert HANDLE_SHAPE.fullmatch(handle)
        assert client.get(f"/api/strategy/sessions/{handle}").status_code == 200

        rotated = _signed_post(
            client,
            "POST",
            f"/api/strategy/sessions/{handle}/rotate",
            action="strategy_session_rotate",
            issue_id=handle,
            body={"operation": "read"},
            webauthn={"id": "cred-alpha"},
        )
        assert rotated.status_code == 200, rotated.text
        assert rotated.headers.get("cache-control") == "private, no-store"
        rotated_body = rotated.json()
        new_handle = rotated_body["session_handle"]
        assert new_handle != handle
        assert HANDLE_SHAPE.fullmatch(new_handle)
        assert rotated_body["previous_handle"] == handle
        assert rotated_body["state"] == "rotated"
        for raw in ("ses_demo1", "/work/strategy/alpha", "127.0.0.1:4096"):
            assert raw not in rotated.text
        assert client.get(f"/api/strategy/sessions/{handle}").status_code == 404
        assert client.get(f"/api/strategy/sessions/{new_handle}").status_code == 200

        unlinked = _signed_post(
            client,
            "POST",
            f"/api/strategy/sessions/{new_handle}/unlink",
            action="strategy_session_unlink",
            issue_id=new_handle,
            body={},
            webauthn={"id": "cred-alpha"},
        )
        assert unlinked.status_code == 200, unlinked.text
        assert unlinked.headers.get("cache-control") == "private, no-store"
        assert unlinked.json()["unlinked"] is True
        assert client.get(f"/api/strategy/sessions/{new_handle}").status_code == 404

        second = import_preview()
        assert second.status_code == 200, second.text
        handle_two = second.json()["session_handle"]
        assert HANDLE_SHAPE.fullmatch(handle_two)
        assert client.get(f"/api/strategy/sessions/{handle_two}").status_code == 200

        revoked = _signed_post(
            client,
            "POST",
            f"/api/strategy/sessions/{handle_two}/revoke",
            action="strategy_session_revoke",
            issue_id=handle_two,
            body={},
            webauthn={"id": "cred-alpha"},
        )
        assert revoked.status_code == 200, revoked.text
        assert revoked.headers.get("cache-control") == "private, no-store"
        assert revoked.json()["revoked"] is True
        assert client.get(f"/api/strategy/sessions/{handle_two}").status_code == 404

        for action, path in (
            ("strategy_session_rotate", "/api/strategy/sessions/sh1_missing/rotate"),
            ("strategy_session_unlink", "/api/strategy/sessions/sh1_missing/unlink"),
            ("strategy_session_revoke", "/api/strategy/sessions/sh1_missing/revoke"),
        ):
            missing = _signed_post(
                client,
                "POST",
                path,
                action=action,
                issue_id="sh1_missing",
                body={},
                webauthn={"id": "cred-alpha"},
            )
            assert missing.status_code == 404, missing.text
            assert missing.headers.get("cache-control") == "private, no-store"
            assert "sh1_missing" not in missing.text

        snapshot = client.get("/api/strategy/workspaces")
        assert snapshot.status_code == 200
        project = snapshot.json()["projects"][0]
        assert project["setups"]["opencode"]["session_handle"] == ""
        assert project["preferred"]["opencode"] == ""
        for raw in ("ses_demo1", "/work/strategy/alpha", "127.0.0.1:4096"):
            assert raw not in snapshot.text


def test_strategy_workspace_defaults_are_generic_and_config_driven(tmp_path: Path) -> None:
    generic = tmp_path / "generic"
    generic.mkdir()
    _generic_app, generic_client = _strategy_client(generic)
    body = generic_client.get("/api/strategy/workspaces").json()
    assert [row["id"] for row in body["projects"]] == [
        "domain-alpha",
        "domain-beta",
        "domain-gamma",
    ]
    assert [row["label"] for row in body["projects"]] == ["Alpha", "Beta", "Gamma"]
    generic_clients = {row["id"]: row for row in body["clients"]}
    assert list(generic_clients) == ["opencode", "agy"]
    assert generic_clients["opencode"]["display"] == "OpenCode"
    assert generic_clients["opencode"]["participant"] == "opencode"
    assert generic_clients["agy"]["display"] == "Antigravity"
    assert generic_clients["agy"]["participant"] == "agy"

    lab = tmp_path / "lab"
    lab.mkdir()
    path = _write_cfg(lab, LAB_STRATEGY_CONFIG)
    cfg = _demo_cfg(lab, path)
    lab_app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    lab_client = TestClient(lab_app)
    lab_body = lab_client.get("/api/strategy/workspaces").json()
    assert [row["id"] for row in lab_body["projects"]] == ["lab-one", "lab-two"]
    assert [row["label"] for row in lab_body["projects"]] == ["Lab One", "Lab Two"]
    lab_clients = {row["id"]: row for row in lab_body["clients"]}
    assert lab_clients["opencode"]["participant"] == "strategy-analyst"
    assert lab_clients["opencode"]["display"] == "Strategy Analyst"
    assert lab_clients["opencode"]["app"] == "opencode-desktop"
    assert lab_clients["agy"]["participant"] == "strategy-agy"
    assert lab_clients["agy"]["display"] == "Strategy AGY"
    assert lab_clients["agy"]["app"] == "antigravity-app"
    lab_text = json.dumps(lab_body)
    assert "domain-alpha" not in lab_text
    assert "lab-one" in lab_text and "lab-two" in lab_text


def test_strategy_redaction_helpers_and_agy_snapshot_attribution(tmp_path: Path) -> None:
    app, _client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace

    error = StrategyWorkspaceError(
        "bad ses_native123 at /home/yourname/private/x",
        payload={
            "raw": "ses_native123",
            "nested": {"path": "/home/yourname/private/x"},
            "items": ["ses_native123"],
        },
    )
    public_error = error.to_public()
    error_text = json.dumps(public_error)
    assert "ses_native123" not in error_text
    assert "/home/yourname/private" not in error_text
    assert "[redacted-session]" in error_text
    assert "[redacted-path]" in error_text
    assert set(public_error) >= {"ok", "error", "message", "raw", "nested", "items"}

    preview = {
        "source": {
            "host": "demo-host ses_native123 /home/yourname/private/x",
            "app": "antigravity-app",
            "title": "Title ses_native123",
        },
        "destination": {
            "harness": "agy-acp",
            "scope": "isolated-strategy",
            "label": "Imported",
            "imported": True,
        },
        "history": {
            "total_messages": 2,
            "covered_messages": 2,
            "omitted_messages": 0,
            "complete": True,
            "omitted_fields": [],
            "omissions": [
                {"reason": "raw ses_native123 /home/yourname/private/x"},
                {"reason": "raw ses_native123 /home/yourname/private/x"},
                {"reason": "small"},
            ],
        },
        "native_transfer": {"programmatic_import": False, "native_transfer_required": True},
        "no_sync_notice": "One-time copy only.",
    }
    original_handle = "hk1_" + "b" * 32
    public_preview = service._public_agy_preview(preview, original_handle)
    preview_text = json.dumps(public_preview)
    assert "ses_native123" not in preview_text
    assert "/home/yourname/private" not in preview_text
    assert public_preview["source"]["host"] == "demo-host [redacted-session] [redacted-path]"
    assert public_preview["source"]["title"] == "Title [redacted-session]"
    assert public_preview["source"]["original_handle"] == original_handle
    assert public_preview["source"]["kept_intact"] is True
    assert public_preview["coverage"] == {
        "total_messages": 2,
        "covered_messages": 2,
        "omitted_messages": 0,
        "complete": True,
        "omitted_fields": [],
    }
    assert public_preview["omissions"] == [
        "raw [redacted-session] [redacted-path]",
        "small",
    ]

    setup = {
        "client": "agy",
        "project": "domain-alpha",
        "title": "Title ses_native123",
        "reason": "path /home/yourname/private/x",
        "mode": "handoff_complete",
        "handoff_key": original_handle,
        "imported": True,
        "source": {
            "host": "demo-host ses_native123",
            "title": "/home/yourname/private/x",
            "original_handle": original_handle,
        },
        "coverage": {"complete": True, "note": "ses_native123"},
        "omissions": ["ses_native123", "/home/yourname/private/x"],
        "no_sync_notice": "One-time copy only.",
    }
    public_setup = service._public_setup("domain-alpha", "agy", setup)
    setup_text = json.dumps(public_setup)
    assert "ses_native123" not in setup_text
    assert "/home/yourname/private" not in setup_text
    assert public_setup["title"] == "Title [redacted-session]"
    assert public_setup["reason"] == "path [redacted-path]"
    assert public_setup["omissions"] == ["[redacted-session]", "[redacted-path]"]

    authorship = service._public_authorship(
        {
            "participant": "agy",
            "display": "Antigravity",
            "client": "agy",
            "title": "Title ses_native123",
            "session_handle": "sh1_demo",
            "replaced_at": "2026-01-01T00:00:00Z",
            "replaced_by": "ses_native123",
            "source": {"host": "/home/yourname/private/x"},
            "origin": "handoff_complete",
        }
    )
    authorship_text = json.dumps(authorship)
    assert "ses_native123" not in authorship_text
    assert "/home/yourname/private" not in authorship_text
    assert authorship["title"] == "Title [redacted-session]"
    assert authorship["replaced_by"] == "[redacted-session]"
    assert authorship["source"]["host"] == "[redacted-path]"

    snap = {
        "handoff": {
            "responding_client": "antigravity-cli",
            "responding_model": "model-demo",
        },
        "messages": [
            {"role": "assistant", "text": "Reply ses_native123 /home/yourname/private/x"}
        ],
        "title": "Title ses_native123",
        "state": "idle",
        "updated_at": "2026-01-01T00:00:00Z",
    }
    public_snapshot = service._public_agy_snapshot(original_handle, setup, snap)
    snapshot_text = json.dumps(public_snapshot)
    assert "ses_native123" not in snapshot_text
    assert "/home/yourname/private" not in snapshot_text
    assert public_snapshot["responding_client"] == "antigravity-cli"
    assert public_snapshot["responding_client"] != "antigravity-app"
    assert public_snapshot["responding_model"] == "model-demo"
    assert public_snapshot["title"] == "Title [redacted-session]"
    assert public_snapshot["messages"][0]["text"] == "Reply [redacted-session] [redacted-path]"
    assert public_snapshot["source"]["host"] == "demo-host [redacted-session]"
    assert public_snapshot["coverage"]["note"] == "[redacted-session]"
    assert public_snapshot["omissions"] == ["[redacted-session]", "[redacted-path]"]

    no_handoff = service._public_agy_snapshot(original_handle, setup, {})
    assert no_handoff["responding_client"] == ""
    assert no_handoff["responding_model"] == ""


def test_strategy_agy_snapshot_route_uses_honest_attribution_and_redacts(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    fake = _FakeAgyHandoff(handoff_key="hk1_" + "c" * 32)
    service._agy_handoff = fake
    service._agy_factory = None
    thread = {
        "thread_id": "thread-alpha-001",
        "title": "Alpha planning",
        "messages": [
            {"role": "user", "text": "Alpha question"},
            {"role": "assistant", "text": "Alpha reply"},
        ],
    }
    registered = service.register_original(
        client="agy",
        app="antigravity-app",
        title="Alpha planning",
        host="demo-host ses_native123 /home/yourname/private/x",
        project="domain-alpha",
        source_thread=thread,
    )
    original_handle = registered["original"]["handle"]
    preview = service.preview_import(
        original_handle,
        project="domain-alpha",
        client="agy",
        principal="demo",
    )
    key = preview["handoff_key"]
    assert key == fake.handoff_key
    assert "ses_native123" not in json.dumps(preview)
    assert "/home/yourname/private" not in json.dumps(preview)
    service.confirm_import(key, principal="demo")
    fake.snapshots[key] = {
        "handoff": {
            "responding_client": "antigravity-cli",
            "responding_model": "model-demo",
        },
        "messages": [
            {"role": "assistant", "text": "Reply ses_native123 /home/yourname/private/x"}
        ],
        "title": "Title ses_native123",
        "state": "idle",
        "updated_at": "2026-01-01T00:00:00Z",
    }
    resp = client.get(f"/api/strategy/handoffs/{key}/snapshot")
    assert resp.status_code == 200, resp.text
    assert resp.headers.get("cache-control") == "private, no-store"
    assert fake.ensure_snapshot_calls == [key]
    body = resp.json()
    assert body["responding_client"] == "antigravity-cli"
    assert body["responding_client"] != "antigravity-app"
    assert body["responding_model"] == "model-demo"
    assert body["title"] == "Title [redacted-session]"
    assert body["messages"][0]["text"] == "Reply [redacted-session] [redacted-path]"
    assert body["source"]["host"] == "demo-host [redacted-session] [redacted-path]"
    for raw in ("ses_native123", "/home/yourname/private"):
        assert raw not in resp.text


def test_strategy_handoff_routes_accept_only_opaque_handles(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    calls: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

    def fake(name: str):
        def fn(*args: Any, **kwargs: Any) -> dict[str, Any]:
            calls.append((name, args, kwargs))
            return {"ok": True, "route": name}

        return fn

    service.preview_handoff = fake("preview_handoff")
    service.confirm_handoff = fake("confirm_handoff")

    original_handle = "hk1_" + "d" * 32
    preview_body = {
        "original_handle": original_handle,
        "project": "domain-alpha",
        "client": "opencode",
    }
    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/handoffs/preview",
        action="strategy_handoff_preview",
        issue_id=original_handle,
        body=preview_body,
    )
    assert resp.status_code == 200, resp.text
    assert resp.headers.get("cache-control") == "private, no-store"
    assert resp.json() == {"ok": True, "route": "preview_handoff"}
    name, args, kwargs = calls[-1]
    assert name == "preview_handoff"
    assert args == ()
    assert kwargs["original_handle"] == original_handle
    assert kwargs["project"] == "domain-alpha"
    assert kwargs["client"] == "opencode"
    assert "body" not in kwargs
    assert isinstance(kwargs["principal"], str) and kwargs["principal"]

    handoff_key = "hk1_" + "e" * 32
    confirm_body = {
        "handoff_key": handoff_key,
        "project": "domain-alpha",
        "client": "opencode",
        "expected_revision": "rev1",
    }
    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/handoffs/confirm",
        action="strategy_handoff_confirm",
        issue_id=handoff_key,
        body=confirm_body,
    )
    assert resp.status_code == 200, resp.text
    assert resp.headers.get("cache-control") == "private, no-store"
    assert resp.json() == {"ok": True, "route": "confirm_handoff"}
    name, args, kwargs = calls[-1]
    assert name == "confirm_handoff"
    assert args == ()
    assert kwargs["handoff_key"] == handoff_key
    assert kwargs["project"] == "domain-alpha"
    assert kwargs["client"] == "opencode"
    assert kwargs["expected_revision"] == "rev1"
    assert "body" not in kwargs
    assert isinstance(kwargs["principal"], str) and kwargs["principal"]

    # Missing opaque handle fields are rejected before any service call.
    missing = client.post(
        "/api/strategy/handoffs/preview",
        json={"project": "domain-alpha", "client": "opencode"},
    )
    assert missing.status_code == 400
    missing_confirm = client.post(
        "/api/strategy/handoffs/confirm",
        json={"project": "domain-alpha", "client": "opencode"},
    )
    assert missing_confirm.status_code == 400


@pytest.mark.parametrize(
    ("raw_field", "raw_value"),
    [
        ("source", {"raw_session_id": "ses_demo1"}),
        ("raw_session_id", "ses_demo1"),
        ("directory", "/home/yourname/secret/project"),
        ("raw_target_name", "strategy-analyst"),
        ("upstream_ref", "http://127.0.0.1:4096"),
        ("target_name", "strategy-analyst"),
        ("native_session_id", "ses_demo1"),
        ("app", "amaryl"),
        ("account", "beta"),
        ("destination", "domain-alpha:opencode"),
        ("participant", "strategy-analyst"),
        ("title", "Alpha check-in"),
        ("host_ref", "h1_" + "a" * 32),
        ("profile", "default"),
        ("account_ref", "acct_demo"),
        ("session_handle", "sh1_" + "a" * 32),
        ("confirm", True),
        ("replace", True),
    ],
)
def test_strategy_handoff_routes_reject_browser_native_locators(
    tmp_path: Path, raw_field: str, raw_value: Any
) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    reached: list[dict[str, Any]] = []

    def fake(**kwargs: Any) -> dict[str, Any]:
        reached.append(dict(kwargs))
        return {"ok": True}

    service.preview_handoff = fake
    service.confirm_handoff = fake
    for path, field, value in (
        ("/api/strategy/handoffs/preview", "original_handle", "hk1_" + "d" * 32),
        ("/api/strategy/handoffs/confirm", "handoff_key", "hk1_" + "e" * 32),
    ):
        body = {"project": "domain-alpha", "client": "opencode", field: value, raw_field: raw_value}
        resp = client.post(path, json=body)
        assert resp.status_code == 403, (path, raw_field, resp.text)
        assert resp.headers.get("cache-control") == "private, no-store"
        assert "native locators" in resp.text.lower()
        for raw in ("ses_demo1", "/home/yourname", "127.0.0.1"):
            assert raw not in resp.text
    assert reached == []


def test_strategy_handoff_routes_derive_locators_server_side_and_account_from_principal(
    tmp_path: Path, monkeypatch: Any
) -> None:
    app, client = _real_strategy_app(tmp_path, monkeypatch)
    service = app.state.strategy_workspace
    original = service.register_original(
        client="opencode",
        raw_session_id="ses_demo1",
        title="Alpha check-in",
        directory="/work/strategy/alpha",
        target_name="strategy-analyst",
        upstream_ref="http://127.0.0.1:4096",
        project="domain-alpha",
    )
    original_handle = original["original"]["handle"]
    captured: dict[str, Any] = {}

    def fake_preview(binding: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        captured["binding"] = dict(binding)
        captured["kwargs"] = dict(kwargs)
        return {"ok": True, "mode": "handoff_preview", "handoff_key": "hk1_" + "a" * 32}

    service.session_service.preview_handoff = fake_preview
    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/handoffs/preview",
        action="strategy_handoff_preview",
        issue_id=original_handle,
        body={"original_handle": original_handle, "project": "domain-alpha", "client": "opencode"},
        webauthn={"id": "cred-alpha"},
    )
    assert resp.status_code == 200, resp.text
    assert captured["binding"]["account"] == "alpha"
    assert captured["binding"]["principal"] == "alpha"
    assert captured["kwargs"]["raw_session_id"] == "ses_demo1"
    assert captured["kwargs"]["directory"] == "/work/strategy/alpha"
    assert captured["kwargs"]["raw_target_name"] == "strategy-analyst"
    assert captured["kwargs"]["upstream_ref"] == "http://127.0.0.1:4096"
    for raw in ("ses_demo1", "/work/strategy/alpha", "127.0.0.1:4096"):
        assert raw not in resp.text

    handoff_key = "hk1_" + "f" * 32
    service.session_service.registry.put_handoff(
        handoff_key,
        {
            "status": "preview",
            "app": "opencode",
            "native_source": {
                "session_id": "ses_demo1",
                "target_name": "strategy-analyst",
                "upstream_ref": "http://127.0.0.1:4096",
                "workspace_dir": "/work/strategy/alpha",
            },
            "source": {"title": "Alpha check-in"},
        },
    )
    captured.clear()

    def fake_confirm(binding: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        captured["binding"] = dict(binding)
        captured["kwargs"] = dict(kwargs)
        return {"ok": True, "mode": "handoff_complete", "session_handle": "sh1_" + "a" * 32}

    service.session_service.confirm_handoff = fake_confirm
    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/handoffs/confirm",
        action="strategy_handoff_confirm",
        issue_id=handoff_key,
        body={"handoff_key": handoff_key, "project": "domain-alpha", "client": "opencode"},
        webauthn={"id": "cred-alpha"},
    )
    assert resp.status_code == 200, resp.text
    assert captured["binding"]["account"] == "alpha"
    assert captured["binding"]["principal"] == "alpha"
    assert captured["kwargs"]["handoff_key"] == handoff_key
    assert captured["kwargs"]["raw_session_id"] == "ses_demo1"
    assert captured["kwargs"]["directory"] == "/work/strategy/alpha"
    assert captured["kwargs"]["raw_target_name"] == "strategy-analyst"
    assert captured["kwargs"]["upstream_ref"] == "http://127.0.0.1:4096"
    for raw in ("ses_demo1", "/work/strategy/alpha", "127.0.0.1:4096"):
        assert raw not in resp.text

    unknown_key = "hk1_" + "9" * 32
    missing = _signed_post(
        client,
        "POST",
        "/api/strategy/handoffs/confirm",
        action="strategy_handoff_confirm",
        issue_id=unknown_key,
        body={"handoff_key": unknown_key, "project": "domain-alpha", "client": "opencode"},
        webauthn={"id": "cred-alpha"},
    )
    assert missing.status_code == 404, missing.text



def test_strategy_permission_webauthn_binds_permission_handle(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    calls: list[tuple[Any, ...]] = []

    def fake(*args: Any, **kwargs: Any) -> dict[str, Any]:
        calls.append(args)
        return {"ok": True, "session_handle": "sh_demo"}

    service.reply_permission = fake
    body = {"decision": "allow", "message": "ok"}
    digest = payload_sha256(body)
    challenge = client.post(
        "/api/auth/challenge",
        json={
            "action": "strategy_permission",
            "issue_id": "sh_demo:pm_a",
            "payload_sha256": digest,
        },
    )
    assert challenge.status_code == 200, challenge.text
    challenge_id = str(challenge.json()["challenge_id"])
    replay = client.post(
        "/api/strategy/sessions/sh_demo/permission/pm_b",
        json={**body, "challenge_id": challenge_id},
    )
    assert replay.status_code == 403, replay.text
    assert calls == []

    ok = _signed_post(
        client,
        "POST",
        "/api/strategy/sessions/sh_demo/permission/pm_a",
        action="strategy_permission",
        issue_id="sh_demo:pm_a",
        body=body,
    )
    assert ok.status_code == 200, ok.text
    assert calls and calls[-1] == ("sh_demo", "pm_a")


def test_strategy_remove_shortcut_binds_resolved_payload(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    calls: list[tuple[tuple[Any, ...], dict[str, Any]]] = []

    def fake(*args: Any, **kwargs: Any) -> dict[str, Any]:
        calls.append((args, kwargs))
        return {"ok": True}

    service.remove_shortcut = fake
    before = client.get("/api/strategy/workspaces").json()["revision"]
    unsigned_query = _signed_post(
        client,
        "DELETE",
        "/api/strategy/workspaces/shortcuts/sh_demo",
        action="strategy_workspace_remove_shortcut",
        issue_id="sh_demo",
        body={"expected_revision": "rev1", "shortcut_id": "sh_demo"},
        params={"project": "domain-beta"},
    )
    assert unsigned_query.status_code == 403, unsigned_query.text
    assert calls == []
    after = client.get("/api/strategy/workspaces").json()["revision"]
    assert after == before

    ok = _signed_post(
        client,
        "DELETE",
        "/api/strategy/workspaces/shortcuts/sh_demo",
        action="strategy_workspace_remove_shortcut",
        issue_id="sh_demo",
        body={"project": "domain-alpha", "expected_revision": "rev1", "shortcut_id": "sh_demo"},
    )
    assert ok.status_code == 200, ok.text
    assert calls and calls[-1][0][:2] == ("domain-alpha", "sh_demo")
    assert calls[-1][1]["expected_revision"] == "rev1"


def test_strategy_stream_events_does_not_deadlock_during_inflight_import(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    gate = asyncio.Event()
    loop_ready = threading.Event()
    loop_holder: dict[str, Any] = {}
    stop = asyncio.Event()
    entered = threading.Event()

    async def _loop_idle() -> None:
        loop_ready.set()
        await stop.wait()

    def _loop_main() -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        loop_holder["loop"] = loop
        try:
            loop.run_until_complete(_loop_idle())
        finally:
            loop.close()

    loop_thread = threading.Thread(target=_loop_main, daemon=True)
    loop_thread.start()
    assert loop_ready.wait(5)

    class _BlockingAgy(_FakeAgyHandoff):
        async def confirm(
            self,
            raw_preview: Any,
            *,
            source_thread: Any,
            target_name: str = "",
            native_session_id: str = "",
        ) -> dict[str, Any]:
            entered.set()
            await gate.wait()
            return await super().confirm(
                raw_preview,
                source_thread=source_thread,
                target_name=target_name,
                native_session_id=native_session_id,
            )

    fake = _BlockingAgy(handoff_key="hk1_" + "b" * 32)
    service = StrategyWorkspaceService(cfg, agy_handoff=fake, state_dir=tmp_path / "state")
    service.bind_event_loop(loop_holder["loop"])
    project = service.project_ids[0]
    thread = {
        "thread_id": "thread-demo-001",
        "title": "Demo planning",
        "messages": [{"role": "user", "text": "Demo question"}],
    }
    registered = service.register_original(
        client="agy",
        app="antigravity-app",
        title="Demo planning",
        host="demo-host",
        project=project,
        source_thread=thread,
    )
    preview = service.preview_import(
        registered["original"]["handle"], project=project, client="agy", principal="alpha"
    )
    handoff_key = preview["handoff_key"]
    result: dict[str, Any] = {}

    def _run_confirm() -> None:
        try:
            result["out"] = service.confirm_import(handoff_key, principal="alpha")
        except BaseException as exc:  # pragma: no cover - surfaced by assertions
            result["error"] = exc

    worker = threading.Thread(target=_run_confirm, daemon=True)
    worker.start()
    assert entered.wait(5)

    def _release_gate() -> None:
        time.sleep(2.0)
        try:
            loop_holder["loop"].call_soon_threadsafe(gate.set)
        except Exception:
            pass

    watchdog = threading.Thread(target=_release_gate, daemon=True)
    watchdog.start()

    started = time.monotonic()
    frames: list[str] = []

    async def _collect() -> None:
        async for frame in service.stream_events("sh1_" + "c" * 32, principal="alpha"):
            frames.append(frame)

    stream_loop = asyncio.new_event_loop()
    try:
        stream_loop.run_until_complete(asyncio.wait_for(_collect(), timeout=1.5))
    except asyncio.TimeoutError:
        pass
    finally:
        stream_loop.close()
    elapsed = time.monotonic() - started

    loop_holder["loop"].call_soon_threadsafe(gate.set)
    worker.join(5)
    loop_holder["loop"].call_soon_threadsafe(stop.set)
    loop_thread.join(5)

    assert frames, "stream_events produced no frame while import was in flight"
    assert "event: error" in frames[0]
    assert elapsed < 1.5
    assert "out" in result, result
    assert result["out"]["mode"] == "handoff_complete"


def test_discovery_emits_canonical_strategy_app_identities(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.demo = False
    cfg.web_session_server = "http://127.0.0.1:4096"
    pw = tmp_path / "pw"
    pw.write_text("secret\n", encoding="utf-8")
    pw.chmod(0o600)
    cfg.web_session_password_file = pw
    cfg.target_kinds = {"synthetic-strategy": "strategy"}
    payload = {
        "data": [
            {
                "id": "ses_elig-0001",
                "title": "Eligible chat",
                "location": {"directory": "/synthetic/project"},
            }
        ]
    }

    class _Resp:
        def __enter__(self) -> "_Resp":
            return self

        def __exit__(self, *a: Any) -> bool:
            return False

        def read(self) -> bytes:
            return json.dumps(payload).encode("utf-8")

    monkeypatch.setattr(
        "amaryl.web.strategy_workspaces.urllib.request.urlopen", lambda *a, **k: _Resp()
    )
    rows = discover_opencode_sessions(cfg)["originals"]
    assert [r["raw_session_id"] for r in rows] == ["ses_elig-0001"]
    assert rows[0]["app"] == "opencode-server"
    assert rows[0]["client"] == "opencode"

    cfg.pair_desktop_cli = "/synthetic/opencode"
    monkeypatch.setattr(
        "amaryl.web.strategy_workspaces.subprocess.run",
        lambda *a, **k: SimpleNamespace(
            returncode=0,
            stdout=json.dumps(
                [
                    {
                        "id": "ses_desk-0001",
                        "title": "Desktop chat",
                        "directory": "/synthetic/desktop",
                    }
                ]
            ),
            stderr="",
        ),
    )
    desktop = discover_desktop_cli_originals(cfg)
    assert [r["raw_session_id"] for r in desktop] == ["ses_desk-0001"]
    assert desktop[0]["app"] == "opencode-desktop"
    assert desktop[0]["client"] == "opencode"


def test_service_json_discovery_uses_official_all_projects_query(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import base64
    import socket

    config = tmp_path / "config.toml"
    config.write_text(
        """
[participants.strategy-analyst]
kind = "strategy"
display = "Strategy Analyst"

[targets.strategy-analyst]
kind = "strategy"
service_json = "service.json"
""",
        encoding="utf-8",
    )
    service = tmp_path / "service.json"
    service.write_text(
        json.dumps(
            {
                "id": "svc-1",
                "version": "2.6.7",
                "url": "http://127.0.0.1:4100",
                "pid": 1234,
                "password": "pw-one",
            }
        ),
        encoding="utf-8",
    )
    cfg = load_config(config, demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    cfg.web_session_server = "http://127.0.0.1:4096"
    cfg.pair_desktop_cli = "/synthetic/opencode"
    payload = {
        "data": [
            {
                "id": "ses_other1",
                "title": "Other project",
                "location": {"directory": "/work/other"},
                "time": {"updated": 1767225600000},
                "parentID": None,
                "agent": "build",
            },
            {
                "id": "ses_child1",
                "title": "Child",
                "parentID": "ses_other1",
                "time": {"updated": 1767225600000},
            },
            {
                "id": "ses_arch1",
                "title": "Archived",
                "parentID": None,
                "archived": True,
                "time": {"updated": 1767225600000},
            },
            {
                "id": "ses_worker1",
                "title": "worker synthetic-task",
                "parentID": None,
                "agent": "worker",
                "time": {"updated": 1767225600000},
            },
        ]
    }
    seen: dict[str, str] = {}

    class _Resp:
        def __enter__(self) -> "_Resp":
            return self

        def __exit__(self, *a: Any) -> bool:
            return False

        def read(self) -> bytes:
            return json.dumps(payload).encode("utf-8")

    def _fake_urlopen(req: Any, timeout: Any = None) -> _Resp:
        seen["url"] = req.full_url
        seen["auth"] = req.get_header("Authorization") or ""
        return _Resp()

    monkeypatch.setattr(
        "amaryl.web.strategy_workspaces.urllib.request.urlopen", _fake_urlopen
    )
    meta = discover_opencode_sessions(cfg)
    assert seen["url"] == (
        "http://127.0.0.1:4100/api/session?parentID=null&archived=false&limit=50"
    )
    assert seen["auth"] == "Basic " + base64.b64encode(b"opencode:pw-one").decode("ascii")
    rows = meta["originals"]
    assert [r["raw_session_id"] for r in rows] == ["ses_other1"]
    row = rows[0]
    assert row["directory"] == "/work/other"
    assert row["host"] == socket.gethostname()
    assert row["host"] and row["host"] != "unknown host"
    assert row["updated_at"] == "2026-01-01T00:00:00Z"
    assert row["eligible"] is True
    assert row["verified"] is True
    assert row["upstream_ref"] == ""
    assert row["target_name"] == "strategy-analyst"
    assert meta["excluded_ids"] == ["ses_worker1"]
    assert "ses_child1" not in meta["server_ids"]
    assert "ses_arch1" not in meta["server_ids"]

    def _no_cli(*a: Any, **k: Any) -> Any:
        raise AssertionError("desktop CLI must not run for service.json strategy discovery")

    monkeypatch.setattr("amaryl.web.strategy_workspaces.subprocess.run", _no_cli)
    assert discover_desktop_cli_originals(cfg) == []


def test_workspace_snapshot_preserves_service_json_internally_and_redacts_api(
    tmp_path: Path,
) -> None:
    from amaryl.web.strategy_workspaces import snapshot_from_board

    text = VALID_CONFIG.replace(
        '[targets.strategy-analyst]\nkind = "strategy"',
        '[targets.strategy-analyst]\nkind = "strategy"\nservice_json = "service.json"',
    )
    path = _write_cfg(tmp_path, text)
    cfg = _demo_cfg(tmp_path, path)
    expected = str(tmp_path / "service.json")
    internal = snapshot_from_board(cfg)
    assert internal["targets"]["strategy-analyst"]["service_json"] == expected

    store = WorkspaceStore(cfg)
    api_snap = store.snapshot()
    assert api_snap["ok"] is True
    assert "service_json" not in api_snap["targets"]["strategy-analyst"]
    assert "service_json" not in json.dumps(api_snap)


def test_workspace_snapshot_preserves_ssh_transport_internally_and_redacts_api(
    tmp_path: Path,
) -> None:
    from amaryl.web.strategy_workspaces import (
        apply_snapshot_to_board,
        snapshot_from_board,
    )

    text = VALID_CONFIG.replace(
        '[targets.strategy-analyst]\nkind = "strategy"',
        '[targets.strategy-analyst]\nkind = "strategy"\n'
        'ssh_host = "strategy-remote.example"\n'
        'app_data_dir = "antigravity-strategy"',
    )
    path = _write_cfg(tmp_path, text)
    cfg = _demo_cfg(tmp_path, path)
    internal = snapshot_from_board(cfg)
    target = internal["targets"]["strategy-analyst"]
    assert target["ssh_host"] == "strategy-remote.example"
    assert target["app_data_dir"] == "antigravity-strategy"
    assert cfg.strategy_agy_ssh_host == "strategy-remote.example"
    assert cfg.strategy_agy_app_data_dir == "antigravity-strategy"

    store = WorkspaceStore(cfg)
    api_snap = store.snapshot()
    assert api_snap["ok"] is True
    assert "ssh_host" not in api_snap["targets"]["strategy-analyst"]
    assert "ssh_host" not in json.dumps(api_snap)
    assert api_snap["targets"]["strategy-analyst"]["app_data_dir"] == "antigravity-strategy"

    plain = json.loads(json.dumps(internal))
    plain["targets"]["strategy-analyst"].pop("ssh_host")
    plain["targets"]["strategy-analyst"].pop("app_data_dir")
    apply_snapshot_to_board(cfg, plain)
    assert cfg.strategy_agy_ssh_host == ""
    assert cfg.strategy_agy_app_data_dir == "antigravity-cli"
    assert cfg.targets["strategy-analyst"].app_data_dir == ""
    assert cfg.target_app_data_dir == {}


def test_service_json_strategy_target_without_app_data_dir_stays_clean_in_snapshots(
    tmp_path: Path,
) -> None:
    from amaryl.config import resolve_strategy_agy_target
    from amaryl.web.strategy_workspaces import (
        _serialize_managed_tables,
        apply_snapshot_to_board,
        snapshot_from_board,
    )

    text = VALID_CONFIG.replace(
        '[targets.strategy-analyst]\nkind = "strategy"',
        '[targets.strategy-analyst]\nkind = "strategy"\nservice_json = "service.json"',
    )
    path = _write_cfg(tmp_path, text)
    cfg = _demo_cfg(tmp_path, path)
    assert cfg.targets["strategy-analyst"].app_data_dir == ""
    assert cfg.target_app_data_dir == {}
    assert resolve_strategy_agy_target(cfg).app_data_dir == "antigravity-cli"

    internal = snapshot_from_board(cfg)
    target = internal["targets"]["strategy-analyst"]
    assert target["service_json"] == str(tmp_path / "service.json")
    assert "app_data_dir" not in target
    assert "app_data_dir" not in _serialize_managed_tables(internal)

    api_snap = WorkspaceStore(cfg).snapshot()
    assert api_snap["ok"] is True
    assert "app_data_dir" not in api_snap["targets"]["strategy-analyst"]
    assert "app_data_dir" not in json.dumps(api_snap)

    plain = json.loads(json.dumps(internal))
    apply_snapshot_to_board(cfg, plain)
    assert cfg.targets["strategy-analyst"].app_data_dir == ""
    assert cfg.target_app_data_dir == {}
    assert resolve_strategy_agy_target(cfg).app_data_dir == "antigravity-cli"
    assert "app_data_dir" not in snapshot_from_board(cfg)["targets"]["strategy-analyst"]


def test_service_json_rotation_keeps_established_session_and_original_handle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import base64

    from amaryl.opencode_native import opencode_target_from_ref
    from amaryl.strategy_handles import StrategySessionService

    config = tmp_path / "config.toml"
    config.write_text(
        """
[participants.strategy-analyst]
kind = "strategy"
display = "Strategy Analyst"

[targets.strategy-analyst]
kind = "strategy"
service_json = "service.json"
""",
        encoding="utf-8",
    )
    service_path = tmp_path / "service.json"

    def _write_service(url: str, password: str) -> None:
        service_path.write_text(
            json.dumps(
                {
                    "id": "svc-1",
                    "version": "2.6.7",
                    "url": url,
                    "pid": 1234,
                    "password": password,
                }
            ),
            encoding="utf-8",
        )

    _write_service("http://127.0.0.1:4100", "pw-one")
    cfg = load_config(config, demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    cfg.web_session_server = "http://127.0.0.1:4096"
    payload = {
        "data": [
            {
                "id": "ses_rot1",
                "title": "Rotation chat",
                "location": {"directory": "/work/rotation"},
                "time": {"updated": 1767225600000},
                "parentID": None,
                "agent": "build",
            }
        ]
    }

    class _Resp:
        def __enter__(self) -> "_Resp":
            return self

        def __exit__(self, *a: Any) -> bool:
            return False

        def read(self) -> bytes:
            return json.dumps(payload).encode("utf-8")

    monkeypatch.setattr(
        "amaryl.web.strategy_workspaces.urllib.request.urlopen",
        lambda *a, **k: _Resp(),
    )
    meta = discover_opencode_sessions(cfg)
    assert meta["originals"][0]["upstream_ref"] == ""

    workspace = StrategyWorkspaceService(
        cfg=cfg,
        state_dir=tmp_path / "workspace",
        discovery=lambda **kwargs: discover_opencode_sessions(cfg)["originals"],
    )
    first = workspace.scan_originals(client="opencode")
    handle = first["originals"][0]["handle"]

    class _FakeAdapter:
        def probe_session(self, ref: Any, sid: str) -> dict[str, Any]:
            return {"id": sid, "title": "Rotation chat", "directory": "/work/rotation"}

    sessions = StrategySessionService(
        _FakeAdapter(), cfg=cfg, state_dir=tmp_path / "sessions"
    )
    binding = {
        "kind": "strategy",
        "principal": "founder",
        "client": "browser",
        "account": "acct-alpha",
        "project": "proj-alpha",
        "destination": "desk-alpha",
        "revision": "rev1",
        "participant": "strategy-analyst",
        "app": "opencode-desktop",
    }
    established = sessions.establish_session(
        binding,
        raw_session_id="ses_rot1",
        title="Rotation chat",
        directory="/work/rotation",
        raw_target_name="strategy-analyst",
        upstream_ref="",
    )
    assert established["mode"] == "direct_resume"
    resolved = sessions.registry.resolve_session(
        established["session_handle"], binding, operation="read"
    ).raw
    assert resolved.upstream_ref == ""
    before = opencode_target_from_ref(resolved, cfg)
    assert before.upstream_base == "http://127.0.0.1:4100"
    assert before.password == "pw-one"

    # Rotate both the dynamic port and the password; persisted refs must resolve
    # the live service.json origin instead of failing on the old port.
    _write_service("http://127.0.0.1:4101", "pw-two")
    after = opencode_target_from_ref(resolved, cfg)
    assert after.upstream_base == "http://127.0.0.1:4101"
    assert after.password == "pw-two"
    assert after.auth_headers()["Authorization"] == "Basic " + base64.b64encode(
        b"opencode:pw-two"
    ).decode("ascii")

    rescan = workspace.scan_originals(client="opencode")
    assert [row["handle"] for row in rescan["originals"]] == [handle]
    listed = workspace.list_originals(client="opencode")["originals"]
    assert [row["handle"] for row in listed] == [handle]


def test_register_original_refreshes_mutable_metadata_on_rescan(tmp_path: Path) -> None:
    service = StrategyWorkspaceService(
        cfg=_demo_cfg(tmp_path), state_dir=tmp_path / "workspace-meta"
    )
    first = service.register_original(
        client="opencode",
        app="opencode-server",
        raw_session_id="ses_meta1",
        title="Old title",
        directory="/work/meta",
        target_name="strategy-analyst",
        upstream_ref="",
        host="",
        project="",
        verified=False,
        eligible=False,
        reason="pending",
        updated_at="",
    )
    handle = first["original"]["handle"]
    created_at = first["original"]["created_at"]
    assert first["duplicate"] is False
    assert first["original"]["host"] == ""
    assert first["original"]["updated_at"] == ""
    assert first["original"]["eligible"] is False

    refreshed = service.register_original(
        client="opencode",
        app="opencode-server",
        raw_session_id="ses_meta1",
        title="New title",
        directory="/work/meta",
        target_name="strategy-analyst",
        upstream_ref="",
        host="host-alpha",
        project="domain-alpha",
        verified=True,
        eligible=True,
        reason="",
        updated_at="2026-01-02T00:00:00Z",
    )
    assert refreshed["duplicate"] is True
    original = refreshed["original"]
    assert original["handle"] == handle
    assert original["created_at"] == created_at
    assert original["title"] == "New title"
    assert original["host"] == "host-alpha"
    assert original["updated_at"] == "2026-01-02T00:00:00Z"
    assert original["verified"] is True
    assert original["eligible"] is True
    assert original["reason"] == ""
    assert [
        row["handle"]
        for row in service.list_originals(project="domain-alpha")["originals"]
    ] == [handle]

    revision_before = service.snapshot()["revision"]
    repeat = service.register_original(
        client="opencode",
        app="opencode-server",
        raw_session_id="ses_meta1",
        title="New title",
        directory="/work/meta",
        target_name="strategy-analyst",
        upstream_ref="",
        host="host-alpha",
        project="domain-beta",
        verified=True,
        eligible=True,
        reason="",
        updated_at="2026-01-02T00:00:00Z",
    )
    assert repeat["duplicate"] is True
    assert repeat["original"]["handle"] == handle
    assert service.snapshot()["revision"] == revision_before
    assert [
        row["handle"]
        for row in service.list_originals(project="domain-alpha")["originals"]
    ] == [handle]
    assert service.list_originals(project="domain-beta")["originals"] == []


def test_strategy_target_selection_prefers_service_json_target(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from amaryl.web.strategy_workspaces import (
        _strategy_service_json_path,
        _strategy_target_name,
    )

    config = tmp_path / "config.toml"
    config.write_text(
        """
[participants.antigravity-strategy]
kind = "strategy"
display = "Antigravity Strategy"

[participants.strategy-analyst]
kind = "strategy"
display = "Strategy Analyst"

[targets.antigravity-strategy]
kind = "strategy"

[targets.strategy-analyst]
kind = "strategy"
service_json = "service.json"
""",
        encoding="utf-8",
    )
    service_path = tmp_path / "service.json"
    service_path.write_text(
        json.dumps(
            {
                "id": "svc-1",
                "version": "2.6.7",
                "url": "http://127.0.0.1:4100",
                "pid": 1234,
                "password": "pw-one",
            }
        ),
        encoding="utf-8",
    )
    cfg = load_config(config, demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    cfg.web_session_server = "http://127.0.0.1:4096"

    assert _strategy_target_name(cfg) == "strategy-analyst"
    assert _strategy_service_json_path(cfg) == service_path
    workspace = StrategyWorkspaceService(cfg=cfg, state_dir=tmp_path / "workspace-target")
    assert workspace._opencode_target == "strategy-analyst"

    seen: dict[str, str] = {}

    class _Resp:
        def __enter__(self) -> "_Resp":
            return self

        def __exit__(self, *a: Any) -> bool:
            return False

        def read(self) -> bytes:
            return json.dumps(
                {
                    "data": [
                        {
                            "id": "ses_sel1",
                            "title": "Selected target chat",
                            "location": {"directory": "/work/selected"},
                            "time": {"updated": 1767225600000},
                            "parentID": None,
                            "agent": "build",
                        }
                    ]
                }
            ).encode("utf-8")

    def _fake_urlopen(req: Any, timeout: Any = None) -> _Resp:
        seen["url"] = req.full_url
        return _Resp()

    monkeypatch.setattr(
        "amaryl.web.strategy_workspaces.urllib.request.urlopen", _fake_urlopen
    )
    meta = discover_opencode_sessions(cfg)
    assert seen["url"].startswith("http://127.0.0.1:4100/api/session?")
    assert [row["raw_session_id"] for row in meta["originals"]] == ["ses_sel1"]


def test_execution_agent_prefixes_exclude_unconfigured_lead_agents() -> None:
    from amaryl.web.strategy_workspaces import _is_execution_agent

    cfg = BoardConfig()
    for agent in (
        "lead",
        "lead-alpha",
        "lead_beta",
        "lead:gamma",
        "worker-alpha",
        "worker_beta",
        "worker:gamma",
        "execution-alpha",
        "execution_beta",
        "execution:gamma",
    ):
        assert _is_execution_agent(cfg, agent) is True
    for agent in ("build", "plan", "general", "strategy-analyst", ""):
        assert _is_execution_agent(cfg, agent) is False


def test_discovered_opencode_original_previews_with_canonical_app(
    tmp_path: Path, monkeypatch: Any
) -> None:
    app, client = _real_strategy_app(tmp_path, monkeypatch)
    with client:
        service = app.state.strategy_workspace
        service._discovery = lambda **_kwargs: [
            {
                "client": "opencode",
                "app": "opencode-server",
                "raw_session_id": "ses_demo1",
                "title": "Alpha check-in",
                "directory": "/work/strategy/alpha",
                "target_name": "strategy-analyst",
                "upstream_ref": "http://127.0.0.1:4096",
                "verified": True,
                "eligible": True,
            }
        ]
        scanned = service.scan_originals(client="opencode", project="domain-alpha")
        handle = scanned["originals"][0]["handle"]
        preview = service.preview_import(
            handle, project="domain-alpha", client="opencode", principal="alpha"
        )
        assert preview["mode"] == "direct_resume"
        assert preview["app"] == "opencode-server"


def test_legacy_opencode_original_app_normalizes_cleanly(
    tmp_path: Path, monkeypatch: Any
) -> None:
    app, client = _real_strategy_app(tmp_path, monkeypatch)
    with client:
        service = app.state.strategy_workspace
        registered = service.register_original(
            client="opencode",
            app="OpenCode",
            raw_session_id="ses_demo1",
            title="Alpha check-in",
            directory="/work/strategy/alpha",
            target_name="strategy-analyst",
            upstream_ref="http://127.0.0.1:4096",
            project="domain-alpha",
        )
        handle = registered["original"]["handle"]
        state = json.loads(service.state_path.read_text(encoding="utf-8"))
        assert state["originals"][handle]["app"] == "OpenCode"
        source = service._opencode_source(state["originals"][handle])
        assert source["app"] == "opencode-desktop"
        preview = service.preview_import(
            handle, project="domain-alpha", client="opencode", principal="alpha"
        )
        assert preview["mode"] == "direct_resume"
        assert preview["app"] == "opencode-desktop"


def test_strategy_agy_snapshot_route_rehydrates_after_cold_restart(
    tmp_path: Path, monkeypatch: Any
) -> None:
    from test_strategy_agy_handoff import (
        _main_thread as _agy_main_thread,
        _place_native_session,
        _read_calls,
        _write_fake_script,
    )

    fake_script = _write_fake_script(tmp_path)
    main_thread = _agy_main_thread()
    main_sid = "native-main-0001"
    scope_root = tmp_path / "state" / "strategy-agy"
    _place_native_session(scope_root, main_sid, main_thread)

    app, client = _real_strategy_app(tmp_path, monkeypatch)
    app.state.strategy_workspace.cfg.agy_bin = str(fake_script)
    with client:
        service = app.state.strategy_workspace
        handoff = app.state.strategy_agy_handoff()
        assert handoff is not None
        registered = service.register_original(
            client="agy",
            app="antigravity-app",
            title=main_thread["title"],
            host="demo-host",
            project="domain-alpha",
            source_thread=main_thread,
        )
        preview = service.preview_import(
            registered["original"]["handle"],
            project="domain-alpha",
            client="agy",
            principal="alpha",
        )
        key = preview["handoff_key"]
        confirmed = service.confirm_import(
            key, principal="alpha", native_session_id=main_sid
        )
        assert confirmed["mode"] == "handoff_complete"
        service.agy_prompt(key, "Private strategy follow-up", principal="alpha")
        for _ in range(100):
            snap = handoff.snapshot(key)
            if snap.get("state") == "idle" and any(
                "Strategy reply:" in m.get("text", "") for m in snap.get("messages", [])
            ):
                break
            time.sleep(0.05)
        live = service._run_agy(handoff.ensure_snapshot(key))
        assert len(live["messages"]) >= 4
        record = handoff.store.get(key)
        assert record is not None and record["status"] == "imported"
        assert record["handoff"]["responding_client"] == "Fake Strategy ACP 2.0.0"
        assert record["native_session_id"] == main_sid
        sessions_file = handoff.scope.sessions_file
        loads_before = len(
            [c for c in _read_calls(scope_root) if c["method"] == "session/load"]
        )
        assert loads_before >= 1
        handoff.manager._sessions.clear()
        handoff.manager._by_sid.clear()

    sessions_file.unlink(missing_ok=True)

    app2, client2 = _real_strategy_app(tmp_path, monkeypatch)
    app2.state.strategy_workspace.cfg.agy_bin = str(fake_script)
    with client2:
        handoff2 = app2.state.strategy_agy_handoff()
        assert handoff2 is not None
        assert handoff2.manager._sessions == {}
        resp = client2.get(f"/api/strategy/handoffs/{key}/snapshot")
        assert resp.status_code == 200, resp.text
        body = resp.json()
        texts = [m["text"] for m in body["messages"]]
        assert "Prior strategy prompt" in texts
        assert "Prior strategy reply" in texts
        assert len(texts) >= 2
        assert body["available"] is True
        assert body["responding_client"] == "Fake Strategy ACP 2.0.0"
        assert body["responding_model"] == "strategy-model-1"
        assert body["state"] == "idle"
        assert main_sid not in resp.text
        calls = _read_calls(scope_root)
        assert [c["method"] for c in calls if c["method"] == "session/new"] == []
        assert len([c for c in calls if c["method"] == "session/load"]) == loads_before + 1
        record2 = handoff2.store.get(key)
        assert record2 is not None and record2["status"] == "imported"
        assert "snapshot" not in record2
        assert "preview" not in record2
        assert "messages" not in record2
        registry_text = handoff2.scope.handoff_registry_file.read_text(encoding="utf-8")
        assert "Prior strategy prompt" not in registry_text
        assert "Strategy reply:" not in registry_text
        assert "Private strategy follow-up" not in registry_text
        assert record2["native_session_id"] == main_sid



class _FakeAgyEventManager:
    """Minimal AgyAcpManager broadcast surface for SSE route tests."""

    def __init__(self) -> None:
        self.queues: dict[str, list[asyncio.Queue[Any]]] = {}
        self.unsubscribed: list[tuple[str, Any]] = []
        self.end_immediately = False

    def subscribe(self, target_name: str) -> asyncio.Queue[Any]:
        queue: asyncio.Queue[Any] = asyncio.Queue()
        if self.end_immediately:
            queue.put_nowait(None)
        self.queues.setdefault(target_name, []).append(queue)
        return queue

    def unsubscribe(self, target_name: str, queue: Any) -> None:
        self.unsubscribed.append((target_name, queue))
        bucket = self.queues.get(target_name)
        if bucket and queue in bucket:
            bucket.remove(queue)


class _FakeAgyStore:
    def __init__(self, target_name: str) -> None:
        self.target_name = target_name

    def get(self, handoff_key: str) -> dict[str, Any]:
        return {"handoff_key": handoff_key, "target_name": self.target_name}


def _register_and_confirm_agy_handoff(
    service: Any,
    fake: _FakeAgyHandoff,
    *,
    thread: dict[str, Any],
    title: str,
) -> str:
    registered = service.register_original(
        client="agy",
        app="antigravity-app",
        title=title,
        host="demo-host",
        project="domain-alpha",
        source_thread=thread,
    )
    preview = service.preview_import(
        registered["original"]["handle"],
        project="domain-alpha",
        client="agy",
        principal="demo",
    )
    key = preview["handoff_key"]
    assert key == fake.handoff_key
    service.confirm_import(key, principal="demo")
    return key


def test_strategy_agy_snapshot_route_pages_history_and_strips_source_prefix(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    fake = _FakeAgyHandoff(handoff_key="hk1_" + "d" * 32)
    service._agy_handoff = fake
    service._agy_factory = None
    thread = {
        "thread_id": "thread-long-route-001",
        "title": "Long route history",
        "messages": [
            {"role": "user", "text": "Route question"},
            {"role": "assistant", "text": "Route reply"},
        ],
    }
    key = _register_and_confirm_agy_handoff(
        service, fake, thread=thread, title="Long route history"
    )
    messages = [
        {
            "role": "user" if index % 2 == 0 else "assistant",
            "text": (
                f"[source: strategy]\nHistory message {index + 1:02d}"
                if index % 2 == 0
                else f"History message {index + 1:02d}"
            ),
        }
        for index in range(40)
    ]
    fake.snapshots[key] = {
        "handoff": {
            "responding_client": "antigravity-cli",
            "responding_model": "model-demo",
        },
        "messages": messages,
        "title": "Long route history",
        "state": "idle",
        "updated_at": "2026-12-31T12:00:00Z",
    }
    resp = client.get(f"/api/strategy/handoffs/{key}/snapshot")
    assert resp.status_code == 200, resp.text
    assert fake.ensure_snapshot_pages[-1] == {"limit": 30, "before": None}
    body = resp.json()
    assert body["total_messages"] == 40
    assert body["window_offset"] == 10
    assert body["has_more"] is True
    assert [m["id"] for m in body["messages"]] == [f"m{i}" for i in range(11, 41)]
    assert [m["text"] for m in body["messages"]] == [
        f"History message {i:02d}" for i in range(11, 41)
    ]
    assert "source: strategy" not in resp.text

    first = client.get(
        f"/api/strategy/handoffs/{key}/snapshot", params={"limit": 10, "before": 10}
    )
    assert first.status_code == 200, first.text
    assert fake.ensure_snapshot_pages[-1] == {"limit": 10, "before": 10}
    first_body = first.json()
    assert first_body["total_messages"] == 40
    assert first_body["window_offset"] == 0
    assert first_body["has_more"] is False
    assert [m["id"] for m in first_body["messages"]] == [f"m{i}" for i in range(1, 11)]
    assert [m["text"] for m in first_body["messages"]] == [
        f"History message {i:02d}" for i in range(1, 11)
    ]
    assert "source: strategy" not in first.text

    for params in ({"limit": 0}, {"limit": 501}, {"before": -1}):
        bad = client.get(f"/api/strategy/handoffs/{key}/snapshot", params=params)
        assert bad.status_code == 422, (params, bad.text)


def test_strategy_agy_original_timestamps_and_unknown_coverage_until_live_load(
    tmp_path: Path,
) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    rows = [
        {
            "sessionId": "native-same-001",
            "title": "Same title",
            "cwd": "/work/strategy/alpha",
            "updatedAt": "2026-12-31T09:30:00Z",
        },
        {
            "sessionId": "native-same-002",
            "title": "Same title",
            "cwd": "/work/strategy/alpha",
            "updatedAt": "2026-12-30T08:15:00Z",
        },
    ]
    discovered = discover_agy_originals(rows)
    assert [row["updated_at"] for row in discovered] == [
        "2026-12-31T09:30:00Z",
        "2026-12-30T08:15:00Z",
    ]
    for row in discovered:
        assert row["source_thread"]["messages"] == []
        assert row["source_thread"]["messages_known"] is False

    class _RealPreviewAgy(_FakeAgyHandoff):
        def preview(
            self,
            thread: Any,
            *,
            source_host: str = "",
            source_app: str = "",
            destination_target: str = "",
        ) -> dict[str, Any]:
            self.previews.append(
                {
                    "source_host": source_host,
                    "source_app": source_app,
                    "destination_target": destination_target,
                }
            )
            return build_handoff_preview(
                dict(thread),
                source_host=source_host or "native",
                source_app=source_app or "Antigravity App",
            )

    fake = _RealPreviewAgy(handoff_key="hk1_" + "f" * 32)
    service._agy_handoff = fake
    service._agy_factory = None
    service._discovery = lambda **_kwargs: discovered
    scanned = service.scan_originals(client="agy", project="domain-alpha")
    originals = scanned["originals"]
    assert len(originals) == 2
    expected_timestamps = ["2026-12-30T08:15:00Z", "2026-12-31T09:30:00Z"]
    assert sorted(row["updated_at"] for row in originals) == expected_timestamps
    listed = client.get(
        "/api/strategy/workspaces/originals",
        params={"client": "agy", "project": "domain-alpha"},
    )
    assert listed.status_code == 200, listed.text
    listed_originals = listed.json()["originals"]
    assert len(listed_originals) == 2
    assert sorted(row["updated_at"] for row in listed_originals) == expected_timestamps

    handle = originals[0]["handle"]
    preview = service.preview_import(
        handle, project="domain-alpha", client="agy", principal="demo"
    )
    coverage = preview["coverage"]
    assert coverage["total_messages"] is None
    assert coverage["covered_messages"] is None
    assert coverage["omitted_messages"] is None
    assert coverage["complete"] is None
    assert coverage["total_messages"] != 0
    key = preview["handoff_key"]
    confirmed = service.confirm_import(key, principal="demo")
    assert confirmed["mode"] == "handoff_complete"
    assert confirmed["coverage"]["total_messages"] is None

    messages = [
        {
            "role": "user" if index % 2 == 0 else "assistant",
            "text": f"Live message {index + 1:02d}",
        }
        for index in range(40)
    ]
    fake.snapshots[key] = {
        "handoff": {
            "responding_client": "antigravity-cli",
            "responding_model": "model-demo",
        },
        "messages": messages,
        "title": "Same title",
        "state": "idle",
        "updated_at": "2026-12-31T10:00:00Z",
    }
    snap = client.get(f"/api/strategy/handoffs/{key}/snapshot")
    assert snap.status_code == 200, snap.text
    body = snap.json()
    assert body["total_messages"] == 40
    assert body["window_offset"] == 10
    assert body["has_more"] is True
    assert len(body["messages"]) == 30
    assert body["coverage"]["total_messages"] == 40
    assert body["coverage"]["covered_messages"] == 40
    assert body["coverage"]["omitted_messages"] == 0
    assert body["coverage"]["complete"] is True


def test_strategy_agy_events_streams_snapshot_and_sanitized_updates(tmp_path: Path) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    fake = _FakeAgyHandoff(handoff_key="hk1_" + "e" * 32)
    target = "strategy-events:agy"
    fake.manager = _FakeAgyEventManager()
    fake.store = _FakeAgyStore(target)
    service._agy_handoff = fake
    service._agy_factory = None
    thread = {
        "thread_id": "thread-events-001",
        "title": "Events planning",
        "messages": [
            {"role": "user", "text": "Event question"},
            {"role": "assistant", "text": "Event reply"},
        ],
    }
    key = _register_and_confirm_agy_handoff(
        service, fake, thread=thread, title="Events planning"
    )
    fake.snapshots[key] = {
        "handoff": {
            "responding_client": "antigravity-cli",
            "responding_model": "model-demo",
        },
        "messages": [
            {"role": "user", "text": "[source: strategy]\nEvent question"},
            {"role": "assistant", "text": "Event reply"},
        ],
        "title": "Events planning",
        "state": "idle",
        "updated_at": "2026-12-31T12:00:00Z",
    }

    async def _run() -> list[str]:
        shutdown = asyncio.Event()

        async def _feed() -> None:
            for _ in range(200):
                if fake.manager.queues.get(target):
                    break
                await asyncio.sleep(0.01)
            queue = fake.manager.queues[target][0]
            await queue.put(
                (
                    "snapshot",
                    {
                        "handoff": {
                            "responding_client": "antigravity-cli",
                            "responding_model": "model-demo",
                        },
                        "messages": [
                            {"role": "user", "text": "[source: strategy]\nEvent question"},
                            {"role": "assistant", "text": "Event reply"},
                            {"role": "assistant", "text": "Live follow-up"},
                        ],
                        "title": "Events planning",
                        "state": "working",
                        "updated_at": "2026-12-31T12:00:05Z",
                    },
                )
            )
            await queue.put(
                (
                    "state_update",
                    {
                        "state": "working",
                        "queue_depth": 1,
                        "target": target,
                        "cwd": "/home/yourname/private/workspace",
                        "error": "raw ses_native123 /home/yourname/private/workspace",
                    },
                )
            )
            await queue.put(("schedules_changed", {"target": target}))
            await queue.put(None)

        feeder = asyncio.create_task(_feed())
        frames: list[str] = []
        async for frame in service.agy_events(key, principal="demo", shutdown_event=shutdown):
            frames.append(frame)
        await feeder
        return frames

    frames = asyncio.run(_run())
    assert len(frames) == 4
    assert frames[0].startswith("event: snapshot\ndata: ")
    initial = json.loads(frames[0].split("data: ", 1)[1])
    assert initial["available"] is True
    assert initial["handoff_key"] == key
    assert initial["state"] == "idle"
    assert [m["id"] for m in initial["messages"]] == ["m1", "m2"]
    assert initial["messages"][0]["text"] == "Event question"
    assert initial["messages"][1]["text"] == "Event reply"
    assert frames[1].startswith("event: snapshot\ndata: ")
    live = json.loads(frames[1].split("data: ", 1)[1])
    assert live["state"] == "working"
    assert live["total_messages"] == 3
    assert [m["text"] for m in live["messages"]] == [
        "Event question",
        "Event reply",
        "Live follow-up",
    ]
    assert frames[2].startswith("event: update\ndata: ")
    update = json.loads(frames[2].split("data: ", 1)[1])
    assert update["kind"] == "state_update"
    assert update["state"] == "working"
    assert update["queue_depth"] == 1
    assert "target" not in update
    assert "cwd" not in update
    assert "ses_native123" not in frames[2]
    assert "/home/yourname/private" not in frames[2]
    assert "[redacted-session]" in update["error"]
    assert "[redacted-path]" in update["error"]
    assert frames[3].startswith("event: update\ndata: ")
    schedule_update = json.loads(frames[3].split("data: ", 1)[1])
    assert schedule_update["kind"] == "schedules_changed"
    assert "target" not in schedule_update
    combined = "".join(frames)
    for raw in (target, "ses_native123", "/home/yourname/private", "strategy-events"):
        assert raw not in combined
    assert fake.manager.unsubscribed
    assert fake.manager.unsubscribed[0][0] == target


def test_strategy_agy_events_route_streams_snapshot_and_unknown_error_frame(
    tmp_path: Path,
) -> None:
    app, client = _strategy_client(tmp_path)
    service = app.state.strategy_workspace
    fake = _FakeAgyHandoff(handoff_key="hk1_" + "a" * 32)
    target = "strategy-route-events:agy"
    manager = _FakeAgyEventManager()
    manager.end_immediately = True
    fake.manager = manager
    fake.store = _FakeAgyStore(target)
    service._agy_handoff = fake
    service._agy_factory = None
    thread = {
        "thread_id": "thread-route-events-001",
        "title": "Route events",
        "messages": [
            {"role": "user", "text": "Route event question"},
            {"role": "assistant", "text": "Route event reply"},
        ],
    }
    key = _register_and_confirm_agy_handoff(
        service, fake, thread=thread, title="Route events"
    )
    fake.snapshots[key] = {
        "handoff": {
            "responding_client": "antigravity-cli",
            "responding_model": "model-demo",
        },
        "messages": [
            {"role": "user", "text": "[source: strategy]\nRoute event question"},
            {"role": "assistant", "text": "Route event reply"},
        ],
        "title": "Route events",
        "state": "idle",
        "updated_at": "2026-12-31T12:00:00Z",
    }
    resp = client.get(f"/api/strategy/handoffs/{key}/events")
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/event-stream")
    assert resp.headers.get("cache-control") == "no-cache"
    assert resp.headers.get("x-accel-buffering") == "no"
    assert "event: snapshot" in resp.text
    assert "source: strategy" not in resp.text
    for raw in ("native-route-secret", target, "/home/yourname"):
        assert raw not in resp.text
    payload = json.loads(resp.text.split("data: ", 1)[1].split("\n\n", 1)[0])
    assert payload["available"] is True
    assert payload["handoff_key"] == key
    assert payload["messages"][0]["text"] == "Route event question"
    assert payload["messages"][0]["role"] == "user"
    assert manager.unsubscribed and manager.unsubscribed[0][0] == target

    unknown_key = "hk1_" + "b" * 32
    denied = client.get(f"/api/strategy/handoffs/{unknown_key}/events")
    assert denied.status_code == 200
    assert denied.headers["content-type"].startswith("text/event-stream")
    assert "event: error" in denied.text
    assert unknown_key not in denied.text
    assert "not available" in denied.text.lower()

_SHARE_THIRD_PROJECT = "domain-v3"
_SHARE_THIRD_TITLE = "Domain v3"
_SHARE_THIRD_ASTRA = f"astra-{_SHARE_THIRD_PROJECT}"
_SHARE_THIRD_NEON = f"neon-{_SHARE_THIRD_PROJECT}"

SHARE_ROLE_CONFIG = f"""
[workspaces.asl]
title = "ASL"
kind = "strategy"
order = 0

[[workspaces.asl.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0

[workspaces.prime]
title = "Prime"
kind = "strategy"
order = 1

[[workspaces.prime.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0

[workspaces.{_SHARE_THIRD_PROJECT}]
title = "{_SHARE_THIRD_TITLE}"
kind = "strategy"
order = 2

[[workspaces.{_SHARE_THIRD_PROJECT}.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0

[participants.astra-opencode]
kind = "strategy"
display = "Astra"
role = "analyst"
workspace = "asl"
target = "opencode"
aliases = ["astra", "opencode"]

[participants.neon-agy]
kind = "strategy"
display = "Neon"
role = "analyst"
workspace = "asl"
target = "agy"
aliases = ["neon", "agy"]

[participants.prime-reviewer]
kind = "strategy"
display = "Prime Reviewer"
role = "analyst"
workspace = "prime"
target = "agy"
aliases = ["prime-reviewer"]
"""


def _share_role_service(tmp_path: Path, **kwargs: Any) -> StrategyWorkspaceService:
    cfg = _demo_cfg(tmp_path, _write_cfg(tmp_path, SHARE_ROLE_CONFIG))
    return StrategyWorkspaceService(cfg=cfg, state_dir=tmp_path / "svc-share", **kwargs)


def _seed_share_setup(
    service: StrategyWorkspaceService,
    project: str,
    client: str,
    principal: str,
    *,
    session_handle: str = "",
    handoff_key: str = "",
) -> None:
    with service._lock:
        state = service._load_locked()
        state["projects"][project]["setups"][client] = {
            "client": client,
            "project": project,
            "participant": service.client_by_id[client]["participant"],
            "display": service.client_by_id[client]["display"],
            "app": service.client_by_id[client]["app"],
            "mode": "direct_resume" if client == "opencode" else "handoff_complete",
            "session_handle": session_handle,
            "handoff_key": handoff_key,
            "title": "Seeded setup",
            "imported": client == "agy",
            "native_only": False,
            "reason": "",
            "source": {},
            "coverage": {},
            "omissions": [],
            "no_sync_notice": "",
            "original_handle": "",
            "principal": principal,
            "updated_at": "2026-01-01T00:00:00Z",
        }
        service._save_locked(state)


def test_share_recipient_roles_map_to_project_client_slots(tmp_path: Path) -> None:
    service = _share_role_service(tmp_path)
    expected = {
        "astra-asl": ("asl", "opencode"),
        "neon-asl": ("asl", "agy"),
        "astra-prime": ("prime", "opencode"),
        "neon-prime": ("prime", "agy"),
        _SHARE_THIRD_ASTRA: (_SHARE_THIRD_PROJECT, "opencode"),
        _SHARE_THIRD_NEON: (_SHARE_THIRD_PROJECT, "agy"),
        "prime-reviewer": ("prime", "agy"),
    }
    for role, slot in expected.items():
        assert service._resolve_recipient_slot(role, default_project="asl") == slot, role
    assert service._resolve_recipient_slot("astra", default_project="prime") == (
        "asl",
        "opencode",
    )
    assert service._resolve_recipient_slot("unknown-role", default_project="asl") is None


def test_preview_share_accepts_optional_position_and_rejects_invalid(tmp_path: Path) -> None:
    service = _share_role_service(tmp_path)
    preview = service.preview_share(
        project="asl",
        client="opencode",
        finding="Alpha finding",
        recipients=["astra-asl"],
        position="object",
        principal="alpha",
    )
    assert preview["position"] == "object"
    assert preview["consent_required"] is True
    assert preview["standing_subscription"] is False
    with pytest.raises(StrategyWorkspaceError) as excinfo:
        service.preview_share(
            project="asl",
            client="opencode",
            finding="Alpha finding",
            recipients=["astra-asl"],
            position="agree-ish",
            principal="alpha",
        )
    assert excinfo.value.status_code == 400
    assert excinfo.value.error == "invalid_position"


def test_confirm_share_delivers_connected_sessions_and_reports_truthful_statuses(
    tmp_path: Path,
) -> None:
    sh_alpha = "sh1_" + "a" * 32
    hk_alpha = "hk1_" + "b" * 32
    sh_beta = "sh1_" + "c" * 32
    hk_prime = "hk1_" + "d" * 32
    deliver_calls: list[dict[str, Any]] = []
    dispatch_calls: list[dict[str, Any]] = []
    reader_contexts: list[dict[str, Any]] = []
    reader_replies: list[dict[str, Any]] = []
    share_round_keys = {
        "astra-asl": "round-share-1",
        "neon-asl": "round-share-2",
        "astra-prime": "round-share-3",
        _SHARE_THIRD_ASTRA: "round-share-4",
        "prime-reviewer": "round-share-5",
    }

    def deliver(share: Any) -> dict[str, Any]:
        deliver_calls.append(dict(share))
        return {
            "ok": True,
            "topic_id": "topic-share-1",
            "round_key": "round-share-1",
            "round_keys": dict(share_round_keys),
            "invited_to": [
                "astra-asl",
                "neon-asl",
                "astra-prime",
                _SHARE_THIRD_ASTRA,
                "prime-reviewer",
            ],
            "capture_key": "cap-share-1",
            "revision": "7",
            "published": True,
        }

    def reader(context: Any) -> list[dict[str, Any]]:
        reader_contexts.append(dict(context))
        return list(reader_replies)

    service = _share_role_service(
        tmp_path, share_deliverer=deliver, share_reader=reader
    )
    _seed_share_setup(service, "asl", "opencode", "alpha", session_handle=sh_alpha)
    _seed_share_setup(service, "asl", "agy", "alpha", handoff_key=hk_alpha)
    _seed_share_setup(service, "prime", "opencode", "beta", session_handle=sh_beta)
    _seed_share_setup(service, _SHARE_THIRD_PROJECT, "opencode", "alpha", session_handle="")
    _seed_share_setup(service, "prime", "agy", "alpha", handoff_key=hk_prime)

    def fake_send(
        handle: str,
        text: str,
        *,
        principal: str = "",
        idempotency_key: str = "",
        delivery: str = "steer",
    ) -> dict[str, Any]:
        dispatch_calls.append(
            {
                "client": "opencode",
                "handle": handle,
                "text": text,
                "principal": principal,
                "idempotency_key": idempotency_key,
            }
        )
        return {"ok": True, "state": "working"}

    def fake_agy(
        handoff_key: str,
        text: str,
        *,
        principal: str = "",
        idempotency_key: str = "",
    ) -> dict[str, Any]:
        dispatch_calls.append(
            {
                "client": "agy",
                "handle": handoff_key,
                "text": text,
                "principal": principal,
                "idempotency_key": idempotency_key,
            }
        )
        if handoff_key == hk_prime:
            raise RuntimeError("delivery offline")
        return {"ok": True, "state": "working"}

    service.send_prompt = fake_send  # type: ignore[method-assign]
    service.agy_prompt = fake_agy  # type: ignore[method-assign]

    preview = service.preview_share(
        project="asl",
        client="opencode",
        finding="Alpha finding",
        recipients=[
            "astra-asl",
            "neon-asl",
            "astra-prime",
            _SHARE_THIRD_ASTRA,
            "prime-reviewer",
        ],
        position="amend",
        model="gpt-test",
        sender_role="astra-opencode",
        app="opencode-desktop",
        principal="alpha",
    )
    key = preview["share_key"]
    out = service.confirm_share(key, consent=True, principal="alpha")
    assert len(deliver_calls) == 1
    assert deliver_calls[0]["position"] == "amend"
    assert deliver_calls[0]["model"] == "gpt-test"
    assert deliver_calls[0]["sender_role"] == "astra-opencode"
    assert deliver_calls[0]["app"] == "opencode-desktop"
    assert out["shared"] is True
    assert out["published"] is True
    assert out["topic_id"] == "topic-share-1"
    assert out["round_key"] == "round-share-1"
    assert out["round_keys"] == share_round_keys
    assert out["capture_key"] == "cap-share-1"
    assert out["capture_revision"] == "7"
    assert out["delivered"] == 2
    assert out["delivered_to"] == ["astra-asl", "neon-asl"]
    assert out["answered_by"] == []
    assert out["invited_to"] == [
        "astra-asl",
        "neon-asl",
        "astra-prime",
        _SHARE_THIRD_ASTRA,
        "prime-reviewer",
    ]
    assert out["standing_subscription"] is False
    statuses = {row["recipient"]: row for row in out["recipient_statuses"]}
    assert statuses["astra-asl"]["status"] == "delivered"
    assert statuses["astra-asl"]["slot"] == "asl:opencode"
    assert statuses["astra-asl"]["round_key"] == "round-share-1"
    assert statuses["neon-asl"]["round_key"] == "round-share-2"
    assert statuses["prime-reviewer"]["round_key"] == "round-share-5"
    assert statuses["astra-asl"]["published"] is True
    assert statuses["astra-asl"]["invited"] is True
    assert statuses["astra-asl"]["delivered"] is True
    assert statuses["astra-asl"]["answered"] is False
    assert statuses["astra-asl"]["reason"] == ""
    assert statuses["neon-asl"]["status"] == "delivered"
    assert statuses["neon-asl"]["slot"] == "asl:agy"
    assert statuses["astra-prime"]["status"] == "invited"
    assert statuses["astra-prime"]["delivered"] is False
    assert statuses["astra-prime"]["reason"] == "recipient_not_connected"
    assert statuses["astra-prime"]["slot"] == "prime:opencode"
    assert statuses[_SHARE_THIRD_ASTRA]["status"] == "invited"
    assert statuses[_SHARE_THIRD_ASTRA]["delivered"] is False
    assert statuses[_SHARE_THIRD_ASTRA]["reason"] == "recipient_not_connected"
    assert statuses["prime-reviewer"]["status"] == "failed"
    assert statuses["prime-reviewer"]["delivered"] is False
    assert statuses["prime-reviewer"]["reason"] == "delivery offline"
    assert statuses["prime-reviewer"]["error"] == "delivery offline"
    assert statuses["prime-reviewer"]["slot"] == "prime:agy"
    assert [call["handle"] for call in dispatch_calls] == [sh_alpha, hk_alpha, hk_prime]
    assert [call["client"] for call in dispatch_calls] == ["opencode", "agy", "agy"]
    assert all(call["principal"] == "alpha" for call in dispatch_calls)
    assert dispatch_calls[0]["idempotency_key"] == f"share:{key}:astra-asl"
    assert dispatch_calls[1]["idempotency_key"] == f"share:{key}:neon-asl"
    assert dispatch_calls[2]["idempotency_key"] == f"share:{key}:prime-reviewer"
    assert "Strategy share from astra-asl" in dispatch_calls[0]["text"]
    assert "Strategy share from astra-asl" in dispatch_calls[1]["text"]
    assert "Alpha finding" in dispatch_calls[0]["text"]
    assert "topic-share-1" in dispatch_calls[0]["text"]
    assert "round-share-1" in dispatch_calls[0]["text"]
    assert "round-share-2" in dispatch_calls[1]["text"]
    assert "round-share-5" in dispatch_calls[2]["text"]
    raw = json.dumps({key_: val for key_, val in out.items() if key_ != "strategy_sessions"})
    for secret in (sh_alpha, hk_alpha, sh_beta, hk_prime):
        assert secret not in raw

    replay = service.confirm_share(key, consent=True, principal="alpha")
    assert replay["idempotent_replay"] is True
    assert len(deliver_calls) == 1
    assert len(dispatch_calls) == 3
    assert replay["revision"] == out["revision"]
    assert replay["topic_id"] == out["topic_id"]
    assert replay["round_key"] == out["round_key"]
    assert replay["round_keys"] == out["round_keys"]
    assert replay["capture_key"] == out["capture_key"]
    assert replay["published"] == out["published"]
    assert replay["invited_to"] == out["invited_to"]
    assert replay["delivered_to"] == out["delivered_to"]
    assert replay["answered_by"] == out["answered_by"]
    assert replay["recipient_statuses"] == out["recipient_statuses"]
    assert replay["receipt"] == out["receipt"]

    reader_replies[:] = [
        {
            "role": "astra-asl",
            "round_key": "round-share-1",
            "SUMMARY": "Astra independent take",
            "provenance": "direct",
        },
        {
            "role": "neon-asl",
            "round_key": "round-other",
            "summary": "Wrong round",
            "provenance": "direct",
        },
        {
            "role": "astra-prime",
            "round_key": "round-share-3",
            "summary": "Relayed take",
            "provenance": "relayed",
            "relayed_from": "astra-asl",
        },
        {
            "role": "neon-asl",
            "round_key": "round-share-2",
            "summary": "Neon independent take",
            "provenance": "direct",
        },
    ]
    read = service.read_share(key, principal="alpha")
    assert read["published"] is True
    assert read["topic_id"] == "topic-share-1"
    assert read["round_key"] == "round-share-1"
    assert read["round_keys"] == share_round_keys
    assert read["invited_to"] == out["invited_to"]
    assert read["delivered_to"] == out["delivered_to"]
    assert read["answered_by"] == ["astra-asl", "neon-asl"]
    assert read["readback_available"] is True
    assert read["readback_reason"] == ""
    assert reader_contexts[-1]["topic_id"] == "topic-share-1"
    assert reader_contexts[-1]["round_key"] == "round-share-1"
    assert reader_contexts[-1]["round_keys"] == share_round_keys
    assert reader_contexts[-1]["share_key"] == key
    assert reader_contexts[-1]["project"] == "asl"
    read_statuses = {row["recipient"]: row for row in read["recipient_statuses"]}
    assert read_statuses["astra-asl"]["status"] == "answered"
    assert read_statuses["astra-asl"]["answered"] is True
    assert read_statuses["astra-asl"]["reply_summary"] == "Astra independent take"
    assert read_statuses["astra-asl"]["round_key"] == "round-share-1"
    assert read_statuses["neon-asl"]["status"] == "answered"
    assert read_statuses["neon-asl"]["round_key"] == "round-share-2"
    assert read_statuses["neon-asl"]["reply_summary"] == "Neon independent take"
    assert read_statuses["astra-prime"]["status"] == "invited"
    assert read_statuses["astra-prime"]["answered"] is False
    assert read_statuses["prime-reviewer"]["status"] == "failed"
    assert read_statuses["prime-reviewer"]["answered"] is False
    raw_read = json.dumps(read)
    for secret in (sh_alpha, hk_alpha, sh_beta, hk_prime):
        assert secret not in raw_read

    revision_after_read = read["revision"]
    reader_replies[:] = []
    again = service.read_share(key, principal="alpha")
    assert again["answered_by"] == ["astra-asl", "neon-asl"]
    assert again["recipient_statuses"] == read["recipient_statuses"]
    assert again["revision"] == revision_after_read
    state = json.loads(service.state_path.read_text(encoding="utf-8"))
    assert state["shares"][key]["answered_by"] == ["astra-asl", "neon-asl"]
    assert state["shares"][key]["receipt"]["answered_by"] == ["astra-asl", "neon-asl"]

    with pytest.raises(StrategyWorkspaceForbidden):
        service.read_share(key, principal="beta")


def test_read_share_returns_unconfirmed_preview_state_and_unconfigured_readback(
    tmp_path: Path,
) -> None:
    service = _share_role_service(tmp_path)
    preview = service.preview_share(
        project="asl",
        client="opencode",
        finding="Pending finding",
        recipients=["astra-asl"],
        principal="alpha",
    )
    pending = service.read_share(preview["share_key"], principal="alpha")
    assert pending["shared"] is False
    assert pending["published"] is False
    assert pending["recipient_statuses"] == []
    assert pending["delivered_to"] == []
    assert pending["answered_by"] == []
    assert pending["round_keys"] == {}
    assert pending["readback_available"] is False
    assert pending["readback_reason"] == "share_not_confirmed"


def test_read_share_falls_back_to_shared_round_key_and_helper_capture_fields(
    tmp_path: Path,
) -> None:
    reader_replies: list[dict[str, Any]] = []

    def deliver(share: Any) -> dict[str, Any]:
        return {
            "ok": True,
            "topic_id": "topic-shared-1",
            "round_key": "round-shared-1",
            "invited_to": ["astra-asl", "neon-asl"],
            "revision": "3",
        }

    def reader(context: Any) -> list[dict[str, Any]]:
        return list(reader_replies)

    service = _share_role_service(
        tmp_path, share_deliverer=deliver, share_reader=reader
    )
    preview = service.preview_share(
        project="asl",
        client="opencode",
        finding="Shared finding",
        recipients=["astra-asl", "neon-asl"],
        principal="alpha",
    )
    key = preview["share_key"]
    out = service.confirm_share(key, consent=True, principal="alpha")
    assert out["round_key"] == "round-shared-1"
    assert out["round_keys"] == {
        "astra-asl": "round-shared-1",
        "neon-asl": "round-shared-1",
    }
    reader_replies[:] = [
        {
            "role": "astra-asl",
            "round_key": "round-shared-1",
            "SUMMARY": "Astra uppercase summary",
            "headline": "Astra headline",
            "provenance": "direct",
        },
        {
            "role": "neon-asl",
            "round_key": "round-shared-1",
            "headline": "Neon headline",
            "tldr": "Neon tldr",
            "provenance": "direct",
        },
    ]
    read = service.read_share(key, principal="alpha")
    assert read["round_keys"] == out["round_keys"]
    statuses = {row["recipient"]: row for row in read["recipient_statuses"]}
    assert statuses["astra-asl"]["status"] == "answered"
    assert statuses["astra-asl"]["reply_summary"] == "Astra uppercase summary"
    assert statuses["neon-asl"]["status"] == "answered"
    assert statuses["neon-asl"]["reply_summary"] == "Neon headline"
    assert service._share_reply_summary({"tldr": "Only tldr"}) == "Only tldr"
