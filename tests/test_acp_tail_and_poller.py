"""Focused tests for ACP tail-window snapshots, tool compaction, delta SSE, and poller fixes."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from amaryl import asks, backend
from amaryl.acp_daemon import create_acp_app
from amaryl.agy_acp import (
    AgyAcpManager,
    AgySessionRecord,
    DEFAULT_SNAPSHOT_TAIL_MESSAGES,
    TOOL_DIFF_TEXT_MAX_CHARS,
    TOOL_INPUT_MAX_CHARS,
    TOOL_MAX_DIFFS,
    TOOL_SUMMARY_MAX_CHARS,
    TOOL_TITLE_MAX_CHARS,
    _compact_tool,
)
from amaryl.config import BoardConfig, load_config
from amaryl.web.poller import BoardPoller
from amaryl.web.server import create_app


def _make_record_with_history(count: int) -> AgySessionRecord:
    rec = AgySessionRecord(
        target_name="repo:agy",
        cwd="/tmp",
        label="repo · agy",
        session_id="sid-tail-01",
        loaded=True,
    )
    for i in range(count):
        if i % 2 == 0:
            rec.messages.append({
                "id": f"u-{i}",
                "role": "user",
                "text": f"prompt {i}",
                "at": "2026-12-07T18:00:00Z",
            })
        else:
            rec.messages.append({
                "id": f"a-{i}",
                "role": "assistant",
                "text": f"reply {i}",
                "tools": [
                    {
                        "id": f"t-{i}",
                        "title": f"line1\n  line2   " + ("x" * 350),
                        "kind": "edit",
                        "status": "completed",
                        "input": "i" * 1600,
                        "summary": "s" * 3000,
                        "diffs": [
                            {
                                "path": f"file_{d}.py",
                                "oldText": "o" * 8000,
                                "newText": "n" * 8000,
                            }
                            for d in range(5)
                        ],
                    }
                ],
                "at": "2026-12-07T18:00:05Z",
            })
    return rec


def test_tail_window_snapshot_and_earlier_messages_pagination() -> None:
    rec = _make_record_with_history(100)

    snap = rec.to_snapshot()
    assert len(snap["messages"]) == DEFAULT_SNAPSHOT_TAIL_MESSAGES
    assert snap["total_messages"] == 100
    assert snap["window_offset"] == 70
    assert snap["has_more"] is True
    assert snap["messages"][0]["id"] == "u-70"
    assert snap["messages"][-1]["id"] == "a-99"

    # Full history opt-in via limit=0 still works
    full_snap = rec.to_snapshot(limit=0)
    assert len(full_snap["messages"]) == 100
    assert full_snap["window_offset"] == 0
    assert full_snap["has_more"] is False

    # Paginate backwards cleanly
    page1 = rec.get_messages_page(before=70, limit=30)
    assert len(page1["messages"]) == 30
    assert page1["window_offset"] == 40
    assert page1["end_offset"] == 70
    assert page1["total_messages"] == 100
    assert page1["has_more"] is True
    assert page1["messages"][0]["id"] == "u-40"
    assert page1["messages"][-1]["id"] == "a-69"

    page2 = rec.get_messages_page(before=40, limit=30)
    assert page2["window_offset"] == 10
    assert page2["has_more"] is True

    page3 = rec.get_messages_page(before=10, limit=30)
    assert len(page3["messages"]) == 10
    assert page3["window_offset"] == 0
    assert page3["has_more"] is False


def test_tool_compaction_caps_recent_and_older_turns() -> None:
    rec = _make_record_with_history(40)
    snap = rec.to_snapshot(limit=30)

    # Latest turn (within recent 10) keeps capped diffs up to TOOL_DIFF_TEXT_MAX_CHARS
    latest_tool = snap["messages"][-1]["tools"][0]
    assert "\n" not in latest_tool["title"]
    assert len(latest_tool["title"]) <= TOOL_TITLE_MAX_CHARS
    assert len(latest_tool["summary"]) <= TOOL_SUMMARY_MAX_CHARS
    assert latest_tool["summary"].endswith("… [truncated]")
    assert len(latest_tool["input"]) <= TOOL_INPUT_MAX_CHARS
    assert len(latest_tool["diffs"]) == TOOL_MAX_DIFFS
    assert len(latest_tool["diffs"][0]["oldText"]) <= TOOL_DIFF_TEXT_MAX_CHARS
    assert len(latest_tool["diffs"][0]["newText"]) <= TOOL_DIFF_TEXT_MAX_CHARS

    # Older turn (outside latest 10) strips large diffs > 1500 chars into a compact omission note
    older_tool = snap["messages"][1]["tools"][0]
    assert older_tool["diffs"][0]["path"] == "file_0.py"
    assert older_tool["diffs"][0]["oldText"].startswith("[diff omitted for older turn")
    assert older_tool["diffs"][0]["newText"].startswith("[diff omitted for older turn")

    # Direct _compact_tool preserves small diffs on older turns
    small = _compact_tool(
        {"id": "t1", "title": "Edit a.py", "diffs": [{"path": "a.py", "oldText": "a=1", "newText": "a=2"}]},
        keep_full_diffs=False,
    )
    assert small["diffs"][0]["oldText"] == "a=1"
    assert small["diffs"][0]["newText"] == "a=2"


def test_acp_daemon_and_web_messages_pagination_routes(tmp_path: Path) -> None:
    cfg = BoardConfig(demo=True, agy_enabled=True, agy_sessions_file=tmp_path / "agy.json")
    mgr = AgyAcpManager(cfg, enable_control_socket=False)
    rec = _make_record_with_history(65)
    mgr._sessions["session-a:agy"] = rec
    mgr._by_sid[rec.session_id] = "session-a:agy"

    acp_app = create_acp_app(cfg, manager=mgr)
    with TestClient(acp_app) as client:
        r_snap = client.get("/sessions/session-a:agy")
        assert r_snap.status_code == 200
        d_snap = r_snap.json()
        assert len(d_snap["messages"]) == 30
        assert d_snap["window_offset"] == 35
        assert d_snap["total_messages"] == 65
        assert d_snap["has_more"] is True

        r_page = client.get("/sessions/session-a:agy/messages?before=35&limit=20")
        assert r_page.status_code == 200
        d_page = r_page.json()
        assert len(d_page["messages"]) == 20
        assert d_page["window_offset"] == 15
        assert d_page["has_more"] is True

    web_app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    web_app.state.agy_manager._sessions["session-a:agy"] = _make_record_with_history(50)
    with TestClient(web_app) as client:
        r_web = client.get("/api/agy/sessions/session-a:agy/messages?before=20&limit=15")
        assert r_web.status_code == 200
        payload = r_web.json()
        assert len(payload["messages"]) == 15
        assert payload["window_offset"] == 5
        assert payload["has_more"] is True


def test_send_prompt_set_config_and_notifications_emit_deltas_not_snapshots(tmp_path: Path) -> None:
    cfg = BoardConfig(demo=True, agy_enabled=True, agy_sessions_file=tmp_path / "agy.json")

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, enable_control_socket=False)
        await mgr.start()
        sub = mgr.subscribe("session-a:agy")
        try:
            # 1) set_config emits meta_update, NEVER snapshot
            await mgr.set_config("session-a:agy", "model", "gemini-4-carbon")
            ev1, pl1 = await asyncio.wait_for(sub.get(), timeout=2.0)
            assert ev1 == "meta_update"
            assert pl1["model"] == "gemini-4-carbon"
            assert "messages" not in pl1

            # 2) config_option_update & available_commands_update emit meta_update, NEVER snapshot
            rec = mgr._sessions["session-a:agy"]
            mgr._handle_notification({
                "method": "session/update",
                "params": {
                    "sessionId": rec.session_id,
                    "update": {
                        "sessionUpdate": "available_commands_update",
                        "availableCommands": [{"name": "/compact", "description": "Compact"}],
                    },
                },
            })
            ev2, pl2 = await asyncio.wait_for(sub.get(), timeout=2.0)
            assert ev2 == "meta_update"
            assert pl2["available_commands"] == [{"name": "/compact", "description": "Compact"}]
            assert "messages" not in pl2

            # 3) send_prompt emits user_message delta (NEVER snapshot), followed by deltas + state_update
            res = await mgr.send_prompt("session-a:agy", "Check latency", source="web")
            assert res["ok"] is True
            assert res["message"]["text"] == "Check latency"

            events: list[tuple[str, dict]] = []
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                ev, pl = await asyncio.wait_for(sub.get(), timeout=2.0)
                events.append((ev, pl))
                if ev == "state_update" and pl.get("state") == "idle":
                    break
            ev_names = [e for e, _ in events]
            assert "snapshot" not in ev_names
            assert ev_names[0] == "user_message"
            assert events[0][1]["message"]["text"] == "Check latency"
        finally:
            mgr.unsubscribe("session-a:agy", sub)
            await mgr.stop()

    asyncio.run(_run())


def test_poller_split_locks_allow_fast_queue_during_slow_work() -> None:
    cfg = BoardConfig(demo=True)
    poller = BoardPoller(cfg)

    work_started = threading.Event()
    release_work = threading.Event()

    def slow_work():
        work_started.set()
        release_work.wait(timeout=5.0)
        return {"lanes": [], "as_of": "2026-12-07T18:00:00Z"}, {**poller.board_snapshot, "as_of": "2026-12-07T18:00:00Z"}

    def fast_queue():
        return {
            "items": [{"id": "bd-fast", "needs_you": True, "section": "NEEDS YOU"}],
            "counts": {"NEEDS YOU": 1},
            "intents": [],
            "queue_source_state": "complete",
            "as_of": "2026-12-07T18:00:01Z",
        }

    poller._fetch_work_sync = slow_work  # type: ignore[method-assign]
    poller._fetch_queue_sync = fast_queue  # type: ignore[method-assign]

    async def _run() -> None:
        work_task = asyncio.create_task(poller.refresh_work(force_broadcast=False))
        await asyncio.to_thread(work_started.wait, 2.0)
        t0 = time.monotonic()
        q = await poller.refresh_queue(force_broadcast=False)
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        assert q["items"][0]["id"] == "bd-fast"
        assert elapsed_ms < 500.0, f"refresh_queue blocked behind refresh_work for {elapsed_ms:.1f}ms"
        release_work.set()
        await work_task

    asyncio.run(_run())


def test_beads_api_loopback_validation_and_read_client(tmp_path: Path) -> None:
    # Non-loopback beads.api_url must be rejected
    bad_cfg = tmp_path / "bad.toml"
    bad_cfg.write_text('[beads]\napi_url = "http://192.0.2.10:18432"\n', encoding="utf-8")
    with pytest.raises(ValueError, match="loopback"):
        load_config(bad_cfg)

    # Loopback beads-api serves reads without spawning bd subprocesses
    tok_file = tmp_path / "read.token"
    tok_file.write_text("test-ro-token-123\n", encoding="utf-8")
    requests_seen: list[str] = []

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def do_GET(self):
            requests_seen.append(self.path)
            if self.headers.get("Authorization") != "Bearer test-ro-token-123":
                self.send_response(401)
                self.end_headers()
                return
            body = json.dumps({
                "items": [{"id": "bd-api-1", "title": "From API", "status": "open", "priority": 1}],
                "next_cursor": None,
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = HTTPServer(("127.0.0.1", 0), _Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        backend.clear_read_caches()
        cfg = BoardConfig(
            demo=False,
            beads_api_url=f"http://127.0.0.1:{port}",
            beads_api_token_file=tok_file,
        )
        with patch.object(backend, "_run_bd", side_effect=AssertionError("should not spawn bd")):
            res = backend._bd_json_result(cfg, ["--readonly", "list", "--flat", "--json", "--limit", "0", "--status", "open"])
        assert res.ok is True
        assert res.rows == [{"id": "bd-api-1", "title": "From API", "status": "open", "priority": 1}]
        assert any(p.startswith("/beads?") for p in requests_seen)
    finally:
        srv.shutdown()
        srv.server_close()


def test_load_waiting_caches_done_closed_gates() -> None:
    backend.clear_read_caches()
    asks._DONE_CLOSED_GATES.clear()
    cfg = BoardConfig(demo=False, bd_bin="bd-test-waiting", answered_window_days=7)
    closed_at = backend.stamp_now()
    dep_calls = 0

    def fake_bd_json(c, args, strict=True):
        nonlocal dep_calls
        if args[:4] == ["--readonly", "gate", "list", "--all"]:
            return [{"id": "bd-g-done", "status": "closed", "await_type": "human", "closed_at": closed_at}]
        if args[:3] == ["--readonly", "dep", "list"]:
            dep_calls += 1
            return [{"id": "bd-w-closed", "status": "closed", "dependency_type": "blocks"}]
        return []

    with patch.object(asks, "_bd_json", side_effect=fake_bd_json):
        assert asks.load_waiting(cfg) == []
        assert dep_calls == 1
        # Second poll skips dep list for already-resolved closed gate
        assert asks.load_waiting(cfg) == []
        assert dep_calls == 1
