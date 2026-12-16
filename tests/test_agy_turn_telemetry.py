"""Content-free per-turn ACP telemetry: stop reason, plan, tools, usage; rotation; unwritable path."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import textwrap
from pathlib import Path

import pytest

from amaryl.agy_acp import AgyAcpManager
from amaryl.agy_turn_telemetry import (
    KNOWN_STOP_REASONS,
    TELEMETRY_VERSION,
    TurnTelemetryStore,
    sanitize_plan,
    usage_update,
)
from amaryl.config import BoardConfig, load_config


def _read_events(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


# --- store mechanics ---


def test_turn_telemetry_store_writes_owner_only_and_rotates(tmp_path: Path) -> None:
    path = tmp_path / "tel" / "turns.jsonl"
    store = TurnTelemetryStore(path, max_bytes=2048, backups=2, ttl_seconds=3600)
    for i in range(60):
        store.record({"v": TELEMETRY_VERSION, "i": i, "pad": "x" * 100})
    store.flush()
    assert store.enabled
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    lines = path.read_text(encoding="utf-8").splitlines()
    assert lines and all(json.loads(line)["pad"] == "x" * 100 for line in lines)
    # Exactly live + `backups` segments ever exist; the oldest is dropped, never accumulated.
    names = sorted(p.name for p in path.parent.iterdir())
    assert names == ["turns.jsonl", "turns.jsonl.1", "turns.jsonl.2"]
    for seg in path.parent.iterdir():
        assert seg.stat().st_size <= 2048 + 200
    # Nothing was lost from the most recent events (older ones rotated out by design).
    kept = [ev["i"] for p in path.parent.iterdir() for ev in _read_events(p)]
    assert sorted(kept) == list(range(60))[-len(kept):]
    assert max(kept) == 59


def test_turn_telemetry_store_prunes_segments_older_than_ttl(tmp_path: Path) -> None:
    path = tmp_path / "turns.jsonl"
    store = TurnTelemetryStore(path, max_bytes=2048, backups=3, ttl_seconds=60)
    for i in range(30):
        store.record({"i": i, "pad": "y" * 100})
    store.flush()
    segments = list(tmp_path.glob("turns.jsonl.*"))
    assert segments
    old = segments[0]
    os.utime(old, (1, 1))
    store.prune()  # throttled: a recent prune makes this a no-op
    assert old.exists()
    store.prune(force=True)
    assert not old.exists()
    assert path.exists()


def test_turn_telemetry_store_refuses_queue_db_name(tmp_path: Path) -> None:
    queue_db = tmp_path / "acp-queue.sqlite"
    store = TurnTelemetryStore(queue_db, forbidden_path=queue_db)
    assert not store.enabled
    store.record({"x": 1})
    assert not queue_db.exists()
    assert not TurnTelemetryStore(tmp_path / "other.sqlite").enabled
    assert TurnTelemetryStore(tmp_path / "acp-queue.sqlite.bak", forbidden_path=queue_db).enabled


def test_turn_telemetry_store_survives_unwritable_path_without_blocking(tmp_path: Path) -> None:
    blocker = tmp_path / "tel"
    blocker.write_text("not a directory", encoding="utf-8")
    store = TurnTelemetryStore(blocker / "turns.jsonl")
    assert store.enabled
    # Every record call returns immediately; failures on the writer thread disable the store quietly.
    for _ in range(200):
        store.record({"i": 1})
    store.flush(timeout=1.0)
    assert not store.enabled
    assert blocker.read_text(encoding="utf-8") == "not a directory"


def test_turn_telemetry_queue_is_bounded_and_never_raises(tmp_path: Path) -> None:
    store = TurnTelemetryStore(tmp_path / "turns.jsonl")
    store._thread = object()  # writer never starts: queue fills
    for _ in range(1000):
        store.record({"i": 1})
    assert store._queue.qsize() == 256
    store._thread = None
    store.close()


# --- sanitising helpers ---


@pytest.mark.parametrize(
    "upd, expected",
    [
        ({"plan": [{"description": "read secrets", "status": "pending"}, {"description": "x", "status": "completed"}]},
         {"plan_steps": 2, "plan_status": {"completed": 1, "pending": 1}}),
        ({"entries": [{"content": "whatever", "state": "in_progress"}]}, {"plan_steps": 1, "plan_status": {"in_progress": 1}}),
        ({"plan": []}, None),
        ({"plan": "prose"}, None),
        ({"foo": "bar"}, None),
    ],
)
def test_sanitize_plan_keeps_only_counts(upd, expected) -> None:
    assert sanitize_plan(upd) == expected
    assert "secrets" not in json.dumps(sanitize_plan(upd))


def test_usage_update_keeps_only_numbers() -> None:
    out = usage_update({"used": 10, "size": 1000, "note": "prompt text", "cost": {"model-x": {"cost": 2}, "m y": {"cost": 5}}})
    assert out == {"used": 10, "size": 1000, "cost_model-x": 2, "cost_my": 5}
    assert usage_update({"used": "12", "size": None}) == {}
    assert "end_turn" in KNOWN_STOP_REASONS


# --- manager integration (fake ACP subprocess) ---

FAKE_TELEMETRY_ACP = textwrap.dedent(
    """\
    import json, sys, time

    def emit(obj):
        sys.stdout.write(json.dumps(obj) + "\\n")
        sys.stdout.flush()

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        msg = json.loads(raw)
        mid, method = msg.get("id"), msg.get("method")
        params = msg.get("params") or {}
        sid = params.get("sessionId", "")
        if method == "initialize":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "TelACP", "version": "0"}}})
        elif method == "session/new":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "sid-tel-0001", "configOptions": []}})
        elif method == "session/set_config_option":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"configOptions": []}})
        elif method == "session/load":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "history": []}})
        elif method == "session/prompt":
            def upd(**u):
                emit({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": u}})
            upd(sessionUpdate="agent_thought_chunk", content={"type": "text", "text": "PROMPT-SECRET thinking"})
            upd(sessionUpdate="plan_update", entries=[
                {"description": "PROMPT-SECRET step one", "status": "completed"},
                {"description": "ARG-SECRET step two", "status": "in_progress"},
            ])
            upd(sessionUpdate="tool_call", toolCallId="tc-1", title="ARG-SECRET-title cat ~/.ssh/id_rsa", kind="execute",
                status="in_progress", rawInput={"command": "ARG-SECRET cat secrets"})
            upd(sessionUpdate="tool_call_update", toolCallId="tc-1", status="completed", kind="execute",
                content=[{"type": "content", "content": {"type": "text", "text": "ARG-SECRET output"}}])
            upd(sessionUpdate="tool_call", toolCallId="tc-2", title="Read", kind="read", status="pending")
            upd(sessionUpdate="agent_message_chunk", content={"type": "text", "text": "PROMPT-SECRET reply"})
            upd(sessionUpdate="usage_update", used=777, size=50000, note="ARG-SECRET usage")
            emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "max_turn_requests"}})
        elif method == "session/cancel":
            pass
    """
)


def _manager_cfg(tmp_path: Path, *, telemetry_file: Path | None = None, **overrides) -> BoardConfig:
    return BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_control_socket=tmp_path / "agy-acp.sock",
        agy_targets={"workspace:agy": tmp_path / "ws"},
        agy_turn_telemetry_file=telemetry_file or tmp_path / "agy-turn-telemetry.jsonl",
        **overrides,
    )


async def _wait_idle(mgr: AgyAcpManager, timeout: float = 10.0) -> None:
    rec = mgr._sessions["workspace:agy"]
    for _ in range(int(timeout / 0.05)):
        if rec.state != "working" and not rec.active_turn_ids:
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"turn did not finish: state={rec.state}")


async def _run_one_turn(cfg: BoardConfig, prompt: str = "PROMPT-SECRET hello") -> dict:
    script = cfg.agy_sessions_file.parent / "fake_acp.py"
    script.write_text(FAKE_TELEMETRY_ACP, encoding="utf-8")
    mgr = AgyAcpManager(cfg, command=[sys.executable, str(script)])
    await mgr.start()
    try:
        await mgr.send_prompt("workspace:agy", prompt, source="web")
        await _wait_idle(mgr)
        assert mgr._sessions["workspace:agy"].error == ""
        mgr._telemetry.flush()
    finally:
        await mgr.stop()
    return _read_events(cfg.resolved_agy_turn_telemetry_file)[-1]


def test_manager_records_stop_reason_plan_tools_usage_without_content(tmp_path: Path) -> None:
    (tmp_path / "ws").mkdir()
    cfg = _manager_cfg(tmp_path)
    ev = asyncio.run(_run_one_turn(cfg))

    assert ev["v"] == TELEMETRY_VERSION
    assert ev["stop_reason"] == "max_turn_requests"
    assert ev["plan_steps"] == 2
    assert ev["plan_status"] == {"completed": 1, "in_progress": 1}
    assert ev["tool_names"] == ["execute", "read"]
    assert ev["tool_status"] == {"completed": 1, "in_progress": 1, "pending": 1}
    assert ev["usage_update"] == {"used": 777, "size": 50000}
    assert ev["source"] == "web"
    assert ev["role"] == "assistant"
    assert isinstance(ev["duration_ms"], int) and ev["duration_ms"] >= 0
    assert ev["cancel_conflict"] is False
    assert ev["queue_wait_ms"] == 0
    assert len(ev["session_hash"]) == 16 and ev["session_hash"] != "sid-tel-0001"

    raw = Path(cfg.resolved_agy_turn_telemetry_file).read_text(encoding="utf-8")
    for needle in ("PROMPT-SECRET", "ARG-SECRET", "id_rsa", "secrets", "sid-tel-0001", "hello", "cat ~/.ssh"):
        assert needle not in raw, needle
    assert stat.S_IMODE(Path(cfg.resolved_agy_turn_telemetry_file).stat().st_mode) == 0o600
    # Queue DB is a different file and untouched by telemetry.
    assert cfg.resolved_agy_queue_db.name == "acp-queue.sqlite"
    assert cfg.resolved_agy_turn_telemetry_file != cfg.resolved_agy_queue_db


CANCEL_SCRIPT = FAKE_TELEMETRY_ACP.replace(
    'emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "max_turn_requests"}})',
    'emit({"jsonrpc": "2.0", "id": mid, "error": {"code": -32000, "message": "Error: ARG-SECRET being cancelled; wait for it to finish"}})',
)


def test_manager_records_cancel_conflict_and_error_without_error_text(tmp_path: Path) -> None:
    (tmp_path / "ws").mkdir()
    script = tmp_path / "fake_acp.py"
    script.write_text(CANCEL_SCRIPT, encoding="utf-8")
    cfg = _manager_cfg(tmp_path)

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(script)], cancel_retry_delays=(0.01,) * 2)
        await mgr.start()
        try:
            await mgr.send_prompt("workspace:agy", "PROMPT-SECRET x", source="web")
            await _wait_idle(mgr)
            assert "being cancelled" in mgr._sessions["workspace:agy"].error
            mgr._telemetry.flush()
        finally:
            await mgr.stop()

    asyncio.run(_run())
    ev = _read_events(cfg.resolved_agy_turn_telemetry_file)[-1]
    assert ev["stop_reason"] == "error"
    assert ev["error_kind"] == "cancelling"
    assert ev["cancel_conflict"] is True
    assert ev["retries"] == 2
    raw = cfg.resolved_agy_turn_telemetry_file.read_text(encoding="utf-8")
    assert "ARG-SECRET" not in raw and "PROMPT-SECRET" not in raw and "being cancelled" not in raw


def test_manager_turn_completes_when_telemetry_path_is_unwritable(tmp_path: Path) -> None:
    (tmp_path / "ws").mkdir()
    blocker = tmp_path / "blocked"
    blocker.write_text("file, not dir", encoding="utf-8")
    cfg = _manager_cfg(tmp_path, telemetry_file=blocker / "turns.jsonl")

    async def _run() -> None:
        script = tmp_path / "fake_acp.py"
        script.write_text(FAKE_TELEMETRY_ACP, encoding="utf-8")
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(script)])
        await mgr.start()
        try:
            await mgr.send_prompt("workspace:agy", "PROMPT-SECRET hello", source="web")
            await _wait_idle(mgr)
            rec = mgr._sessions["workspace:agy"]
            # The turn itself is unaffected: reply delivered, no error, nothing retained.
            assert rec.error == ""
            assert rec.messages[-1]["text"] == "PROMPT-SECRET reply"
            assert not mgr._turn_telemetry
            assert mgr._sessions["workspace:agy"].state == "idle"
        finally:
            await mgr.stop()

    asyncio.run(_run())
    assert blocker.read_text(encoding="utf-8") == "file, not dir"


def test_manager_telemetry_can_be_disabled(tmp_path: Path) -> None:
    (tmp_path / "ws").mkdir()
    cfg = _manager_cfg(tmp_path, agy_turn_telemetry_enabled=False)
    script = tmp_path / "fake_acp.py"
    script.write_text(FAKE_TELEMETRY_ACP, encoding="utf-8")

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(script)])
        await mgr.start()
        try:
            await mgr.send_prompt("workspace:agy", "PROMPT-SECRET hello", source="web")
            await _wait_idle(mgr)
            assert mgr._sessions["workspace:agy"].error == ""
            assert not mgr._telemetry.enabled
        finally:
            await mgr.stop()

    asyncio.run(_run())
    assert not cfg.resolved_agy_turn_telemetry_file.exists()


def test_turn_telemetry_config_parsing(tmp_path: Path) -> None:
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(
        textwrap.dedent(
            """\
            [agy]
            sessions_file = "{tmp}/agy-sessions.json"

            [agy.turn_telemetry]
            enabled = false
            file = "{tmp}/tel.jsonl"
            max_bytes = 4096
            backups = 1
            ttl_seconds = 60
            """
        ).format(tmp=tmp_path),
        encoding="utf-8",
    )
    cfg = load_config(cfg_file)
    assert cfg.agy_turn_telemetry_enabled is False
    assert cfg.agy_turn_telemetry_file == tmp_path / "tel.jsonl"
    assert cfg.agy_turn_telemetry_max_bytes == 4096
    assert cfg.agy_turn_telemetry_backups == 1
    assert cfg.agy_turn_telemetry_ttl_seconds == 60
    assert cfg.resolved_agy_turn_telemetry_file == tmp_path / "tel.jsonl"

    default = BoardConfig(agy_sessions_file=tmp_path / "agy-sessions.json")
    assert default.agy_turn_telemetry_enabled is True
    assert default.resolved_agy_turn_telemetry_file == tmp_path / "agy-turn-telemetry.jsonl"
    assert default.resolved_agy_turn_telemetry_file != default.resolved_agy_queue_db
