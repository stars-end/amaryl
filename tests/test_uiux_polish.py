"""Focused backend tests for bd-5khg4.14, bd-5khg4.15, and bd-5khg4.16."""

from __future__ import annotations

import asyncio
import json
import sys
import textwrap
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from typing import Any

from amaryl import rexapi, session_identity
from amaryl.agy_acp import AgyAcpManager
from amaryl.config import BoardConfig
from amaryl.web.server import create_app
from amaryl.web.session_events import SessionEventMonitor


def _start_stub_opencode_server(payloads: dict[str, Any]) -> tuple[HTTPServer, str]:
    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            body = payloads.get(self.path)
            if body is None:
                self.send_response(404)
                self.end_headers()
                return
            raw = json.dumps(body).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

    server = HTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}"


def test_opencode_updated_at_and_attention_serialization(tmp_path: Path, monkeypatch) -> None:
    """bd-5khg4.15 & bd-5khg4.16: OpenCode updated_at + pending permission/question flow into ReviewTarget/Worker."""
    session_identity._WORKERS_CACHE.clear()
    session_identity._CACHE.clear()

    # 2026-12-07T20:48:00Z in epoch ms
    ts_lead_ms = 1796676480000
    ts_worker_ms = 1796676540000
    server, origin = _start_stub_opencode_server({
        "/api/info": {"ok": True},
        "/api/session/active": {"data": ["ses_worker_001"]},
        "/api/session": {
            "data": [
                {
                    "id": "ses_lead_001",
                    "title": "Alpha Lead",
                    "time": {"updated": ts_lead_ms},
                },
                {
                    "id": "ses_worker_001",
                    "parentID": "ses_lead_001",
                    "title": "worker bd-123",
                    "metadata": {"bead": "bd-123"},
                    "time": {"updated": ts_worker_ms},
                },
            ]
        },
        "/api/permission": {
            "data": [
                {"sessionID": "ses_lead_001", "title": "Allow bash command?"},
            ]
        },
        "/api/question": {
            "data": [
                {"sessionID": "ses_worker_001", "question": "Pick deployment target"},
            ]
        },
    })
    try:
        pins = tmp_path / "pins.env"
        pins.write_text("alpha=ses_lead_001\n", encoding="utf-8")
        cfg = BoardConfig(
            web_session_server=origin,
            web_session_web_url="https://example.com:8446",
            web_session_pins_file=pins,
        )
        monkeypatch.setattr(rexapi, "_resolve_review_cmd", lambda _c: "")
        res = rexapi.review_targets(cfg)
        assert res["opencode"] == "ok"
        targets = {t["target_name"]: t for t in res["targets"]}
        alpha = targets["alpha"]
        assert alpha["updated_at"] == "2026-12-07T20:48:00Z"
        assert alpha["needs_attention"] == "permission"
        assert alpha["attention_summary"] == "Allow bash command?"
        assert len(alpha["workers"]) == 1
        worker = alpha["workers"][0]
        assert worker["updated_at"] == "2026-12-07T20:49:00Z"
        assert worker["needs_attention"] == "question"
        assert worker["attention_summary"] == "Pick deployment target"
    finally:
        server.shutdown()
        server.server_close()
        session_identity._WORKERS_CACHE.clear()


