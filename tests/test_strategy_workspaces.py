"""Stage 2 multi-window workspaces: declarative config, live reload, undo, and fail-closed kind guards."""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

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
from amaryl.web.server import create_app
from amaryl.web.strategy_workspaces import (
    StrategyWorkspaceError,
    StrategyWorkspaceForbidden,
    StrategyWorkspaceNotFound,
    StrategyWorkspaceStaleRevision,
    StrategyWorkspaceUnavailable,
    WorkspaceStore,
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
        client.post(
            "/api/strategy/workspaces/select",
            json={"project": "amaryl", "expected_revision": "rev1"},
        ),
        "select_project",
    )
    assert args == ("amaryl",)
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    args, kwargs = check(
        client.post(
            "/api/strategy/workspaces/shortcuts",
            json={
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
        client.delete(
            "/api/strategy/workspaces/shortcuts/sc_1",
            params={"project": "amaryl", "expected_revision": "rev1"},
        ),
        "remove_shortcut",
    )
    assert args == ("amaryl", "sc_1")
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    args, kwargs = check(
        client.post(
            "/api/strategy/workspaces/preferred",
            json={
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

    register = client.post(
        "/api/strategy/workspaces/originals",
        json={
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
    args, kwargs = check(register, "register_original")
    assert args == ()
    assert kwargs["client"] == "opencode"
    assert kwargs["app"] == "amaryl"
    assert kwargs["raw_session_id"] == "ses_native123"
    assert kwargs["directory"] == "/home/yourname/secret/project"
    assert kwargs["source_thread"] == {"kind": "thread"}
    assert kwargs["project"] == "amaryl"
    assert kwargs["verified"] is False
    assert kwargs["eligible"] is False
    assert kwargs["reason"] == "manual"
    assert "ses_native123" not in register.text
    assert "/home/yourname/secret" not in register.text

    args, kwargs = check(
        client.get("/api/strategy/workspaces/originals", params={"client": "opencode", "project": "amaryl"}),
        "list_originals",
    )
    assert args == ()
    assert kwargs == {"client": "opencode", "project": "amaryl"}

    args, kwargs = check(
        client.post(
            "/api/strategy/workspaces/originals/scan",
            json={"client": "opencode", "project": "amaryl"},
        ),
        "scan_originals",
    )
    assert args == ()
    assert kwargs == {"client": "opencode", "project": "amaryl"}

    args, kwargs = check(
        client.post(
            "/api/strategy/workspaces/import/preview",
            json={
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

    confirm = client.post(
        "/api/strategy/workspaces/import/confirm",
        json={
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
    assert kwargs["target_name"] == "strategy-analyst"
    assert kwargs["native_session_id"] == "ses_native123"
    assert kwargs["replace"] is True
    assert kwargs["principal"]
    assert "ses_native123" not in confirm.text

    args, kwargs = check(
        client.post(
            "/api/strategy/workspaces/import/cancel",
            json={"handoff_key": "hk_1", "expected_revision": "rev1"},
        ),
        "cancel_import",
    )
    assert args == ("hk_1",)
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    args, kwargs = check(
        client.post(
            "/api/strategy/workspaces/unlink",
            json={"project": "amaryl", "client": "opencode", "expected_revision": "rev1"},
        ),
        "unlink",
    )
    assert args == ("amaryl", "opencode")
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    replace = client.post(
        "/api/strategy/workspaces/replace",
        json={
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
    assert kwargs["target_name"] == "strategy-analyst"
    assert kwargs["native_session_id"] == "ses_native123"
    assert kwargs["principal"]
    assert "ses_native123" not in replace.text

    args, kwargs = check(
        client.post(
            "/api/strategy/workspaces/share/preview",
            json={
                "project": "amaryl",
                "client": "opencode",
                "finding": "finding text",
                "recipients": ["alpha", "beta"],
                "artifact_id": "art_1",
                "topic_id": "topic-1",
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
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    args, kwargs = check(
        client.post(
            "/api/strategy/workspaces/share/confirm",
            json={"share_key": "sk_1", "consent": True, "expected_revision": "rev1"},
        ),
        "confirm_share",
    )
    assert args == ("sk_1",)
    assert kwargs["consent"] is True
    assert kwargs["expected_revision"] == "rev1"
    assert kwargs["principal"]

    args, kwargs = check(
        client.post(
            "/api/strategy/workspaces/share/confirm",
            json={"share_key": "sk_1", "consent": "yes"},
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

    resp = client.post(
        "/api/strategy/sessions/sh_demo/prompt",
        json={"text": "hello", "idempotency_key": "idem-1", "delivery": "queue"},
    )
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    name, args, kwargs = calls[-1]
    assert name == "send_prompt"
    assert args == ("sh_demo", "hello")
    assert kwargs["idempotency_key"] == "idem-1"
    assert kwargs["delivery"] == "queue"
    assert kwargs["principal"]

    resp = client.post("/api/strategy/sessions/sh_demo/prompt", json={"text": "again"})
    assert resp.status_code == 200
    name, args, kwargs = calls[-1]
    assert name == "send_prompt"
    assert args == ("sh_demo", "again")
    assert kwargs["idempotency_key"] == ""
    assert kwargs["delivery"] == "steer"

    resp = client.post("/api/strategy/sessions/sh_demo/cancel")
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    name, args, kwargs = calls[-1]
    assert name == "cancel_session"
    assert args == ("sh_demo",)
    assert kwargs["principal"]

    resp = client.post("/api/strategy/sessions/sh_demo/abort")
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

    resp = client.post(
        "/api/strategy/sessions/sh_demo/permission/pm_1",
        json={"decision": "allow", "message": "ok"},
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

    resp = client.post(
        "/api/strategy/handoffs/hk_1/prompt",
        json={"text": "hello agy", "idempotency_key": "idem-2"},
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

    def fake_require() -> object:
        return object()

    async def fake_stream(
        handle: str,
        *,
        principal: str = "",
        is_disconnected: Any = None,
        shutdown_event: Any = None,
    ) -> Any:
        captured["stream_handle"] = handle
        yield "event: ready\ndata: {\"ok\": true}\n\n"

    service._handle_context = fake_context
    service._require_session_service = fake_require
    service.stream_events = fake_stream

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
    assert denied.status_code == 404
    assert denied.headers.get("cache-control") == "private, no-store"
    assert denied.json()["ok"] is False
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
    resp = client.post("/api/strategy/workspaces/select", json={"project": "amaryl"})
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