def test_session_event_monitor_edge_transitions() -> None:
    """bd-5khg4.16: Initial seed emits zero events; transitions emit turn_complete & needs_attention once."""
    mon = SessionEventMonitor()
    t0 = [
        {
            "target_name": "alpha",
            "app": "opencode",
            "delivery_mode": "opencode-http",
            "state": "working",
            "session_id": "ses_alpha",
            "session_title": "Alpha Lead",
            "updated_at": "2026-12-07T20:00:00Z",
            "workers": [],
        }
    ]
    # 1) Initial seed must emit ZERO events
    assert mon.observe_targets(t0, now="2026-12-07T20:00:00Z") == []

    # 2) working -> idle emits turn_complete
    t1 = [{**t0[0], "state": "idle", "updated_at": "2026-12-07T20:05:00Z"}]
    evs1 = mon.observe_targets(t1, now="2026-12-07T20:05:00Z")
    assert len(evs1) == 1
    assert evs1[0]["source"] == "opencode"
    assert evs1[0]["kind"] == "turn_complete"
    assert evs1[0]["target_name"] == "alpha"
    assert evs1[0]["turn_id"] == "2026-12-07T20:05:00Z"

    # 3) Repeating same idle state emits zero events
    assert mon.observe_targets(t1, now="2026-12-07T20:05:05Z") == []

    # 4) Entering pending permission on lead + question on worker emits needs_attention
    t2 = [
        {
            **t1[0],
            "needs_attention": "permission",
            "attention_summary": "Run pytest?",
            "workers": [
                {
                    "session_id": "ses_w1",
                    "bead": "bd-99",
                    "title": "worker bd-99",
                    "active": True,
                    "needs_attention": "question",
                    "attention_summary": "Confirm schema?",
                }
            ],
        }
    ]
    evs2 = mon.observe_targets(t2, now="2026-12-07T20:06:00Z")
    assert len(evs2) == 2
    by_target = {e["target_name"]: e for e in evs2}
    assert by_target["alpha"]["kind"] == "needs_attention"
    assert by_target["alpha"]["attention_kind"] == "permission"
    assert by_target["worker:ses_w1"]["kind"] == "needs_attention"
    assert by_target["worker:ses_w1"]["parent_target"] == "alpha"

    # 5) Repeating identical pending prompt does NOT re-emit
    assert mon.observe_targets(t2, now="2026-12-07T20:06:10Z") == []


def test_agy_replay_skips_fake_now_and_live_updates_at(tmp_path: Path) -> None:
    """bd-5khg4.15: session/load replay does not fabricate wall-clock stamps; live chunks update am['at']."""
    repo = tmp_path / "repo"
    repo.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_sessions_file=tmp_path / "sessions.json",
        agy_queue_db=tmp_path / "queue.sqlite",
        agy_targets={"alpha:agy": repo},
    )
    mgr = AgyAcpManager(cfg, enable_control_socket=False)
    try:
        rec = mgr._sessions["alpha:agy"]
        rec.session_id = "sid-replay-test"
        rec.updated_at = "2026-12-01T10:00:00Z"
        mgr._by_sid[rec.session_id] = "alpha:agy"

        # Replay historical user + assistant messages without timestamps
        rec._replaying = True
        mgr._handle_notification({
            "method": "session/update",
            "params": {
                "sessionId": rec.session_id,
                "update": {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "Old question"}},
            },
        })
        mgr._handle_notification({
            "method": "session/update",
            "params": {
                "sessionId": rec.session_id,
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Old answer"}},
            },
        })
        rec._replaying = False

        assert rec.updated_at == "2026-12-01T10:00:00Z"
        assert len(rec.messages) == 2
        assert rec.messages[0]["at"] == ""
        assert rec.messages[1]["at"] == ""

        # Live chunk updates assistant `at` and `rec.updated_at`
        rec.messages.append({"id": "u-live", "role": "user", "text": "Now?", "at": "2026-12-07T19:00:00Z"})
        mgr._handle_notification({
            "method": "session/update",
            "params": {
                "sessionId": rec.session_id,
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Fresh reply"}},
            },
        })
        assert rec.messages[-1]["role"] == "assistant"
        assert rec.messages[-1]["at"] != ""
        assert rec.messages[-1]["at"] == rec.updated_at
    finally:
        mgr._queue.close()


def test_agy_emits_turn_complete_and_permission_session_events(tmp_path: Path) -> None:
    """bd-5khg4.16: AgyAcpManager emits session_event on permission request and working -> idle turn completion."""
    fake_acp = tmp_path / "fake_acp_events.py"
    fake_acp.write_text(
        textwrap.dedent("""\
            import json, sys

            def emit(obj):
                sys.stdout.write(json.dumps(obj) + "\\n")
                sys.stdout.flush()

            for line in sys.stdin:
                msg = json.loads(line)
                mid = msg.get("id")
                method = msg.get("method")
                params = msg.get("params") or {}
                if method == "initialize":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "fake"}}})
                elif method == "session/new":
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "ses-evt-1", "configOptions": []}})
                elif method == "session/prompt":
                    sid = params["sessionId"]
                    emit({
                        "jsonrpc": "2.0",
                        "id": 900,
                        "method": "session/request_permission",
                        "params": {
                            "sessionId": sid,
                            "toolCall": {"title": "Run deploy script"},
                            "options": [{"optionId": "opt-reject", "kind": "reject_once"}],
                        },
                    })
                    # Read client's permission response
                    sys.stdin.readline()
                    emit({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Done checking."}},
                        },
                    })
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
        """),
        encoding="utf-8",
    )
    repo = tmp_path / "workspace"
    repo.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_dangerously_skip_permissions=False,
        agy_sessions_file=tmp_path / "sessions.json",
        agy_queue_db=tmp_path / "queue.sqlite",
        agy_targets={"alpha:agy": repo},
    )

    async def _run() -> tuple[list[dict[str, Any]], dict[str, Any]]:
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(fake_acp)], enable_control_socket=False)
        events: list[dict[str, Any]] = []
        target_row: dict[str, Any] = {}
        q = mgr.subscribe_session_events()
        await mgr.start()
        try:
            await mgr.send_prompt("alpha:agy", "check", source="web")
            for _ in range(40):
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=0.25)
                    if ev is not None:
                        events.append(ev)
                    if len(events) >= 2:
                        break
                except asyncio.TimeoutError:
                    continue
            target_row = mgr._sessions["alpha:agy"].to_target_row()
        finally:
            mgr.unsubscribe_session_events(q)
            await mgr.stop()
        return events, target_row

    seen, target_row = asyncio.run(_run())
    kinds = [e["kind"] for e in seen]
    assert "permission" in kinds
    assert "turn_complete" in kinds
    perm_ev = next(e for e in seen if e["kind"] == "permission")
    assert perm_ev["summary"] == "Run deploy script"
    done_ev = next(e for e in seen if e["kind"] == "turn_complete")
    assert done_ev["target_name"] == "alpha:agy"
    assert "Done checking" in done_ev["summary"]
    assert done_ev.get("turn_id")
    assert target_row.get("last_turn_id") == done_ev["turn_id"]

    # Restarting AgyAcpManager preserves last_turn_id from persisted sessions.json
    restarted = AgyAcpManager(cfg, enable_control_socket=False)
    try:
        assert restarted._sessions["alpha:agy"].to_target_row().get("last_turn_id") == done_ev["turn_id"]
    finally:
        restarted._queue.close()


def test_api_events_sse_streams_session_event() -> None:
    """bd-5khg4.16: /api/events SSE delivers session_event payloads to connected clients."""
    cfg = BoardConfig(demo=True)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)

    async def _verify() -> tuple[str, dict[str, Any]]:
        poller = app.state.poller
        sub = poller.subscribe()
        try:
            poller.publish_event(
                "session_event",
                {
                    "source": "opencode",
                    "target_name": "alpha",
                    "kind": "turn_complete",
                    "summary": "All green",
                },
            )
            ev = await asyncio.wait_for(sub.get(), timeout=1.0)
            assert ev is not None
            return ev
        finally:
            poller.unsubscribe(sub)

    ev_name, payload = asyncio.run(_verify())
    assert ev_name == "session_event"
    assert payload["target_name"] == "alpha"
    assert payload["kind"] == "turn_complete"
